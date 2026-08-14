-- 0001_init.sql
-- Vessent core schema.
-- Mirrors the domain types in packages/shared/src/types/domain.ts exactly.
-- Enum-like columns use CHECK constraints (not native Postgres ENUMs) so
-- adding a new status/reason later is a plain migration, not a type-alter.

CREATE EXTENSION IF NOT EXISTS pgcrypto; -- gen_random_uuid()

-- ---------------------------------------------------------------------
-- policies: the auditable, public rulebook an owner defines for a client
-- (an agent, a payroll job, ...) to operate under. Never contains
-- confidential data — confidentiality lives in the execution layer, not
-- the policy definition, per the blueprint's trust model.
-- ---------------------------------------------------------------------
CREATE TABLE policies (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    onchain_policy_id       BYTEA NOT NULL UNIQUE,        -- bytes32 id used on the PolicyEngine contract
    owner_address           TEXT NOT NULL,                 -- EVM address that can update/revoke this policy
    name                    TEXT NOT NULL,
    max_trade_size_usd      NUMERIC(38, 18) NOT NULL CHECK (max_trade_size_usd > 0),
    remaining_budget_usd    NUMERIC(38, 18) NOT NULL CHECK (remaining_budget_usd >= 0),
    price_staleness_seconds INTEGER NOT NULL DEFAULT 4 CHECK (price_staleness_seconds > 0),
    time_window_enabled     BOOLEAN NOT NULL DEFAULT FALSE,
    start_hour_utc          SMALLINT CHECK (start_hour_utc BETWEEN 0 AND 23),
    end_hour_utc            SMALLINT CHECK (end_hour_utc BETWEEN 0 AND 23),
    requires_external_condition BOOLEAN NOT NULL DEFAULT FALSE,
    external_condition_url  TEXT,
    external_condition_jq   TEXT,
    active                  BOOLEAN NOT NULL DEFAULT TRUE,
    current_version_hash    BYTEA NOT NULL,                -- pins the version evaluated per Fix #10
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at              TIMESTAMPTZ
);

CREATE INDEX idx_policies_owner ON policies (owner_address);
CREATE INDEX idx_policies_active ON policies (active) WHERE active = TRUE;

-- Assets/targets are separate tables (not JSON arrays) so membership
-- checks can use a real index rather than a JSONB containment scan.
CREATE TABLE policy_allowed_feeds (
    policy_id   UUID NOT NULL REFERENCES policies (id) ON DELETE CASCADE,
    feed_id     BYTEA NOT NULL, -- bytes21 FTSO feed id
    PRIMARY KEY (policy_id, feed_id)
);

CREATE TABLE policy_allowed_targets (
    policy_id       UUID NOT NULL REFERENCES policies (id) ON DELETE CASCADE,
    target_address  TEXT NOT NULL,
    PRIMARY KEY (policy_id, target_address)
);

-- ---------------------------------------------------------------------
-- policy_versions: immutable snapshot taken every time a policy changes.
-- An intent always evaluates against the version pinned at its creation
-- time (Fix #10), never the live policy row, even if the policy owner
-- edits the policy while the intent is in flight.
-- ---------------------------------------------------------------------
CREATE TABLE policy_versions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    policy_id       UUID NOT NULL REFERENCES policies (id) ON DELETE CASCADE,
    version_hash    BYTEA NOT NULL,
    snapshot        JSONB NOT NULL, -- full policy state at this version, self-contained
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (policy_id, version_hash)
);

CREATE INDEX idx_policy_versions_policy ON policy_versions (policy_id, created_at DESC);

-- ---------------------------------------------------------------------
-- api_keys: scoped credentials. A key is bound to exactly one client_id
-- and may submit intents only against the policies explicitly listed in
-- api_key_policy_scopes (Fix: privilege escalation in the threat model).
-- ---------------------------------------------------------------------
CREATE TABLE api_keys (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    client_id       TEXT NOT NULL,
    key_hash        TEXT NOT NULL UNIQUE, -- HMAC(key, API_KEY_PEPPER), never the raw key
    label           TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at    TIMESTAMPTZ,
    revoked_at      TIMESTAMPTZ
);

CREATE INDEX idx_api_keys_client ON api_keys (client_id);

CREATE TABLE api_key_policy_scopes (
    api_key_id  UUID NOT NULL REFERENCES api_keys (id) ON DELETE CASCADE,
    policy_id   UUID NOT NULL REFERENCES policies (id) ON DELETE CASCADE,
    PRIMARY KEY (api_key_id, policy_id)
);

-- ---------------------------------------------------------------------
-- intents: the core state machine. `status` values match
-- packages/shared/src/types/domain.ts::IntentStatus exactly - if you add
-- a state there, add it here too.
-- ---------------------------------------------------------------------
CREATE TABLE intents (
    id                  UUID PRIMARY KEY, -- generated client-side via generateId() (UUIDv7), not gen_random_uuid()
    policy_id           UUID NOT NULL REFERENCES policies (id),
    policy_version_hash BYTEA NOT NULL,   -- pinned at creation time, see Fix #10
    client_id           TEXT NOT NULL,
    api_key_id          UUID NOT NULL REFERENCES api_keys (id),
    action_type         TEXT NOT NULL CHECK (action_type IN ('transfer', 'swap', 'contract_call')),
    asset               TEXT NOT NULL,
    amount              NUMERIC(78, 0) NOT NULL, -- raw on-chain integer amount (wei-equivalent), never a float
    target_address      TEXT NOT NULL,
    max_slippage_bps     INTEGER,
    deadline             TIMESTAMPTZ,
    external_condition_ref TEXT,
    nonce               TEXT NOT NULL,
    client_timestamp    TIMESTAMPTZ NOT NULL,
    status              TEXT NOT NULL DEFAULT 'pending' CHECK (
        status IN (
            'pending', 'policy_checked', 'fdc_pending', 'fdc_resolved',
            'fcc_approved', 'fcc_denied', 'executed', 'execution_failed', 'expired'
        )
    ),
    denial_reason       TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),

    -- Replay protection (Fix #2): a (policy_id, client_id, nonce) triple
    -- may be used exactly once. This is the DB-layer backstop; the
    -- IntentRegistry contract enforces the same rule on-chain.
    CONSTRAINT uq_intent_nonce UNIQUE (policy_id, client_id, nonce)
);

