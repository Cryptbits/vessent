import pg from "pg";

const { Pool } = pg;
export type DbPool = pg.Pool;

export interface MinimalLogger {
  error: (obj: unknown, msg?: string) => void;
}

export function createPool(connectionString: string, logger?: MinimalLogger): DbPool {
  let isLocalHost = true;
  try {
    const host = new URL(connectionString).hostname;
    isLocalHost = host === "localhost" || host === "127.0.0.1" || host === "";
  } catch {
    isLocalHost = true;
  }

  const pool = new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    ssl: isLocalHost ? undefined : { rejectUnauthorized: false },
  });

  pool.on("error", (err) => {
    logger?.error({ err }, "unexpected error on idle postgres client");
  });

  return pool;
}
