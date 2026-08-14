import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { generateId } from "@vessent/shared";
import { createPool, type DbPool } from "../client.js";
import { runMigrations } from "../migrate.js";
import { PolicyRepository } from "./policy.repository.js";
import { IntentRepository } from "./intent.repository.js";
import { ApiKeyRepository } from "./api-key.repository.js";
import { ProofRepository, hashProof } from "./proof.repository.js";
import { AuditEventRepository } from "./audit-event.repository.js";

/**
 * These tests hit a real Postgres instance (DATABASE_URL) rather than
 * mocking `pg` - the whole point of Fix #2 (replay) and Fix #6 (atomic
 * budget decrement) is that the guarantee comes from actual constraint
 * and row-lock behavior, which a mock cannot exercise honestly.
 */
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/vessent";

let pool: DbPool;
let policies: PolicyRepository;
let intents: IntentRepository;
let apiKeys: ApiKeyRepository;
let proofs: ProofRepository;
let auditEvents: AuditEventRepository;

beforeAll(async () => {
  await runMigrations(DATABASE_URL);
  pool = createPool(DATABASE_URL);
  policies = new PolicyRepository(pool);
  intents = new IntentRepository(pool);
  apiKeys = new ApiKeyRepository(pool);
  proofs = new ProofRepository(pool);
  auditEvents = new AuditEventRepository(pool);
});

afterAll(async () => {
  await pool.end();
});

