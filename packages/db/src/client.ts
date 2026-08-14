import pg from "pg";

const { Pool } = pg;
export type DbPool = pg.Pool;

/** Minimal logging capability createPool actually needs - deliberately
 *  not pino's full Logger type, so callers using a structurally
 *  different logger (e.g. Fastify's FastifyBaseLogger) don't need an
 *  unsafe cast just to pass one in. */
export interface MinimalLogger {
  error: (obj: unknown, msg?: string) => void;
}

/**
 * Creates a shared connection pool. Every repository takes a DbPool via
 * constructor injection rather than importing a module-level singleton,
 * so tests can point repositories at an isolated pool/schema.
 */
export function createPool(connectionString: string, logger?: MinimalLogger): DbPool {
  const pool = new Pool({ connectionString, max: 10, idleTimeoutMillis: 30_000 });

  pool.on("error", (err) => {
    logger?.error({ err }, "unexpected error on idle postgres client");
  });

  return pool;
}
