import type { DbPool } from "../client.js";
import { NotFoundError, ConflictError } from "@vessent/shared";
import { createHash } from "node:crypto";

/**
 * Was hardcoded to 4 seconds - tighter than the worker's own 15s poll
 * interval, so even a perfectly fresh FTSO feed would already read as
 * "stale" (block.timestamp - feedTimestamp > 4) by the time an intent
 * was evaluated on-chain, guaranteeing every intent against a policy
 * that didn't explicitly override this value would be denied with
 * STALE_PRICE_FEED. 60s gives real headroom over the worker's poll
 * cadence and FTSO's real ~1.8s update cycle; callers who need a
 * tighter/looser window still pass priceStalenessSeconds explicitly.
 */
const DEFAULT_PRICE_STALENESS_SECONDS = 60;

export interface PolicyInput {
  onchainPolicyId: Buffer;
  ownerAddress: string;
  name: string;
  maxTradeSizeUsd: string;
  initialBudgetUsd: string;
  priceStalenessSeconds?: number;
  timeWindow?: { startHourUtc: number; endHourUtc: number };
  requiresExternalCondition?: boolean;
  externalConditionUrl?: string;
  externalConditionJq?: string;
  allowedFeeds: string[]; // hex-encoded bytes21 feed ids, e.g. "0x0146..."
  allowedTargets: string[];
}

export interface PolicyRow {
  id: string;
  onchainPolicyId: string;
  ownerAddress: string;
  name: string;
  maxTradeSizeUsd: string;
  remainingBudgetUsd: string;
  priceStalenessSeconds: number;
  active: boolean;
  requiresExternalCondition: boolean;
  externalConditionUrl: string | null;
  externalConditionJq: string | null;
  currentVersionHash: string;
  createdAt: Date;
  updatedAt: Date;
  revokedAt: Date | null;
  allowedFeeds: string[];
  allowedTargets: string[];
  onchainSyncedAt: Date | null;
  onchainSyncTxHash: string | null;
  onchainSyncError: string | null;
}

/**
 * Computes the version hash pinned onto every intent created against a
 * policy (Fix #10). The hash commits to every field that affects
 * evaluation, so an intent created against version H always evaluates
 * against exactly that snapshot even if the policy is edited afterward.
 */
function computeVersionHash(snapshot: Record<string, unknown>): Buffer {
  return createHash("sha256").update(JSON.stringify(snapshot)).digest();
}

export class PolicyRepository {
  constructor(private readonly pool: DbPool) {}

  async create(input: PolicyInput): Promise<PolicyRow> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      const snapshot = {
        name: input.name,
        maxTradeSizeUsd: input.maxTradeSizeUsd,
        priceStalenessSeconds: input.priceStalenessSeconds ?? DEFAULT_PRICE_STALENESS_SECONDS,
        timeWindow: input.timeWindow ?? null,
        requiresExternalCondition: input.requiresExternalCondition ?? false,
        externalConditionUrl: input.externalConditionUrl ?? null,
        externalConditionJq: input.externalConditionJq ?? null,
        allowedFeeds: input.allowedFeeds,
        allowedTargets: input.allowedTargets,
      };
      const versionHash = computeVersionHash(snapshot);

      const policyResult = await client.query<{ id: string }>(
        `INSERT INTO policies (
           onchain_policy_id, owner_address, name, max_trade_size_usd,
           remaining_budget_usd, price_staleness_seconds, time_window_enabled,
           start_hour_utc, end_hour_utc, requires_external_condition,
           external_condition_url, external_condition_jq, current_version_hash
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         RETURNING id`,
        [
          input.onchainPolicyId,
          input.ownerAddress,
          input.name,
          input.maxTradeSizeUsd,
          input.initialBudgetUsd,
          input.priceStalenessSeconds ?? DEFAULT_PRICE_STALENESS_SECONDS,
          Boolean(input.timeWindow),
          input.timeWindow?.startHourUtc ?? null,
          input.timeWindow?.endHourUtc ?? null,
          input.requiresExternalCondition ?? false,
          input.externalConditionUrl ?? null,
          input.externalConditionJq ?? null,
          versionHash,
        ],
      );

      const policyId = policyResult.rows[0]?.id;
      if (!policyId) throw new Error("policy insert did not return an id");

