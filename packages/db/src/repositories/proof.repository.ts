import { createHash } from "node:crypto";
import type { DbPool } from "../client.js";
import type { AuthorizationProof } from "@vessent/shared";

export interface ProofRow {
  id: string;
  intentId: string;
  policyId: string;
  decision: "APPROVED" | "DENIED";
  reason: string | null;
  proofHash: string;
  onchainTxHash: string | null;
  checksSnapshot: AuthorizationProof["checks"];
  createdAt: Date;
}

/**
 * Canonicalizes a proof to the exact byte sequence that gets hashed and
 * anchored on-chain via ProofRegistry.anchorProof. Field order must
 * never change without a corresponding contract/verification update -
 * this function is the single source of truth for that byte sequence.
 */
export function canonicalizeProof(proof: AuthorizationProof): string {
  return JSON.stringify({
    intentId: proof.intentId,
    policyId: proof.policyId,
    policyVersionHash: proof.policyVersionHash,
    checks: proof.checks,
    codeHash: proof.codeHash,
    attestationMode: proof.attestationMode,
    decision: proof.decision,
    reason: proof.reason ?? null,
  });
}

export function hashProof(proof: AuthorizationProof): string {
  return "0x" + createHash("sha256").update(canonicalizeProof(proof)).digest("hex");
}

export class ProofRepository {
  constructor(private readonly pool: DbPool) {}

  async create(proof: AuthorizationProof): Promise<ProofRow> {
    const proofHash = hashProof(proof);
    const result = await this.pool.query(
      `INSERT INTO proofs (
         intent_id, policy_id, policy_version_hash, code_hash, attestation_mode,
         decision, reason, checks_snapshot, proof_hash
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING *`,
      [
        proof.intentId,
        proof.policyId,
        Buffer.from(proof.policyVersionHash.replace(/^0x/, ""), "hex"),
        Buffer.from(proof.codeHash.replace(/^0x/, ""), "hex"),
        proof.attestationMode,
        proof.decision,
        proof.reason ?? null,
        JSON.stringify(proof.checks),
        proofHash,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("proof insert did not return a row");
    return mapProofRow(row);
  }

  /**
   * Proof Explorer feed: every proof for policies owned by this address,
   * newest first. Joins through policies for authorization - a proof
   * row has no owner column of its own, so "does this caller own this
   * proof" is always answered via its policy, never trusted client-side.
   */
  async listByOwner(ownerAddress: string, limit = 100): Promise<ProofRow[]> {
    const result = await this.pool.query(
      `SELECT pr.* FROM proofs pr
       JOIN policies p ON p.id = pr.policy_id
       WHERE p.owner_address = $1
       ORDER BY pr.created_at DESC
       LIMIT $2`,
      [ownerAddress.toLowerCase(), limit],
    );
    return result.rows.map(mapProofRow);
  }

  async findByIntentId(intentId: string): Promise<ProofRow | null> {
    const result = await this.pool.query(`SELECT * FROM proofs WHERE intent_id = $1`, [intentId]);
    const row = result.rows[0];
    return row ? mapProofRow(row) : null;
  }

  async recordOnchainAnchor(intentId: string, txHash: string): Promise<void> {
    await this.pool.query(`UPDATE proofs SET onchain_tx_hash = $2 WHERE intent_id = $1`, [
      intentId,
      txHash,
    ]);
  }

  /**
   * Fix #9: the dashboard must only render a proof as "verified" after
   * confirming its stored hash matches the value actually anchored
   * on-chain. This method is the check the API layer calls before
   * setting that flag - it never trusts the DB row's proof_hash alone.
   */
  async verifyAgainstOnchainHash(intentId: string, onchainHash: string): Promise<boolean> {
    const row = await this.findByIntentId(intentId);
    if (!row) return false;
    return row.proofHash.toLowerCase() === onchainHash.toLowerCase();
  }
}

function mapProofRow(row: Record<string, unknown>): ProofRow {
  return {
    id: row.id as string,
    intentId: row.intent_id as string,
    policyId: row.policy_id as string,
    decision: row.decision as "APPROVED" | "DENIED",
    reason: (row.reason as string | null) ?? null,
    proofHash: row.proof_hash as string,
    onchainTxHash: (row.onchain_tx_hash as string | null) ?? null,
    checksSnapshot: row.checks_snapshot as AuthorizationProof["checks"],
    createdAt: row.created_at as Date,
  };
}
