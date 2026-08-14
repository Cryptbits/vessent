import type { DbPool } from "../client.js";

export interface ApiKeyRow {
  id: string;
  clientId: string;
  keyHash: string;
  label: string | null;
  createdAt: Date;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

export class ApiKeyRepository {
  constructor(private readonly pool: DbPool) {}

  /**
   * Creates a key already scoped to a set of policies in one
   * transaction, so a key can never briefly exist unscoped (which
   * would otherwise be a privilege-escalation window).
   */
  async create(input: {
    clientId: string;
    keyHash: string;
    label?: string;
    policyIds: string[];
  }): Promise<ApiKeyRow> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `INSERT INTO api_keys (client_id, key_hash, label) VALUES ($1,$2,$3) RETURNING *`,
        [input.clientId, input.keyHash, input.label ?? null],
      );
      const row = result.rows[0];
      if (!row) throw new Error("api key insert did not return a row");

      for (const policyId of input.policyIds) {
        await client.query(
          `INSERT INTO api_key_policy_scopes (api_key_id, policy_id) VALUES ($1,$2)`,
          [row.id, policyId],
        );
      }
      await client.query("COMMIT");
      return mapRow(row);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async findByKeyHash(keyHash: string): Promise<ApiKeyRow | null> {
    const result = await this.pool.query(
      `SELECT * FROM api_keys WHERE key_hash = $1 AND revoked_at IS NULL`,
      [keyHash],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  /**
   * Privilege-escalation guard (threat model, blueprint §6): returns
   * true only if this exact key is explicitly scoped to this exact
   * policy. A key scoped to Policy A can never submit against Policy B,
   * regardless of what client_id claims.
   */
  async isScopedToPolicy(apiKeyId: string, policyId: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM api_key_policy_scopes WHERE api_key_id = $1 AND policy_id = $2`,
      [apiKeyId, policyId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async touchLastUsed(id: string): Promise<void> {
    await this.pool.query(`UPDATE api_keys SET last_used_at = now() WHERE id = $1`, [id]);
  }

  async revoke(id: string): Promise<void> {
    await this.pool.query(`UPDATE api_keys SET revoked_at = now() WHERE id = $1`, [id]);
  }

  /**
   * Lists key metadata (never key_hash - that's only ever handled at
   * creation/verification time) scoped to a single policy, for owner-
   * facing key-management screens.
   */
  async listByPolicy(policyId: string): Promise<ApiKeyRow[]> {
    const result = await this.pool.query(
      `SELECT ak.* FROM api_keys ak
       JOIN api_key_policy_scopes s ON s.api_key_id = ak.id
       WHERE s.policy_id = $1
       ORDER BY ak.created_at DESC`,
      [policyId],
    );
    return result.rows.map(mapRow);
  }
}

function mapRow(row: Record<string, unknown>): ApiKeyRow {
  return {
    id: row.id as string,
    clientId: row.client_id as string,
    keyHash: row.key_hash as string,
    label: (row.label as string | null) ?? null,
    createdAt: row.created_at as Date,
    lastUsedAt: (row.last_used_at as Date | null) ?? null,
    revokedAt: (row.revoked_at as Date | null) ?? null,
  };
}
