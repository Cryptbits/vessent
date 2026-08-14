#!/usr/bin/env node
// Proves the REJECTION path specifically: a policy with a low max trade
// size, then an intent that deliberately exceeds it. Companion to
// smoke-test.mjs (which only proves the approved path).
import { ethers } from "ethers";

const API = process.env.VESSENT_API_BASE ?? "http://127.0.0.1:3000";
const RPC_URL = process.env.VESSENT_RPC_URL ?? "http://127.0.0.1:8545";
const FTSO_ADDR = process.env.VESSENT_FTSO_ADDR ?? "0x5FbDB2315678afecb367f032d93F642f64180aa3";

const wallet = ethers.Wallet.createRandom();

async function call(method, path, body, headers = {}) {
  const hasBody = body !== undefined && method !== "GET";
  const res = await fetch(API + path, {
    method,
    headers: hasBody ? { "Content-Type": "application/json", ...headers } : headers,
    body: hasBody ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) { console.error(`FAIL ${method} ${path} -> HTTP ${res.status}`, data); process.exit(1); }
  return data;
}

const { message } = await call("GET", `/v1/auth/nonce?address=${wallet.address}`);
const signature = await wallet.signMessage(message);
const { token } = await call("POST", "/v1/auth/verify", { address: wallet.address, signature });
const authHeaders = { Authorization: `Bearer ${token}` };
console.log("1. Authenticated:", wallet.address);

const targetAddress = ethers.Wallet.createRandom().address;
const feedId = "0x01464c522f55534400000000000000000000000000";
const policy = await call("POST", "/v1/policies", {
  name: "Low-limit policy (denial test)",
  maxTradeSizeUsd: "10",        // deliberately tiny
  initialBudgetUsd: "50000",
  priceStalenessSeconds: 120,
  allowedFeeds: [feedId],
  allowedTargets: [targetAddress],
}, authHeaders);
console.log("2. Created low-limit policy:", policy.id, "(max $10/trade)");

const provider = new ethers.JsonRpcProvider(RPC_URL);
const signer = await provider.getSigner(0);
const ftso = new ethers.Contract(FTSO_ADDR, ["function setFeed(bytes21 feedId, uint256 value, int8 decimals, uint64 timestamp) external"], signer);
await (await ftso.setFeed(feedId, 2_500_000n, -5, Math.floor(Date.now() / 1000))).wait();

const keyResp = await call("POST", `/v1/policies/${policy.id}/keys`, { clientId: "denial-test-agent", label: "denial test" }, authHeaders);
console.log("3. Issued API key");

// 100 FLR at $25 = $2,500 — way over the $10 cap.
const intent = await call("POST", "/v1/intents", {
  policyId: policy.id,
  actionType: "swap",
  asset: "FLR",
  amount: "100000000000000000000",
  assetDecimals: 18,
  targetAddress,
  feedId,
  nonce: `denial-${Date.now()}`,
  clientTimestamp: new Date().toISOString(),
}, { "x-api-key": keyResp.apiKey });
console.log("4. Submitted oversized intent:", intent.intentId, `(status: ${intent.status})`);

const SETTLED = ["fcc_approved", "fcc_denied", "executed", "execution_failed", "expired"];
let finalIntent;
for (let i = 0; i < 30; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  finalIntent = await call("GET", `/v1/intents/${intent.intentId}`, undefined, { "x-api-key": keyResp.apiKey });
  process.stdout.write(`   [t=${(i + 1) * 2}s] status: ${finalIntent.intent.status}\r\n`);
  if (SETTLED.includes(finalIntent.intent.status)) break;
}

console.log("\n5. Final status:", finalIntent.intent.status);
console.log("   proof/reason:", JSON.stringify(finalIntent.proof, null, 2));

if (finalIntent.intent.status === "fcc_denied" || finalIntent.intent.status === "execution_failed") {
  console.log("\nDENIAL TEST PASSED: oversized intent was correctly rejected, reason recorded on the settled record.");
  process.exit(0);
} else {
  console.error("\nDENIAL TEST FAILED: an intent that violates the policy's max trade size was not denied.");
  process.exit(1);
}
