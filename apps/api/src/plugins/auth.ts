import fp from "fastify-plugin";
import fastifyJwt from "@fastify/jwt";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { hashApiKey, AuthenticationError, AuthorizationError } from "@vessent/shared";
import type { ApiKeyRow } from "@vessent/db";

declare module "fastify" {
  interface FastifyInstance {
    /**
     * preHandler: authenticates the caller via the X-Api-Key header.
     * Populates request.apiKeyContext on success; throws
     * AuthenticationError otherwise. This is the credential used by
     * agents/automation clients submitting intents - see Auth service
     * responsibility in the blueprint (Step 3).
     */
    requireApiKey: (request: FastifyRequest) => Promise<void>;
    /**
     * preHandler: authenticates the caller via a Bearer JWT (issued by
     * POST /v1/auth/verify after a wallet-signature challenge).
     * Populates request.ownerAddress on success. This is the credential
     * used by policy *owners* managing policies and issuing API keys -
     * a deliberately separate trust boundary from agent API keys, since
     * an agent must never be able to create or edit the policy that
     * constrains it.
     */
    requireOwnerAuth: (request: FastifyRequest) => Promise<void>;
  }
}

declare module "fastify" {
  interface FastifyRequest {
    apiKeyContext?: { apiKeyId: string; clientId: string };
    ownerAddress?: string;
  }
}

export default fp(
  async function authPlugin(app: FastifyInstance) {
    await app.register(fastifyJwt, {
      secret: app.vessentEnv.JWT_SECRET,
      sign: { expiresIn: app.vessentEnv.JWT_EXPIRY },
    });

    app.decorate("requireApiKey", async (request: FastifyRequest) => {
      const rawKey = request.headers["x-api-key"];
      if (typeof rawKey !== "string" || rawKey.length === 0) {
        throw new AuthenticationError("Missing X-Api-Key header");
      }

      const keyHash = hashApiKey(rawKey, app.vessentEnv.API_KEY_PEPPER);
      const apiKey: ApiKeyRow | null = await app.repos.apiKeys.findByKeyHash(keyHash);
      if (!apiKey) {
        throw new AuthenticationError("Invalid or revoked API key");
      }

      // Fire-and-forget - a failed "last used" bookkeeping update must
      // never block or fail the actual request.
      app.repos.apiKeys.touchLastUsed(apiKey.id).catch((err: unknown) => {
        app.log.warn({ err, apiKeyId: apiKey.id }, "failed to update api key last_used_at");
      });

      request.apiKeyContext = { apiKeyId: apiKey.id, clientId: apiKey.clientId };
    });

    app.decorate("requireOwnerAuth", async (request: FastifyRequest) => {
      try {
        await request.jwtVerify();
      } catch {
        throw new AuthenticationError("Missing or invalid bearer token");
      }
      const payload = request.user as { sub?: string };
      if (!payload.sub) {
        throw new AuthenticationError("Malformed token");
      }
      request.ownerAddress = payload.sub.toLowerCase();
    });
  },
  { name: "auth-plugin", dependencies: ["env-plugin", "db-plugin"] },
);

/**
 * Privilege-escalation guard (threat model, blueprint §6): confirms the
 * authenticated API key is explicitly scoped to the policy an intent is
 * being submitted against. Exported as a standalone function (rather
 * than baked into requireApiKey) because it needs the target policyId,
 * which is only known once the request body has been parsed.
 */
export async function assertApiKeyScopedToPolicy(
  app: FastifyInstance,
  apiKeyId: string,
  policyId: string,
): Promise<void> {
  const scoped = await app.repos.apiKeys.isScopedToPolicy(apiKeyId, policyId);
  if (!scoped) {
    throw new AuthorizationError("This API key is not scoped to the given policy", { policyId });
  }
}
