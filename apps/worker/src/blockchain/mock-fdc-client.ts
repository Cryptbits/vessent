import { ethers } from "ethers";
import type { FdcClient, FdcRequestBody } from "./fdc-client.js";
import { EMPTY_FDC_PROOF, type Web2JsonProof } from "./flare-client.js";

/**
 * Test/local-dev stand-in for RealFdcClient. Rather than talking to a
 * real verifier + waiting ~90s for a voting round, it calls
 * `setValid` on our own MockFdcVerification contract (deployed
 * alongside PolicyEngine's test/local suite) so the contract-side
 * verification call PolicyEngine makes behaves exactly as it would
 * against a genuinely finalized attestation - only the ~90s wait and
 * the HTTP round-trips are skipped, not the on-chain verification
 * semantics themselves.
 */
export class MockFdcClient implements FdcClient {
  constructor(private readonly mockVerification: ethers.Contract) {}

  async requestAndAwaitProof(requestBody: FdcRequestBody): Promise<Web2JsonProof> {
    const tx = await this.mockVerification.getFunction("setValid")(requestBody, true);
    await tx.wait();

    return {
      ...EMPTY_FDC_PROOF,
      data: {
        ...EMPTY_FDC_PROOF.data,
        requestBody,
      },
    };
  }
}
