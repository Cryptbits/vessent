import type { IntentRepository } from "@vessent/db";
import type { Logger } from "@vessent/shared";
import { evaluateIntent, type IntentEvaluatorDeps } from "../blockchain/intent-evaluator.js";

export interface EvaluatePendingIntentsDeps extends IntentEvaluatorDeps {
  intents: IntentRepository;
  logger: Logger;
}

/**
 * Pulls a batch of pending intents and evaluates each one. A single
 * intent's pipeline failure (e.g. an RPC hiccup mid-evaluation) is
 * caught and logged rather than aborting the whole batch - the intent
 * simply stays in whatever state it reached and is picked up again on
 * the next tick, since evaluateIntent's state-machine guard makes every
 * step idempotent-safe to retry from wherever it actually got to.
 */
export async function runEvaluatePendingIntentsJob(
  deps: EvaluatePendingIntentsDeps,
): Promise<{ evaluated: number; failed: number }> {
  const { intents, logger } = deps;
  const pending = await intents.findPending();

  let evaluated = 0;
  let failed = 0;

  for (const intent of pending) {
    try {
      await evaluateIntent(intent, deps);
      evaluated++;
    } catch (err) {
      failed++;
      logger.error({ err, intentId: intent.id }, "intent evaluation failed for this tick");
    }
  }

  return { evaluated, failed };
}
