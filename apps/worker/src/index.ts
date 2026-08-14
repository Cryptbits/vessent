import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createLogger, loadEnv } from "@vessent/shared";
import {
  createPool,
  IntentRepository,
  IntentCheckRepository,
  ProofRepository,
  ExecutionRepository,
  AuditEventRepository,
  NotificationRepository,
  PolicyRepository,
} from "@vessent/db";
import { runExpireStaleIntentsJob } from "./jobs/expire-stale-intents.job.js";
import { runDispatchNotificationsJob } from "./jobs/dispatch-notifications.job.js";
import { runEvaluatePendingIntentsJob } from "./jobs/evaluate-pending-intents.job.js";
import { runSyncPoliciesToChainJob } from "./jobs/sync-policies-to-chain.job.js";
import { runRefreshLocalMockFeedsJob } from "./jobs/refresh-mock-feeds.job.js";
import { FlareClient } from "./blockchain/flare-client.js";
import { RealFdcClient } from "./blockchain/fdc-client.js";
import type { CodeIdentity } from "./blockchain/intent-evaluator.js";

const POLL_INTERVAL_MS = 15_000;
const DEMO_TRANSFER_AMOUNT_WEI = 1n; // smallest possible native transfer, keeps the demo self-contained

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Identifies this evaluator's own source as the "code" behind every
 * proof it produces, since FCC_MODE=simulated means there is no TEE
 * reproducible-build hash to report instead (see intent-evaluator.ts's
 * CodeIdentity doc comment). Hashing this file itself means the
 * identity actually changes if the evaluation logic changes, rather
 * than being a static placeholder string.
 */
function computeSimulatedCodeHash(): string {
  try {
    const selfSource = readFileSync(
      path.join(__dirname, "blockchain", "intent-evaluator.js"),
      "utf8",
    );
    return "0x" + createHash("sha256").update(selfSource).digest("hex");
  } catch {
    return "0x" + "00".repeat(32);
  }
}

/**
 * Worker process entrypoint. Runs three async jobs on a fixed poll
 * interval: stale-intent expiry, notification dispatch, and (new this
 * phase) blockchain evaluation of pending intents - the piece that
 * actually calls PolicyEngine.evaluateAndAuthorize on-chain and, for
 * approved intents, executes and records them via AuthorizationManager.
 */
async function main() {
  const env = loadEnv();
  const logger = createLogger({
    level: env.LOG_LEVEL,
    service: "worker",
    pretty: env.NODE_ENV === "development",
  });

  const pool = createPool(env.DATABASE_URL, logger);
  const intents = new IntentRepository(pool);
  const intentChecks = new IntentCheckRepository(pool);
  const proofs = new ProofRepository(pool);
  const executions = new ExecutionRepository(pool);
  const auditEvents = new AuditEventRepository(pool);
  const notifications = new NotificationRepository(pool);
  const policies = new PolicyRepository(pool);

  const canRunEvaluation = Boolean(
    env.SIGNER_PRIVATE_KEY &&
    env.POLICY_ENGINE_ADDRESS &&
    env.INTENT_REGISTRY_ADDRESS &&
    env.PROOF_REGISTRY_ADDRESS &&
    env.AUTHORIZATION_MANAGER_ADDRESS,
  );

  let flareClient: FlareClient | undefined;
  let fdcClient: RealFdcClient | undefined;
  let codeIdentity: CodeIdentity | undefined;

  if (canRunEvaluation) {
    flareClient = new FlareClient({
      rpcUrl: env.FLARE_RPC_URL,
      signerPrivateKey: env.SIGNER_PRIVATE_KEY!,
      policyEngineAddress: env.POLICY_ENGINE_ADDRESS!,
      intentRegistryAddress: env.INTENT_REGISTRY_ADDRESS!,
      proofRegistryAddress: env.PROOF_REGISTRY_ADDRESS!,
      authorizationManagerAddress: env.AUTHORIZATION_MANAGER_ADDRESS!,
    });
    fdcClient =
      env.FDC_VERIFIER_URL && env.FDC_DA_LAYER_URL
        ? new RealFdcClient({
            provider: flareClient.provider,
            signer: flareClient.signer,
            verifierUrl: env.FDC_VERIFIER_URL,
            daLayerUrl: env.FDC_DA_LAYER_URL,
            apiKey: env.FDC_API_KEY,
          })
        : undefined;
    codeIdentity = { mode: env.FCC_MODE, codeHash: computeSimulatedCodeHash() };
    logger.info(
      { signer: await flareClient.getSignerAddress(), fccMode: env.FCC_MODE },
      "blockchain evaluation enabled",
    );
  } else {
    logger.warn(
      "SIGNER_PRIVATE_KEY / contract addresses not fully configured - blockchain evaluation job is disabled; expiry and notification jobs still run",
    );
  }

  logger.info(
    { network: env.FLARE_NETWORK, pollIntervalMs: POLL_INTERVAL_MS },
    "vessent worker starting",
  );

  let running = false;
  const tick = async () => {
    if (running) {
      logger.warn("previous tick still running, skipping this interval");
      return;
    }
    running = true;
    try {
      const expiredCount = await runExpireStaleIntentsJob({
        intents,
        auditEvents,
        notifications,
        logger,
      });
      const { delivered, failed: notifyFailed } = await runDispatchNotificationsJob({
        notifications,
        logger,
      });

      let evaluated = 0;
      let evalFailed = 0;
      let policiesSynced = 0;
      let policySyncFailed = 0;
      if (flareClient && codeIdentity) {
        const syncResult = await runSyncPoliciesToChainJob({ policies, flareClient, logger });
        policiesSynced = syncResult.synced;
        policySyncFailed = syncResult.failed;

        await runRefreshLocalMockFeedsJob({ policies, flareClient, logger });

        const result = await runEvaluatePendingIntentsJob({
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
          demoTransferAmountWei: DEMO_TRANSFER_AMOUNT_WEI,
        });
        evaluated = result.evaluated;
        evalFailed = result.failed;
      }

      if (
        expiredCount > 0 ||
        delivered > 0 ||
        notifyFailed > 0 ||
        evaluated > 0 ||
        evalFailed > 0 ||
        policiesSynced > 0 ||
        policySyncFailed > 0
      ) {
        logger.info(
          {
            expiredCount,
            delivered,
            notifyFailed,
            evaluated,
            evalFailed,
            policiesSynced,
            policySyncFailed,
          },
          "worker tick complete",
        );
      }
    } catch (err) {
      logger.error({ err }, "worker tick failed");
    } finally {
      running = false;
    }
  };

  const interval = setInterval(() => void tick(), POLL_INTERVAL_MS);
  void tick(); // run once immediately on startup rather than waiting a full interval

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "worker shutting down");
    clearInterval(interval);
    await pool.end();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

void main();
