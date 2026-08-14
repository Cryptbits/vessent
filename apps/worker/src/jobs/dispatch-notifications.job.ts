import type { NotificationRepository, NotificationRow } from "@vessent/db";
import type { Logger } from "@vessent/shared";

const MAX_ATTEMPTS = 5;
const DELIVERY_TIMEOUT_MS = 5_000;

export interface DispatchNotificationsDeps {
  notifications: NotificationRepository;
  logger: Logger;
  /** Injectable for tests; defaults to the global fetch. */
  deliver?: (url: string, payload: unknown) => Promise<void>;
}

async function defaultDeliver(url: string, payload: unknown): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Webhook endpoint responded with HTTP ${res.status}`);
    }
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Delivers every undelivered notification. A denied intent or execution
 * failure is the highest-value signal Vessent produces (blueprint Step
 * 15) and must never be silently swallowed - notifications without a
 * webhook_url are still marked delivered immediately (there is nowhere
 * to send them; the row itself, queryable via the API, is the delivery
 * mechanism for polling-style clients). Notifications that fail
 * repeatedly are not retried forever - after MAX_ATTEMPTS the failure
 * is logged loudly rather than looping indefinitely.
 */
export async function runDispatchNotificationsJob(deps: DispatchNotificationsDeps): Promise<{
  delivered: number;
  failed: number;
}> {
  const { notifications, logger } = deps;
  const deliver = deps.deliver ?? defaultDeliver;

  const pending = await notifications.listUndelivered();
  let delivered = 0;
  let failed = 0;

  for (const notification of pending) {
    if (!notification.webhookUrl) {
      await notifications.markDelivered(notification.id);
      delivered++;
      continue;
    }

    try {
      await deliver(notification.webhookUrl, buildPayload(notification));
      await notifications.markDelivered(notification.id);
      delivered++;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await notifications.recordFailedAttempt(notification.id, message);
      failed++;

      if (notification.attemptCount + 1 >= MAX_ATTEMPTS) {
        logger.error(
          { notificationId: notification.id, attempts: notification.attemptCount + 1 },
          "notification delivery permanently failed after max attempts",
        );
      } else {
        logger.warn(
          { notificationId: notification.id, err: message },
          "notification delivery failed, will retry",
        );
      }
    }
  }

  return { delivered, failed };
}

function buildPayload(notification: NotificationRow): unknown {
  return {
    type: notification.notificationType,
    intentId: notification.intentId,
    payload: notification.payload,
  };
}
