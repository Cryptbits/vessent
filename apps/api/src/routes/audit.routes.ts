import type { FastifyInstance } from "fastify";
import { ValidationError } from "@vessent/shared";

/**
 * Exposes the existing, already-written AuditEventRepository over HTTP
 * for the Audit Trail screen. No new business logic - audit events are
 * already appended everywhere state changes (policy.routes.ts,
 * intent.routes.ts, the worker's evaluation pipeline); this route only
 * makes that append-only log readable by its owner.
 */
export function auditRoutes(app: FastifyInstance) {
  app.get("/v1/audit", { preHandler: app.requireOwnerAuth }, async (request) => {
    const ownerAddress = request.ownerAddress;
    if (!ownerAddress) throw new ValidationError("Missing authenticated owner address");
    const events = await app.repos.auditEvents.listByOwner(ownerAddress);
    return { events };
  });
}
