import type { IntentRepository, AuditEventRepository, NotificationRepository } from "@vessent/db";
import { IntentStatus, type Logger } from "@vessent/shared";
import { assertValidTransition } from "../state-machine.js";

/**
 * Blueprint Step 7: "if no proof is available after 3 rounds (~4.5 min),
 * intent transitions to expired". 3 FDC voting rounds at ~90s each.
 */
const FDC_ATTESTATION_TIMEOUT_MS = 3 * 90 * 1000;

/**
 * policy_checked and fdc_resolved are always meant to be momentary -
 * the same evaluator run transitions straight out of them. The only way
 * an intent is found sitting in one of these is that the run threw
 * before finishing (RPC hiccup, misconfiguration such as a policy
 * requiring an external condition with no FDC client configured, etc).
 * There is no legitimate reason to wait as long as the FDC attestation
 * window here, so this uses a much shorter timeout - long enough to
 * not race a normal in-flight evaluation, short enough that a client
 * isn't left polling a dead intent for minutes.
 */
const TRANSIENT_STATE_TIMEOUT_MS = 60 * 1000;

export interface ExpireStaleIntentsDeps {
  intents: IntentRepository;
  auditEvents: AuditEventRepository;
  notifications: NotificationRepository;
  logger: Logger;
}

/**
 * Finds every intent still in `fdc_pending` past the timeout budget and
 * expires it - explicitly, with an audit event and a notification,
 * never by just leaving it to rot silently in the DB. An expired
 * intent is exactly as important a signal to the caller as a denial
 * (blueprint Step 15): whatever the client was waiting on did not
 * happen, and the client's own retry/alerting logic needs to know that
 * promptly, not discover it by polling forever.
 */
export async function runExpireStaleIntentsJob(deps: ExpireStaleIntentsDeps): Promise<number> {
  const { intents, auditEvents, notifications, logger } = deps;
  const fdcCutoff = new Date(Date.now() - FDC_ATTESTATION_TIMEOUT_MS);
  const transientCutoff = new Date(Date.now() - TRANSIENT_STATE_TIMEOUT_MS);

  const stale = await intents.findStaleAwaitingAttestation(fdcCutoff);
  const stalledPipeline = await intents.findStaleInTransientStates(transientCutoff);
  const toExpire = [
    ...stale.map((i) => ({ intent: i, reason: "FDC_ATTESTATION_TIMEOUT" as const })),
    ...stalledPipeline.map((i) => ({ intent: i, reason: "EVALUATION_PIPELINE_STALLED" as const })),
  ];
  if (toExpire.length === 0) return 0;

  logger.info(
    { fdcTimeoutCount: stale.length, stalledPipelineCount: stalledPipeline.length },
    "expiring intents stuck mid-pipeline",
  );

  for (const { intent, reason } of toExpire) {
    try {
      assertValidTransition(intent.status, IntentStatus.EXPIRED);
      await intents.updateStatus(intent.id, IntentStatus.EXPIRED, reason);

      await auditEvents.append({
        intentId: intent.id,
        policyId: intent.policyId,
        eventType: "intent.expired",
        payload: { reason },
      });

      await notifications.enqueue({
        clientId: intent.clientId,
        intentId: intent.id,
        notificationType: "intent.denied",
        payload: { intentId: intent.id, reason },
      });
    } catch (err) {
      logger.error({ err, intentId: intent.id }, "failed to expire stale intent");
    }
  }

  return toExpire.length;
}
