import { ethers } from "ethers";
import type {
  IntentRepository,
  IntentCheckRepository,
  ProofRepository,
  ExecutionRepository,
  AuditEventRepository,
  NotificationRepository,
  PolicyRepository,
  IntentRow,
  PolicyRow,
} from "@vessent/db";
import {
  IntentStatus,
  DenialReason,
  type Logger,
  type AuthorizationProof,
  type DenialReason as DenialReasonType,
} from "@vessent/shared";
import { assertValidTransition } from "../state-machine.js";
import type { FlareClient } from "./flare-client.js";
import type { FdcClient, FdcRequestBody } from "./fdc-client.js";

const KNOWN_DENIAL_REASONS = new Set<string>(Object.values(DenialReason));

/**
 * PolicyEngine emits its denial reason as a raw bytes32-decoded string,
 * not a typed enum - this validates it against the known set rather
 * than blindly casting, so an unexpected/new contract reason code
 * degrades to `undefined` (logged) instead of silently mislabeling.
 */
function asDenialReason(code: string | null, logger: Logger): DenialReasonType | undefined {
  if (code === null) return undefined;
  if (KNOWN_DENIAL_REASONS.has(code)) return code as DenialReasonType;
  logger.warn({ code }, "on-chain denial reason code is not in the known DenialReason set");
  return undefined;
}

/**
 * A fixed, published code identity for whatever is producing proofs in
 * this deployment. In FCC_MODE=tee this would be the FCC extension's
 * reproducible-build code hash (see the blueprint's FCC maturity note);
 * in FCC_MODE=simulated it identifies this evaluator's own source
 * version instead. Either way it is what makes the proof's
 * `codeHash` field meaningful rather than decorative.
 */
export interface CodeIdentity {
  mode: "tee" | "simulated";
  codeHash: string; // bytes32 hex
}

export interface IntentEvaluatorDeps {
  intents: IntentRepository;
  intentChecks: IntentCheckRepository;
  proofs: ProofRepository;
  executions: ExecutionRepository;
  auditEvents: AuditEventRepository;
  notifications: NotificationRepository;
  policies: PolicyRepository;
  flareClient: FlareClient;
  fdcClient?: FdcClient; // only required when a policy requests an external condition
  codeIdentity: CodeIdentity;
  logger: Logger;
  /** Native-currency amount used for the demo's execution step. Kept explicit rather than hardcoded inline. */
  demoTransferAmountWei: bigint;
}

/**
 * Drives a single pending intent through the full authorization
 * pipeline: on-chain policy/FTSO/FDC evaluation, proof generation and
 * anchoring, and - for approved intents - execution and its
 * AuthorizationManager record. Every step updates the DB through the
 * state machine guard, so an intent's status always accurately reflects
 * how far through the pipeline it actually got, even if a later step
 * fails.
 */
