import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { ethers } from "ethers";
import {
  createPool,
  runMigrations,
  PolicyRepository,
  IntentRepository,
  ApiKeyRepository,
  IntentCheckRepository,
  ProofRepository,
  ExecutionRepository,
  AuditEventRepository,
  NotificationRepository,
  type DbPool,
} from "@vessent/db";
import { createLogger, generateId, IntentStatus } from "@vessent/shared";
import { FlareClient } from "../blockchain/flare-client.js";
import { evaluateIntent } from "../blockchain/intent-evaluator.js";
import { runSyncPoliciesToChainJob } from "./sync-policies-to-chain.job.js";

const DEPLOY_FILE = "/tmp/vessent-local-deploy.json";
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/vessent";
const RPC_URL = "http://127.0.0.1:8545";

const hasLocalChain = existsSync(DEPLOY_FILE);
const describeIfChain = hasLocalChain ? describe : describe.skip;

describeIfChain("runSyncPoliciesToChainJob (live local chain)", () => {
  let pool: DbPool;
  let policies: PolicyRepository;
  let intents: IntentRepository;
  let apiKeys: ApiKeyRepository;
  let intentChecks: IntentCheckRepository;
  let proofs: ProofRepository;
  let executions: ExecutionRepository;
  let auditEvents: AuditEventRepository;
  let notifications: NotificationRepository;
  let flareClient: FlareClient;
  const logger = createLogger({ level: "silent", service: "sync-job-test" });
  const FEED_ID = "0x015553442f55534400000000000000000000000000";

  beforeAll(async () => {
    const deploy = JSON.parse(readFileSync(DEPLOY_FILE, "utf8"));
    await runMigrations(DATABASE_URL);
    pool = createPool(DATABASE_URL);
    policies = new PolicyRepository(pool);
    intents = new IntentRepository(pool);
    apiKeys = new ApiKeyRepository(pool);
    intentChecks = new IntentCheckRepository(pool);
    proofs = new ProofRepository(pool);
    executions = new ExecutionRepository(pool);
    auditEvents = new AuditEventRepository(pool);
    notifications = new NotificationRepository(pool);

    flareClient = new FlareClient({
      rpcUrl: RPC_URL,
      signerPrivateKey: deploy.signerServicePrivateKey,
      policyEngineAddress: deploy.policyEngine,
      intentRegistryAddress: deploy.intentRegistry,
      proofRegistryAddress: deploy.proofRegistry,
      authorizationManagerAddress: deploy.authorizationManager,
    });

    const provider = new ethers.JsonRpcProvider(RPC_URL);
    const abiPath = new URL("../blockchain/abis/MockFtsoV2.json", import.meta.url);
    const ftsoAbi = JSON.parse(readFileSync(abiPath, "utf8"));
    const adminWallet = new ethers.Wallet(
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
      provider,
    );
    const ftso = new ethers.Contract(deploy.ftso, ftsoAbi, adminWallet);
    const block = await provider.getBlock("latest");
    await (await ftso.getFunction("setFeed")(FEED_ID, 100_000_000, -8, block!.timestamp)).wait();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("syncs a DB-only policy on-chain, then lets a real intent evaluate against it", async () => {
    const target = ethers.Wallet.createRandom().address;

    // This policy is created ONLY in the DB - exactly what
    // POST /v1/policies does today. Before the sync job runs, no
    // matching PolicyEngine policy exists on-chain at all.
    const dbPolicy = await policies.create({
      onchainPolicyId: randomBytes(32),
      ownerAddress: "0xSyncTestOwner",
      name: "Sync job test policy",
      maxTradeSizeUsd: "500",
      initialBudgetUsd: "5000",
      priceStalenessSeconds: 3600,
      allowedFeeds: [FEED_ID],
      allowedTargets: [target],
    });
    expect(dbPolicy.onchainSyncedAt).toBeNull();

    // A persistent dev DB accumulates unsynced rows across many prior
    // test runs; the real worker converges on all of them over
    // repeated ticks, so this loop mirrors that instead of assuming a
    // single call reaches this specific (newest, FIFO-last) policy.
    let reloaded = await policies.findById(dbPolicy.id);
    for (let attempt = 0; attempt < 20 && !reloaded?.onchainSyncedAt; attempt++) {
      await runSyncPoliciesToChainJob({ policies, flareClient, logger });
      reloaded = await policies.findById(dbPolicy.id);
    }

    expect(reloaded?.onchainSyncedAt).not.toBeNull();
    expect(reloaded?.onchainSyncTxHash).toBeTruthy();

    // Running the sync job again must not re-sync (or double-spend gas
    // creating) THIS policy a second time - it's no longer in the
    // unsynced queue at all.
    const stillUnsyncedIds = (await policies.findUnsynced(1000)).map((p) => p.id);
    expect(stillUnsyncedIds).not.toContain(dbPolicy.id);

    // Now prove it's genuinely usable: submit and evaluate a real
    // intent against the policy the sync job (not a test script)
    // created on-chain.
    const apiKey = await apiKeys.create({
      clientId: `sync-test-client-${randomBytes(4).toString("hex")}`,
      keyHash: randomBytes(32).toString("hex"),
      policyIds: [dbPolicy.id],
    });
    const intent = await intents.create({
      id: generateId(),
      policyId: dbPolicy.id,
      policyVersionHash: Buffer.from(dbPolicy.currentVersionHash, "hex"),
      clientId: apiKey.clientId,
      apiKeyId: apiKey.id,
      actionType: "transfer",
      asset: target,
      amount: ethers.parseUnits("10", 18).toString(),
      assetDecimals: 18,
      targetAddress: target,
      feedId: FEED_ID,
      nonce: `sync-test-nonce-${randomBytes(4).toString("hex")}`,
      clientTimestamp: new Date(),
    });

    await evaluateIntent(intent, {
      intents,
      intentChecks,
      proofs,
      executions,
      auditEvents,
      notifications,
      policies,
      flareClient,
      codeIdentity: { mode: "simulated", codeHash: "0x" + "33".repeat(32) },
      logger,
      demoTransferAmountWei: 1n,
    });

    const finalIntent = await intents.findById(intent.id);
    expect(finalIntent?.status).toBe(IntentStatus.EXECUTED);
  }, 30_000);
});
