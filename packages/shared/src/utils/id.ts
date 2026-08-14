import { randomBytes } from "node:crypto";

/**
 * Generates a UUIDv7 (time-ordered UUID): the first 48 bits are the
 * current Unix timestamp in milliseconds, the rest is cryptographically
 * random. Time ordering matters here because intent_id is used for
 * pagination/ordering in the dashboard's live feed without a separate
 * created_at index scan.
 */
export function generateId(): string {
  const timestamp = BigInt(Date.now());
  const rand = randomBytes(10);

  const bytes = Buffer.alloc(16);
  bytes.writeUIntBE(Number(timestamp >> 16n), 0, 4);
  bytes.writeUIntBE(Number(timestamp & 0xffffn), 4, 2);

  rand.copy(bytes, 6);

  // Version 7
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  // Variant 10xx
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

/** Cryptographically random API key material, returned once at creation time. */
export function generateApiKey(): string {
  return `vsnt_${randomBytes(32).toString("base64url")}`;
}