CREATE INDEX idx_intents_policy ON intents (policy_id, created_at DESC);
CREATE INDEX idx_intents_client ON intents (client_id, created_at DESC);
CREATE INDEX idx_intents_status ON intents (status);

-- ---------------------------------------------------------------------
-- intent_checks: one row per FTSO/FDC check performed during evaluation
-- of an intent. Kept separate from `proofs` so the dashboard's live feed
-- can render checks incrementally as they resolve, before the final
-- proof is assembled.
-- ---------------------------------------------------------------------
CREATE TABLE intent_checks (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    intent_id       UUID NOT NULL REFERENCES intents (id) ON DELETE CASCADE,
    check_type      TEXT NOT NULL CHECK (check_type IN ('FTSO', 'FDC')),
    feed_id         TEXT,
    attestation_type TEXT,
    value           TEXT,
    proof_hash      TEXT,
    passed          BOOLEAN NOT NULL,
    reason          TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_intent_checks_intent ON intent_checks (intent_id, created_at);

-- ---------------------------------------------------------------------
-- proofs: the final AuthorizationProof per intent. `proof_hash` is what
-- gets anchored on-chain via ProofRegistry.anchorProof; the dashboard
-- only renders a proof as "verified" once it confirms this hash matches
-- the on-chain value (Fix #9 - protects against a DB operator silently
-- editing history).
-- ---------------------------------------------------------------------
CREATE TABLE proofs (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    intent_id           UUID NOT NULL UNIQUE REFERENCES intents (id) ON DELETE CASCADE,
    policy_id           UUID NOT NULL REFERENCES policies (id),
    policy_version_hash BYTEA NOT NULL,
    code_hash           BYTEA NOT NULL,       -- FCC extension code hash (or simulated-signer build hash)
    attestation_mode    TEXT NOT NULL CHECK (attestation_mode IN ('tee', 'simulated')),
    decision            TEXT NOT NULL CHECK (decision IN ('APPROVED', 'DENIED')),
    reason              TEXT,
    checks_snapshot     JSONB NOT NULL,       -- denormalized copy of intent_checks at proof time
    proof_hash          TEXT NOT NULL,        -- keccak256 of the canonical proof JSON, anchored on-chain
    onchain_tx_hash      TEXT,                 -- ProofRegistry.anchorProof transaction hash, once confirmed
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_proofs_policy ON proofs (policy_id, created_at DESC);

-- ---------------------------------------------------------------------
-- executions: distinct from proofs/decisions per Fix #5 - "the system
-- said yes but the chain said no" must be queryable separately from a
-- policy denial.
-- ---------------------------------------------------------------------
CREATE TABLE executions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    intent_id       UUID NOT NULL UNIQUE REFERENCES intents (id) ON DELETE CASCADE,
    tx_hash         TEXT,
    status          TEXT NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'broadcast', 'confirmed', 'failed')
    ),
    confirmations   INTEGER NOT NULL DEFAULT 0,
    error_message   TEXT,
    retry_count     INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------
-- audit_events: append-only log of every state transition. Never
-- updated or deleted; the API/worker only ever INSERTs here.
-- ---------------------------------------------------------------------
CREATE TABLE audit_events (
    id              BIGSERIAL PRIMARY KEY,
    intent_id       UUID REFERENCES intents (id) ON DELETE CASCADE,
    policy_id       UUID REFERENCES policies (id),
    event_type      TEXT NOT NULL, -- e.g. 'intent.created', 'policy.updated', 'intent.denied'
    payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_audit_events_intent ON audit_events (intent_id, created_at);
CREATE INDEX idx_audit_events_type ON audit_events (event_type, created_at DESC);

-- ---------------------------------------------------------------------
-- notifications: outbound webhook dispatch log. A denied intent is the
-- highest-value signal Vessent produces and must never be silently
-- swallowed (blueprint Step 15).
-- ---------------------------------------------------------------------
CREATE TABLE notifications (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    client_id       TEXT NOT NULL,
    intent_id       UUID REFERENCES intents (id) ON DELETE CASCADE,
    notification_type TEXT NOT NULL CHECK (
        notification_type IN ('intent.approved', 'intent.denied', 'execution.failed', 'execution.confirmed')
    ),
    webhook_url     TEXT,
    payload         JSONB NOT NULL,
    delivered_at    TIMESTAMPTZ,
    attempt_count   INTEGER NOT NULL DEFAULT 0,
    last_error      TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_notifications_undelivered ON notifications (created_at) WHERE delivered_at IS NULL;

-- ---------------------------------------------------------------------
-- trigger: keep updated_at current on the tables that are mutated
-- in place (policies, intents, executions). Append-only tables
-- (audit_events, intent_checks, notifications, proofs) intentionally
-- have no updated_at.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_policies_updated_at BEFORE UPDATE ON policies
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_intents_updated_at BEFORE UPDATE ON intents
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER trg_executions_updated_at BEFORE UPDATE ON executions
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
