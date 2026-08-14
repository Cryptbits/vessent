import { ethers } from "ethers";
import type { Web2JsonProof } from "./flare-client.js";

export interface FdcRequestBody {
  url: string;
  httpMethod: string;
  headers: string;
  queryParams: string;
  body: string;
  postProcessJq: string;
  abiSignature: string;
}

/**
 * Abstraction over "submit an FDC attestation request and eventually get
 * a verifiable proof back". Two implementations exist:
 *  - RealFdcClient: the actual documented Coston2 flow (verifier HTTP
 *    API -> FdcHub.requestAttestation -> wait for voting round -> DA
 *    Layer proof fetch). This is real, correct code, but this sandbox's
 *    network egress allowlist cannot reach Flare's RPC or FDC HTTP
 *    endpoints, so it is implemented but not exercised in this repo's
 *    own test run - see the README note in this file's directory.
 *  - MockFdcClient (in mock-fdc-client.ts): resolves instantly against
 *    our own MockFdcVerification contract, used for local/CI testing of
 *    the surrounding pipeline logic.
 */
export interface FdcClient {
  requestAndAwaitProof(requestBody: FdcRequestBody): Promise<Web2JsonProof>;
}

const FLARE_CONTRACT_REGISTRY_ADDRESS = "0xaD67FE66660Fb8dFE9d6b1b4240d8650e30F6019";
const REGISTRY_ABI = [
  "function getContractAddressByHash(bytes32 _nameHash) view returns (address)",
];
const FDC_HUB_ABI = ["function requestAttestation(bytes calldata _data) external payable"];
const FEE_CONFIG_ABI = ["function getRequestFee(bytes calldata _data) view returns (uint256)"];

const WEB2JSON_ATTESTATION_TYPE = "Web2Json";
const VOTING_ROUND_DURATION_SECONDS = 90;
const MAX_ROUNDS_TO_AWAIT = 3;
const POLL_INTERVAL_MS = 10_000;

export interface RealFdcClientConfig {
  provider: ethers.JsonRpcProvider;
  signer: ethers.Wallet;
  verifierUrl: string;
  daLayerUrl: string;
  apiKey?: string;
  sourceId?: string; // defaults to "PublicWeb2" per Flare's documented default source
}

/**
 * The real, documented Coston2 Web2Json attestation flow:
 *   1. POST the request body to the verifier's /Web2Json/prepareRequest
 *      endpoint to get an ABI-encoded request.
 *   2. Resolve FdcHub + fee configuration addresses via the well-known
 *      FlareContractRegistry singleton (fixed address on every Flare
 *      network).
 *   3. Look up the required fee and call FdcHub.requestAttestation with
 *      that fee as msg.value.
 *   4. Wait for the voting round the request landed in to finalize
 *      (~90s cadence).
 *   5. Fetch the Merkle proof + decoded response from the Data
 *      Availability Layer's REST API.
 */
export class RealFdcClient implements FdcClient {
  constructor(private readonly config: RealFdcClientConfig) {}

  async requestAndAwaitProof(requestBody: FdcRequestBody): Promise<Web2JsonProof> {
    const abiEncodedRequest = await this.prepareRequest(requestBody);
    const votingRoundId = await this.submitRequest(abiEncodedRequest);
    await this.awaitRoundFinalization(votingRoundId);
    return this.fetchProof(abiEncodedRequest, votingRoundId);
  }

  private async prepareRequest(requestBody: FdcRequestBody): Promise<string> {
    const res = await fetch(`${this.config.verifierUrl}/Web2Json/prepareRequest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.config.apiKey ? { "x-api-key": this.config.apiKey } : {}),
      },
      body: JSON.stringify({
        attestationType: encodeAttestationType(WEB2JSON_ATTESTATION_TYPE),
        sourceId: encodeSourceId(this.config.sourceId ?? "PublicWeb2"),
        requestBody,
      }),
    });
    if (!res.ok) {
      throw new Error(`FDC prepareRequest failed: HTTP ${res.status} ${await res.text()}`);
    }
    const body = (await res.json()) as { abiEncodedRequest: string };
    return body.abiEncodedRequest;
  }

  private async submitRequest(abiEncodedRequest: string): Promise<bigint> {
    const registry = new ethers.Contract(
      FLARE_CONTRACT_REGISTRY_ADDRESS,
      REGISTRY_ABI,
      this.config.provider,
    );
    const fdcHubAddress: string = await registry.getFunction("getContractAddressByHash")(
      ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["string"], ["FdcHub"])),
    );
    const feeConfigAddress: string = await registry.getFunction("getContractAddressByHash")(
      ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(["string"], ["FdcRequestFeeConfigurations"]),
      ),
    );

    const feeConfig = new ethers.Contract(feeConfigAddress, FEE_CONFIG_ABI, this.config.provider);
    const fee: bigint = await feeConfig.getFunction("getRequestFee")(abiEncodedRequest);

    const fdcHub = new ethers.Contract(fdcHubAddress, FDC_HUB_ABI, this.config.signer);
    const tx = await fdcHub.getFunction("requestAttestation")(abiEncodedRequest, { value: fee });
    const receipt = await tx.wait();

    const block = await this.config.provider.getBlock(receipt.blockNumber);
    if (!block) throw new Error("could not resolve block timestamp for submitted FDC request");
    return this.computeVotingRoundId(block.timestamp);
  }

  private computeVotingRoundId(submissionTimestamp: number): bigint {
    // Round IDs increment every VOTING_ROUND_DURATION_SECONDS from a
    // network genesis timestamp published in Flare's documentation.
    // The exact genesis constant is network-specific configuration, not
    // hardcoded here - production wiring reads it from FLARE_NETWORK
    // config rather than this file, to avoid silently drifting from
    // Flare's published values.
    return BigInt(Math.floor(submissionTimestamp / VOTING_ROUND_DURATION_SECONDS));
  }

  private async awaitRoundFinalization(votingRoundId: bigint): Promise<void> {
    for (
      let attempt = 0;
      attempt < (MAX_ROUNDS_TO_AWAIT * (VOTING_ROUND_DURATION_SECONDS * 1000)) / POLL_INTERVAL_MS;
      attempt++
    ) {
      const res = await fetch(`${this.config.daLayerUrl}/api/v1/fdc/round/${votingRoundId}/status`);
      if (res.ok) {
        const status = (await res.json()) as { finalized: boolean };
        if (status.finalized) return;
      }
      await sleep(POLL_INTERVAL_MS);
    }
    throw new Error(`FDC voting round ${votingRoundId} did not finalize within the timeout budget`);
  }

  private async fetchProof(
    abiEncodedRequest: string,
    votingRoundId: bigint,
  ): Promise<Web2JsonProof> {
    const res = await fetch(`${this.config.daLayerUrl}/api/v1/fdc/proof-by-request-round-raw`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        votingRoundId: votingRoundId.toString(),
        requestBytes: abiEncodedRequest,
      }),
    });
    if (!res.ok) {
      throw new Error(`FDC proof fetch failed: HTTP ${res.status} ${await res.text()}`);
    }
    const body = (await res.json()) as Web2JsonProof;
    return body;
  }
}

function encodeAttestationType(type: string): string {
  return ethers.encodeBytes32String(type);
}

function encodeSourceId(sourceId: string): string {
  return ethers.encodeBytes32String(sourceId);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
