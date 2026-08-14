import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { ethers } from "ethers";
import {
  createPool,
  runMigrations,
  PolicyRepository,
  IntentRepository,
  IntentCheckRepository,
  ProofRepository,
  ExecutionRepository,
  AuditEventRepository,
  NotificationRepository,
  ApiKeyRepository,
  type DbPool,
} from "@vessent/db";
import { createLogger, generateId, IntentStatus } from "@vessent/shared";
import { FlareClient } from "./flare-client.js";
import { MockFdcClient } from "./mock-fdc-client.js";
import { evaluateIntent } from "./intent-evaluator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function loadAbi(name: string): ethers.InterfaceAbi {
  return JSON.parse(readFileSync(path.join(__dirname, "abis", `${name}.json`), "utf8"));
}
const MockFtsoV2Abi = loadAbi("MockFtsoV2");
const MockFdcVerificationAbi = loadAbi("MockFdcVerification");

const DEPLOY_FILE = "/tmp/vessent-local-deploy.json";
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/vessent";
const RPC_URL = "http://127.0.0.1:8545";

const hasLocalChain = existsSync(DEPLOY_FILE);
const describeIfChain = hasLocalChain ? describe : describe.skip;

describeIfChain("Vessent full pipeline - live local chain end-to-end", () => {
  let pool: DbPool;
  let policies: PolicyRepository;
  let intents: IntentRepository;
  let intentChecks: IntentCheckRepository;
  let proofs: ProofRepository;
  let executions: ExecutionRepository;
  let auditEvents: AuditEventRepository;
  let notifications: NotificationRepository;
  let apiKeys: ApiKeyRepository;
  let flareClient: FlareClient;
  let ftsoContract: ethers.Contract;
  let fdcVerificationContract: ethers.Contract;
  let deploy: {
    ftso: string;
    fdc: string;
    policyEngine: string;
    intentRegistry: string;
    proofRegistry: string;
    authorizationManager: string;
    signerServicePrivateKey: string;
  };

  const FEED_ID = "0x015553442f55534400000000000000000000000000";
  const logger = createLogger({ level: "silent", service: "e2e-test" });

  beforeAll(async () => {
    deploy = JSON.parse(readFileSync(DEPLOY_FILE, "utf8"));

    await runMigrations(DATABASE_URL);
    pool = createPool(DATABASE_URL);
    policies = new PolicyRepository(pool);
    intents = new IntentRepository(pool);
    intentChecks = new IntentCheckRepository(pool);
    proofs = new ProofRepository(pool);
    executions = new ExecutionRepository(pool);
    auditEvents = new AuditEventRepository(pool);
    notifications = new NotificationRepository(pool);
    apiKeys = new ApiKeyRepository(pool);

    flareClient = new FlareClient({
      rpcUrl: RPC_URL,
      signerPrivateKey: deploy.signerServicePrivateKey,
      policyEngineAddress: deploy.policyEngine,
      intentRegistryAddress: deploy.intentRegistry,
      proofRegistryAddress: deploy.proofRegistry,
      authorizationManagerAddress: deploy.authorizationManager,
    });

    const provider = new ethers.JsonRpcProvider(RPC_URL);
    const adminWallet = new ethers.Wallet(
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", // Hardhat account #0
      provider,
    );
    ftsoContract = new ethers.Contract(deploy.ftso, MockFtsoV2Abi, adminWallet);
    fdcVerificationContract = new ethers.Contract(deploy.fdc, MockFdcVerificationAbi, adminWallet);

    const block = await provider.getBlock("latest");
    await (
      await ftsoContract.getFunction("setFeed")(FEED_ID, 100_000_000, -8, block!.timestamp)
    ).wait();
  });

  afterAll(async () => {
    await pool.end();
  });

  async function createPolicyPair(overrides: {
    maxTradeSizeUsd18: bigint;
    initialBudgetUsd18: bigint;
    requiresExternalCondition?: boolean;
    externalConditionUrl?: string;
    externalConditionJq?: string;
  }) {
    const onchainPolicyId = randomBytes(32);
    const onchainPolicyIdHex = "0x" + onchainPolicyId.toString("hex");
    const target = ethers.Wallet.createRandom().address;

    await (
      await flareClient.policyEngine.getFunction("createPolicy")(
        onchainPolicyIdHex,
        overrides.maxTradeSizeUsd18,
        overrides.initialBudgetUsd18,
        3600,
        overrides.requiresExternalCondition ?? false,
        ethers.ZeroHash,
        ethers.encodeBytes32String("v1"),
        [FEED_ID],
        [target],
        [await flareClient.getSignerAddress()],
      )
    ).wait();

    const dbPolicy = await policies.create({
      onchainPolicyId,
      ownerAddress: "0xE2EOwner",
      name: "E2E policy",
      maxTradeSizeUsd: ethers.formatUnits(overrides.maxTradeSizeUsd18, 18),
      initialBudgetUsd: ethers.formatUnits(overrides.initialBudgetUsd18, 18),
      requiresExternalCondition: overrides.requiresExternalCondition,
      externalConditionUrl: overrides.externalConditionUrl,
      externalConditionJq: overrides.externalConditionJq,
      allowedFeeds: [FEED_ID],
      allowedTargets: [target],
    });

    const apiKey = await apiKeys.create({
      clientId: `e2e-client-${randomBytes(4).toString("hex")}`,
      keyHash: randomBytes(32).toString("hex"),
      policyIds: [dbPolicy.id],
    });

    return { dbPolicy, apiKey, target };
  }

  it("approves a within-bounds intent end-to-end: policy check, proof anchoring, execution, and AuthorizationManager record", async () => {
    const { dbPolicy, apiKey, target } = await createPolicyPair({
      maxTradeSizeUsd18: ethers.parseUnits("500", 18),
      initialBudgetUsd18: ethers.parseUnits("5000", 18),
    });

    const intent = await intents.create({
      id: generateId(),
      policyId: dbPolicy.id,
      policyVersionHash: Buffer.from(dbPolicy.currentVersionHash, "hex"),
      clientId: apiKey.clientId,
      apiKeyId: apiKey.id,
      actionType: "transfer",
      asset: target,
      amount: ethers.parseUnits("100", 18).toString(),
      assetDecimals: 18,
      targetAddress: target,
      feedId: FEED_ID,
      nonce: `e2e-nonce-${randomBytes(4).toString("hex")}`,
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
      codeIdentity: { mode: "simulated", codeHash: "0x" + "11".repeat(32) },
      logger,
      demoTransferAmountWei: 1n,
    });

    const finalIntent = await intents.findById(intent.id);
    expect(finalIntent?.status).toBe(IntentStatus.EXECUTED);

    const storedProof = await proofs.findByIntentId(intent.id);
    expect(storedProof).not.toBeNull();
    expect(storedProof?.decision).toBe("APPROVED");
    expect(storedProof?.onchainTxHash).toBeTruthy();

    const execution = await executions.findByIntentId(intent.id);
    expect(execution?.status).toBe("confirmed");
    expect(execution?.txHash).toBeTruthy();

    const events = await auditEvents.listForIntent(intent.id);
    expect(events.map((e) => e.eventType)).toEqual([
      "intent.policy_checked",
      "intent.approved",
      "intent.executed",
    ]);

    // Independently verify on-chain: AuthorizationManager really did record this execution.
    const intentIdBytes32 = ethers.keccak256(ethers.toUtf8Bytes(intent.id));
    const executed: boolean =
      await flareClient.authorizationManager.getFunction("executed")(intentIdBytes32);
    expect(executed).toBe(true);
  }, 30_000);

  it("denies an oversized intent end-to-end and never reaches execution", async () => {
    const { dbPolicy, apiKey, target } = await createPolicyPair({
      maxTradeSizeUsd18: ethers.parseUnits("500", 18),
      initialBudgetUsd18: ethers.parseUnits("5000", 18),
    });

    const intent = await intents.create({
      id: generateId(),
      policyId: dbPolicy.id,
      policyVersionHash: Buffer.from(dbPolicy.currentVersionHash, "hex"),
      clientId: apiKey.clientId,
      apiKeyId: apiKey.id,
      actionType: "transfer",
      asset: target,
      amount: ethers.parseUnits("5000", 18).toString(), // way over the $500 cap
      assetDecimals: 18,
      targetAddress: target,
      feedId: FEED_ID,
      nonce: `e2e-nonce-${randomBytes(4).toString("hex")}`,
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
      codeIdentity: { mode: "simulated", codeHash: "0x" + "11".repeat(32) },
      logger,
      demoTransferAmountWei: 1n,
    });

    const finalIntent = await intents.findById(intent.id);
    expect(finalIntent?.status).toBe(IntentStatus.FCC_DENIED);
    expect(finalIntent?.denialReason).toBe("EXCEEDS_MAX_TRADE_SIZE");

    const execution = await executions.findByIntentId(intent.id);
    expect(execution).toBeNull(); // never even created - denial happened before execution

    const storedProof = await proofs.findByIntentId(intent.id);
    expect(storedProof?.decision).toBe("DENIED");
    expect(storedProof?.onchainTxHash).toBeTruthy(); // denials are anchored too
  }, 30_000);

  it("approves an intent gated by a real FDC verification call via MockFdcClient", async () => {
    const externalConditionUrl = "https://example.com/market-status";
    const externalConditionJq = ".open";
    const target = ethers.Wallet.createRandom().address;

    const commitment = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["string", "string", "string"],
        [externalConditionUrl, externalConditionJq, "bool"],
      ),
    );

    const onchainPolicyId = randomBytes(32);
    await (
      await flareClient.policyEngine.getFunction("createPolicy")(
        "0x" + onchainPolicyId.toString("hex"),
        ethers.parseUnits("500", 18),
        ethers.parseUnits("5000", 18),
        3600,
        true, // requires external condition
        commitment,
        ethers.encodeBytes32String("v1"),
        [FEED_ID],
        [target],
        [await flareClient.getSignerAddress()],
      )
    ).wait();

    const dbPolicy = await policies.create({
      onchainPolicyId,
      ownerAddress: "0xE2EOwnerFdc",
      name: "E2E FDC policy",
      maxTradeSizeUsd: "500",
      initialBudgetUsd: "5000",
      requiresExternalCondition: true,
      externalConditionUrl,
      externalConditionJq,
      allowedFeeds: [FEED_ID],
      allowedTargets: [target],
    });

    const apiKey = await apiKeys.create({
      clientId: `e2e-fdc-client-${randomBytes(4).toString("hex")}`,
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
      nonce: `e2e-fdc-nonce-${randomBytes(4).toString("hex")}`,
      clientTimestamp: new Date(),
    });

    const fdcClient = new MockFdcClient(fdcVerificationContract);

    await evaluateIntent(intent, {
      intents,
      intentChecks,
      proofs,
      executions,
      auditEvents,
      notifications,
      policies,
      flareClient,
      fdcClient,
      codeIdentity: { mode: "simulated", codeHash: "0x" + "22".repeat(32) },
      logger,
      demoTransferAmountWei: 1n,
    });

    const finalIntent = await intents.findById(intent.id);
    expect(finalIntent?.status).toBe(IntentStatus.EXECUTED);

    const events = await auditEvents.listForIntent(intent.id);
    expect(events.map((e) => e.eventType)).toEqual([
      "intent.policy_checked",
      "intent.fdc_pending",
      "intent.fdc_resolved",
      "intent.approved",
      "intent.executed",
    ]);
  }, 30_000);
});
