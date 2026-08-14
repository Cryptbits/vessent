import type { FastifyInstance } from "fastify";
import { ValidationError, NotFoundError } from "@vessent/shared";

/**
 * Exposes the existing ProofRepository over HTTP for the Proof Explorer
 * screen, reusing the exact same on-chain verification path
 * (app.chainReader.verifyProofOnChain) that GET /v1/intents/:id already
 * uses - so a proof's "verified" badge means the same thing everywhere
 * in the product, not a re-derived approximation.
 */
export function proofRoutes(app: FastifyInstance) {
  app.get("/v1/proofs", { preHandler: app.requireOwnerAuth }, async (request) => {
    const ownerAddress = request.ownerAddress;
    if (!ownerAddress) throw new ValidationError("Missing authenticated owner address");
    const proofs = await app.repos.proofs.listByOwner(ownerAddress);
    return { proofs };
  });

  // Public by design: the whole point of a Proof Explorer is that
  // anyone holding an intentId can independently verify the decision
  // made for it, without needing to be its policy's owner.
  app.get<{ Params: { intentId: string } }>("/v1/proofs/:intentId", async (request) => {
    const proof = await app.repos.proofs.findByIntentId(request.params.intentId);
    if (!proof)
      throw new NotFoundError("No proof found for this intentId", {
        intentId: request.params.intentId,
      });
    const onchainVerified = await app.chainReader.verifyProofOnChain(
      proof.intentId,
      proof.proofHash,
    );
    return { proof: { ...proof, onchainVerified } };
  });
}