export async function evaluateIntent(intent: IntentRow, deps: IntentEvaluatorDeps): Promise<void> {
  const {
    intents,
    intentChecks,
    proofs,
    executions,
    auditEvents,
    notifications,
    policies,
    flareClient,
    fdcClient,
    codeIdentity,
    logger,
  } = deps;

  const policy = await policies.findById(intent.policyId);
  if (!policy) {
    logger.error({ intentId: intent.id, policyId: intent.policyId }, "policy not found for intent");
    return;
  }

  const intentIdBytes32 = toBytes32(intent.id);
  const policyIdBytes32 = "0x" + policy.onchainPolicyId;
  const clientAddress = await flareClient.getSignerAddress(); // this evaluator signs on the client's behalf in FCC_MODE=simulated

  try {
    assertValidTransition(intent.status, IntentStatus.POLICY_CHECKED);
    await intents.updateStatus(intent.id, IntentStatus.POLICY_CHECKED);
    await auditEvents.append({
      intentId: intent.id,
      policyId: policy.id,
      eventType: "intent.policy_checked",
    });

    let fdcProof;
    if (policy.requiresExternalCondition) {
      if (!fdcClient) {
        throw new Error("policy requires an external condition but no FdcClient was configured");
      }
      assertValidTransition(IntentStatus.POLICY_CHECKED, IntentStatus.FDC_PENDING);
      await intents.updateStatus(intent.id, IntentStatus.FDC_PENDING);
      await auditEvents.append({
        intentId: intent.id,
        policyId: policy.id,
        eventType: "intent.fdc_pending",
      });

      const requestBody = buildFdcRequestBody(policy);
      fdcProof = await fdcClient.requestAndAwaitProof(requestBody);

      assertValidTransition(IntentStatus.FDC_PENDING, IntentStatus.FDC_RESOLVED);
      await intents.updateStatus(intent.id, IntentStatus.FDC_RESOLVED);
      await auditEvents.append({
        intentId: intent.id,
        policyId: policy.id,
        eventType: "intent.fdc_resolved",
      });
    }

    const outcome = await flareClient.evaluateAndAuthorize(
      {
        intentId: intentIdBytes32,
        policyId: policyIdBytes32,
        nonce: toBytes32(intent.nonce),
        feedId: intent.feedId,
        assetAmount: BigInt(intent.amount),
        assetDecimals: intent.assetDecimals,
        target: intent.targetAddress,
      },
      fdcProof,
    );

    await intentChecks.record(intent.id, {
      type: "FTSO",
      feedId: intent.feedId,
      value: outcome.usdValue18?.toString(),
      passed: outcome.approved,
    });

    const proof: AuthorizationProof = {
      intentId: intent.id,
      policyId: policy.id,
      policyVersionHash: "0x" + policy.currentVersionHash,
      checks: [
        {
          type: "FTSO",
          feedId: intent.feedId,
          value: outcome.usdValue18?.toString(),
          passed: outcome.approved,
          reason: asDenialReason(outcome.reasonCode, logger),
        },
      ],
      codeHash: codeIdentity.codeHash,
      attestationMode: codeIdentity.mode,
      decision: outcome.approved ? "APPROVED" : "DENIED",
      reason: asDenialReason(outcome.reasonCode, logger),
      createdAt: new Date().toISOString(),
    };

    const storedProof = await proofs.create(proof);
    const anchorTxHash = await flareClient.anchorProof(intentIdBytes32, storedProof.proofHash);
    await proofs.recordOnchainAnchor(intent.id, anchorTxHash);

    if (!outcome.approved) {
      const targetStatus = IntentStatus.FCC_DENIED;
      assertValidTransition(IntentStatus.POLICY_CHECKED, targetStatus);
      await intents.updateStatus(intent.id, targetStatus, outcome.reasonCode ?? undefined);
      await auditEvents.append({
        intentId: intent.id,
        policyId: policy.id,
        eventType: "intent.denied",
        payload: { reason: outcome.reasonCode, txHash: outcome.txHash },
      });
      await notifications.enqueue({
        clientId: intent.clientId,
        intentId: intent.id,
        notificationType: "intent.denied",
        payload: { intentId: intent.id, reason: outcome.reasonCode, txHash: outcome.txHash },
      });
      return;
    }

    const fromStatus = policy.requiresExternalCondition
      ? IntentStatus.FDC_RESOLVED
      : IntentStatus.POLICY_CHECKED;
    assertValidTransition(fromStatus, IntentStatus.FCC_APPROVED);
    await intents.updateStatus(intent.id, IntentStatus.FCC_APPROVED);
    await auditEvents.append({
      intentId: intent.id,
      policyId: policy.id,
      eventType: "intent.approved",
      payload: { txHash: outcome.txHash, usdValue18: outcome.usdValue18?.toString() },
    });
    await notifications.enqueue({
      clientId: intent.clientId,
      intentId: intent.id,
      notificationType: "intent.approved",
      payload: { intentId: intent.id, txHash: outcome.txHash },
    });

    await executions.createPending(intent.id);
    try {
      const executionTxHash = await flareClient.executeNativeTransfer(
        intent.targetAddress,
        deps.demoTransferAmountWei,
      );
      await executions.markBroadcast(intent.id, executionTxHash);

      const txCommitment = ethers.keccak256(ethers.toUtf8Bytes(executionTxHash));
      await flareClient.recordExecution(
        intentIdBytes32,
        policyIdBytes32,
        clientAddress,
        toBytes32(intent.nonce),
        txCommitment,
      );

      await executions.markConfirmed(intent.id, 1);
      assertValidTransition(IntentStatus.FCC_APPROVED, IntentStatus.EXECUTED);
      await intents.updateStatus(intent.id, IntentStatus.EXECUTED);
      await auditEvents.append({
        intentId: intent.id,
        policyId: policy.id,
        eventType: "intent.executed",
        payload: { txHash: executionTxHash },
      });
      await notifications.enqueue({
        clientId: intent.clientId,
        intentId: intent.id,
        notificationType: "execution.confirmed",
        payload: { intentId: intent.id, txHash: executionTxHash },
      });
    } catch (err) {
      // Fix #5: this is EXECUTION_FAILED, a distinct terminal state
      // from a policy denial - authorization succeeded, broadcast did
      // not. Never conflated with FCC_DENIED.
      const message = err instanceof Error ? err.message : String(err);
      await executions.markFailed(intent.id, message);
      assertValidTransition(IntentStatus.FCC_APPROVED, IntentStatus.EXECUTION_FAILED);
      await intents.updateStatus(
        intent.id,
        IntentStatus.EXECUTION_FAILED,
        "EXECUTION_BROADCAST_FAILED",
      );
      await auditEvents.append({
        intentId: intent.id,
        policyId: policy.id,
        eventType: "execution.failed",
        payload: { error: message },
      });
      await notifications.enqueue({
        clientId: intent.clientId,
        intentId: intent.id,
        notificationType: "execution.failed",
        payload: { intentId: intent.id, error: message },
      });
    }
  } catch (err) {
    logger.error({ err, intentId: intent.id }, "intent evaluation pipeline failed unexpectedly");
    throw err;
  }
}

function buildFdcRequestBody(policy: PolicyRow): FdcRequestBody {
  return {
    url: policy.externalConditionUrl ?? "",
    httpMethod: "GET",
    headers: "{}",
    queryParams: "{}",
    body: "{}",
    postProcessJq: policy.externalConditionJq ?? ".",
    abiSignature: "bool",
  };
}

/** Deterministically derives a bytes32 identifier from a UUID or nonce string. */
function toBytes32(value: string): string {
  return ethers.keccak256(ethers.toUtf8Bytes(value));
}
