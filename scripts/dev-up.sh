#!/usr/bin/env bash
# Starts the app using whatever is already configured in .env.
# Safe against BOTH local test setups and real remote infra (Coston2 +
# a hosted Postgres like Supabase) - it never overwrites real deployed
# contract addresses or forces a local database if .env already points
# somewhere else. It only manages local Postgres/local Hardhat when your
# own .env is actually pointing at localhost/127.0.0.1.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
LOG_DIR="$ROOT/.dev-logs"
mkdir -p "$LOG_DIR"

if [ ! -f .env ]; then
  echo "ERROR: No .env found. This script will not create one for you." >&2
  echo "Choose one, then re-run:" >&2
  echo "  Local fake chain + local Postgres:  cp .env.local-testing.example .env" >&2
  echo "  Real Coston2 + a real database:     cp .env.example .env   (then fill in every value)" >&2
  exit 1
fi
set -a
# shellcheck disable=SC1091
. ./.env
set +a

IS_LOCAL_CHAIN=false
case "${FLARE_RPC_URL:-}" in
  *127.0.0.1*|*localhost*) IS_LOCAL_CHAIN=true ;;
esac
IS_LOCAL_DB=false
case "${DATABASE_URL:-}" in
  *127.0.0.1*|*localhost*) IS_LOCAL_DB=true ;;
esac

echo "==> Config detected: chain=$([ "$IS_LOCAL_CHAIN" = true ] && echo local || echo "remote ($FLARE_RPC_URL)"), database=$([ "$IS_LOCAL_DB" = true ] && echo local || echo remote)"

echo "==> Stopping anything already running from a previous attempt"
pkill -9 -f "node apps/api/dist/server.js" 2>/dev/null || true
pkill -9 -f "node apps/worker/dist/index.js" 2>/dev/null || true
pkill -9 -f "http.server 8080" 2>/dev/null || true
if [ "$IS_LOCAL_CHAIN" = true ]; then
  pkill -9 -f "hardhat node" 2>/dev/null || true
fi
sleep 1

if [ "$IS_LOCAL_DB" = true ]; then
  echo "==> Local database configured - checking Postgres and Redis are already up (this script will not use sudo or touch system config)"
  redis-server --daemonize yes >/dev/null 2>&1 || true
  sleep 1

  # Read the actual port out of DATABASE_URL instead of assuming 5432 -
  # a second Postgres install on the machine can push the real cluster
  # onto a different port (5433, etc), and connecting to the wrong port
  # looks identical to "Postgres isn't running" from psql's error alone.
  DB_PORT="$(printf '%s' "$DATABASE_URL" | sed -n -E 's#.*://[^:]*:[^@]*@[^:/]*:([0-9]+)/.*#\1#p')"
  DB_PORT="${DB_PORT:-5432}"

  if ! PGPASSWORD=postgres psql -U postgres -h 127.0.0.1 -p "$DB_PORT" -d vessent -c "select 1" >/dev/null 2>&1; then
    echo "ERROR: can't connect to local Postgres as user 'postgres' (password 'postgres') on db 'vessent', port $DB_PORT." >&2
    echo "This script does not run sudo or modify system files. Set it up yourself, once, with:" >&2
    echo "  sudo service postgresql start" >&2
    echo "  sudo -u postgres psql -c \"ALTER USER postgres PASSWORD 'postgres';\"" >&2
    echo "  sudo -u postgres createdb vessent" >&2
    echo "If that still fails to connect over TCP, check what port your cluster is actually on with 'pg_lsclusters' -" >&2
    echo "if it's not $DB_PORT, either change DATABASE_URL in .env to match, or edit /etc/postgresql/*/main/postgresql.conf's 'port' setting to $DB_PORT and restart." >&2
    echo "If the port is right but it still fails, your pg_hba.conf may require 'peer' auth for localhost;" >&2
    echo "edit the 127.0.0.1/32 and ::1/128 'host' lines to 'scram-sha-256' and reload: sudo service postgresql reload" >&2
    echo "Then re-run this script." >&2
    exit 1
  fi

  if ! redis-cli ping >/dev/null 2>&1; then
    echo "ERROR: Redis isn't responding. Install/start it yourself: sudo apt-get install redis-server && redis-server --daemonize yes" >&2
    exit 1
  fi
