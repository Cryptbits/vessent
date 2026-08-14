#!/usr/bin/env node
/**
 * This repo's sandbox network egress allowlist does not include
 * binaries.soliditylang.org, which is where Hardhat normally downloads
 * the solc compiler binary from. This wrapper makes the solc-js compiler
 * (installed from the npm registry, which IS allowed) speak the exact
 * same CLI protocol Hardhat's NativeCompiler expects
 * (`<bin> --standard-json [--no-import-callback]`, JSON on stdin, JSON
 * on stdout), so the rest of the toolchain — Hardhat, hardhat-toolbox,
 * typechain generation — runs completely unmodified.
 *
 * This file is a local development/CI convenience only; it is not part
 * of the deployed application and has no bearing on contract behavior —
 * it only affects how the compiler binary is *located*, not what
 * bytecode it produces (solc-js and native solc share the same solc
 * compiler core for a pinned version).
 */
// This file is copied into Hardhat's global compiler cache directory
// (outside the repo tree), so `__dirname`-relative resolution and a bare
// `require("solc")` don't work here. VESSENT_SOLC_PATH lets the target
// be overridden (e.g. in a different clone location); the hardcoded
// fallback matches this repo's pnpm-resolved solc install path.
const solcPath =
  process.env.VESSENT_SOLC_PATH ??
  "/home/claude/vessent/node_modules/.pnpm/solc@0.8.27_debug@4.4.3_supports-color@8.1.1_/node_modules/solc/index.js";
const fs = require("fs");
const solc = require(solcPath);

const args = process.argv.slice(2);

if (args.includes("--version")) {
  fs.writeSync(1, solc.version() + "\n");
  process.exit(0);
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
});
process.stdin.on("end", () => {
  try {
    const output = solc.compile(input);
    // Large compilation outputs (many imported periphery contracts)
    // exceed a single pipe write; process.stdout.write() is async and
    // process.exit() right after it would truncate the output before
    // it fully flushed. fs.writeSync is synchronous and loops internally
    // until the whole buffer is written, so this is safe for any size.
    fs.writeSync(1, output);
    process.exit(0);
  } catch (err) {
    fs.writeSync(2, String(err && err.stack ? err.stack : err));
    process.exit(1);
  }
});
