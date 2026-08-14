import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import pg from "pg";
import { loadEnv } from "@vessent/shared";

const { Client } = pg;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, "..", "migrations");

async function ensureMigrationsTable(client: pg.Client): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename    TEXT PRIMARY KEY,
      applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

async function getAppliedMigrations(client: pg.Client): Promise<Set<string>> {
  const result = await client.query<{ filename: string }>("SELECT filename FROM schema_migrations");
  return new Set(result.rows.map((r) => r.filename));
}

/**
 * Applies every .sql file in migrations/ that hasn't already been
 * recorded in schema_migrations, in filename order (hence the numeric
 * prefixes like 0001_, 0002_). Each migration runs inside its own
 * transaction — a failed migration rolls back cleanly rather than
 * leaving the schema half-applied.
 */
export async function runMigrations(databaseUrl: string): Promise<string[]> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  const applied: string[] = [];

  try {
    await ensureMigrationsTable(client);
    const alreadyApplied = await getAppliedMigrations(client);

    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const file of files) {
      if (alreadyApplied.has(file)) continue;

      const sql = readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
        await client.query("COMMIT");
        applied.push(file);
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`, { cause: err });
      }
    }
  } finally {
    await client.end();
  }

  return applied;
}

// Allows `pnpm db:migrate` to run this directly.
const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const env = loadEnv();
  runMigrations(env.DATABASE_URL)
    .then((applied) => {
      if (applied.length === 0) {
        // eslint-disable-next-line no-console
        console.warn("No pending migrations.");
      } else {
        // eslint-disable-next-line no-console
        console.warn(`Applied ${applied.length} migration(s): ${applied.join(", ")}`);
      }
      process.exit(0);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error(err);
      process.exit(1);
    });
}
