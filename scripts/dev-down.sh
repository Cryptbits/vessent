#!/usr/bin/env bash
# Stops everything dev-up.sh started. Safe to run even if some of these
# were never started, or already stopped.
echo "Stopping API, worker, frontend server, and local chain..."
pkill -9 -f "node apps/api/dist/server.js" 2>/dev/null || true
pkill -9 -f "node apps/worker/dist/index.js" 2>/dev/null || true
pkill -9 -f "http.server 8080" 2>/dev/null || true
pkill -9 -f "hardhat node" 2>/dev/null || true
echo "Done. Postgres and Redis are left running (they're shared system services, not per-project)."
