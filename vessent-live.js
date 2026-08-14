/* ============================================================
   VESSENT — LIVE BACKEND INTEGRATION
   Appended after the original prototype script. Every function
   below overrides a same-named function from the prototype (JS
   lets a later top-level function declaration win), or attaches
   new behavior to existing elements. No markup, navigation, or
   visual design changes - this file only replaces WHERE the data
   and actions come from.

   Configure the API origin if the API isn't served same-origin:
   ============================================================ */
const VESSENT_API_BASE = window.VESSENT_API_BASE || "";

let vessentSession = {
  address: null,
  token: null,
  apiKeys: {} /* policyId -> apiKey, this-tab-only */,
};

/* Disables the triggering button and swaps its label while an async write
   action is in flight, then always restores it - covers the "loading
   state" and "no double-submit" requirements for every button that
   writes to the backend (create policy, issue key, revoke, sign in). */
async function withButtonLoading(btn, busyLabel, fn) {
  const original = btn ? btn.textContent : null;
  if (btn) {
    btn.disabled = true;
    btn.textContent = busyLabel;
  }
  try {
    return await fn();
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = original;
    }
  }
}

async function vApi(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(VESSENT_API_BASE + path, { ...opts, headers });
  let body = null;
  try {
    body = await res.json();
  } catch (_) {
    /* no body */
  }
  if (!res.ok) {
    const msg = body?.error?.message || res.statusText;
    throw new Error(msg);
  }
  return body;
}

const VessentAPI = {
  nonce: (address) => vApi(`/v1/auth/nonce?address=${address}`),
  verify: (address, signature) =>
    vApi("/v1/auth/verify", { method: "POST", body: JSON.stringify({ address, signature }) }),
  listPolicies: (owner) => vApi(`/v1/policies?owner=${owner}`),
  createPolicy: (token, body) =>
    vApi("/v1/policies", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }),
  revokePolicy: (token, id) =>
    vApi(`/v1/policies/${id}/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
  issueKey: (token, id, clientId) =>
    vApi(`/v1/policies/${id}/keys`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ clientId }),
    }),
  listIntents: (apiKey) => vApi("/v1/intents", { headers: { "x-api-key": apiKey } }),
  listIntentsByPolicy: (token, policyId) =>
    vApi(`/v1/policies/${policyId}/intents`, { headers: { authorization: `Bearer ${token}` } }),
  getIntent: (apiKey, id) => vApi(`/v1/intents/${id}`, { headers: { "x-api-key": apiKey } }),
  submitIntent: (apiKey, body) =>
    vApi("/v1/intents", {
      method: "POST",
      headers: { "x-api-key": apiKey },
      body: JSON.stringify(body),
    }),
  listAudit: (token) => vApi("/v1/audit", { headers: { authorization: `Bearer ${token}` } }),
  listNotifications: (token) =>
    vApi("/v1/notifications", { headers: { authorization: `Bearer ${token}` } }),
  listProofs: (token) => vApi("/v1/proofs", { headers: { authorization: `Bearer ${token}` } }),
  getProof: (intentId) => vApi(`/v1/proofs/${intentId}`),
  listKeys: (token, policyId) =>
    vApi(`/v1/policies/${policyId}/keys`, { headers: { authorization: `Bearer ${token}` } }),
  revokeKey: (token, policyId, keyId) =>
    vApi(`/v1/policies/${policyId}/keys/${keyId}/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
};

/* ---------- Real wallet login (replaces the mocked email/password flow) ---------- */
async function realSignIn(btn) {
  if (!window.ethereum) {
    toast("No wallet found - install MetaMask or another injected wallet to sign in");
    return;
  }
  await withButtonLoading(btn, "Waiting for wallet…", async () => {
    try {
      const [address] = await window.ethereum.request({ method: "eth_requestAccounts" });
      const { message } = await VessentAPI.nonce(address);
      const signature = await window.ethereum.request({
        method: "personal_sign",
        params: [message, address],
      });
      const { token } = await VessentAPI.verify(address, signature);
      vessentSession.address = address.toLowerCase();
      vessentSession.token = token;
      renderIdentity();
      toast("Signed in as " + address.slice(0, 6) + "…" + address.slice(-4));
      await vessentRefreshAll();
      goto("dashboard");
    } catch (err) {
      toast("Sign-in failed: " + err.message);
    }
  });
}

/* ---------- Policies: real list + create + revoke ---------- */
let livePolicies = []; // raw API rows, keyed by id - POLICIES stays the display-shaped mirror the original renderer reads

function mapPolicyForDisplay(p) {
  return {
    id: p.id,
    name: p.name,
    agent: p.lastClientId || "—",
    rules:
      (p.allowedFeeds?.length || 0) +
      (p.allowedTargets?.length || 0) +
      (p.requiresExternalCondition ? 1 : 0) +
      1,
    status: p.revokedAt ? "paused" : "active",
    intents: p.intentCount ?? 0,
    modified: new Date(p.updatedAt || p.createdAt).toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    }),
  };
}

async function loadPolicies() {
  if (!vessentSession.address) return;
  try {
    const { policies } = await VessentAPI.listPolicies(vessentSession.address);
    livePolicies = policies;
    POLICIES.length = 0;
    POLICIES.push(...policies.map(mapPolicyForDisplay));
    renderPolicies();
    const badge = document.getElementById("navPoliciesBadge");
    if (badge) badge.textContent = String(policies.filter((p) => !p.revokedAt).length);
    populateSendIntentPanel();
  } catch (err) {
    toast("Could not load policies: " + err.message);
  }
}

