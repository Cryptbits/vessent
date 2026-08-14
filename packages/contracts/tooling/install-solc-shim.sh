#!/usr/bin/env bash
# Wires tooling/solc-native-shim.cjs into Hardhat's compiler cache so
# `hardhat compile` never tries to download a native solc binary from
# binaries.soliditylang.org. Useful behind a firewall/proxy that allows
# the npm registry (where the `solc` package - solc-js, pure JS/WASM -
# already comes from) but blocks that specific domain.
#
# This is one of two independent fixes for the same problem documented in
# ../../docs/KNOWN_LIMITATIONS.md: the other is sourcing a real native
# solc binary from a mirror on an allowed domain (e.g. GitHub) and
# verifying its checksum. Use whichever one your network allows; you
# don't need both.
set -euo pipefail
cd "$(dirname "$0")/.."

SOLC_VERSION="$(node -e "console.log(require('./package.json').devDependencies?.solc ?? require('./package.json').dependencies?.solc ?? '')" | tr -d '^~')"
if [ -z "$SOLC_VERSION" ]; then
  echo "ERROR: could not find a pinned 'solc' version in package.json." >&2
  exit 1
fi

PLATFORM_DIR="$HOME/.cache/hardhat-nodejs/compilers-v2/linux-amd64"
LIST_JSON="$PLATFORM_DIR/list.json"
SHIM_TARGET="$PLATFORM_DIR/solc-native-shim-installed.cjs"

mkdir -p "$PLATFORM_DIR"
cp tooling/solc-native-shim.cjs "$SHIM_TARGET"
chmod +x "$SHIM_TARGET"

LONG_VERSION="$(node "$SHIM_TARGET" --version | tr -d '\n')"
echo "==> Shim reports solc version: $LONG_VERSION"

# Hardhat only skips downloading if list.json already has an entry whose
# keccak256 matches the file at the listed path - so the "hash" here is
# computed from the actual shim script, not a real solc binary's hash.
# That's fine: Hardhat just execs whatever's at that path with
# --standard-json and reads stdout, and never inspects the binary itself
# beyond this one checksum gate.
node -e "
const fs = require('fs');
const keccak = require('$(node -e "console.log(require.resolve('keccak', { paths: [process.cwd()] }))" 2>/dev/null || find "$(cd ../.. && pwd)/node_modules/.pnpm" -maxdepth 1 -iname 'keccak@*' | head -1)/node_modules/keccak');
const data = fs.readFileSync('$SHIM_TARGET');
const hash = '0x' + keccak('keccak256').update(data).digest('hex');
const entry = {
  path: 'solc-native-shim-installed.cjs',
  version: '$SOLC_VERSION',
  build: 'shim',
  longVersion: '$LONG_VERSION',
  keccak256: hash,
  urls: [],
};
let list = { builds: [], releases: {}, latestRelease: '$SOLC_VERSION' };
if (fs.existsSync('$LIST_JSON')) {
  list = JSON.parse(fs.readFileSync('$LIST_JSON', 'utf8'));
  list.builds = list.builds.filter((b) => b.version !== '$SOLC_VERSION');
}
list.builds.push(entry);
list.releases['$SOLC_VERSION'] = entry.path;
fs.writeFileSync('$LIST_JSON', JSON.stringify(list, null, 2));
console.log('==> Wrote', '$LIST_JSON');
"

echo "==> Done. 'pnpm compile' will now use the shim instead of downloading a native binary for $SOLC_VERSION."
