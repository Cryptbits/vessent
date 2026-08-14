import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { ValidationError, NotFoundError, generateApiKey, hashApiKey } from "@vessent/shared";

const decimalString = z.string().regex(/^\d+(\.\d+)?$/, "must be a positive decimal string");

const createPolicySchema = z.object({
  name: z.string().min(1).max(200),
  maxTradeSizeUsd: decimalString,
  initialBudgetUsd: decimalString,
  priceStalenessSeconds: z.number().int().positive().max(3600).optional(),
  timeWindow: z
    .object({
      startHourUtc: z.number().int().min(0).max(23),
      endHourUtc: z.number().int().min(0).max(23),
    })
    .optional(),
  requiresExternalCondition: z.boolean().optional(),
  externalConditionUrl: z.string().url().optional(),
  externalConditionJq: z.string().optional(),
  allowedFeeds: z.array(z.string().regex(/^0x[0-9a-fA-F]{42}$/)).default([]),
  allowedTargets: z.array(z.string().regex(/^0x[0-9a-fA-F]{40}$/)).default([]),
});

const issueKeySchema = z.object({
  clientId: z.string().min(1).max(200),
  label: z.string().max(200).optional(),
});

/**
 * `onchain_policy_id` is generated here (32 random bytes) rather than
 * left for Phase 4 to invent later - this exact value is what the
 * blockchain integration phase will pass as `policyId` into
 * PolicyEngine.createPolicy on-chain, so the DB row and the eventual
 * on-chain policy are the same identity from the moment the policy is
 * created, not reconciled after the fact.
 */
function generateOnchainPolicyId(): Buffer {
  return randomBytes(32);
}