else
  echo "==> Remote database configured (DATABASE_URL is not localhost) - not touching local Postgres, testing your configured connection instead"
  if ! (cd packages/db && node -e "
    const { Client } = require('pg');
    const c = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 8000 });
    c.connect().then(() => c.query('select 1')).then(() => { console.log('    connected OK'); c.end(); })
      .catch((e) => { console.error('    FAILED: ' + e.message); process.exit(1); });
  ") 2>&1; then
    echo "ERROR: could not connect to DATABASE_URL. Double check it's the real connection string from your Postgres/Supabase dashboard (Settings -> Database -> Connection string), including the password, and that your IP is allowed through if there's a firewall/allowlist." >&2
    exit 1
  fi
  echo "==> Checking Redis"
  if ! redis-cli -u "${REDIS_URL:-redis://127.0.0.1:6379}" ping >/dev/null 2>&1; then
    echo "ERROR: could not reach Redis at REDIS_URL. If you're not using a hosted Redis, install it locally: sudo apt-get install redis-server && redis-server --daemonize yes" >&2
    exit 1
  fi
fi

if [ "$IS_LOCAL_CHAIN" = true ]; then
  echo "==> Starting local Hardhat chain"
  setsid nohup pnpm --filter @vessent/contracts exec hardhat node >"$LOG_DIR/hardhat-node.log" 2>&1 < /dev/null &
  disown 2>/dev/null || true
  for i in $(seq 1 45); do
    if curl -s -m 2 -X POST -H "Content-Type: application/json" \
        --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' \
        http://127.0.0.1:8545 >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done
  if ! curl -s -m 2 http://127.0.0.1:8545 >/dev/null 2>&1; then
    echo "ERROR: local Hardhat chain never came up - check $LOG_DIR/hardhat-node.log" >&2
    exit 1
  fi

  echo "==> Deploying contracts to the local chain"
  DEPLOY_OUTPUT="$(pnpm --filter @vessent/contracts exec hardhat run scripts/deploy-local-e2e.ts --network localhost 2>&1)"
  echo "$DEPLOY_OUTPUT" | tail -12
  for name in policyEngine intentRegistry authorizationManager proofRegistry; do
    addr="$(echo "$DEPLOY_OUTPUT" | grep -oP "(?<=$name: ')0x[a-fA-F0-9]{40}" || true)"
    if [ -n "$addr" ]; then
      case "$name" in
        policyEngine) sed -i "s/^POLICY_ENGINE_ADDRESS=.*/POLICY_ENGINE_ADDRESS=$addr/" .env ;;
        intentRegistry) sed -i "s/^INTENT_REGISTRY_ADDRESS=.*/INTENT_REGISTRY_ADDRESS=$addr/" .env ;;
        authorizationManager) sed -i "s/^AUTHORIZATION_MANAGER_ADDRESS=.*/AUTHORIZATION_MANAGER_ADDRESS=$addr/" .env ;;
        proofRegistry) sed -i "s/^PROOF_REGISTRY_ADDRESS=.*/PROOF_REGISTRY_ADDRESS=$addr/" .env ;;
      esac
    fi
  done
  set -a; . ./.env; set +a
  echo "==> .env updated with this run's actual local deployed addresses"
