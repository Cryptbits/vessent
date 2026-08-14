import { ethers } from "ethers";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function loadAbi(name: string): ethers.InterfaceAbi {
  const raw = readFileSync(path.join(__dirname, "abis", `${name}.json`), "utf8");
  return JSON.parse(raw) as ethers.InterfaceAbi;
}

const PolicyEngineAbi = loadAbi("PolicyEngine");
const IntentRegistryAbi = loadAbi("IntentRegistry");
const ProofRegistryAbi = loadAbi("ProofRegistry");
const AuthorizationManagerAbi = loadAbi("AuthorizationManager");
const MockFtsoV2Abi = loadAbi("MockFtsoV2");

export interface FlareClientConfig {
  rpcUrl: string;
  signerPrivateKey: string;
  policyEngineAddress: string;
  intentRegistryAddress: string;
  proofRegistryAddress: string;
  authorizationManagerAddress: string;
}

/** Empty IWeb2Json.Proof - passed when a policy does not require an external condition. */
export const EMPTY_FDC_PROOF = {
  merkleProof: [] as string[],
  data: {
    attestationType: ethers.ZeroHash,
    sourceId: ethers.ZeroHash,
    votingRound: 0n,
    lowestUsedTimestamp: 0n,
    requestBody: {
      url: "",
      httpMethod: "",
      headers: "",
      queryParams: "",
      body: "",
      postProcessJq: "",
      abiSignature: "",
    },
    responseBody: { abiEncodedData: "0x" },
  },
};

export type Web2JsonProof = typeof EMPTY_FDC_PROOF;

export interface EvaluateParams {
  intentId: string; // bytes32 hex
  policyId: string; // bytes32 hex
  nonce: string; // bytes32 hex
  feedId: string; // bytes21 hex
  assetAmount: bigint;
  assetDecimals: number;
  target: string; // address
}

export interface EvaluationOutcome {
  approved: boolean;
  reasonCode: string | null; // decoded bytes32 -> string, null when approved
  txHash: string;
  blockNumber: number;
  usdValue18?: bigint;
  remainingBudgetUsd18?: bigint;
}

/**
 * Thin, typed wrapper around the four deployed contracts. This is the
 * ONLY place in the codebase that talks to the chain directly - every
 * other service goes through this client, so there is exactly one spot
 * that needs to change if a contract's interface changes.
 */
export class FlareClient {
  readonly provider: ethers.JsonRpcProvider;
  readonly signer: ethers.Wallet;
  readonly policyEngine: ethers.Contract;
  readonly intentRegistry: ethers.Contract;
  readonly proofRegistry: ethers.Contract;
  readonly authorizationManager: ethers.Contract;

  constructor(config: FlareClientConfig) {
    // Ethers v6's JsonRpcProvider caches identical read calls (including
    // getTransactionCount, i.e. nonce lookups) for a default 250ms
    // window to coalesce rapid duplicate requests. This client sends
    // several transactions from the same signer in quick succession
    // (evaluate -> anchor -> execute -> record), so that cache causes a
    // real bug: the Nth transaction's nonce lookup returns a stale,
    // pre-(N-1)-confirmation value, and the node rejects it as
    // "nonce too low". cacheTimeout: -1 disables that cache entirely.
    this.provider = new ethers.JsonRpcProvider(config.rpcUrl, undefined, { cacheTimeout: -1 });
    this.signer = new ethers.Wallet(config.signerPrivateKey, this.provider);

    this.policyEngine = new ethers.Contract(
      config.policyEngineAddress,
      PolicyEngineAbi,
      this.signer,
    );
    this.intentRegistry = new ethers.Contract(
      config.intentRegistryAddress,
      IntentRegistryAbi,
      this.signer,
    );
    this.proofRegistry = new ethers.Contract(
      config.proofRegistryAddress,
      ProofRegistryAbi,
      this.signer,
    );
    this.authorizationManager = new ethers.Contract(
      config.authorizationManagerAddress,
      AuthorizationManagerAbi,
      this.signer,
    );
  }

