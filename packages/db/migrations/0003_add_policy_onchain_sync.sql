-- 0003_add_policy_onchain_sync.sql
-- Phase 4 left a real gap: POST /v1/policies persists to the DB but
-- never calls PolicyEngine.createPolicy on-chain, so evaluateIntent's
-- on-chain calls only worked in tests/scripts that created the on-chain
-- policy by hand. This migration adds the tracking columns a worker job
-- needs to close that gap asynchronously (consistent with every other
-- chain interaction living in the worker, not the API).

ALTER TABLE policies
    ADD COLUMN onchain_synced_at TIMESTAMPTZ,
    ADD COLUMN onchain_sync_tx_hash TEXT,
    ADD COLUMN onchain_sync_error TEXT;

COMMENT ON COLUMN policies.onchain_synced_at IS
    'Set once PolicyEngine.createPolicy has been confirmed on-chain for this policy. NULL means the sync job has not yet succeeded for it.';

CREATE INDEX idx_policies_unsynced ON policies (created_at) WHERE onchain_synced_at IS NULL;