      for (const feedId of input.allowedFeeds) {
        await client.query(
          `INSERT INTO policy_allowed_feeds (policy_id, feed_id) VALUES ($1, $2)`,
          [policyId, Buffer.from(feedId.replace(/^0x/, ""), "hex")],
        );
      }
      for (const target of input.allowedTargets) {
        await client.query(
          `INSERT INTO policy_allowed_targets (policy_id, target_address) VALUES ($1, $2)`,
          [policyId, target.toLowerCase()],
        );
      }

      await client.query(
        `INSERT INTO policy_versions (policy_id, version_hash, snapshot) VALUES ($1, $2, $3)`,
        [policyId, versionHash, JSON.stringify(snapshot)],
      );

      await client.query("COMMIT");
      const created = await this.findById(policyId);
      if (!created) throw new Error("failed to reload newly created policy");
      return created;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async findById(id: string): Promise<PolicyRow | null> {
    const result = await this.pool.query(
      `SELECT p.*,
              coalesce(array_agg(DISTINCT '0x' || encode(f.feed_id, 'hex')) FILTER (WHERE f.feed_id IS NOT NULL), '{}') AS allowed_feeds,
              coalesce(array_agg(DISTINCT t.target_address) FILTER (WHERE t.target_address IS NOT NULL), '{}') AS allowed_targets
       FROM policies p
       LEFT JOIN policy_allowed_feeds f ON f.policy_id = p.id
       LEFT JOIN policy_allowed_targets t ON t.policy_id = p.id
       WHERE p.id = $1
       GROUP BY p.id`,
      [id],
    );
    const row = result.rows[0];
    if (!row) return null;
    return mapPolicyRow(row);
  }

  /** Every policy owned by a given address - the dashboard's policy list view. */
  async listByOwner(ownerAddress: string, limit = 50): Promise<PolicyRow[]> {
    const result = await this.pool.query(
      `SELECT p.*,
              coalesce(array_agg(DISTINCT '0x' || encode(f.feed_id, 'hex')) FILTER (WHERE f.feed_id IS NOT NULL), '{}') AS allowed_feeds,
              coalesce(array_agg(DISTINCT t.target_address) FILTER (WHERE t.target_address IS NOT NULL), '{}') AS allowed_targets
       FROM policies p
       LEFT JOIN policy_allowed_feeds f ON f.policy_id = p.id
       LEFT JOIN policy_allowed_targets t ON t.policy_id = p.id
       WHERE p.owner_address = $1
       GROUP BY p.id
       ORDER BY p.created_at DESC
       LIMIT $2`,
      [ownerAddress.toLowerCase(), limit],
    );
    return result.rows.map(mapPolicyRow);
  }

  /**
   * Distinct feed ids referenced by any currently-active policy, across
   * all owners. Used only by the worker's local-chain mock-FTSO
   * refresher (see refresh-mock-feeds.job.ts) to know which feeds need
   * a fresh timestamp pushed - never used in the real evaluation path.
   */
  async listDistinctActiveFeedIds(): Promise<string[]> {
    const result = await this.pool.query(
      `SELECT DISTINCT encode(f.feed_id, 'hex') AS feed_id
       FROM policy_allowed_feeds f
       JOIN policies p ON p.id = f.policy_id
       WHERE p.active = true`,
    );
    return result.rows.map((r: { feed_id: string }) => `0x${r.feed_id}`);
  }

  /**
   * Atomically decrements the remaining budget. The WHERE clause is the
   * concurrency guard (Fix #6): Postgres takes a row lock on UPDATE, so
   * two concurrent decrements against the same policy cannot both read
   * "sufficient budget" before either writes - the second transaction's
   * UPDATE blocks until the first commits, then re-evaluates the WHERE
   * clause against the now-updated balance. Returns null if the budget
   * was insufficient (caller should treat this as a policy denial, not
   * a system error).
   */
  async atomicallyDecrementBudget(
    policyId: string,
    amountUsd: string,
  ): Promise<{ remainingBudgetUsd: string } | null> {
    const result = await this.pool.query<{ remaining_budget_usd: string }>(
      `UPDATE policies
       SET remaining_budget_usd = remaining_budget_usd - $2
       WHERE id = $1 AND active = TRUE AND remaining_budget_usd >= $2
       RETURNING remaining_budget_usd`,
      [policyId, amountUsd],
    );
    const row = result.rows[0];
    return row ? { remainingBudgetUsd: row.remaining_budget_usd } : null;
  }

