import { ethers } from "ethers";
import type { PolicyRepository } from "@vessent/db";
import type { Logger } from "@vessent/shared";
import type { FlareClient } from "../blockchain/flare-client.js";

export interface SyncPoliciesToChainDeps {
  policies: PolicyRepository;
  flareClient: FlareClient;
  logger: Logger;
}

/**
 * Closes the gap Phase 4 left open: POST /v1/policies persists a policy
 * to the DB but does not call PolicyEngine.createPolicy on-chain (the
 * API deliberately holds no chain-write access - see the worker's
 * architecture note). This job finds every DB policy not yet confirmed
 * on-chain and creates it there, using exactly the onchain_policy_id
 * generated at DB-creation time so the two records share one identity
 * from the start rather than being reconciled after the fact.
 */
export async function runSyncPoliciesToChainJob(
  deps: SyncPoliciesToChainDeps,
): Promise<{ synced: number; failed: number }> {
  const { policies, flareClient, logger } = deps;
  const unsynced = await policies.findUnsynced();

  let synced = 0;
  let failed = 0;

  for (const policy of unsynced) {
    try {
      const policyIdBytes32 = "0x" + policy.onchainPolicyId;
      // The worker's own signer is the only address that ever calls
      // evaluateAndAuthorize for this policy in the current
      // single-evaluator architecture, so it's the only client that
      // needs to be authorized here. If/when this becomes multi-tenant
      // (distinct signer per API client), this is the list to extend.
      const evaluatorAddress = await flareClient.getSignerAddress();
      const txHash = await flareClient.createPolicy({
        policyId: policyIdBytes32,
        maxTradeSizeUsd18: parseUsdToFixed18(policy.maxTradeSizeUsd),
        initialBudgetUsd18: parseUsdToFixed18(policy.remainingBudgetUsd),
        priceStalenessSeconds: policy.priceStalenessSeconds,
        requiresExternalCondition: policy.requiresExternalCondition,
        externalConditionCommitment: computeExternalConditionCommitment(policy),
        versionHash: "0x" + policy.currentVersionHash,
        feedIds: policy.allowedFeeds.map((f) => (f.startsWith("0x") ? f : `0x${f}`)),
        targets: policy.allowedTargets,
        clients: [evaluatorAddress],
      });

      await policies.markOnchainSynced(policy.id, txHash);
      synced++;
      logger.info({ policyId: policy.id, txHash }, "policy synced on-chain");
    } catch (err) {
      failed++;
      const message = err instanceof Error ? err.message : String(err);
      // A malformed policy (e.g. a feed list that fails ABI encoding)
      // would fail identically on every retry - recorded as a
      // permanent failure rather than looping forever. A transient RPC
      // error looks the same to this catch block today; distinguishing
      // "retry-safe" from "permanent" failures by error type is a
      // reasonable next hardening step, noted rather than silently
      // assumed away.
      await policies.markOnchainSyncFailed(policy.id, message);
      logger.error({ err, policyId: policy.id }, "failed to sync policy on-chain");
    }
  }

  return { synced, failed };
}

function parseUsdToFixed18(decimalString: string): bigint {
  return ethers.parseUnits(decimalString, 18);
}

/**
 * Mirrors PolicyEngine's `_verifyExternalCondition` commitment formula
 * exactly (see PolicyEngine.sol) - must stay in lockstep with the
 * contract or FDC-gated policies will never be able to pass their
 * condition check post-sync.
 */
function computeExternalConditionCommitment(policy: {
  requiresExternalCondition: boolean;
  externalConditionUrl: string | null;
  externalConditionJq: string | null;
}): string {
  if (!policy.requiresExternalCondition) return ethers.ZeroHash;
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["string", "string", "string"],
      [policy.externalConditionUrl ?? "", policy.externalConditionJq ?? "", "bool"],
    ),
  );
}
