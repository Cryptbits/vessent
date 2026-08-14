-- ---------------------------------------------------------------------
-- Fixes a real correctness bug: the worker's evaluator was hardcoding
-- assetDecimals=18 for every intent regardless of the actual asset,
-- which silently miscalculates the USD value PolicyEngine checks
-- against maxTradeSizeUsd18/remainingBudgetUsd18 for any non-18-decimal
-- asset (e.g. a 6-decimal stablecoin would be read as worth ~10^12x
-- more than it is). The API now requires the caller to declare the
-- asset's decimals at intent-submission time, and that value is
-- threaded through to the on-chain check instead of being assumed.
-- ---------------------------------------------------------------------
ALTER TABLE intents ADD COLUMN asset_decimals SMALLINT NOT NULL DEFAULT 18;
ALTER TABLE intents ALTER COLUMN asset_decimals DROP DEFAULT;