  /**
   * Local-hardhat-only helper: keeps the dev-mode mock FTSO feed(s)
   * fresh so intents don't get denied with STALE_PRICE_FEED purely
   * because wall-clock time passed between polling ticks. Never called
   * against a real network - callers must gate on isLocalChain first.
   * Pushes $1.00 for any feed id that has never been set, otherwise
   * re-pushes whatever value is already there with a current timestamp,
   * so it never silently overwrites a value a test deliberately set.
   */
  async refreshLocalMockFeeds(feedIds: string[]): Promise<void> {
    const oracleAddress = (await this.policyEngine.getFunction("priceOracleOverride")()) as string;
    if (!oracleAddress || oracleAddress === ethers.ZeroAddress) return;

    const mockFtso = new ethers.Contract(oracleAddress, MockFtsoV2Abi, this.signer);
    const block = await this.provider.getBlock("latest");
    const now = BigInt(block?.timestamp ?? Math.floor(Date.now() / 1000));

    for (const feedId of feedIds) {
      const [existingValue, existingDecimals] = (await mockFtso.getFunction("getFeedById").staticCall(feedId)) as [
        bigint,
        number,
        bigint,
      ];
      const value = existingValue > 0n ? existingValue : 100_000_000n; // default $1.00 at 8 decimals
      const decimals = existingValue > 0n ? existingDecimals : -8;
      const tx = await mockFtso.getFunction("setFeed")(feedId, value, decimals, now);
      await tx.wait();
    }
  }

  /** True only when this client is pointed at a local Hardhat chain, never a real Flare network. */
  isLocalChain(): boolean {
    const url = this.provider._getConnection().url;
    return url.includes("127.0.0.1") || url.includes("localhost");
  }

  /**
   * Registers the intent's existence on-chain (IntentRegistry), separate
   * from and prior to the PolicyEngine authorization decision - see the
   * contract's NatSpec for why this is a distinct on-chain fact.
   */
  async registerIntent(
    intentId: string,
    policyId: string,
    nonce: string,
    intentHash: string,
  ): Promise<string> {
    const tx = await this.intentRegistry.getFunction("registerIntent")(
      intentId,
      policyId,
      nonce,
      intentHash,
    );
    const receipt = await tx.wait();
    return receipt.hash as string;
  }

  /**
   * Calls PolicyEngine.evaluateAndAuthorize. This single call performs
   * the FTSO price check, the optional FDC condition check, and the
   * atomic budget decrement - see PolicyEngine.sol. Returns the decoded
   * outcome regardless of whether the intent was approved or denied;
   * only a genuine attack (replay) causes this call to throw.
   */
  async evaluateAndAuthorize(
    params: EvaluateParams,
    fdcProof: Web2JsonProof = EMPTY_FDC_PROOF,
  ): Promise<EvaluationOutcome> {
    const tx = await this.policyEngine.getFunction("evaluateAndAuthorize")(
      {
        intentId: params.intentId,
        policyId: params.policyId,
        nonce: params.nonce,
        feedId: params.feedId,
        assetAmount: params.assetAmount,
        assetDecimals: params.assetDecimals,
        target: params.target,
      },
      fdcProof,
    );
    const receipt = await tx.wait();

    const parsedLogs: ethers.LogDescription[] = receipt.logs
      .map((log: ethers.Log): ethers.LogDescription | null => {
        try {
          return this.policyEngine.interface.parseLog(log);
        } catch {
          return null;
        }
      })
      .filter((l: ethers.LogDescription | null): l is ethers.LogDescription => l !== null);

    const approvedEvent = parsedLogs.find((l) => l.name === "IntentApproved");
    const deniedEvent = parsedLogs.find((l) => l.name === "IntentDenied");

    if (approvedEvent) {
      return {
        approved: true,
        reasonCode: null,
        txHash: receipt.hash,
        blockNumber: receipt.blockNumber,
        usdValue18: approvedEvent.args.usdValue18 as bigint,
        remainingBudgetUsd18: approvedEvent.args.remainingBudgetUsd18 as bigint,
      };
    }
    if (deniedEvent) {
      return {
        approved: false,
        reasonCode: decodeReasonCode(deniedEvent.args.reasonCode as string),
        txHash: receipt.hash,
        blockNumber: receipt.blockNumber,
      };
    }

    throw new Error(
      `evaluateAndAuthorize transaction ${receipt.hash} emitted neither IntentApproved nor IntentDenied`,
    );
  }

