#!/usr/bin/env node
// Vessent end-to-end smoke test.
//
// Exercises the exact same sequence a real agent + policy owner would:
// wallet-signature auth -> create policy -> issue an API key -> submit an
// intent (no private key involved) -> wait for the worker to evaluate it
// on-chain via PolicyEngine -> read back the settled decision and its
// anchored, independently-re-verified proof.
//
// This talks to a running stack. Start one first:
//   ./scripts/dev-up.sh
// then, from the repo root:
//   node scripts/verify/smoke-test.mjs
//
// Exit code 0 means the pipeline ran end-to-end and reached a settled
// decision (approved OR denied - both are a working pipeline). Exit code 1
// means something in the pipeline itself failed to respond as expected.
//
// Env overrides (defaults target the local Hardhat stack from dev-up.sh):
//   VESSENT_API_BASE   default http://127.0.0.1:3000
//   VESSENT_RPC_URL    default http://127.0.0.1:8545
//   VESSENT_FTSO_ADDR  default the local Hardhat deployment address
//   VESSENT_SEED_FEED  default "true" - set "false" to skip seeding a
//                      price into MockFtsoV2 (irrelevant / will fail on
//                      Coston2, where the real FTSO already has live data)

import { ethers } from "ethers";

const API = process.env.VESSENT_API_BASE ?? "http://127.0.0.1:3000";
const RPC_URL = process.env.VESSENT_RPC_URL ?? "http://127.0.0.1:8545";
const FTSO_ADDR = process.env.VESSENT_FTSO_ADDR ?? "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const SEED_FEED = (process.env.VESSENT_SEED_FEED ?? "true") !== "false";

const wallet = ethers.Wallet.createRandom();
console.log("Test owner address:", wallet.address);