else
  echo "==> Remote chain configured (FLARE_RPC_URL is not localhost) - not deploying anything, verifying your existing contract addresses actually have code deployed at them"
  for pair in "POLICY_ENGINE_ADDRESS:$POLICY_ENGINE_ADDRESS" "INTENT_REGISTRY_ADDRESS:$INTENT_REGISTRY_ADDRESS" "AUTHORIZATION_MANAGER_ADDRESS:$AUTHORIZATION_MANAGER_ADDRESS" "PROOF_REGISTRY_ADDRESS:$PROOF_REGISTRY_ADDRESS"; do
    name="${pair%%:*}"; addr="${pair#*:}"
    if [ -z "$addr" ]; then
      echo "ERROR: $name is empty in .env." >&2
      exit 1
    fi
    code=""
    for attempt in 1 2 3 4 5; do
      code="$(curl -s -m 15 -X POST -H "Content-Type: application/json" \
        --data "{\"jsonrpc\":\"2.0\",\"method\":\"eth_getCode\",\"params\":[\"$addr\",\"latest\"],\"id\":1}" \
        "$FLARE_RPC_URL")" && [ -n "$code" ] && break
      echo "    (attempt $attempt/5 for $name failed to reach $FLARE_RPC_URL - retrying in 5s)" >&2
      sleep 5
    done
    if [ -z "$code" ]; then
      echo "ERROR: curl request to $FLARE_RPC_URL failed 5 times in a row (network unreachable, DNS failure, or timeout) while checking $name ($addr)." >&2
      echo "This means your connection to coston2-api.flare.network is down right now, not just a one-off blip. Check your network before re-running." >&2
      exit 1
    fi
    RESULT_HEX="$(printf '%s' "$code" | grep -oP '(?<="result":")0x[a-f0-9]*' || true)"
    if [ -z "$RESULT_HEX" ]; then
      echo "ERROR: RPC call for $name ($addr) did not return a usable 'result' field." >&2
      echo "Raw response from $FLARE_RPC_URL:" >&2
      echo "$code" >&2
      exit 1
    fi
    if [ "$RESULT_HEX" = "0x" ]; then
      echo "ERROR: $name ($addr) has NO contract code deployed at it on $FLARE_RPC_URL." >&2
      echo "This is the exact silent-failure bug caught earlier in local testing - the worker would 'succeed' while doing nothing. Re-check this address against your actual deployment output." >&2
      exit 1
    fi
    echo "    $name: code confirmed present on-chain"
  done
fi

echo "==> Building"
pnpm build

echo "==> Migrating database"
pnpm --filter @vessent/db run migrate

echo "==> Starting API"
setsid nohup env $(grep -v '^#' .env | grep -v '^$' | xargs) node apps/api/dist/server.js >"$LOG_DIR/api.log" 2>&1 < /dev/null &
disown 2>/dev/null || true

echo "==> Starting worker"
setsid nohup env $(grep -v '^#' .env | grep -v '^$' | xargs) node apps/worker/dist/index.js >"$LOG_DIR/worker.log" 2>&1 < /dev/null &
disown 2>/dev/null || true

echo "==> Waiting for API to become healthy"
for i in $(seq 1 30); do
  if curl -s -m 2 http://127.0.0.1:3000/health/ready 2>/dev/null | grep -q '"status":"ok"'; then
    break
  fi
  sleep 1
done
HEALTH="$(curl -s -m 3 http://127.0.0.1:3000/health/ready || echo 'UNREACHABLE')"
echo "    $HEALTH"
if ! echo "$HEALTH" | grep -q '"status":"ok"'; then
  echo "ERROR: API did not become healthy - check $LOG_DIR/api.log" >&2
  exit 1
fi

echo "==> Starting frontend static server"
cd apps/web
setsid nohup python3 -m http.server 8080 >"$LOG_DIR/web.log" 2>&1 < /dev/null &
disown 2>/dev/null || true
cd "$ROOT"
sleep 1

echo ""
echo "Everything is up:"
echo "  Frontend:  http://127.0.0.1:8080/index.html"
echo "  API:       http://127.0.0.1:3000  (health: /health/ready)"
if [ "$IS_LOCAL_CHAIN" = true ]; then
  echo "  Chain:     http://127.0.0.1:8545 (local)"
else
  echo "  Chain:     $FLARE_RPC_URL (remote - your real deployment)"
fi
echo "  Logs:      $LOG_DIR/{api,worker,hardhat-node,web}.log"
echo ""
echo "Run ./scripts/dev-down.sh to stop everything cleanly."
