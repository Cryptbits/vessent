# Vessent

Policy-gated, provable authorization for autonomous software. Full product docs are in [`docs/`](./docs/README.md); this file is just the "get it running" path.

## Run it locally (verified, this is the path to trust)

```
pnpm install
./scripts/dev-up.sh
```

That's it - one command, and it requires a `.env` to already exist (it will not create one for you - see below). It reads whatever is already in your `.env` and adapts: if `FLARE_RPC_URL`/`DATABASE_URL` point at `localhost`/`127.0.0.1`, it kills anything already running from a previous attempt on those ports, then checks that a local Postgres (db `vessent`, user `postgres`/`postgres`) and Redis are already up and reachable - if they're not, it stops and prints the exact one-time setup commands to run yourself (it deliberately never runs `sudo` or edits system config on your behalf). It then starts (or verifies) a local throwaway Hardhat chain and rewrites `.env` with whatever contract addresses actually get deployed on that run. If your `.env` instead points at a real Coston2 RPC and a real hosted database (e.g. Supabase), **it will not touch local Postgres or deploy/overwrite anything** - it tests your real database connection and verifies your configured contract addresses actually have code deployed at them on-chain, then starts the app against your real infrastructure as-is. Logs land in `.dev-logs/`. When you're done: `./scripts/dev-down.sh`.

First time only: `cp .env.local-testing.example .env` (local fake chain + local Postgres) or `cp .env.example .env` and fill in every value (real Coston2 + a real database).

Open `http://127.0.0.1:8080/index.html` once it says "Everything is up."

**Manual step-by-step** (only if you need to understand or customize what's happening, or the script fails on your system) is in [`docs/TECHNICAL.md`](./docs/TECHNICAL.md) - every command in it was actually run, including a real end-to-end pass (wallet sign-in → policy → intent → on-chain FTSO check → authorization → execution → on-chain proof → on-chain verification).

## Docker

Not used. There's no Docker dependency anywhere in this project - `dev-up.sh` runs Postgres/Redis natively and a local Hardhat chain directly, which is faster to iterate on and was the only path ever actually verified working.

## What's in this repo

```
apps/api             Fastify HTTP API (auth, policies, intents, audit, notifications, proofs)
apps/worker           Background jobs: intent evaluation, FDC polling, notifications, expiry
apps/web              The approved 20-screen frontend (index.html) + vessent-live.js, the real API integration layer
packages/contracts    PolicyEngine, IntentRegistry, AuthorizationManager, ProofRegistry (Solidity, Hardhat)
packages/db           Postgres schema, migrations, repositories
packages/shared        Domain types, config, logging, crypto utils
docs/                  Full documentation: architecture, Flare integration, judge guide, API reference, submission materials
```

## Deploying for real (Coston2, not local)

Use `.env.example` (not `.env.local-testing.example`) as the template, set `FLARE_RPC_URL`/`DEPLOYER_PRIVATE_KEY` to a funded Coston2 account, deploy contracts with `pnpm --filter @vessent/contracts exec hardhat run scripts/deploy.ts --network coston2`, fill in the resulting addresses, then run the same build/migrate/start sequence as the local path above. This wasn't executed in this session - see `docs/README.md` for why - but no code changes are needed to do it, only configuration.
