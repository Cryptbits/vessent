import type { DbPool } from "../client.js";

export interface AuditEventInput {
  intentId?: string;
  policyId?: string;
  eventType: string;
  payload?: Record<string, unknown>;
}

export interface AuditEventRow {
  id: string;
  intentId: string | null;
  policyId: string | null;
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: Date;
}

/**
 * Append-only by design - this repository intentionally exposes no
 * update or delete methods. Every state transition in the system
 * (blueprint Step 12/13) is a new row, never a mutation.
 */
export class AuditEventRepository {
  constructor(private readonly pool: DbPool) {}

  async append(event: AuditEventInput): Promise<AuditEventRow> {
    const result = await this.pool.query(
      `INSERT INTO audit_events (intent_id, policy_id, event_type, payload)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [
        event.intentId ?? null,
        event.policyId ?? null,
        event.eventType,
        JSON.stringify(event.payload ?? {}),
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("audit event insert did not return a row");
    return mapRow(row);
  }

  async listForIntent(intentId: string): Promise<AuditEventRow[]> {
    const result = await this.pool.query(
      `SELECT * FROM audit_events WHERE intent_id = $1 ORDER BY created_at ASC`,
      [intentId],
    );
    return result.rows.map(mapRow);
  }

  async listByType(eventType: string, limit = 100): Promise<AuditEventRow[]> {
    const result = await this.pool.query(
      `SELECT * FROM audit_events WHERE event_type = $1 ORDER BY created_at DESC LIMIT $2`,
      [eventType, limit],
    );
    return result.rows.map(mapRow);
  }

  /**
   * Audit Trail screen feed: every event tied (directly, or via its
   * intent's policy) to a policy owned by this address. Two joins
   * because an audit row can carry a policy_id directly (e.g.
   * "policy.created") or only an intent_id (e.g. "intent.created"),
   * and both must resolve to the same owner-scoping rule.
   */
  async listByOwner(ownerAddress: string, limit = 200): Promise<AuditEventRow[]> {
    const result = await this.pool.query(
      `SELECT DISTINCT ae.* FROM audit_events ae
       LEFT JOIN policies p_direct ON p_direct.id = ae.policy_id
       LEFT JOIN intents i ON i.id = ae.intent_id
       LEFT JOIN policies p_via_intent ON p_via_intent.id = i.policy_id
       WHERE p_direct.owner_address = $1 OR p_via_intent.owner_address = $1
       ORDER BY ae.created_at DESC
       LIMIT $2`,
      [ownerAddress.toLowerCase(), limit],
    );
    return result.rows.map(mapRow);
  }
}

function mapRow(row: Record<string, unknown>): AuditEventRow {
  return {
    id: String(row.id),
    intentId: (row.intent_id as string | null) ?? null,
    policyId: (row.policy_id as string | null) ?? null,
    eventType: row.event_type as string,
    payload: row.payload as Record<string, unknown>,
    createdAt: row.created_at as Date,
  };
}
