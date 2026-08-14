-- 0002_add_intent_feed_id.sql
-- PolicyEngine.evaluateAndAuthorize requires a bytes21 FTSO feed id to
-- price every intent against (Technical Implementation Blueprint §2
-- Step 6). The original intents table (0001_init.sql) captured `asset`
-- (what is being transferred) but never captured *which FTSO feed*
-- prices that asset in USD for the policy's budget check - a real gap
-- surfaced only once the blockchain integration phase tried to build
-- the actual evaluateAndAuthorize call. Fixed here rather than worked
-- around in application code.

ALTER TABLE intents
    ADD COLUMN feed_id TEXT NOT NULL DEFAULT '0x000000000000000000000000000000000000000000';

ALTER TABLE intents
    ALTER COLUMN feed_id DROP DEFAULT;

COMMENT ON COLUMN intents.feed_id IS
    'Hex-encoded bytes21 FTSO feed id used to price this intent''s asset amount in USD (blueprint Step 6). Must be one of the submitting policy''s allowed feeds.';
