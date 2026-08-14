import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPool,
  runMigrations,
  PolicyRepository,
  IntentRepository,
  ApiKeyRepository,
  AuditEventRepository,
  NotificationRepository,
  type DbPool,
} from "@vessent/db";
import { createLogger, generateId, IntentStatus } from "@vessent/shared";
import { randomBytes } from "node:crypto";
import { runExpireStaleIntentsJob } from "./expire-stale-intents.job.js";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/vessent";
const logger = createLogger({ level: "silent", service: "worker-test" });

let pool: DbPool;
let policies: PolicyRepository;
let intents: IntentRepository;
let apiKeys: ApiKeyRepository;
let auditEvents: AuditEventRepository;
let notifications: NotificationRepository;

beforeAll(async () => {
  await runMigrations(DATABASE_URL);
  pool = createPool(DATABASE_URL);
  policies = new PolicyRepository(pool);
  intents = new IntentRepository(pool);
  apiKeys = new ApiKeyRepository(pool);
  auditEvents = new AuditEventRepository(pool);
  notifications = new NotificationRepository(pool);
});

afterAll(async () => {
  await pool.end();
});

describe("runExpireStaleIntentsJob", () => {
  it("expires an intent stuck in fdc_pending past the timeout and enqueues a notification", async () => {
    const policy = await policies.create({
      onchainPolicyId: randomBytes(32),
      ownerAddress: "0xOwnerExpiry",
      name: "Expiry test policy",
      maxTradeSizeUsd: "500",
      initialBudgetUsd: "5000",
      allowedFeeds: [],
      allowedTargets: [],
    });
    const apiKey = await apiKeys.create({
      clientId: "client-expiry-test",
      keyHash: randomBytes(32).toString("hex"),
      policyIds: [policy.id],
    });
    const intent = await intents.create({
      id: generateId(),
      policyId: policy.id,
      policyVersionHash: Buffer.from(policy.currentVersionHash, "hex"),
      clientId: "client-expiry-test",
      apiKeyId: apiKey.id,
      actionType: "transfer",
      asset: "0xAsset",
      amount: "1",
      assetDecimals: 18,
      targetAddress: "0xTarget",
      feedId: "0x015553442f55534400000000000000000000000000",
      nonce: "expiry-nonce-1",
      clientTimestamp: new Date(),
    });

    // Move it into fdc_pending, then force updated_at far enough into
    // the past that it looks like it has been waiting since before the
    // job's cutoff window. The set_updated_at trigger unconditionally
    // stamps now() on every UPDATE (by design, for real application
    // writes), so it has to be disabled for this one backdating write.
    await intents.updateStatus(intent.id, IntentStatus.FDC_PENDING);
    await pool.query(`ALTER TABLE intents DISABLE TRIGGER trg_intents_updated_at`);
    try {
      await pool.query(
        `UPDATE intents SET updated_at = now() - interval '10 minutes' WHERE id = $1`,
        [intent.id],
      );
    } finally {
      await pool.query(`ALTER TABLE intents ENABLE TRIGGER trg_intents_updated_at`);
    }

    const expiredCount = await runExpireStaleIntentsJob({
      intents,
      auditEvents,
      notifications,
      logger,
    });
    expect(expiredCount).toBeGreaterThanOrEqual(1);

    const reloaded = await intents.findById(intent.id);
    expect(reloaded?.status).toBe(IntentStatus.EXPIRED);
    expect(reloaded?.denialReason).toBe("FDC_ATTESTATION_TIMEOUT");

    const events = await auditEvents.listForIntent(intent.id);
    expect(events.some((e) => e.eventType === "intent.expired")).toBe(true);

    const undelivered = await notifications.listUndelivered();
    expect(undelivered.some((n) => n.intentId === intent.id)).toBe(true);
  });

  it("expires an intent stuck in policy_checked past the (shorter) transient-state timeout - regression test for the bug where a pipeline error left intents stuck forever with no sweep", async () => {
    const policy = await policies.create({
      onchainPolicyId: randomBytes(32),
      ownerAddress: "0xOwnerStuck",
      name: "Stuck-in-policy_checked test policy",
      maxTradeSizeUsd: "500",
      initialBudgetUsd: "5000",
      allowedFeeds: [],
      allowedTargets: [],
    });
    const apiKey = await apiKeys.create({
      clientId: "client-stuck-test",
      keyHash: randomBytes(32).toString("hex"),
      policyIds: [policy.id],
    });
    const intent = await intents.create({
      id: generateId(),
      policyId: policy.id,
      policyVersionHash: Buffer.from(policy.currentVersionHash, "hex"),
      clientId: "client-stuck-test",
      apiKeyId: apiKey.id,
      actionType: "transfer",
      asset: "0xAsset",
      amount: "1",
      assetDecimals: 18,
      targetAddress: "0xTarget",
      feedId: "0x015553442f55534400000000000000000000000000",
      nonce: "stuck-nonce-1",
      clientTimestamp: new Date(),
    });

    // Simulate exactly the bug scenario: evaluator threw right after the
    // policy_checked transition (e.g. requiresExternalCondition=true with
    // no FDC client configured) and never got any further.
    await intents.updateStatus(intent.id, IntentStatus.POLICY_CHECKED);
    await pool.query(`ALTER TABLE intents DISABLE TRIGGER trg_intents_updated_at`);
    try {
      await pool.query(
        `UPDATE intents SET updated_at = now() - interval '5 minutes' WHERE id = $1`,
        [intent.id],
      );
    } finally {
      await pool.query(`ALTER TABLE intents ENABLE TRIGGER trg_intents_updated_at`);
    }

    const expiredCount = await runExpireStaleIntentsJob({
      intents,
      auditEvents,
      notifications,
      logger,
    });
    expect(expiredCount).toBeGreaterThanOrEqual(1);

    const reloaded = await intents.findById(intent.id);
    expect(reloaded?.status).toBe(IntentStatus.EXPIRED);
    expect(reloaded?.denialReason).toBe("EVALUATION_PIPELINE_STALLED");

    const events = await auditEvents.listForIntent(intent.id);
    expect(events.some((e) => e.eventType === "intent.expired")).toBe(true);
  });

  it("does not touch an intent that has not yet timed out", async () => {
    const policy = await policies.create({
      onchainPolicyId: randomBytes(32),
      ownerAddress: "0xOwnerFresh",
      name: "Fresh intent policy",
      maxTradeSizeUsd: "500",
      initialBudgetUsd: "5000",
      allowedFeeds: [],
      allowedTargets: [],
    });
    const apiKey = await apiKeys.create({
      clientId: "client-fresh-test",
      keyHash: randomBytes(32).toString("hex"),
      policyIds: [policy.id],
    });
    const intent = await intents.create({
      id: generateId(),
      policyId: policy.id,
      policyVersionHash: Buffer.from(policy.currentVersionHash, "hex"),
      clientId: "client-fresh-test",
      apiKeyId: apiKey.id,
      actionType: "transfer",
      asset: "0xAsset",
      amount: "1",
      assetDecimals: 18,
      targetAddress: "0xTarget",
      feedId: "0x015553442f55534400000000000000000000000000",
      nonce: "fresh-nonce-1",
      clientTimestamp: new Date(),
    });
    await intents.updateStatus(intent.id, IntentStatus.FDC_PENDING); // updated_at = now(), well within budget

    await runExpireStaleIntentsJob({ intents, auditEvents, notifications, logger });

    const reloaded = await intents.findById(intent.id);
    expect(reloaded?.status).toBe(IntentStatus.FDC_PENDING);
  });
});