  async revoke(policyId: string, ownerAddress: string): Promise<void> {
    const result = await this.pool.query(
      `UPDATE policies SET active = FALSE, revoked_at = now()
       WHERE id = $1 AND owner_address = $2 AND active = TRUE`,
      [policyId, ownerAddress],
    );
    if (result.rowCount === 0) {
      throw new NotFoundError("Policy not found, already revoked, or owner mismatch", {
        policyId,
      });
    }
  }

  async isFeedAllowed(policyId: string, feedIdHex: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM policy_allowed_feeds WHERE policy_id = $1 AND feed_id = $2`,
      [policyId, Buffer.from(feedIdHex.replace(/^0x/, ""), "hex")],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async isTargetAllowed(policyId: string, target: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM policy_allowed_targets WHERE policy_id = $1 AND target_address = $2`,
      [policyId, target.toLowerCase()],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async assertOwnedBy(policyId: string, ownerAddress: string): Promise<void> {
    const policy = await this.findById(policyId);
    if (!policy) throw new NotFoundError("Policy not found", { policyId });
    if (policy.ownerAddress.toLowerCase() !== ownerAddress.toLowerCase()) {
      throw new ConflictError("Policy is not owned by the requesting address", { policyId });
    }
  }

  /** Policies never confirmed on-chain yet - the sync job's work queue. */
  async findUnsynced(limit = 25): Promise<PolicyRow[]> {
    const result = await this.pool.query(
      `SELECT p.*,
              coalesce(array_agg(DISTINCT '0x' || encode(f.feed_id, 'hex')) FILTER (WHERE f.feed_id IS NOT NULL), '{}') AS allowed_feeds,
              coalesce(array_agg(DISTINCT t.target_address) FILTER (WHERE t.target_address IS NOT NULL), '{}') AS allowed_targets
       FROM policies p
       LEFT JOIN policy_allowed_feeds f ON f.policy_id = p.id
       LEFT JOIN policy_allowed_targets t ON t.policy_id = p.id
       WHERE p.onchain_synced_at IS NULL AND p.onchain_sync_error IS NULL
       GROUP BY p.id
       ORDER BY p.created_at ASC
       LIMIT $1`,
      [limit],
    );
    return result.rows.map(mapPolicyRow);
  }

  async markOnchainSynced(policyId: string, txHash: string): Promise<void> {
    await this.pool.query(
      `UPDATE policies SET onchain_synced_at = now(), onchain_sync_tx_hash = $2, onchain_sync_error = NULL WHERE id = $1`,
      [policyId, txHash],
    );
  }

  /**
   * Records a permanent sync failure (e.g. malformed data that will
   * never succeed on retry) rather than leaving the policy silently
   * stuck in the unsynced queue forever. Distinct from a transient RPC
   * error, which the job should simply retry on the next tick without
   * calling this.
   */
  async markOnchainSyncFailed(policyId: string, error: string): Promise<void> {
    await this.pool.query(`UPDATE policies SET onchain_sync_error = $2 WHERE id = $1`, [
      policyId,
      error,
    ]);
  }
}

function mapPolicyRow(row: Record<string, unknown>): PolicyRow {
  return {
    id: row.id as string,
    onchainPolicyId: (row.onchain_policy_id as Buffer).toString("hex"),
    ownerAddress: row.owner_address as string,
    name: row.name as string,
    maxTradeSizeUsd: row.max_trade_size_usd as string,
    remainingBudgetUsd: row.remaining_budget_usd as string,
    priceStalenessSeconds: row.price_staleness_seconds as number,
    active: row.active as boolean,
    requiresExternalCondition: row.requires_external_condition as boolean,
    externalConditionUrl: (row.external_condition_url as string | null) ?? null,
    externalConditionJq: (row.external_condition_jq as string | null) ?? null,
    currentVersionHash: (row.current_version_hash as Buffer).toString("hex"),
    createdAt: row.created_at as Date,
    updatedAt: row.updated_at as Date,
    revokedAt: (row.revoked_at as Date | null) ?? null,
    allowedFeeds: row.allowed_feeds as string[],
    allowedTargets: row.allowed_targets as string[],
    onchainSyncedAt: (row.onchain_synced_at as Date | null) ?? null,
    onchainSyncTxHash: (row.onchain_sync_tx_hash as string | null) ?? null,
    onchainSyncError: (row.onchain_sync_error as string | null) ?? null,
  };
}