describe("PolicyRepository + IntentRepository + ApiKeyRepository (integration)", () => {
  it("creates a policy with allowed feeds/targets and reloads it correctly", async () => {
    const policy = await policies.create({
      onchainPolicyId: randomBytes(32),
      ownerAddress: "0xOwner1",
      name: "Test trading policy",
      maxTradeSizeUsd: "500",
      initialBudgetUsd: "5000",
      allowedFeeds: ["0x01465553442f55534400000000000000000000000000".slice(0, 44)],
      allowedTargets: ["0xTargetAddress"],
    });

    expect(policy.name).toBe("Test trading policy");
    expect(policy.remainingBudgetUsd).toBe("5000.000000000000000000");
    expect(policy.allowedTargets).toContain("0xtargetaddress");

    const reloaded = await policies.findById(policy.id);
    expect(reloaded).not.toBeNull();
    expect(reloaded?.maxTradeSizeUsd).toBe("500.000000000000000000");
  });

  it("atomically decrements budget and rejects when insufficient (Fix #6)", async () => {
    const policy = await policies.create({
      onchainPolicyId: randomBytes(32),
      ownerAddress: "0xOwner2",
      name: "Budget test policy",
      maxTradeSizeUsd: "1000",
      initialBudgetUsd: "100",
      allowedFeeds: [],
      allowedTargets: [],
    });

    const first = await policies.atomicallyDecrementBudget(policy.id, "60");
    expect(first).not.toBeNull();
    expect(first?.remainingBudgetUsd).toBe("40.000000000000000000");

    // Second decrement exceeds the remaining 40 - must fail closed, not go negative.
    const second = await policies.atomicallyDecrementBudget(policy.id, "60");
    expect(second).toBeNull();

    const reloaded = await policies.findById(policy.id);
    expect(reloaded?.remainingBudgetUsd).toBe("40.000000000000000000");
  });

  it("runs concurrent decrements safely without over-spending (Fix #6, race condition)", async () => {
    const policy = await policies.create({
      onchainPolicyId: randomBytes(32),
      ownerAddress: "0xOwner3",
      name: "Concurrency test policy",
      maxTradeSizeUsd: "1000",
      initialBudgetUsd: "100",
      allowedFeeds: [],
      allowedTargets: [],
    });

    // Fire two concurrent decrements of 60 against a budget of 100.
    // Naive read-then-write logic would let both succeed (TOCTOU); the
    // atomic UPDATE...WHERE must ensure exactly one succeeds.
    const [a, b] = await Promise.all([
      policies.atomicallyDecrementBudget(policy.id, "60"),
      policies.atomicallyDecrementBudget(policy.id, "60"),
    ]);

    const succeeded = [a, b].filter((r) => r !== null);
    expect(succeeded).toHaveLength(1);

    const reloaded = await policies.findById(policy.id);
    expect(reloaded?.remainingBudgetUsd).toBe("40.000000000000000000");
  });

  it("creates an intent and rejects a replayed nonce (Fix #2)", async () => {
    const policy = await policies.create({
      onchainPolicyId: randomBytes(32),
      ownerAddress: "0xOwner4",
      name: "Replay test policy",
      maxTradeSizeUsd: "500",
      initialBudgetUsd: "5000",
      allowedFeeds: [],
      allowedTargets: [],
    });

    const apiKey = await apiKeys.create({
      clientId: "client-replay-test",
      keyHash: randomBytes(32).toString("hex"),
      policyIds: [policy.id],
    });

    const nonce = "nonce-001";
    const firstId = generateId();

    const firstIntent = await intents.create({
      id: firstId,
      policyId: policy.id,
      policyVersionHash: Buffer.from(policy.currentVersionHash, "hex"),
      clientId: "client-replay-test",
      apiKeyId: apiKey.id,
      actionType: "transfer",
      asset: "0xAsset",
      amount: "1000000000000000000",
      assetDecimals: 18,
      targetAddress: "0xTarget",
      feedId: "0x015553442f55534400000000000000000000000000",
      nonce,
      clientTimestamp: new Date(),
    });
    expect(firstIntent.status).toBe("pending");

    await expect(
      intents.create({
        id: generateId(),
        policyId: policy.id,
        policyVersionHash: Buffer.from(policy.currentVersionHash, "hex"),
        clientId: "client-replay-test",
        apiKeyId: apiKey.id,
        actionType: "transfer",
        asset: "0xAsset",
        amount: "1000000000000000000",
        assetDecimals: 18,
        targetAddress: "0xTarget",
        feedId: "0x015553442f55534400000000000000000000000000",
        nonce, // same nonce -> replay
        clientTimestamp: new Date(),
      }),
    ).rejects.toMatchObject({ code: "REPLAY_DETECTED" });
  });

  it("enforces api key policy scoping (privilege escalation guard)", async () => {
    const policyA = await policies.create({
      onchainPolicyId: randomBytes(32),
      ownerAddress: "0xOwner5",
      name: "Policy A",
      maxTradeSizeUsd: "500",
      initialBudgetUsd: "5000",
      allowedFeeds: [],
      allowedTargets: [],
    });
    const policyB = await policies.create({
      onchainPolicyId: randomBytes(32),
      ownerAddress: "0xOwner6",
      name: "Policy B",
      maxTradeSizeUsd: "500",
      initialBudgetUsd: "5000",
      allowedFeeds: [],
      allowedTargets: [],
    });

    const apiKey = await apiKeys.create({
      clientId: "client-scope-test",
      keyHash: randomBytes(32).toString("hex"),
      policyIds: [policyA.id],
    });

    expect(await apiKeys.isScopedToPolicy(apiKey.id, policyA.id)).toBe(true);
    expect(await apiKeys.isScopedToPolicy(apiKey.id, policyB.id)).toBe(false);
  });

  it("stores a proof and verifies it against a matching on-chain hash (Fix #9)", async () => {
    const policy = await policies.create({
      onchainPolicyId: randomBytes(32),
      ownerAddress: "0xOwner7",
      name: "Proof test policy",
      maxTradeSizeUsd: "500",
      initialBudgetUsd: "5000",
      allowedFeeds: [],
      allowedTargets: [],
    });
    const apiKey = await apiKeys.create({
      clientId: "client-proof-test",
      keyHash: randomBytes(32).toString("hex"),
      policyIds: [policy.id],
    });
    const intent = await intents.create({
      id: generateId(),
      policyId: policy.id,
      policyVersionHash: Buffer.from(policy.currentVersionHash, "hex"),
      clientId: "client-proof-test",
      apiKeyId: apiKey.id,
      actionType: "transfer",
      asset: "0xAsset",
      amount: "1",
      assetDecimals: 18,
      targetAddress: "0xTarget",
      feedId: "0x015553442f55534400000000000000000000000000",
      nonce: "proof-nonce-1",
      clientTimestamp: new Date(),
    });

    const proof = {
      intentId: intent.id,
      policyId: policy.id,
      policyVersionHash: "0x" + policy.currentVersionHash,
      checks: [{ type: "FTSO" as const, feedId: "0xabc", value: "1.23", passed: true }],
      codeHash: "0x" + "12".repeat(32),
      attestationMode: "simulated" as const,
      decision: "APPROVED" as const,
      createdAt: new Date().toISOString(),
    };

    const stored = await proofs.create(proof);
    const expectedHash = hashProof(proof);
    expect(stored.proofHash).toBe(expectedHash);

    // The correct on-chain hash verifies...
    expect(await proofs.verifyAgainstOnchainHash(intent.id, expectedHash)).toBe(true);
    // ...but a tampered hash (simulating a DB operator editing history) does not.
    expect(await proofs.verifyAgainstOnchainHash(intent.id, "0xtampered")).toBe(false);
  });

  it("append-only audit log records every transition for an intent", async () => {
    const policy = await policies.create({
      onchainPolicyId: randomBytes(32),
      ownerAddress: "0xOwner8",
      name: "Audit test policy",
      maxTradeSizeUsd: "500",
      initialBudgetUsd: "5000",
      allowedFeeds: [],
      allowedTargets: [],
    });
    const apiKey = await apiKeys.create({
      clientId: "client-audit-test",
      keyHash: randomBytes(32).toString("hex"),
      policyIds: [policy.id],
    });
    const intent = await intents.create({
      id: generateId(),
      policyId: policy.id,
      policyVersionHash: Buffer.from(policy.currentVersionHash, "hex"),
      clientId: "client-audit-test",
      apiKeyId: apiKey.id,
      actionType: "transfer",
      asset: "0xAsset",
      amount: "1",
      assetDecimals: 18,
      targetAddress: "0xTarget",
      feedId: "0x015553442f55534400000000000000000000000000",
      nonce: "audit-nonce-1",
      clientTimestamp: new Date(),
    });

    await auditEvents.append({ intentId: intent.id, eventType: "intent.created", payload: {} });
    await intents.updateStatus(intent.id, "policy_checked");
    await auditEvents.append({
      intentId: intent.id,
      eventType: "intent.policy_checked",
      payload: {},
    });
    await intents.updateStatus(intent.id, "fcc_denied", "EXCEEDS_MAX_TRADE_SIZE");
    await auditEvents.append({
      intentId: intent.id,
      eventType: "intent.denied",
      payload: { reason: "EXCEEDS_MAX_TRADE_SIZE" },
    });

    const events = await auditEvents.listForIntent(intent.id);
    expect(events.map((e) => e.eventType)).toEqual([
      "intent.created",
      "intent.policy_checked",
      "intent.denied",
    ]);

    const finalIntent = await intents.findById(intent.id);
    expect(finalIntent?.status).toBe("fcc_denied");
    expect(finalIntent?.denialReason).toBe("EXCEEDS_MAX_TRADE_SIZE");
  });
});
