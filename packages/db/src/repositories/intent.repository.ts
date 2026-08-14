import type { DbPool } from "../client.js";
import { IntentStatus, ActionType, ReplayDetectedError, NotFoundError } from "@vessent/shared";
import type {
  IntentStatus as IntentStatusType,
  ActionType as ActionTypeType,
} from "@vessent/shared";

export interface CreateIntentInput {
  id: string; // generated via generateId() (UUIDv7) by the caller, before insert
  policyId: string;
  policyVersionHash: Buffer;
  clientId: string;
  apiKeyId: string;
  actionType: ActionTypeType;
  asset: string;
  amount: string; // decimal string, raw on-chain integer units
  assetDecimals: number; // decimals `amount` is denominated in - required so USD pricing (amount * feed price) is correct for non-18-decimal assets (see 0004 migration)
  targetAddress: string;
  feedId: string; // hex-encoded bytes21 FTSO feed id used to price this intent (see 0002 migration)
  maxSlippageBps?: number;
  deadline?: Date;
  externalConditionRef?: string;
  nonce: string;
  clientTimestamp: Date;
}

export interface IntentRow {
  id: string;
  policyId: string;
  policyVersionHash: string;
  clientId: string;
  actionType: ActionTypeType;
  asset: string;
  amount: string;
  assetDecimals: number;
  targetAddress: string;
  feedId: string;
  nonce: string;
  status: IntentStatusType;
  denialReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export class IntentRepository {
  constructor(private readonly pool: DbPool) {}

  /**
   * Inserts a new intent. The UNIQUE constraint on
   * (policy_id, client_id, nonce) is the DB-layer replay guard from
   * Fix #2: a duplicate nonce hits the constraint and this method
   * translates that into a typed ReplayDetectedError instead of letting
   * a raw Postgres error (23505) leak up to the API layer.
   */
  async create(input: CreateIntentInput): Promise<IntentRow> {
    try {
      const result = await this.pool.query(
        `INSERT INTO intents (
           id, policy_id, policy_version_hash, client_id, api_key_id, action_type,
           asset, amount, asset_decimals, target_address, feed_id, max_slippage_bps, deadline,
           external_condition_ref, nonce, client_timestamp, status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING *`,
        [
          input.id,
          input.policyId,
          input.policyVersionHash,
          input.clientId,
          input.apiKeyId,
          input.actionType,
          input.asset,
          input.amount,
          input.assetDecimals,
          input.targetAddress.toLowerCase(),
          input.feedId,
          input.maxSlippageBps ?? null,
          input.deadline ?? null,
          input.externalConditionRef ?? null,
          input.nonce,
          input.clientTimestamp,
          IntentStatus.PENDING,
        ],
      );
      const row = result.rows[0];
      if (!row) throw new Error("intent insert did not return a row");
      return mapIntentRow(row);
    } catch (err) {
      if (isUniqueViolation(err, "uq_intent_nonce")) {
        throw new ReplayDetectedError("This nonce has already been used for this policy/client", {
          policyId: input.policyId,
          clientId: input.clientId,
          nonce: input.nonce,
        });
      }
      throw err;
    }
  }

  async findById(id: string): Promise<IntentRow | null> {
    const result = await this.pool.query(`SELECT * FROM intents WHERE id = $1`, [id]);
    const row = result.rows[0];
    return row ? mapIntentRow(row) : null;
  }

  /**
   * Transitions status. `denialReason` is only meaningful for the
   * fcc_denied/expired terminal states; passing it for any other
   * status is a caller bug, not something this method should silently
   * tolerate, so it is required to be undefined otherwise by the type.
   */
  async updateStatus(
    id: string,
    status: IntentStatusType,
    denialReason?: string,
  ): Promise<IntentRow> {
    const result = await this.pool.query(
      `UPDATE intents SET status = $2, denial_reason = $3 WHERE id = $1 RETURNING *`,
      [id, status, denialReason ?? null],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundError("Intent not found", { id });
    return mapIntentRow(row);
  }

  async listByPolicy(policyId: string, limit = 50): Promise<IntentRow[]> {
    const result = await this.pool.query(
      `SELECT * FROM intents WHERE policy_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [policyId, limit],
    );
    return result.rows.map(mapIntentRow);
  }

  async listByClient(clientId: string, limit = 50): Promise<IntentRow[]> {
    const result = await this.pool.query(
      `SELECT * FROM intents WHERE client_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [clientId, limit],
    );
    return result.rows.map(mapIntentRow);
  }

  /** Intents in `pending`, ready for the blockchain evaluation pipeline to pick up. */
  async findPending(limit = 20): Promise<IntentRow[]> {
    const result = await this.pool.query(
      `SELECT * FROM intents WHERE status = $1 ORDER BY created_at ASC LIMIT $2`,
      [IntentStatus.PENDING, limit],
    );
    return result.rows.map(mapIntentRow);
  }

  /** Intents stuck in fdc_pending past a cutoff - used by the worker's timeout sweep (blueprint Step 7). */
  async findStaleAwaitingAttestation(olderThan: Date): Promise<IntentRow[]> {
    const result = await this.pool.query(
      `SELECT * FROM intents WHERE status = $1 AND updated_at < $2`,
      [IntentStatus.FDC_PENDING, olderThan],
    );
    return result.rows.map(mapIntentRow);
  }

  /**
   * Intents stuck in a transient mid-pipeline state (policy_checked or
   * fdc_resolved) past a cutoff. Both states must always transition
   * further within the same evaluator run; the only way an intent is
   * ever found here is if that run threw before completing (e.g. an RPC
   * hiccup, or a policy with requiresExternalCondition=true evaluated
   * against a worker with no FDC client configured). Unlike fdc_pending
   * these are never intentionally long-lived, so the sweep job uses a
   * much shorter timeout than the FDC attestation window.
   */
  async findStaleInTransientStates(olderThan: Date): Promise<IntentRow[]> {
    const result = await this.pool.query(
      `SELECT * FROM intents WHERE status = ANY($1) AND updated_at < $2`,
      [[IntentStatus.POLICY_CHECKED, IntentStatus.FDC_RESOLVED], olderThan],
    );
    return result.rows.map(mapIntentRow);
  }
}

function isUniqueViolation(err: unknown, constraintName: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "23505" &&
    "constraint" in err &&
    (err as { constraint?: string }).constraint === constraintName
  );
}

function mapIntentRow(row: Record<string, unknown>): IntentRow {
  return {
    id: row.id as string,
    policyId: row.policy_id as string,
    policyVersionHash: (row.policy_version_hash as Buffer).toString("hex"),
    clientId: row.client_id as string,
    actionType: row.action_type as ActionTypeType,
    asset: row.asset as string,
    amount: row.amount as string,
    assetDecimals: Number(row.asset_decimals),
    targetAddress: row.target_address as string,
    feedId: row.feed_id as string,
    nonce: row.nonce as string,
    status: row.status as IntentStatusType,
    denialReason: (row.denial_reason as string | null) ?? null,
    createdAt: row.created_at as Date,
    updatedAt: row.updated_at as Date,
  };
}

export { ActionType };