export function policyRoutes(app: FastifyInstance) {
  app.post("/v1/policies", { preHandler: app.requireOwnerAuth }, async (request, reply) => {
    const parsed = createPolicySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ValidationError("Invalid policy payload", { issues: parsed.error.issues });
    }
    const input = parsed.data;
    const ownerAddress = request.ownerAddress;
    if (!ownerAddress) throw new ValidationError("Missing authenticated owner address");

    const policy = await app.repos.policies.create({
      onchainPolicyId: generateOnchainPolicyId(),
      ownerAddress,
      name: input.name,
      maxTradeSizeUsd: input.maxTradeSizeUsd,
      initialBudgetUsd: input.initialBudgetUsd,
      priceStalenessSeconds: input.priceStalenessSeconds,
      timeWindow: input.timeWindow,
      requiresExternalCondition: input.requiresExternalCondition,
      externalConditionUrl: input.externalConditionUrl,
      externalConditionJq: input.externalConditionJq,
      allowedFeeds: input.allowedFeeds,
      allowedTargets: input.allowedTargets,
    });

    await app.repos.auditEvents.append({
      policyId: policy.id,
      eventType: "policy.created",
      payload: { ownerAddress, name: input.name },
    });

    return reply.status(201).send(policy);
  });

  app.get<{ Querystring: { owner?: string } }>("/v1/policies", async (request) => {
    const owner = request.query.owner;
    if (!owner || !/^0x[0-9a-fA-F]{40}$/.test(owner)) {
      throw new ValidationError("Query parameter 'owner' must be a valid EVM address");
    }
    const policies = await app.repos.policies.listByOwner(owner);
    return { policies };
  });

  app.get<{ Params: { id: string } }>("/v1/policies/:id", async (request) => {
    const policy = await app.repos.policies.findById(request.params.id);
    if (!policy) throw new NotFoundError("Policy not found", { id: request.params.id });
    return policy;
  });

  app.post<{ Params: { id: string } }>(
    "/v1/policies/:id/revoke",
    { preHandler: app.requireOwnerAuth },
    async (request) => {
      const ownerAddress = request.ownerAddress;
      if (!ownerAddress) throw new ValidationError("Missing authenticated owner address");

      await app.repos.policies.assertOwnedBy(request.params.id, ownerAddress);
      await app.repos.policies.revoke(request.params.id, ownerAddress);
      await app.repos.auditEvents.append({
        policyId: request.params.id,
        eventType: "policy.revoked",
        payload: { ownerAddress },
      });
      return { revoked: true };
    },
  );

  /**
   * Issues a new API key scoped to exactly this policy. The raw key is
   * returned in this response ONLY - it is never recoverable again
   * (only its HMAC hash is stored), matching standard API key hygiene.
   */
  app.post<{ Params: { id: string } }>(
    "/v1/policies/:id/keys",
    { preHandler: app.requireOwnerAuth },
    async (request, reply) => {
      const ownerAddress = request.ownerAddress;
      if (!ownerAddress) throw new ValidationError("Missing authenticated owner address");

      const parsed = issueKeySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError("Invalid request body", { issues: parsed.error.issues });
      }

      await app.repos.policies.assertOwnedBy(request.params.id, ownerAddress);
      const policy = await app.repos.policies.findById(request.params.id);
      if (policy?.revokedAt) {
        throw new ValidationError("This policy has been revoked and can no longer issue API keys", {
          policyId: request.params.id,
        });
      }

      const rawKey = generateApiKey();
      const keyHash = hashApiKey(rawKey, app.vessentEnv.API_KEY_PEPPER);

      const created = await app.repos.apiKeys.create({
        clientId: parsed.data.clientId,
        keyHash,
        label: parsed.data.label,
        policyIds: [request.params.id],
      });

      await app.repos.auditEvents.append({
        policyId: request.params.id,
        eventType: "api_key.issued",
        payload: { clientId: parsed.data.clientId, apiKeyId: created.id },
      });

      return reply.status(201).send({
        apiKeyId: created.id,
        clientId: created.clientId,
        apiKey: rawKey, // shown once - store it now, it cannot be retrieved again
      });
    },
  );

  /**
   * Lists key metadata for this policy - never the raw key or its hash,
   * only what's needed for an owner-facing management screen.
   */
  app.get<{ Params: { id: string } }>(
    "/v1/policies/:id/keys",
    { preHandler: app.requireOwnerAuth },
    async (request) => {
      const ownerAddress = request.ownerAddress;
      if (!ownerAddress) throw new ValidationError("Missing authenticated owner address");

      await app.repos.policies.assertOwnedBy(request.params.id, ownerAddress);
      const keys = await app.repos.apiKeys.listByPolicy(request.params.id);
      return {
        keys: keys.map((k) => ({
          id: k.id,
          clientId: k.clientId,
          label: k.label,
          createdAt: k.createdAt,
          lastUsedAt: k.lastUsedAt,
          revokedAt: k.revokedAt,
        })),
      };
    },
  );

  /**
   * Owner-facing view of every intent submitted under this policy,
   * across every API key issued for it - not scoped to a single
   * client the way the API-key-authenticated GET /v1/intents is.
   * Powers the policy detail page's real evaluated/authorized/denied
   * counts and remaining budget.
   */
  app.get<{ Params: { id: string } }>(
    "/v1/policies/:id/intents",
    { preHandler: app.requireOwnerAuth },
    async (request) => {
      const ownerAddress = request.ownerAddress;
      if (!ownerAddress) throw new ValidationError("Missing authenticated owner address");

      await app.repos.policies.assertOwnedBy(request.params.id, ownerAddress);
      const intents = await app.repos.intents.listByPolicy(request.params.id);
      return { intents };
    },
  );


  /**
   * Revokes a single API key. Ownership is checked two ways before this
   * writes anything: the policy must belong to the caller, and the key
   * must actually be scoped to that exact policy - mirrors the same
   * privilege-escalation guard used when a key is used to submit an
   * intent (see ApiKeyRepository.isScopedToPolicy).
   */
  app.post<{ Params: { id: string; keyId: string } }>(
    "/v1/policies/:id/keys/:keyId/revoke",
    { preHandler: app.requireOwnerAuth },
    async (request) => {
      const ownerAddress = request.ownerAddress;
      if (!ownerAddress) throw new ValidationError("Missing authenticated owner address");

      await app.repos.policies.assertOwnedBy(request.params.id, ownerAddress);
      const scoped = await app.repos.apiKeys.isScopedToPolicy(request.params.keyId, request.params.id);
      if (!scoped) {
        throw new NotFoundError("API key not found on this policy", {
          policyId: request.params.id,
          keyId: request.params.keyId,
        });
      }

      await app.repos.apiKeys.revoke(request.params.keyId);
      await app.repos.auditEvents.append({
        policyId: request.params.id,
        eventType: "api_key.revoked",
        payload: { ownerAddress, apiKeyId: request.params.keyId },
      });
      return { revoked: true };
    },
  );
}
