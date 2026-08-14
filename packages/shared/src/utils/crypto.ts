import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Hashes an API key with HMAC-SHA256 keyed by the server-side pepper
 * (API_KEY_PEPPER). We store only this hash - never the raw key - so a
 * database leak alone does not expose usable credentials. Using HMAC
 * rather than a bare hash means the pepper must also leak for an
 * attacker to build a rainbow table against captured hashes.
 */
export function hashApiKey(rawKey: string, pepper: string): string {
  return createHmac("sha256", pepper).update(rawKey).digest("hex");
}

/**
 * Constant-time comparison for hash lookups happening outside a direct
 * indexed DB equality check (e.g. verifying a value read back from
 * cache). Direct DB WHERE key_hash = $1 lookups are already safe against
 * timing attacks because the attacker cannot observe query timing at
 * that resolution over a network boundary in practice, but this helper
 * exists for any in-process comparison to avoid relying on that
 * assumption.
 */
export function safeCompareHashes(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
