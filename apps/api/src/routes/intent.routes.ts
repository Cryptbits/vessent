import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { generateId, ValidationError, NotFoundError, AuthorizationError } from "@vessent/shared";
import { assertApiKeyScopedToPolicy } from "../plugins/auth.js";

const createIntentSchema = z.object({
  policyId: z.string().uuid(),
  actionType: z.enum(["transfer", "swap", "contract_call"]),
  asset: z.string().min(1),
  amount: z.string().regex(/^\d+$/, "must be a raw integer amount (e.g. wei units), no decimals"),
  // Required, not inferred: the worker previously hardcoded 18, which
  // silently miscalculates USD value (and therefore every budget/max-
  // trade-size check) for any asset that isn't 18-decimal.
  assetDecimals: z.number().int().min(0).max(36),
  targetAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  feedId: z.string().regex(/^0x[0-9a-fA-F]{42}$/, "must be a hex-encoded bytes21 FTSO feed id"),
  maxSlippageBps: z.number().int().min(0).max(10_000).optional(),
  deadline: z.string().datetime().optional(),
  externalConditionRef: z.string().optional(),
  nonce: z.string().min(1).max(128),
  clientTimestamp: z.string().datetime(),
});

/** Clock-skew tolerance for client-supplied timestamps (blueprint Step 2). */
const MAX_CLOCK_SKEW_MS = 30_000;

/**
 * The Intent Service: validates, authenticates, enforces the replay and
 * privilege-escalation guards, and persists the intent - then returns
 * immediately with the intent_id (blueprint Step 4: this is
 * deliberately async; it does NOT wait for the full FTSO/FDC/on-chain
 * evaluation, which can take up to ~90s when an FDC attestation is
 * involved). The actual evaluation pipeline (calling PolicyEngine
 * on-chain, submitting FDC requests) is owned by the blockchain
 * integration phase's worker jobs, not this route - keeping the HTTP
 * request/response cycle fast regardless of how long evaluation takes.
 */
export function intentRoutes(app: FastifyInstance) {
  app.post("/v1/intents", { preHandler: app.requireApiKey }, async (request, reply) => {
    const parsed = createIntentSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ValidationError("Invalid intent payload", { issues: parsed.error.issues });
    }
    const input = parsed.data;
    const apiKeyContext = request.apiKeyContext;
    if (!apiKeyContext) throw new ValidationError("Missing authenticated API key context");

    const clientTimestampMs = Date.parse(input.clientTimestamp);
    const skewMs = Math.abs(Date.now() - clientTimestampMs);
    if (skewMs > MAX_CLOCK_SKEW_MS) {
      throw new ValidationError("clientTimestamp is outside the acceptable clock skew window", {
        maxSkewMs: MAX_CLOCK_SKEW_MS,
        observedSkewMs: skewMs,
      });
    }

    const policy = await app.repos.policies.findById(input.policyId);
    if (!policy) throw new NotFoundError("Policy not found", { policyId: input.policyId });
    if (!policy.active) {
      throw new AuthorizationError("Policy is not active", { policyId: input.policyId });
    }

    // Privilege-escalation guard: this exact API key must be explicitly
    // scoped to this exact policy (blueprint §6 threat model).
    await assertApiKeyScopedToPolicy(app, apiKeyContext.apiKeyId, input.policyId);

    const feedAllowed = await app.repos.policies.isFeedAllowed(policy.id, input.feedId);
    if (!feedAllowed) {
      throw new AuthorizationError("feedId is not on this policy's allowed feed list", {
        policyId: policy.id,
        feedId: input.feedId,
      });
    }

    const intentId = generateId();

    // IntentRepository.create() enforces the (policy_id, client_id, nonce)
    // unique constraint and throws a typed ReplayDetectedError on
    // collision (blueprint Fix #2) - the central error handler maps
    // that to the correct HTTP response automatically.
    const intent = await app.repos.intents.create({
      id: intentId,
      policyId: policy.id,
      policyVersionHash: Buffer.from(policy.currentVersionHash, "hex"),
      clientId: apiKeyContext.clientId,
      apiKeyId: apiKeyContext.apiKeyId,
      actionType: input.actionType,
      asset: input.asset,
      amount: input.amount,
      assetDecimals: input.assetDecimals,
      targetAddress: input.targetAddress,
      feedId: input.feedId,
      maxSlippageBps: input.maxSlippageBps,
      deadline: input.deadline ? new Date(input.deadline) : undefined,
      externalConditionRef: input.externalConditionRef,
      nonce: input.nonce,
      clientTimestamp: new Date(input.clientTimestamp),
    });

    await app.repos.auditEvents.append({
      intentId: intent.id,
      policyId: policy.id,
      eventType: "intent.created",
      payload: { clientId: apiKeyContext.clientId, actionType: input.actionType },
    });

    return reply.status(202).send({
      intentId: intent.id,
      status: intent.status,
      createdAt: intent.createdAt,
    });
  });

  app.get<{ Params: { id: string } }>(
    "/v1/intents/:id",
    { preHandler: app.requireApiKey },
    async (request) => {
      const apiKeyContext = request.apiKeyContext;
      if (!apiKeyContext) throw new ValidationError("Missing authenticated API key context");

      const intent = await app.repos.intents.findById(request.params.id);
      if (!intent) throw new NotFoundError("Intent not found", { id: request.params.id });

      // A client may only read its own intents, even with a valid key.
      if (intent.clientId !== apiKeyContext.clientId) {
        throw new AuthorizationError("This intent does not belong to the authenticated client");
      }

      const [checks, proof] = await Promise.all([
        app.repos.intentChecks.listForIntent(intent.id),
        app.repos.proofs.findByIntentId(intent.id),
      ]);

      let onchainVerified = false;
      if (proof?.onchainTxHash) {
        onchainVerified = await app.chainReader.verifyProofOnChain(intent.id, proof.proofHash);
      }

      return { intent, checks, proof: proof ? { ...proof, onchainVerified } : null };
    },
  );

  app.get("/v1/intents", { preHandler: app.requireApiKey }, async (request) => {
    const apiKeyContext = request.apiKeyContext;
    if (!apiKeyContext) throw new ValidationError("Missing authenticated API key context");
    const intents = await app.repos.intents.listByClient(apiKeyContext.clientId);
    return { intents };
  });
}
