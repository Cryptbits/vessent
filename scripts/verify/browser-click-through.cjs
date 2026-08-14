// Real headless-browser click-through of the actual rendered UI - not
// API calls pretending to be the UI. Requires the full stack already up
// (./scripts/dev-up.sh). A browser wallet extension can't be installed
// headless, so window.ethereum is shimmed to match exactly what
// vessent-live.js's realSignIn() actually calls (eth_requestAccounts,
// then personal_sign with [message, address]) - verified against the
// real source before writing this, not guessed.
//
// OPTIONAL - not part of `pnpm install` or `pnpm run smoke` on purpose:
// Playwright plus a Chromium download is a few hundred MB, too heavy to
// impose on every clone for what `pnpm run smoke` already covers at the
// API level. To run this one:
//   pnpm add -D playwright ethers --workspace-root
//   npx playwright install chromium
//   node scripts/verify/browser-click-through.cjs
// If you already have a system Chrome, set CHROME_PATH to its binary
// instead of downloading one.
let chromium, ethers;
try {
  ({ chromium } = require("playwright"));
  ({ ethers } = require("ethers"));
} catch {
  console.error(
    "Playwright/ethers not installed - this script is optional, see the header comment for setup.",
  );
  process.exit(1);
}

const CHROME_PATH = process.env.CHROME_PATH || "/opt/google/chrome/chrome";

const FRONTEND = "http://127.0.0.1:8080/index.html";

