import type { DbPool } from "../client.js";
import type { CheckResult } from "@vessent/shared";

export class IntentCheckRepository {
  constructor(private readonly pool: DbPool) {}

  async record(intentId: string, check: CheckResult): Promise<void> {
    await this.pool.query(
      `INSERT INTO intent_checks (intent_id, check_type, feed_id, attestation_type, value, proof_hash, passed, reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        intentId,
        check.type,
        check.feedId ?? null,
        check.attestationType ?? null,
        check.value ?? null,
        check.proofHash ?? null,
        check.passed,
        check.reason ?? null,
      ],
    );
  }

  async listForIntent(intentId: string): Promise<CheckResult[]> {
    const result = await this.pool.query(
      `SELECT check_type, feed_id, attestation_type, value, proof_hash, passed, reason
       FROM intent_checks WHERE intent_id = $1 ORDER BY created_at ASC`,
      [intentId],
    );
    return result.rows.map((row) => ({
      type: row.check_type,
      feedId: row.feed_id ?? undefined,
      attestationType: row.attestation_type ?? undefined,
      value: row.value ?? undefined,
      proofHash: row.proof_hash ?? undefined,
      passed: row.passed,
      reason: row.reason ?? undefined,
    }));
  }
}