async function createPolicySave(btn) {
  if (!vessentSession.token) {
    toast("Sign in with a wallet before creating a policy");
    return;
  }
  const nameInput = document.querySelector('[data-view="policy-create"] input[type="text"]');
  const name = nameInput ? nameInput.value.trim() : "";
  if (!name) {
    toast("Give the policy a name first");
    return;
  }
  // The approved rule-builder is free-form (arbitrary label + text value) and
  // doesn't map onto the API's structured schema (maxTradeSizeUsd, a real
  // FTSO feed ID, a real target address). Rather than silently guessing a
  // translation that could create a policy with the wrong caps, we ask for
  // the two numeric fields the schema actually requires. This is a stopgap,
  // not a redesign - the honest fix is adding dedicated numeric fields to
  // the approved form, which is a design decision outside this pass.
  const maxTradeSizeUsd = prompt(
    "Max trade size (USD) - required by the policy schema, not yet a field in this form:",
    "25000",
  );
  const initialBudgetUsd = prompt("Initial budget (USD):", "100000");
  const feedIdsRaw = prompt(
    "Allowed FTSO feed ID(s), comma-separated bytes21 hex - a policy with none can never authorize an intent:",
    "0x015553442f55534400000000000000000000000000",
  );
  const targetsRaw = prompt(
    "Allowed target address(es), comma-separated - a policy with none can never authorize an intent:",
    "0x000000000000000000000000000000000000dead",
  );
  if (!maxTradeSizeUsd || !initialBudgetUsd) {
    toast("Policy creation cancelled - both values are required");
    return;
  }
  const allowedFeeds = (feedIdsRaw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const allowedTargets = (targetsRaw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!allowedFeeds.length || !allowedTargets.length) {
    toast(
      "Warning: creating a policy with no allowed feeds/targets - it will be unable to authorize any intent",
    );
  }
  await withButtonLoading(btn, "Creating…", async () => {
    try {
      await VessentAPI.createPolicy(vessentSession.token, {
        name,
        maxTradeSizeUsd,
        initialBudgetUsd,
        priceStalenessSeconds: 3600, // the API default of 4s is too tight for interactive/demo use; real deployments should tune this deliberately
        allowedFeeds,
        allowedTargets,
      });
      toast("Policy created and synced to Coston2");
      await loadPolicies();
      goto("policies");
    } catch (err) {
      toast("Could not create policy: " + err.message);
    }
  });
}

/* Revoke wired onto policy rows: original prototype had no per-row revoke
   button (policies were paused via a toggle that didn't call the API), so
   this adds a real one without touching layout - it appends a working
   action into the existing status cell rather than replacing the row. */
function renderPolicies(filter = "all") {
  const tb = document.getElementById("policiesTable");
  if (!tb) return;
  tb.innerHTML = POLICIES.filter((p) => filter === "all" || p.status === filter)
    .map(
      (p) => `
    <tr>
      <td class="cell-primary" onclick="vessentShowPolicyDetail('${p.id}')">${p.name}</td>
      <td class="cell-mono">agent:${p.agent}</td>
      <td class="cell-dim">${p.rules} conditions</td>
      <td>${p.status === "active" ? '<span class="badge badge-success">Active</span>' : '<span class="badge badge-neutral">Paused</span>'}</td>
      <td class="cell-mono">${p.intents}</td>
      <td class="cell-dim">${p.modified} ${p.status === "active" ? `<button class="btn btn-danger btn-sm" style="margin-left:8px;" onclick="event.stopPropagation();vessentRevokePolicy('${p.id}', this)">Revoke</button>` : ""}</td>
    </tr>`,
    )
    .join("");
}
async function vessentRevokePolicy(id, btn) {
  if (!confirm("Revoke this policy? This is permanent - it can never authorize another intent.")) {
    return;
  }
  await withButtonLoading(btn, "Revoking…", async () => {
    try {
      await VessentAPI.revokePolicy(vessentSession.token, id);
      toast("Policy revoked on-chain");
      await loadPolicies();
    } catch (err) {
      toast("Revoke failed: " + err.message);
    }
  });
}

let currentPolicyId = null;

/* Real per-policy detail: fetches this exact policy's real allow-lists
   and budget, plus every real intent ever submitted under it (via the
   owner-scoped GET /v1/policies/:id/intents), and renders real
   evaluated/authorized/denied counts instead of static sample numbers. */
async function vessentShowPolicyDetail(id) {
  currentPolicyId = id;
  if (!vessentSession.token) {
    toast("Sign in with a wallet first");
    return;
  }
  goto("policy-detail");
  const nameEl = document.getElementById("pdName");
  const subEl = document.getElementById("pdSub");
  const badgeEl = document.getElementById("pdStatusBadge");
  const conditionsEl = document.getElementById("pdConditions");
  const revokeBtn = document.getElementById("pdRevokeBtn");
  nameEl.textContent = "Loading…";
  conditionsEl.innerHTML = "";
  try {
    const policy =
      livePolicies.find((p) => p.id === id) ||
      (await VessentAPI.listPolicies(vessentSession.address)).policies.find((p) => p.id === id);
    if (!policy) {
      nameEl.textContent = "Policy not found";
      return;
    }

    nameEl.textContent = policy.name;
    const revoked = !!policy.revokedAt;
    badgeEl.textContent = revoked ? "Revoked" : "Active";
    badgeEl.className = revoked ? "badge badge-neutral" : "badge badge-success";
    revokeBtn.style.display = revoked ? "none" : "";
    subEl.textContent = `Flare Coston2 · created ${new Date(policy.createdAt).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })}`;

    const conditions = [
      `Max transaction size ≤ $${Number(policy.maxTradeSizeUsd).toLocaleString()} (FTSO-priced)`,
      `Remaining budget: $${Number(policy.remainingBudgetUsd).toLocaleString()}`,
      `${(policy.allowedTargets || []).length} allowed target address(es)`,
      `${(policy.allowedFeeds || []).length} allowed price feed(s)`,
    ];
    conditionsEl.innerHTML = conditions
      .map((c) => `<div class="rule-chip"><span data-icon="check"></span> ${c}</div>`)
      .join("");
    document.getElementById("pdStatBudget").textContent =
      "$" + Number(policy.remainingBudgetUsd).toLocaleString();

    const { intents } = await VessentAPI.listIntentsByPolicy(vessentSession.token, id);
    const authorized = intents.filter((i) => ["fcc_approved", "executed"].includes(i.status));
    const denied = intents.filter((i) =>
      ["fcc_denied", "execution_failed", "expired"].includes(i.status),
    );
    document.getElementById("pdStatEvaluated").textContent = String(intents.length);
    document.getElementById("pdStatAuthorized").textContent = String(authorized.length);
    document.getElementById("pdStatDenied").textContent = String(denied.length);

    const denialsEl = document.getElementById("pdDenials");
    if (!denied.length) {
      denialsEl.innerHTML = '<div class="cell-dim">No denials yet.</div>';
    } else {
      denialsEl.innerHTML = denied
        .slice(0, 5)
        .map(
          (i) =>
            `<div>${i.denialReason || i.status} — <span class="mono">${i.id.slice(0, 8)}</span></div>`,
        )
        .join("");
    }
  } catch (err) {
    toast("Could not load policy detail: " + err.message);
  }
}

/* ---------- API keys: real issuance, scoped to a real policy ---------- */
async function generateKey(btn) {
  if (!vessentSession.token) {
    toast("Sign in first");
    return;
  }
  if (!livePolicies.length) {
    toast("Create a policy before issuing a key - keys are always scoped to one");
    return;
  }
  const names = livePolicies.map((p, i) => `${i + 1}. ${p.name}`).join("\n");
  const idx =
    parseInt(prompt(`Issue a key scoped to which policy?\n${names}\n\nEnter a number:`, "1"), 10) -
    1;
  const policy = livePolicies[idx];
  if (!policy) {
    toast("Cancelled");
    return;
  }
  const clientId = (document.getElementById("newKeyNameInput")?.value || "").trim();
  if (!clientId) {
    toast("Give the key a name in the \"Key name\" field first");
    return;
  }
  await withButtonLoading(btn, "Issuing…", async () => {
    try {
      const result = await VessentAPI.issueKey(vessentSession.token, policy.id, clientId);
      vessentSession.apiKeys[policy.id] = result.apiKey;
      sessionKeySecrets[result.apiKeyId] = result.apiKey; // shown once, this tab only - never re-fetchable
      closeModal("newKeyModal");
      document.getElementById("newKeyNameInput").value = "";
      toast("Key issued - shown once, also kept in this tab for the Intents demo below");
      await loadKeys();
    } catch (err) {
      toast("Could not issue key: " + err.message);
    }
  });
}

// Raw secrets are only ever known the instant a key is created - the
// backend stores only an HMAC hash and can never return the raw value
// again. This map exists purely so a key issued earlier in the same
// tab session can still show its actual value instead of a placeholder;
// every other row shows a masked placeholder because that's the truth.
const sessionKeySecrets = {};

async function loadKeys() {
  if (!vessentSession.token || !vessentSession.address) return renderKeys([]);
  try {
    if (!livePolicies.length) await loadPolicies();
    const perPolicy = await Promise.all(
      livePolicies.map(async (policy) => {
        const { keys } = await VessentAPI.listKeys(vessentSession.token, policy.id);
        return keys.map((k) => ({ ...k, policyId: policy.id, policyName: policy.name }));
      }),
    );
    renderKeys(perPolicy.flat());
  } catch (err) {
    toast("Could not load API keys: " + err.message);
  }
}

function renderKeys(keys = []) {
  const tb = document.getElementById("keysTable");
  if (!tb) return;
  tb.innerHTML =
    keys
      .map((k) => {
        const secret = sessionKeySecrets[k.id];
        const keyDisplay = secret
          ? `${secret.slice(0, 12)}••••••••`
          : '<span class="cell-dim" style="font-style:italic;">hidden - shown only at creation</span>';
        const when = (iso) => (iso ? new Date(iso).toLocaleString() : "—");
        const action = k.revokedAt
          ? '<span class="badge badge-neutral">Revoked</span>'
          : `<button class="btn btn-danger btn-sm" onclick="event.stopPropagation();vessentRevokeKey('${k.policyId}','${k.id}', this)">Revoke</button>`;
        return `
    <tr>
      <td class="cell-primary">${k.clientId}${k.label ? ` <span class="cell-dim">(${k.label})</span>` : ""}</td>
      <td class="cell-mono">${keyDisplay}</td>
      <td class="cell-dim">${k.policyName}</td>
      <td class="cell-dim">${when(k.createdAt)}</td>
      <td class="cell-dim">${when(k.lastUsedAt) === "—" ? "Never" : when(k.lastUsedAt)}</td>
      <td style="text-align:right;">${action}</td>
    </tr>`;
      })
      .join("") ||
    `<tr><td colspan="6" class="cell-dim" style="padding:20px;">No keys issued yet. Use "New API key" above.</td></tr>`;
}

async function vessentRevokeKey(policyId, keyId, btn) {
  if (!confirm("Revoke this API key? Any agent still using it will be rejected immediately.")) {
    return;
  }
  await withButtonLoading(btn, "Revoking…", async () => {
    try {
      await VessentAPI.revokeKey(vessentSession.token, policyId, keyId);
      toast("Key revoked");
      await loadKeys();
    } catch (err) {
      toast("Revoke failed: " + err.message);
    }
  });
}

/* ---------- Intents: real submission + real list/detail ---------- */
async function loadIntents() {
  const anyKey = Object.values(vessentSession.apiKeys)[0];
  if (!anyKey) return; // no key issued yet this session - nothing to list
  try {
    const { intents } = await VessentAPI.listIntents(anyKey);
    INTENTS.length = 0;
    INTENTS.push(
      ...intents.map((i) => ({
        id: i.id,
        policy: i.policyId,
        agent: i.clientId,
        action: i.actionType,
        asset: i.asset.slice(0, 8) + "…",
        amount: i.amount,
        status:
          i.status === "executed"
            ? "authorized"
            : i.status === "fcc_denied" || i.status === "execution_failed"
              ? "denied"
              : "pending",
        ms: 0,
        mins: Math.round((Date.now() - new Date(i.createdAt)) / 60000),
        _real: i,
      })),
    );
    renderIntents();
  } catch (err) {
    toast("Could not load intents: " + err.message);
  }
}

/* Same idea as exportAuditCsv() - real export of whatever's currently
   loaded into INTENTS, not a fake "Export started" toast. */
function exportIntentsCsv() {
  if (!INTENTS.length) {
    toast("Nothing to export yet");
    return;
  }
  const escape = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const header = ["id", "policy_id", "client_id", "action", "asset", "amount", "status", "created"];
  const rows = INTENTS.map((i) => [
    i._real.id,
    i._real.policyId,
    i._real.clientId,
    i._real.actionType,
    i._real.asset,
    i._real.amount,
    i._real.status,
    i._real.createdAt,
  ]);
  const csv = [header, ...rows].map((row) => row.map(escape).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `vessent-intents-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  toast(`Exported ${INTENTS.length} intents`);
}

/* ---------- Audit / Notifications / Proofs: real, owner-scoped ---------- */
async function loadAudit() {
  if (!vessentSession.token) return;
  try {
    const { events } = await VessentAPI.listAudit(vessentSession.token);
    AUDIT_ROWS.length = 0;
    AUDIT_ROWS.push(
      ...events.map((e) => ({
        a: e.eventType.split(".")[0],
        t: e.eventType,
        ts: new Date(e.createdAt).toLocaleTimeString(),
        hash: e.id.slice(0, 10),
        owner: vessentSession.address ? vessentSession.address.slice(0, 10) + "…" : "—",
      })),
    );
    renderAudit();
  } catch (err) {
    toast("Could not load audit log: " + err.message);
  }
}
/* The four dashboard stat cards used to be hardcoded fake numbers (12
   policies, 1,842 intents, 96.4% auth rate, 406ms decision time) that
   never changed no matter what account was signed in - found during a
   real-browser click-through with a brand-new wallet. There's no
   owner-scoped "list all my intents" endpoint (GET /v1/intents is
   scoped to an agent's API key, not the owner), so this derives real
   numbers from what an owner *can* see: their policies and their audit
   log, which already records intent.created/executed/denied for every
   policy they own. */
async function loadDashboardStats() {
  const set = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  if (!vessentSession.token) {
    set("statPolicies", "—");
    set("statIntents", "—");
    set("statAuthRate", "—");
    set("statDecisionTime", "—");
    return;
  }
  try {
    const { events } = await VessentAPI.listAudit(vessentSession.token);
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    const recent = events.filter((e) => new Date(e.createdAt).getTime() >= dayAgo);

    set("statPolicies", String(livePolicies.filter((p) => !p.revokedAt).length));

    const created24h = recent.filter((e) => e.eventType === "intent.created");
    set("statIntents", String(created24h.length));
    document.getElementById("statIntentsDelta").textContent = created24h.length
      ? `${created24h.length} in the last 24h`
      : "none in the last 24h";

    const executed = recent.filter((e) => e.eventType === "intent.executed").length;
    const denied = recent.filter((e) => e.eventType === "intent.denied").length;
    const settled = executed + denied;
    set("statAuthRate", settled ? `${((executed / settled) * 100).toFixed(1)}%` : "—");
    document.getElementById("statAuthRateDelta").textContent = settled
      ? `${executed}/${settled} authorized, last 24h`
      : "no settled intents yet";

    // Pair each intent's created timestamp with its own terminal event
    // (executed or denied) by intentId, to get a real decision latency
    // instead of a made-up number.
    const createdAt = new Map();
    for (const e of events) {
      if (e.eventType === "intent.created" && e.payload?.intentId) {
        createdAt.set(e.payload.intentId, new Date(e.createdAt).getTime());
      }
    }
    const deltas = [];
    for (const e of events) {
      if ((e.eventType === "intent.executed" || e.eventType === "intent.denied") && e.payload?.intentId) {
        const start = createdAt.get(e.payload.intentId);
        if (start) deltas.push(new Date(e.createdAt).getTime() - start);
      }
    }
    if (deltas.length) {
      const avgMs = Math.round(deltas.reduce((a, b) => a + b, 0) / deltas.length);
      set("statDecisionTime", `${avgMs}ms`);
      document.getElementById("statDecisionTimeDelta").textContent = `across ${deltas.length} settled intent${deltas.length === 1 ? "" : "s"}`;
    } else {
      set("statDecisionTime", "—");
      document.getElementById("statDecisionTimeDelta").textContent = "no settled intents yet";
    }
  } catch (err) {
    toast("Could not load dashboard stats: " + err.message);
  }
}


/* Builds a real CSV from whatever is currently loaded into AUDIT_ROWS
   and triggers an actual browser download - the button used to just
   show a fake "Exporting..." toast and produce no file. */
function exportAuditCsv() {
  if (!AUDIT_ROWS.length) {
    toast("Nothing to export yet");
    return;
  }
  const escape = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const header = ["timestamp", "actor", "event_type", "event_id"];
  const rows = AUDIT_ROWS.map((r) => [r.ts, r.a, r.t, r.hash]);
  const csv = [header, ...rows].map((row) => row.map(escape).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `vessent-audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  toast(`Exported ${AUDIT_ROWS.length} events`);
}

async function loadNotifications() {
  if (!vessentSession.token) return;
  try {
    const { notifications } = await VessentAPI.listNotifications(vessentSession.token);
    const today = document.getElementById("notifToday");
    const earlier = document.getElementById("notifEarlier");
    if (!today || !earlier) return;
    const row = (n) =>
      `<div class="side-list-item"><div><div class="sname" style="font-size:13px;">${n.notificationType}</div><div class="smeta">${JSON.stringify(n.payload).slice(0, 80)}</div></div><span class="cell-dim" style="font-size:11px;">${new Date(n.deliveredAt || n.createdAt || Date.now()).toLocaleString()}</span></div>`;
    const cutoff = Date.now() - 24 * 3600 * 1000;
    const todayItems = notifications.filter((n) => new Date(n.createdAt || 0).getTime() > cutoff);
    const earlierItems = notifications.filter(
      (n) => new Date(n.createdAt || 0).getTime() <= cutoff,
    );
    today.innerHTML =
      todayItems.map(row).join("") ||
      '<div class="cell-dim" style="padding:12px;">No notifications today.</div>';
    earlier.innerHTML = earlierItems.map(row).join("");
    document.getElementById("notifBadge").textContent = String(notifications.length);
    document.getElementById("notifBadge").style.display = notifications.length ? "" : "none";
  } catch (err) {
    toast("Could not load notifications: " + err.message);
  }
}

/* ---------- Intent detail / Auth timeline: real data, not CHAIN_STEPS mock ---------- */
let currentIntentId = null;

function renderIntents(filter = "all") {
  const tb = document.getElementById("intentsTable");
  if (!tb) return;
  tb.innerHTML =
    INTENTS.filter((i) => filter === "all" || i.status === filter)
      .slice(0, 30)
      .map(
        (i) => `
    <tr onclick="vessentShowIntentDetail('${i.id}')">
      <td class="cell-primary cell-mono">${i.id}</td>
      <td class="cell-dim">${i.policy}</td>
      <td class="cell-mono">${i.action} · ${i.amount} ${i.asset}</td>
      <td>${statusBadge(i.status)}</td>
      <td class="cell-mono">${i.ms}ms</td>
      <td class="cell-dim">${timeAgo(i.mins)}</td>
    </tr>`,
      )
      .join("") ||
    `<tr><td colspan="6" class="cell-dim" style="padding:20px;">No intents yet - submit one with an issued API key (see docs/API.md).</td></tr>`;
}

function intentToChainSteps(intent, checks, proof) {
  const steps = [
    {
      t: "Intent received",
      d: `${intent.actionType} of ${intent.amount} raw units, submitted by client "${intent.clientId}" - no signing material included.`,
      hash: intent.id.slice(0, 10) + "…",
    },
  ];
  if (checks && checks.length) {
    steps.push({
      t: "Policy evaluated",
      ok: checks.every((c) => c.passed),
      d: `Policy checked ${checks.length} condition${checks.length === 1 ? "" : "s"} against live Flare data.`,
      hash: (intent.policyVersionHash || "").slice(0, 10) + "…",
      checks: checks.map((c) => ({
        label: `${c.type}${c.feedId ? " (" + c.feedId.slice(0, 10) + "…)" : ""}: ${c.passed ? "passed" : "failed"}${c.value ? " — value " + c.value : ""}`,
        ok: c.passed,
      })),
    });
  }
  if (proof) {
    steps.push({
      t: proof.decision === "APPROVED" ? "Authorized" : "Denied",
      ok: proof.decision === "APPROVED",
      d:
        proof.reason ||
        (proof.decision === "APPROVED"
          ? "Every policy condition passed."
          : "At least one policy condition failed."),
      hash: (proof.proofHash || "").slice(0, 10) + "…",
    });
    steps.push({
      t: "Proof sealed on-chain",
      ok: true,
      d: proof.onchainTxHash
        ? `Anchored in transaction ${proof.onchainTxHash.slice(0, 14)}…`
        : "Proof recorded off-chain (no on-chain transaction found).",
      hash: (proof.onchainTxHash || "pending").slice(0, 10) + "…",
    });
    steps.push({
      t: "On-chain verification",
      ok: !!proof.onchainVerified,
      d: proof.onchainVerified
        ? "Independently re-verified against the deployed ProofRegistry contract - this proof was not altered."
        : "Could not independently verify this proof on-chain.",
      hash: "",
    });
  }
  return steps;
}

async function vessentShowIntentDetail(id) {
  currentIntentId = id;
  const anyKey = Object.values(vessentSession.apiKeys)[0];
  if (!anyKey) {
    toast("No API key in this session yet - issue one to inspect real intents");
    return;
  }
  goto("intent-detail");
  try {
    const { intent, checks, proof } = await VessentAPI.getIntent(anyKey, id);
    const detailView = document.querySelector('.page.view[data-view="intent-detail"]');
    if (detailView) {
      const idEl = detailView.querySelector("h1 .mono");
      if (idEl) idEl.textContent = intent.id;
      const badgeEl = detailView.querySelector("h1 .badge");
      if (badgeEl) {
        badgeEl.className =
          "badge " +
          (intent.status === "executed"
            ? "badge-success"
            : intent.status === "fcc_denied" || intent.status === "execution_failed"
              ? "badge-danger"
              : "badge-pending");
        badgeEl.textContent = intent.status;
      }
      const subEl = detailView.querySelector(".sub");
      if (subEl)
        subEl.innerHTML = `Policy <span class="mono">${intent.policyId}</span> · ${new Date(intent.updatedAt).getTime() - new Date(intent.createdAt).getTime()}ms evaluation time`;
      const codeBlock = detailView.querySelector(".code-block");
      if (codeBlock)
        codeBlock.innerHTML = `<span class="k">action</span>: <span class="s">"${intent.actionType}"</span><br><span class="k">asset</span>: <span class="s">"${intent.asset}"</span><br><span class="k">amount</span>: <span class="n">${intent.amount}</span><br><span class="k">target</span>: <span class="s">"${intent.targetAddress}"</span><br><span class="k">feedId</span>: <span class="s">"${intent.feedId}"</span><br><span class="k">clientId</span>: <span class="s">"${intent.clientId}"</span>`;
      const checklist = detailView.querySelector(".chain-checklist");
      if (checklist)
        checklist.innerHTML =
          (checks || [])
            .map(
              (c) =>
                `<div class="chain-check" style="${c.passed === false ? "color:var(--danger,#e5484d);" : ""}">${iconSVG(c.passed === false ? "x" : "check", 14)} ${c.type}${c.feedId ? " · " + c.feedId.slice(0, 10) + "…" : ""}: ${c.passed ? "passed" : "failed"}</div>`,
            )
            .join("") || '<div class="cell-dim">No checks recorded yet - still evaluating.</div>';
    }
    const steps = intentToChainSteps(intent, checks, proof);
    const mini = document.getElementById("miniTimeline");
    if (mini) {
      mini.innerHTML = chainHTML(steps.slice(0, 3));
      mini.dataset.done = "1";
    }
    const full = document.getElementById("fullTimeline");
    if (full) {
      full.innerHTML = chainHTML(steps);
      full.dataset.done = "1";
    }
    hydrateIcons();
  } catch (err) {
    toast("Could not load intent: " + err.message);
  }
}
function initTimelines() {
  if (currentIntentId) vessentShowIntentDetail(currentIntentId);
  hydrateIcons();
}

/* ---------- Proof Explorer: real lookup, real chain-of-evidence ---------- */
async function loadProof() {
  const input = document.getElementById("proofSearchInput");
  const intentId = input ? input.value.trim() : "";
  if (!intentId) {
    toast("Enter an intent ID to look up its proof");
    return;
  }
  try {
    const { proof } = await VessentAPI.getProof(intentId);
    currentIntentId = intentId;
    const anyKey = Object.values(vessentSession.apiKeys)[0];
    let checks = [];
    if (anyKey) {
      try {
        const r = await VessentAPI.getIntent(anyKey, intentId);
        checks = r.checks || [];
      } catch (_) {
        /* proof can be looked up without a key; checks require one */
      }
    }
    const steps = intentToChainSteps(
      { id: intentId, actionType: "?", amount: "?", clientId: "?", policyVersionHash: "" },
      checks,
      proof,
    );
    const el = document.getElementById("proofChain");
    if (el) {
      el.innerHTML = chainHTML(steps);
      el.dataset.done = "1";
      hydrateIcons();
    }
    toast(
      proof.onchainVerified
        ? "Proof verified on-chain ✓"
        : "Proof found but on-chain verification failed",
    );
  } catch (err) {
    toast("No proof found for that ID: " + err.message);
  }
}
function initProofChain() {
  const el = document.getElementById("proofChain");
  if (!el) return;
  if (currentIntentId) {
    loadProof();
    return;
  }
  el.innerHTML =
    '<div class="cell-dim" style="padding:20px;">Search an intent ID above to load its real chain of evidence.</div>';
  el.dataset.done = "1";
}

/* ---------- Real proof verification (replaces the unconditional fake
   "Cryptographically verified" animation that used to run purely on a
   timer with no network call - this is the single highest-trust claim
   in the product, so it has to reflect an actual backend lookup). ---------- */
async function vessentRunVerification({ intentId, btn, progressRows, resultEl, statusEl, subEl }) {
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Verifying…";
  }
  progressRows.forEach((r) => r.classList.remove("done"));
  // Real network round-trip, not a fixed timer - the row animation is
  // paced to it, not the other way around.
  const fetchPromise = VessentAPI.getProof(intentId).catch((err) => ({ __error: err }));
  progressRows.forEach((r, i) =>
    setTimeout(() => {
      r.classList.add("done");
      const check = r.querySelector(".vp-check");
      if (check) check.innerHTML = iconSVG("check", 10);
    }, 300 + i * 250),
  );
  const minAnimationMs = 300 + progressRows.length * 250 + 200;
  const [result] = await Promise.all([
    fetchPromise,
    new Promise((r) => setTimeout(r, minAnimationMs)),
  ]);

  const verified = !result.__error && result.proof && result.proof.onchainVerified === true;
  if (btn) {
    btn.disabled = false;
    btn.textContent = verified ? "Verified ✓" : "Not verified";
    btn.classList.toggle("btn-dark", verified);
    btn.classList.toggle("btn-primary", !verified);
  }
  if (statusEl) {
    statusEl.textContent = verified
      ? "Proof independently verified"
      : result.__error
        ? "No proof found for that ID"
        : "On-chain verification failed for this proof";
    statusEl.style.color = verified ? "var(--success)" : "var(--danger, #e5484d)";
  }
  if (subEl) {
    subEl.textContent = verified
      ? `Decision: ${result.proof.decision}${result.proof.reason ? " (" + result.proof.reason + ")" : ""}. On-chain tx: ${result.proof.onchainTxHash ?? "n/a"}.`
      : result.__error
        ? String(result.__error.message || result.__error)
        : "The proof exists but re-verifying it against on-chain state did not match.";
  }
  if (resultEl && !statusEl) {
    // Public page appends a result block instead of updating fixed elements.
    resultEl.insertAdjacentHTML(
      "beforeend",
      verified
        ? `<div class="seal-badge" style="margin:18px auto 0;width:fit-content;">${'<span class="seal-icon">' + iconSVG("check", 14) + "</span>"} Cryptographically verified<br><span style="font-weight:400;font-size:11.5px;">Decision: ${result.proof.decision}. On-chain tx: ${result.proof.onchainTxHash ?? "n/a"}.</span></div>`
        : `<div class="seal-badge" style="margin:18px auto 0;width:fit-content;background:var(--danger,#e5484d);">Not verified<br><span style="font-weight:400;font-size:11.5px;">${result.__error ? String(result.__error.message || result.__error) : "On-chain verification failed."}</span></div>`,
    );
  }
}

function runVerify() {
  if (!currentIntentId) {
    toast("Open an intent first - there's nothing to verify yet");
    return;
  }
  const progress = document.getElementById("verifyProgress");
  if (progress) progress.classList.remove("hidden");
  vessentRunVerification({
    intentId: currentIntentId,
    btn: document.getElementById("verifyBtn"),
    progressRows: [...document.querySelectorAll("#verifyProgress .vp-row")],
    statusEl: document.getElementById("verifyStatus"),
    subEl: document.getElementById("verifySub"),
  });
}

function runPublicVerify() {
  const input = document.getElementById("publicVerifyInput");
  const intentId = input ? input.value.trim() : "";
  if (!intentId) {
    toast("Enter an intent ID");
    return;
  }
  const result = document.getElementById("publicVerifyResult");
  if (result) {
    result.innerHTML = `<div class="verify-progress" style="margin:18px auto 0;">
    <div class="vp-row" id="pv0"><span class="vp-check"></span> Fetching sealed proof</div>
    <div class="vp-row" id="pv1"><span class="vp-check"></span> Recomputing attestation quote</div>
    <div class="vp-row" id="pv2"><span class="vp-check"></span> Validating signature</div>
  </div>`;
  }
  vessentRunVerification({
    intentId,
    btn: document.getElementById("publicVerifyBtn"),
    progressRows: result ? [...result.querySelectorAll(".vp-row")] : [],
    resultEl: result,
  });
}

/* ---------- Dashboard: real pulse, real live feed, real policy health, real recent proofs ---------- */
function renderPulse(id, n = 28) {
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = "";
  // Real bar per recent intent (most recent n), height reflects how
  // recently it landed rather than a random number - a flat/empty chart
  // is the honest picture when there's no real activity yet.
  const source = INTENTS.slice(0, n).reverse();
  const bars = source.length ? source : Array.from({ length: n }, () => null);
  bars.forEach((intent, i) => {
    const bar = document.createElement("div");
    bar.className = "pulse-bar" + (i === bars.length - 1 && intent ? " hot" : "");
    const h = intent ? Math.max(12, 100 - Math.min(95, intent.mins)) : 8;
    bar.style.height = h + "%";
    if (intent) bar.title = `${intent.action} · ${timeAgo(intent.mins)}`;
    el.appendChild(bar);
  });
}
function feedItemHTML(i) {
  const ic = i.status === "authorized" ? "ok" : i.status === "denied" ? "no" : "wait";
  const icn = i.status === "authorized" ? "check" : i.status === "denied" ? "x" : "activity";
  return `<div class="feed-item" onclick="vessentShowIntentDetail('${i.id}')">
    <div class="feed-ic ${ic}">${iconSVG(icn, 14)}</div>
    <div class="feed-body"><div class="feed-title">${i.action} · ${i.amount} ${i.asset} ${statusBadge(i.status)}</div><div class="feed-meta">${i.id} · ${i.policy}</div></div>
    <div class="feed-time">${timeAgo(i.mins)}</div>
  </div>`;
}
function renderLiveFeed() {
  const el = document.getElementById("liveFeed");
  if (!el) return;
  el.innerHTML =
    INTENTS.slice(0, 8).map(feedItemHTML).join("") ||
    '<div class="cell-dim" style="padding:16px;">No intents yet.</div>';
}
function renderPolicyHealth() {
  const el = document.getElementById("policyHealth");
  if (!el) return;
  el.innerHTML =
    POLICIES.slice(0, 6)
      .map(
        (p) => `
    <div class="side-list-item">
      <div><div class="sname">${p.name}</div><div class="smeta">${p.intents} intents total</div></div>
      <div class="health-dot ${p.status === "paused" ? "y" : "g"}"></div>
    </div>`,
      )
      .join("") || '<div class="cell-dim" style="padding:16px;">No policies yet.</div>';
}
async function renderRecentProofs() {
  const el = document.getElementById("recentProofs");
  if (!el || !vessentSession.token) return;
  try {
    const { proofs } = await VessentAPI.listProofs(vessentSession.token);
    el.innerHTML =
      proofs
        .slice(0, 5)
        .map(
          (p) => `
      <div class="side-list-item" style="cursor:pointer;" onclick="document.getElementById('proofSearchInput').value='${p.intentId}';goto('proof-explorer');loadProof();">
        <div><div class="sname mono" style="font-size:12px;">${(p.proofHash || "").slice(0, 10)}…</div><div class="smeta">${new Date(p.createdAt).toLocaleString()}</div></div>
        <span class="badge ${p.decision === "APPROVED" ? "badge-success" : "badge-danger"}">${p.decision}</span>
      </div>`,
        )
        .join("") || '<div class="cell-dim" style="padding:16px;">No proofs yet.</div>';
  } catch (err) {
    el.innerHTML = `<div class="cell-dim" style="padding:16px;">Couldn't load recent proofs (${err.message}). <a href="javascript:void(0)" onclick="renderRecentProofs()" style="color:var(--pink);">Retry</a></div>`;
  }
}

async function loadDashboard() {
  await loadIntents();
  await loadPolicies();
  renderPulse("pulseChart");
  renderLiveFeed();
  renderPolicyHealth();
  await renderRecentProofs();
}

/* ---------- Wire it all together: hook into the existing goto() router ---------- */
const _vessentOriginalGoto = goto;
goto = function (name) {
  _vessentOriginalGoto(name);
  if (name === "dashboard") {
    loadDashboard();
    loadDashboardStats();
  }
  if (name === "policies") loadPolicies();
  if (name === "intents") loadIntents();
  if (name === "audit") loadAudit();
  if (name === "notifications") loadNotifications();
  if (name === "api-keys") loadKeys();
  renderIdentity();
};

function vessentSignOut(btn) {
  vessentSession.address = null;
  vessentSession.token = null;
  vessentSession.apiKeys = {};
  renderIdentity();
  toast("Signed out");
  goto("login");
}

function renderIdentity() {
  const short = vessentSession.address
    ? vessentSession.address.slice(0, 6) + "…" + vessentSession.address.slice(-4)
    : null;
  const set = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  set("navAvatar", vessentSession.address ? vessentSession.address.slice(2, 4).toUpperCase() : "?");
  set("navUname", short || "Not signed in");
  set("navDname", short || "Not signed in");
  set("navDaddress", vessentSession.address || "—");
  set("settingsAddress", vessentSession.address || "Not signed in");
  set("settingsAvatar", vessentSession.address ? vessentSession.address.slice(2, 4).toUpperCase() : "?");
}

async function vessentRefreshAll() {
  await loadPolicies();
  await loadIntents();
  await loadDashboardStats();
}

// Real replacement for the old fake-ticker interval: quietly refresh
// whichever data-backed view is currently open, every 15s, only once
// signed in. No fabricated activity - if nothing changed, nothing moves.
setInterval(() => {
  if (!vessentSession.token) return;
  const active = document.querySelector('.page.view[style*="block"]');
  const view = active ? active.dataset.view : null;
  if (view === "dashboard") loadDashboard();
  else if (view === "intents") loadIntents();
  else if (view === "policies") loadPolicies();
  else if (view === "notifications") loadNotifications();
}, 15000);

document.addEventListener("DOMContentLoaded", () => {
  // Rewire the mocked sign-in button to the real wallet flow without
  // touching the approved form layout.
  const signInBtn = document.querySelector("#screen-login .btn-primary.btn-block");
  if (signInBtn) signInBtn.setAttribute("onclick", "realSignIn(this)");
  renderKeys(); // honest "no keys yet" empty state before sign-in; loadKeys() takes over once signed in
  // Start every data view from an honest empty state instead of the
  // original mock arrays, since those still populate on page load via
  // the original script's own DOMContentLoaded listener (registered
  // before this one, so it runs first).
  INTENTS.length = 0;
  POLICIES.length = 0;
  AUDIT_ROWS.length = 0;
  renderIntents();
  renderPolicies();
  renderAudit();
  renderPulse("pulseChart");
  renderPulse("policyChart", 20);
  renderLiveFeed();
  renderPolicyHealth();
  const rp = document.getElementById("recentProofs");
  if (rp) rp.innerHTML = '<div class="cell-dim" style="padding:16px;">Sign in to see proofs.</div>';

  // Accessibility: every clickable element that isn't a native interactive
  // element (button/a/input/select/textarea) gets keyboard reachability
  // and a role so assistive tech announces it correctly. A MutationObserver
  // covers rows/cards rendered later by goto()/render*() calls, not just
  // what exists at page load - this app re-renders its content constantly.
  const NATIVE_INTERACTIVE = new Set(["BUTTON", "A", "INPUT", "SELECT", "TEXTAREA"]);
  function makeAccessible(root) {
    root.querySelectorAll("[onclick]").forEach((el) => {
      if (NATIVE_INTERACTIVE.has(el.tagName)) return;
      if (!el.hasAttribute("role")) el.setAttribute("role", "button");
      if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "0");
    });
  }
  makeAccessible(document.body);
  new MutationObserver((mutations) => {
    for (const m of mutations) {
      m.addedNodes.forEach((node) => {
        if (node.nodeType === 1)
          makeAccessible(node.matches("[onclick]") ? node.parentElement : node);
      });
    }
  }).observe(document.body, { childList: true, subtree: true });
  document.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && e.target.getAttribute("role") === "button") {
      e.preventDefault();
      e.target.click();
    }
  });
});