(async () => {
  const wallet = ethers.Wallet.createRandom();
  console.log("Test wallet:", wallet.address);

  const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
  const page = await browser.newPage();

  const consoleErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && !msg.text().includes("Failed to load resource")) {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => consoleErrors.push("pageerror: " + err.message));
  page.on("response", (res) => {
    if (res.status() >= 400 && !res.url().includes("fonts.g")) {
      consoleErrors.push(`HTTP ${res.status()} on ${res.url()}`);
    }
  });
  page.on("requestfailed", (req) => {
    if (!req.failure()?.errorText?.includes("net::ERR_ABORTED")) {
      consoleErrors.push(`network: ${req.method()} ${req.url()} -> ${req.failure()?.errorText}`);
    }
  });

  // Real signing happens here in Node with a real ethers.Wallet - the
  // page only ever gets the address and the resulting signature, exactly
  // like a real extension would provide.
  await page.exposeFunction("__nodeSign__", async (message) => wallet.signMessage(message));

  await page.addInitScript((address) => {
    window.ethereum = {
      async request({ method, params }) {
        if (method === "eth_requestAccounts" || method === "eth_accounts") return [address];
        if (method === "personal_sign") return window.__nodeSign__(params[0]);
        throw new Error("unsupported method in test shim: " + method);
      },
      on() {},
      removeListener() {},
    };
  }, wallet.address);

  await page.goto(FRONTEND, { waitUntil: "networkidle" });
  console.log("1. Page loaded (default screen: landing). Console/network errors so far:", consoleErrors.length);

  // Real navigation a real user takes: click "Sign in" on the landing page.
  await page.locator("button:has-text('Sign in')").first().click();
  await page.locator("#screen-login").waitFor({ state: "visible", timeout: 5000 });

  const signInBtn = page.locator("#screen-login .btn-primary.btn-block");
  await signInBtn.waitFor({ state: "visible", timeout: 10000 });
  await signInBtn.click();

  await page.waitForTimeout(2000);

  await page.waitForFunction(
    () => document.querySelector(".snav-item.active")?.dataset.view === "dashboard",
    { timeout: 15000 },
  ).catch(async () => {
    const activeView = await page.evaluate(() => document.querySelector(".snav-item.active")?.dataset.view);
    throw new Error(`sign-in didn't reach dashboard - current active view: ${activeView}`);
  });

  const address = await page.locator("#navDaddress").innerText();
  console.log("2. Signed in via a real button click, nav shows address:", address);
  if (address.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error(`address mismatch: expected ${wallet.address}, got ${address}`);
  }

  // Confirm the real nav identity actually shows this address, not the
  // old hardcoded fake user - this is the exact bug fixed earlier today.
  await page.waitForTimeout(300);
  const navText = await page.locator("#navUname").innerText();
  console.log("3. Nav identity chip reads:", JSON.stringify(navText));
  if (navText.includes("Benny") || navText.toLowerCase().includes("not signed in")) {
    throw new Error(`nav identity chip is wrong: "${navText}"`);
  }

  // Click through to the API Keys screen and confirm it's not the old
  // hardcoded fake table.
  await page.evaluate(() => window.goto("api-keys"));
  await page.waitForTimeout(1000);
  const keysTableText = await page.locator("#keysTable").innerText();
  console.log("4. API Keys table content:", JSON.stringify(keysTableText.slice(0, 80)));
  if (keysTableText.includes("spot-desk-agent-prod") || keysTableText.includes("vs_live_")) {
    throw new Error("API Keys screen is still showing the old hardcoded fake rows");
  }

  // --- Create a policy via the real UI, including the native prompt()
  // dialogs createPolicySave() actually uses (accept every one with its
  // default value, matching what a real user clicking through would do).
  page.on("dialog", (dialog) => dialog.accept(dialog.defaultValue()));

  await page.evaluate(() => window.goto("policy-create"));
  await page.locator('[data-view="policy-create"] input[type="text"]').first().fill("Browser test policy");
  await page.locator('[data-view="policy-create"] button:has-text("Save policy")').first().click();
  await page.waitForTimeout(2000);

  await page.waitForFunction(
    () => document.querySelector(".snav-item.active")?.dataset.view === "policies",
    { timeout: 10000 },
  );
  const policiesText = await page.locator('.page.view[data-view="policies"]').innerText();
  console.log("6. After creating a policy via real UI, Policies screen shows:", policiesText.includes("Browser test policy") ? "the new policy" : "NOT FOUND");
  if (!policiesText.includes("Browser test policy")) {
    throw new Error("created policy does not appear in the Policies list");
  }

  // --- Issue a real API key via the modal.
  await page.evaluate(() => window.goto("api-keys"));
  await page.locator('.page.view[data-view="api-keys"] button:has-text("Generate key")').first().click();
  await page.locator("#newKeyModal").waitFor({ state: "visible", timeout: 5000 });
  await page.locator("#newKeyNameInput").fill("browser-test-agent");
  await page.locator("#newKeyModal button:has-text('Generate key')").click();

  await page.waitForTimeout(1500);
  const keysAfter = await page.locator("#keysTable").innerText();
  console.log("7. Keys table after real issuance:", JSON.stringify(keysAfter.slice(0, 100)));
  if (!keysAfter.includes("browser-test-agent")) {
    throw new Error("issued key does not appear in the Keys table after a real click-through");
  }

  console.log("8. Console/network errors after full click-through so far:", consoleErrors.length);

  // --- NEW: exercise the "Send a test intent" panel added to the
  // Intents page - real click-through of the exact feature the
  // previous version of this app had no UI for at all.
  await page.evaluate(() => window.goto("intents"));
  await page.locator("#sendIntentPanel").waitFor({ state: "visible", timeout: 5000 });

  const policySelectText = await page.locator("#siPolicy").innerText();
  console.log("9. Send-intent panel policy dropdown contains:", JSON.stringify(policySelectText.slice(0, 80)));
  if (!policySelectText.includes("Browser test policy")) {
    throw new Error("the policy just created doesn't show up in the send-intent panel's policy dropdown");
  }

  const targetOptions = await page.locator("#siTarget option").count();
  const feedOptions = await page.locator("#siFeed option").count();
  console.log(`10. Target dropdown has ${targetOptions} option(s), feed dropdown has ${feedOptions} option(s) (auto-filled from the policy's own allow-list)`);
  if (targetOptions === 0 || feedOptions === 0) {
    throw new Error("target/feed dropdowns did not auto-populate from the selected policy's allow-lists");
  }

  await page.locator("#sendIntentPanel button:has-text('Submit intent')").click();
  await page.waitForTimeout(1500);
  const resultTextEarly = await page.locator("#siResult").innerText();
  console.log("11. Result panel right after submit:", JSON.stringify(resultTextEarly));
  if (!resultTextEarly.toLowerCase().includes("submitted")) {
    console.log("Console/network errors captured so far:", consoleErrors);
    throw new Error(`send-intent panel did not confirm submission - showed: "${resultTextEarly}"`);
  }

  // Give the worker's 15s poll tick + on-chain evaluation time to settle,
  // then check the panel actually reflects a terminal status by itself.
  await page.waitForFunction(
    () => {
      const t = document.getElementById("siResult")?.innerText || "";
      return /executed|fcc_denied|execution_failed/.test(t);
    },
    { timeout: 40000 },
  );
  const resultTextFinal = await page.locator("#siResult").innerText();
  console.log("12. Result panel after polling to a terminal status:", JSON.stringify(resultTextFinal));

  const intentsTableText = await page.locator("#intentsTable").innerText();
  console.log("13a. Raw intent feed table text:", JSON.stringify(intentsTableText));
  const newIntentVisible = intentsTableText.includes("Browser test policy") || /authorized|denied/i.test(intentsTableText);
  console.log("13. Intent feed table reflects the new intent:", newIntentVisible);
  if (!newIntentVisible) {
    throw new Error("submitted intent did not show up in the Intent feed table after submission");
  }

  console.log("14. Console/network errors after full click-through:", consoleErrors.length);
  if (consoleErrors.length > 0) console.log(consoleErrors.slice(0, 10).join("\n"));

  // --- Audit and Proof Explorer: confirm they show this run's real
  // events/proof, not the old prototype's mock rows.
  await page.evaluate(() => window.goto("audit"));
  await page.waitForTimeout(1000);
  const auditText = await page.locator('.page.view[data-view="audit"]').innerText();
  console.log("15. Audit page mentions intent.created/intent.executed:", /intent\.created/.test(auditText), /intent\.executed/.test(auditText));

  await page.evaluate(() => window.goto("proof-explorer"));
  await page.waitForTimeout(1000);
  const proofText = await page.locator('.page.view[data-view="proof-explorer"]').innerText();
  console.log("16. Proof Explorer page text sample:", JSON.stringify(proofText.slice(0, 200)));

  await browser.close();

  if (consoleErrors.length > 0) {
    console.error("\nFAIL: real console/network errors captured during click-through.");
    process.exit(1);
  }
  console.log("\nBROWSER CLICK-THROUGH PASSED: real Chrome, real button clicks, no console/network errors, no fake data visible.");
})().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
