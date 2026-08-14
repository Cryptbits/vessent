import type { DbPool } from "../client.js";

export type NotificationType =
  "intent.approved" | "intent.denied" | "execution.failed" | "execution.confirmed";

export interface NotificationInput {
  clientId: string;
  intentId?: string;
  notificationType: NotificationType;
  webhookUrl?: string;
  payload: Record<string, unknown>;
}

export interface NotificationRow {
  id: string;
  clientId: string;
  intentId: string | null;
  notificationType: NotificationType;
  webhookUrl: string | null;
  payload: Record<string, unknown>;
  deliveredAt: Date | null;
  attemptCount: number;
  lastError: string | null;
}

export class NotificationRepository {
  constructor(private readonly pool: DbPool) {}

  async enqueue(input: NotificationInput): Promise<NotificationRow> {
    const result = await this.pool.query(
      `INSERT INTO notifications (client_id, intent_id, notification_type, webhook_url, payload)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [
        input.clientId,
        input.intentId ?? null,
        input.notificationType,
        input.webhookUrl ?? null,
        JSON.stringify(input.payload),
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("notification insert did not return a row");
    return mapRow(row);
  }

  async listUndelivered(limit = 50): Promise<NotificationRow[]> {
    const result = await this.pool.query(
      `SELECT * FROM notifications WHERE delivered_at IS NULL ORDER BY created_at ASC LIMIT $1`,
      [limit],
    );
    return result.rows.map(mapRow);
  }

  /**
   * Notifications screen feed: every notification tied to an intent
   * whose policy is owned by this address, newest first. Notifications
   * without an intent_id (none exist today - every notification type
   * is intent-triggered) are excluded by the join, which is correct:
   * there is no owner to scope them to.
   */
  async listByOwner(ownerAddress: string, limit = 100): Promise<NotificationRow[]> {
    const result = await this.pool.query(
      `SELECT n.* FROM notifications n
       JOIN intents i ON i.id = n.intent_id
       JOIN policies p ON p.id = i.policy_id
       WHERE p.owner_address = $1
       ORDER BY n.created_at DESC
       LIMIT $2`,
      [ownerAddress.toLowerCase(), limit],
    );
    return result.rows.map(mapRow);
  }

  async markDelivered(id: string): Promise<void> {
    await this.pool.query(`UPDATE notifications SET delivered_at = now() WHERE id = $1`, [id]);
  }

  async recordFailedAttempt(id: string, error: string): Promise<void> {
    await this.pool.query(
      `UPDATE notifications SET attempt_count = attempt_count + 1, last_error = $2 WHERE id = $1`,
      [id, error],
    );
  }
}

function mapRow(row: Record<string, unknown>): NotificationRow {
  return {
    id: row.id as string,
    clientId: row.client_id as string,
    intentId: (row.intent_id as string | null) ?? null,
    notificationType: row.notification_type as NotificationType,
    webhookUrl: (row.webhook_url as string | null) ?? null,
    payload: row.payload as Record<string, unknown>,
    deliveredAt: (row.delivered_at as Date | null) ?? null,
    attemptCount: row.attempt_count as number,
    lastError: (row.last_error as string | null) ?? null,
  };
}
