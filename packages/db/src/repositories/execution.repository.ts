import type { DbPool } from "../client.js";

export type ExecutionStatus = "pending" | "broadcast" | "confirmed" | "failed";

export interface ExecutionRow {
  id: string;
  intentId: string;
  txHash: string | null;
  status: ExecutionStatus;
  confirmations: number;
  errorMessage: string | null;
  retryCount: number;
  updatedAt: Date;
}

export class ExecutionRepository {
  constructor(private readonly pool: DbPool) {}

  async createPending(intentId: string): Promise<ExecutionRow> {
    const result = await this.pool.query(
      `INSERT INTO executions (intent_id, status) VALUES ($1, 'pending') RETURNING *`,
      [intentId],
    );
    const row = result.rows[0];
    if (!row) throw new Error("execution insert did not return a row");
    return mapExecutionRow(row);
  }

  async markBroadcast(intentId: string, txHash: string): Promise<void> {
    await this.pool.query(
      `UPDATE executions SET status = 'broadcast', tx_hash = $2 WHERE intent_id = $1`,
      [intentId, txHash],
    );
  }

  async markConfirmed(intentId: string, confirmations: number): Promise<void> {
    await this.pool.query(
      `UPDATE executions SET status = 'confirmed', confirmations = $2 WHERE intent_id = $1`,
      [intentId, confirmations],
    );
  }

  /**
   * Distinct terminal state from a policy denial (blueprint Fix #5):
   * this means authorization succeeded but the broadcast/confirmation
   * itself failed - e.g. nonce collision or gas spike after retries
   * were exhausted.
   */
  async markFailed(intentId: string, errorMessage: string): Promise<void> {
    await this.pool.query(
      `UPDATE executions
       SET status = 'failed', error_message = $2, retry_count = retry_count + 1
       WHERE intent_id = $1`,
      [intentId, errorMessage],
    );
  }

  async incrementRetry(intentId: string): Promise<number> {
    const result = await this.pool.query<{ retry_count: number }>(
      `UPDATE executions SET retry_count = retry_count + 1 WHERE intent_id = $1 RETURNING retry_count`,
      [intentId],
    );
    return result.rows[0]?.retry_count ?? 0;
  }

  async findByIntentId(intentId: string): Promise<ExecutionRow | null> {
    const result = await this.pool.query(`SELECT * FROM executions WHERE intent_id = $1`, [
      intentId,
    ]);
    const row = result.rows[0];
    return row ? mapExecutionRow(row) : null;
  }
}

function mapExecutionRow(row: Record<string, unknown>): ExecutionRow {
  return {
    id: row.id as string,
    intentId: row.intent_id as string,
    txHash: (row.tx_hash as string | null) ?? null,
    status: row.status as ExecutionStatus,
    confirmations: row.confirmations as number,
    errorMessage: (row.error_message as string | null) ?? null,
    retryCount: row.retry_count as number,
    updatedAt: row.updated_at as Date,
  };
}
