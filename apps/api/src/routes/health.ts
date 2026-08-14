import type { FastifyInstance } from "fastify";

/**
 * Liveness/readiness endpoints. /health/live is dependency-free so an
 * orchestrator can distinguish "process is up" from "process is up AND
 * its dependencies are reachable" at /health/ready, which now performs
 * real checks against Postgres and Redis.
 */
export function healthRoutes(app: FastifyInstance) {
  app.get("/health/live", async () => {
    return { status: "ok", service: "vessent-api", timestamp: new Date().toISOString() };
  });

  app.get("/health/ready", async (_req, reply) => {
    const checks: Record<string, "ok" | "error"> = {};

    try {
      await app.pg.query("SELECT 1");
      checks.database = "ok";
    } catch {
      checks.database = "error";
    }

    try {
      await app.redis.ping();
      checks.redis = "ok";
    } catch {
      checks.redis = "error";
    }

    const allOk = Object.values(checks).every((v) => v === "ok");
    return reply.status(allOk ? 200 : 503).send({ status: allOk ? "ok" : "degraded", checks });
  });
}