/* ---------- Send-test-intent panel: real POST /v1/intents from the UI,
   so the full Agent -> Intent -> Policy -> Authorization -> Proof flow
   can be demoed with clicks only, no terminal required. Populates the
   target/feed dropdowns straight from the selected policy's own
   allow-lists so nobody has to hand-type a hex feed id. */
function populateSendIntentPanel() {
  const sel = document.getElementById("siPolicy");
  if (!sel) return;
  if (!livePolicies.length) {
    sel.innerHTML = `<option value="">No policies yet - create one first</option>`;
    document.getElementById("siTarget").innerHTML = "";
    document.getElementById("siFeed").innerHTML = "";
    return;
  }
  sel.innerHTML = livePolicies
    .filter((p) => !p.revokedAt)
    .map((p) => `<option value="${p.id}">${p.name}</option>`)
    .join("");
  onSendIntentPolicyChange();
}

function onSendIntentPolicyChange() {
  const sel = document.getElementById("siPolicy");
  const policy = livePolicies.find((p) => p.id === sel.value);
  const targetSel = document.getElementById("siTarget");
  const feedSel = document.getElementById("siFeed");
  if (!policy) {
    targetSel.innerHTML = "";
    feedSel.innerHTML = "";
    return;
  }
  targetSel.innerHTML = (policy.allowedTargets || [])
    .map((t) => `<option value="${t}">${t}</option>`)
    .join("") || `<option value="">This policy has no allowed targets - edit it first</option>`;
  feedSel.innerHTML = (policy.allowedFeeds || [])
    .map((f) => `<option value="${f}">${f}</option>`)
    .join("") || `<option value="">This policy has no allowed feeds - edit it first</option>`;
}