  /** Anchors a proof hash on-chain (Fix #9). */
  async anchorProof(intentId: string, proofHash: string): Promise<string> {
    const tx = await this.proofRegistry.getFunction("anchorProof")(intentId, proofHash);
    const receipt = await tx.wait();
    return receipt.hash as string;
  }

  /**
   * Records that this intent's approved action was executed, via the
   * AuthorizationManager gatekeeper. Only the signer configured as
   * `authorizedSigner` on that contract can call this successfully -
   * this client's signer must be that address (or the deployment/admin
   * step must have rotated it to match).
   */
  async recordExecution(
    intentId: string,
    policyId: string,
    client: string,
    nonce: string,
    txCommitment: string,
  ): Promise<string> {
    const tx = await this.authorizationManager.getFunction("recordExecution")(
      intentId,
      policyId,
      client,
      nonce,
      txCommitment,
    );
    const receipt = await tx.wait();
    return receipt.hash as string;
  }

  /**
   * Executes the intent's actual requested action - for this MVP scope,
   * a native-currency transfer (the simplest action PolicyEngine's
   * `asset`/`amount`/`target` model maps onto without requiring a
   * pre-deployed ERC20 on the target network). This is the step a real
   * FCC TEE extension would perform once FCC_MODE=tee is available;
   * today, in FCC_MODE=simulated, this software signer performs it
   * directly and transparently, which is exactly what that mode name
   * means and what the demo discloses.
   */
  async executeNativeTransfer(target: string, amountWei: bigint): Promise<string> {
    const tx = await this.signer.sendTransaction({ to: target, value: amountWei });
    const receipt = await tx.wait();
    if (!receipt) throw new Error("execution transaction did not produce a receipt");
    return receipt.hash;
  }

  async getSignerAddress(): Promise<string> {
    return this.signer.getAddress();
  }

  /**
   * Creates a policy on-chain, mirroring what a DB-side PolicyRepository.create()
   * call already persisted. This is what the worker's policy-sync job
   * calls to close the gap between "policy exists in the DB" and
   * "policy exists on-chain" - every chain write lives in the worker,
   * never the API request path, consistent with the rest of this
   * codebase's async architecture.
   */
  async createPolicy(params: {
    policyId: string; // bytes32 hex
    maxTradeSizeUsd18: bigint;
    initialBudgetUsd18: bigint;
    priceStalenessSeconds: number;
    requiresExternalCondition: boolean;
    externalConditionCommitment: string; // bytes32 hex
    versionHash: string; // bytes32 hex
    feedIds: string[]; // bytes21 hex[]
    targets: string[]; // address[]
    clients: string[]; // address[] - who may call evaluateAndAuthorize against this policy
  }): Promise<string> {
    const tx = await this.policyEngine.getFunction("createPolicy")(
      params.policyId,
      params.maxTradeSizeUsd18,
      params.initialBudgetUsd18,
      params.priceStalenessSeconds,
      params.requiresExternalCondition,
      params.externalConditionCommitment,
      params.versionHash,
      params.feedIds,
      params.targets,
      params.clients,
    );
    const receipt = await tx.wait();
    return receipt.hash as string;
  }
}

function decodeReasonCode(raw: string): string {
  try {
    return ethers.decodeBytes32String(raw);
  } catch {
    return raw;
  }
}
