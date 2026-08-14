import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { createPool, type DbPool } from "@vessent/db";
import {
  PolicyRepository,
  IntentRepository,
  IntentCheckRepository,
  ProofRepository,
  ExecutionRepository,
  AuditEventRepository,
  NotificationRepository,
  ApiKeyRepository,
} from "@vessent/db";

export interface Repositories {
  policies: PolicyRepository;
  intents: IntentRepository;
  intentChecks: IntentCheckRepository;
  proofs: ProofRepository;
  executions: ExecutionRepository;
  auditEvents: AuditEventRepository;
  notifications: NotificationRepository;
  apiKeys: ApiKeyRepository;
}

declare module "fastify" {
  interface FastifyInstance {
    pg: DbPool;
    repos: Repositories;
  }
}

/**
 * Wires a single shared connection pool and one instance of every
 * repository onto the Fastify instance, so route handlers depend on
 * `app.repos.*` rather than constructing repositories themselves. This
 * is the composition root for the DB layer - the only place that knows
 * repositories are backed by Postgres at all.
 */
export default fp(
  async function dbPlugin(app: FastifyInstance) {
    const pool = createPool(app.vessentEnv.DATABASE_URL, app.log);

    const repos: Repositories = {
      policies: new PolicyRepository(pool),
      intents: new IntentRepository(pool),
      intentChecks: new IntentCheckRepository(pool),
      proofs: new ProofRepository(pool),
      executions: new ExecutionRepository(pool),
      auditEvents: new AuditEventRepository(pool),
      notifications: new NotificationRepository(pool),
      apiKeys: new ApiKeyRepository(pool),
    };

    app.decorate("pg", pool);
    app.decorate("repos", repos);

    app.addHook("onClose", async () => {
      await pool.end();
    });
  },
  { name: "db-plugin", dependencies: ["env-plugin"] },
);
