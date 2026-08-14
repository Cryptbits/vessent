import type { FastifyInstance } from "fastify";
import { ValidationError } from "@vessent/shared";

/**
 * Exposes the existing NotificationRepository over HTTP for the
 * Notifications screen. Notifications are enqueued by the worker's
 * evaluation pipeline (apps/worker/src/jobs/dispatch-notifications.job.ts)
 * whenever an intent is approved, denied, or executed - this route only
 * makes that queue readable by the policy owner it belongs to.
 */
export function notificationRoutes(app: FastifyInstance) {
  app.get("/v1/notifications", { preHandler: app.requireOwnerAuth }, async (request) => {
    const ownerAddress = request.ownerAddress;
    if (!ownerAddress) throw new ValidationError("Missing authenticated owner address");
    const notifications = await app.repos.notifications.listByOwner(ownerAddress);
    return { notifications };
  });
}