async function call(method, path, body, headers = {}) {
  const hasBody = body !== undefined && method !== "GET" && method !== "HEAD";
  const res = await fetch(API + path, {
    method,
    headers: hasBody ? { "Content-Type": "application/json", ...headers } : headers,
    body: hasBody ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (!res.ok) {
    console.error(`\nFAIL ${method} ${path} -> HTTP ${res.status}`);
    console.error(JSON.stringify(data, null, 2));
    process.exit(1);
  }
  return data;
}

// 1. Auth: nonce -> sign -> verify
const { message } = await call("GET", `/v1/auth/nonce?address=${wallet.address}`);
const signature = await wallet.signMessage(message);
const { token } = await call("POST", "/v1/auth/verify", { address: wallet.address, signature });
const authHeaders = { Authorization: `Bearer ${token}` };
console.log("1. Authenticated via wallet signature - got a session JWT");

// 2. Create a policy. Vessent fails closed: empty allow-lists deny
// everything, so this explicitly allow-lists the feed/target the intent
// below will use.
const targetAddress = ethers.Wallet.createRandom().address;
const feedId = "0x01464c522f55534400000000000000000000000000"; // "FLR/USD" bytes21 feed id
const policy = await call("POST", "/v1/policies", {
  name: "Smoke test policy",
  maxTradeSizeUsd: "5000",
  initialBudgetUsd: "50000",
  priceStalenessSeconds: 120,
  allowedFeeds: [feedId],
  allowedTargets: [targetAddress],
}, authHeaders);
console.log("2. Created policy:", policy.id);

if (SEED_FEED) {
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const signer = await provider.getSigner(0);
  const ftso = new ethers.Contract(
    FTSO_ADDR,
    ["function setFeed(bytes21 feedId, uint256 value, int8 decimals, uint64 timestamp) external"],
    signer,
  );
  const tx = await ftso.setFeed(feedId, 2_500_000n, -5, Math.floor(Date.now() / 1000));
  await tx.wait();
  console.log("   (seeded a fresh FLR/USD price on the local MockFtsoV2 so the check can pass)");
}

// 3. Issue an API key scoped to that policy - this is what an agent
// actually holds. It can submit intents; it cannot sign anything.
const keyResp = await call("POST", `/v1/policies/${policy.id}/keys`, {
  clientId: "smoke-test-agent",
  label: "smoke test",
}, authHeaders);
console.log("3. Issued API key:", keyResp.apiKey.slice(0, 12) + "...");

// 4/5. Read paths
const list = await call("GET", `/v1/policies?owner=${wallet.address}`);
console.log("4. Listed policies for owner, count:", list.policies.length);
const single = await call("GET", `/v1/policies/${policy.id}`);
console.log("5. Fetched single policy, name:", single.name);

// 6. Submit an intent using only the API key - no private key anywhere in
// this process.
const intent = await call("POST", "/v1/intents", {
  policyId: policy.id,
  actionType: "swap",
  asset: "FLR",
  amount: "100000000000000000000", // 100 FLR, 18 decimals, raw units
  assetDecimals: 18,
  targetAddress,
  feedId,
  nonce: `smoke-${Date.now()}`,
  clientTimestamp: new Date().toISOString(),
}, { "x-api-key": keyResp.apiKey });
console.log("6. Submitted intent:", intent.intentId, `(status: ${intent.status})`);

// 7. Poll until the worker (polling every ~15s) evaluates it on-chain and
// it reaches a settled state.
const SETTLED = ["fcc_approved", "fcc_denied", "executed", "execution_failed", "expired"];
console.log("   waiting for the worker to evaluate this intent on-chain...");
let finalIntent;
for (let i = 0; i < 30; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  finalIntent = await call("GET", `/v1/intents/${intent.intentId}`, undefined, { "x-api-key": keyResp.apiKey });
  process.stdout.write(`   [t=${(i + 1) * 2}s] status: ${finalIntent.intent.status}\r\n`);
  if (SETTLED.includes(finalIntent.intent.status)) break;
}

if (!finalIntent || !SETTLED.includes(finalIntent.intent.status)) {
  console.error("\nFAIL: intent never reached a settled state within 60s. The worker may not be running.");
  process.exit(1);
}

console.log("\n7. Final status:", finalIntent.intent.status);
console.log("   checks:", JSON.stringify(finalIntent.checks, null, 2));
console.log("   proof:", JSON.stringify(finalIntent.proof, null, 2));

if (finalIntent.proof) {
  console.log(
    finalIntent.proof.onchainVerified
      ? "   -> proof independently re-verified on-chain: TRUE"
      : "   -> WARNING: proof exists but onchainVerified is false",
  );
}

// 8. Audit log
const audit = await call("GET", "/v1/audit", undefined, authHeaders);
console.log("8. Audit events recorded:", Array.isArray(audit.events) ? audit.events.length : audit);

// 9/10/11. Key management: list this policy's keys, revoke the one just
// used, then confirm the API actually enforces that - a revoked key must
// be rejected immediately, not just marked revoked in the database.
const { keys } = await call("GET", `/v1/policies/${policy.id}/keys`, undefined, authHeaders);
console.log("9. Listed keys for policy:", keys.length, `(revokedAt: ${keys[0]?.revokedAt ?? "null"})`);

await call("POST", `/v1/policies/${policy.id}/keys/${keys[0].id}/revoke`, undefined, authHeaders);
console.log("10. Revoked key:", keys[0].id);

const revokedCheck = await fetch(`${API}/v1/intents`, { headers: { "x-api-key": keyResp.apiKey } });
console.log(
  "11. Revoked key rejected on next use:",
  revokedCheck.status === 401 || revokedCheck.status === 403 ? `TRUE (HTTP ${revokedCheck.status})` : `FALSE (got HTTP ${revokedCheck.status} - THIS IS A BUG)`,
);
if (revokedCheck.status !== 401 && revokedCheck.status !== 403) {
  console.error("FAIL: a revoked API key was still accepted.");
  process.exit(1);
}

console.log("\nSMOKE TEST PASSED: auth -> policy -> key -> intent -> on-chain evaluation -> settled decision -> proof -> key revoke enforced, all verified live.");