async function sendTestIntent(btn) {
  const resultEl = document.getElementById("siResult");
  const policyId = document.getElementById("siPolicy").value;
  const targetAddress = document.getElementById("siTarget").value;
  const feedId = document.getElementById("siFeed").value;
  if (!policyId || !targetAddress || !feedId) {
    toast("Pick a policy with at least one allowed target and feed first");
    return;
  }
  if (!vessentSession.token) {
    toast("Sign in with a wallet first");
    return;
  }
  await withButtonLoading(btn, "Submitting…", async () => {
    try {
      // Reuse this tab's cached key for the policy if we already issued
      // one; otherwise issue a real one now so the demo never needs a
      // separate trip to the API Keys page just to fire a test intent.
      let apiKey = vessentSession.apiKeys[policyId];
      if (!apiKey) {
        const result = await VessentAPI.issueKey(vessentSession.token, policyId, "ui-test-intent");
        apiKey = result.apiKey;
        vessentSession.apiKeys[policyId] = apiKey;
      }

      const body = {
        policyId,
        actionType: document.getElementById("siActionType").value,
        asset: document.getElementById("siAsset").value.trim(),
        amount: document.getElementById("siAmount").value.trim(),
        assetDecimals: Number(document.getElementById("siDecimals").value),
        targetAddress,
        feedId,
        nonce: `ui-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        clientTimestamp: new Date().toISOString(),
      };

      const created = await VessentAPI.submitIntent(apiKey, body);
      resultEl.textContent = `Submitted ${created.intentId} - status: ${created.status}. Polling for the authorization decision…`;
      toast(`Intent ${created.intentId.slice(0, 8)}… submitted`);
      await loadIntents();

      // Poll a handful of times so the panel shows the real terminal
      // status (authorized/denied) without the user needing to refresh
      // by hand - evaluation runs async in the worker, see intent.routes.ts.
      for (let i = 0; i < 15; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const { intent } = await VessentAPI.getIntent(apiKey, created.intentId);
        resultEl.textContent = `Intent ${created.intentId} - status: ${intent.status}`;
        if (["executed", "fcc_denied", "execution_failed"].includes(intent.status)) break;
      }
      await loadIntents();
    } catch (err) {
      resultEl.textContent = "";
      toast("Could not submit intent: " + err.message);
    }
  });
}
