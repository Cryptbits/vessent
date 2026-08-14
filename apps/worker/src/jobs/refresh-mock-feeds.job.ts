import type { PolicyRepository } from "@vessent/db";
import type { FlareClient } from "../blockchain/flare-client.js";
import type { createLogger } from "@vessent/shared";

type Logger = ReturnType<typeof createLogger>;

/**
 * Local-chain-only job: re-pushes every feed id referenced by an active
 * policy into the mock FTSO with a current timestamp, so a local dev/demo
 * session never falls victim to STALE_PRICE_FEED purely because time
 * passed between polling ticks. No-ops entirely (and cheaply) against a
 * real network, since flareClient.isLocalChain() gates it.
 */
export async function runRefreshLocalMockFeedsJob(deps: {
  policies: PolicyRepository;
  flareClient: FlareClient;
  logger: Logger;
}): Promise<{ refreshed: number }> {
  const { policies, flareClient, logger } = deps;
  if (!flareClient.isLocalChain()) return { refreshed: 0 };

  const feedIds = await policies.listDistinctActiveFeedIds();
  if (feedIds.length === 0) return { refreshed: 0 };

  try {
    await flareClient.refreshLocalMockFeeds(feedIds);
    return { refreshed: feedIds.length };
  } catch (err) {
    logger.warn({ err }, "failed to refresh local mock FTSO feeds - intents may see STALE_PRICE_FEED");
    return { refreshed: 0 };
  }
}
