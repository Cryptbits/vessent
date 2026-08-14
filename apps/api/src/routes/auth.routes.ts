import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ethers } from "ethers";
import { randomBytes } from "node:crypto";
import { ValidationError, AuthenticationError } from "@vessent/shared";

const NONCE_TTL_SECONDS = 5 * 60;
const NONCE_KEY_PREFIX = "auth:nonce:";

const verifyBodySchema = z.object({
  address: z.string().regex(/^0x[a-fA-F0-9]{40}$/, "must be a valid EVM address"),
  signature: z.string().regex(/^0x[a-fA-F0-9]+$/, "must be a valid hex signature"),
});

/**
 * Wallet-signature login (SIWE-style, minimal): a policy owner proves
 * control of their address by signing a server-issued, single-use nonce
 * rather than sharing a password. This is the credential boundary for
 * policy *management* (create/revoke policies, issue API keys) -
 * deliberately separate from the API keys agents use to submit intents,
 * per the auth plugin's trust-boundary comment.
 */
export function authRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { address?: string } }>("/v1/auth/nonce", async (request) => {
    const address = request.query.address;
    if (typeof address !== "string" || !/^0x[a-fA-F0-9]{40}$/.test(address)) {
      throw new ValidationError("Query parameter 'address' must be a valid EVM address");
    }

    const nonce = randomBytes(16).toString("hex");
    await app.redis.set(
      `${NONCE_KEY_PREFIX}${address.toLowerCase()}`,
      nonce,
      "EX",
      NONCE_TTL_SECONDS,
    );

    return {
      nonce,
      message: buildSignMessage(address, nonce),
      expiresInSeconds: NONCE_TTL_SECONDS,
    };
  });

  app.post("/v1/auth/verify", async (request) => {
    const parsed = verifyBodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ValidationError("Invalid request body", { issues: parsed.error.issues });
    }
    const { address, signature } = parsed.data;
    const addressLower = address.toLowerCase();

    const storedNonce = await app.redis.get(`${NONCE_KEY_PREFIX}${addressLower}`);
    if (!storedNonce) {
      throw new AuthenticationError("No pending nonce for this address - request one first");
    }

    const expectedMessage = buildSignMessage(address, storedNonce);
    let recoveredAddress: string;
    try {
      recoveredAddress = ethers.verifyMessage(expectedMessage, signature);
    } catch {
      throw new AuthenticationError("Signature does not verify against the issued nonce");
    }

    if (recoveredAddress.toLowerCase() !== addressLower) {
      throw new AuthenticationError("Signature does not match the claimed address");
    }

    // Single-use: delete immediately so this exact signature cannot be replayed.
    await app.redis.del(`${NONCE_KEY_PREFIX}${addressLower}`);

    const token = await app.jwt.sign({ sub: addressLower });
    return { token, expiresIn: app.vessentEnv.JWT_EXPIRY };
  });
}

function buildSignMessage(address: string, nonce: string): string {
  return `Sign this message to authenticate with Vessent.\n\nAddress: ${address}\nNonce: ${nonce}\n\nThis signature does not authorize any transaction or transfer of funds.`;
}
