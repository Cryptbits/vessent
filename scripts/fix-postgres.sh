#!/bin/bash
set -e
cd "$(dirname "$0")/.."

echo "=== 1. Which Postgres clusters exist and are running ==="
pg_lsclusters

# The cluster's real port - not assumed to be 5432. A second Postgres
# install on the machine claiming 5432 is a common reason a fresh
# cluster ends up on 5433 instead, which looks identical to "Postgres
# isn't running" from any tool that only ever tries 5432.
REAL_PORT=$(pg_lsclusters | awk '$1=="16" && $2=="main" {print $3}')
if [ -z "$REAL_PORT" ]; then
  REAL_PORT=$(pg_lsclusters | awk 'NR==2 {print $3}')
fi
echo "Detected real Postgres port: ${REAL_PORT:-unknown}"

echo ""
echo "=== 2. Is anything listening on that port ==="
sudo ss -ltnp | grep ":$REAL_PORT " || echo "NOTHING is listening on $REAL_PORT - Postgres may not actually be running, starting it:"
sudo service postgresql start
sleep 1

echo ""
echo "=== 3. Locate the active pg_hba.conf ==="
HBA=$(sudo -u postgres psql -tAc "show hba_file" 2>/dev/null || find /etc/postgresql -name pg_hba.conf | head -1)
echo "Using: $HBA"
sudo grep -E "^(host|local)" "$HBA"

echo ""
echo "=== 4. Force the host lines to scram-sha-256 (password auth) for 127.0.0.1 and ::1 ==="
sudo sed -i -E 's/^(host\s+all\s+all\s+127\.0\.0\.1\/32\s+)\S+/\1scram-sha-256/' "$HBA"
sudo sed -i -E 's/^(host\s+all\s+all\s+::1\/128\s+)\S+/\1scram-sha-256/' "$HBA"
grep -E "^(host|local)" "$HBA"

echo ""
echo "=== 5. Set password and ensure the vessent database exists ==="
sudo -u postgres psql -c "ALTER USER postgres PASSWORD 'postgres';"
sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='vessent'" | grep -q 1 \
  && echo "database 'vessent' already exists" \
  || sudo -u postgres createdb vessent

echo ""
echo "=== 6. Restart Postgres to apply ==="
sudo service postgresql restart
sleep 2

echo ""
echo "=== 7. Re-run the exact check dev-up.sh uses, against the REAL port ==="
if PGPASSWORD=postgres psql -U postgres -h 127.0.0.1 -p "$REAL_PORT" -d vessent -c "select 1" >/dev/null 2>&1; then
  echo "SUCCESS on port $REAL_PORT."
  if [ -f .env ] && ! grep -q ":$REAL_PORT/vessent" .env; then
    echo ""
    echo "Your .env's DATABASE_URL does NOT use port $REAL_PORT. Fixing it now:"
    sed -i -E "s#(DATABASE_URL=postgres://[^:]*:[^@]*@[^:/]*):[0-9]+(/.*)#\1:$REAL_PORT\2#" .env
    grep "^DATABASE_URL=" .env
  fi
  echo "Now run: ./scripts/dev-up.sh"
else
  echo "STILL FAILING on port $REAL_PORT - paste this whole output back so we can see the real error:"
  PGPASSWORD=postgres psql -U postgres -h 127.0.0.1 -p "$REAL_PORT" -d vessent -c "select 1"
fi
