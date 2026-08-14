import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { createPool, runMigrations, NotificationRepository, type DbPool } from "@vessent/db";
import { createLogger } from "@vessent/shared";
import { runDispatchNotificationsJob } from "./dispatch-notifications.job.js";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:5432/vessent";
const logger = createLogger({ level: "silent", service: "worker-test" });

let pool: DbPool;
let notifications: NotificationRepository;

beforeAll(async () => {
  await runMigrations(DATABASE_URL);
  pool = createPool(DATABASE_URL);
  notifications = new NotificationRepository(pool);
});

afterAll(async () => {
  await pool.end();
});

describe("runDispatchNotificationsJob", () => {
  it("delivers a notification with a webhook URL via the injected deliver function", async () => {
    const clientId = `client-${randomBytes(4).toString("hex")}`;
    await notifications.enqueue({
      clientId,
      notificationType: "intent.denied",
      webhookUrl: "https://example.com/webhook",
      payload: { reason: "EXCEEDS_MAX_TRADE_SIZE" },
    });

    const deliver = vi.fn().mockResolvedValue(undefined);
    const { delivered, failed } = await runDispatchNotificationsJob({
      notifications,
      logger,
      deliver,
    });

    expect(delivered).toBeGreaterThanOrEqual(1);
    expect(failed).toBe(0);
    expect(deliver).toHaveBeenCalledWith(
      "https://example.com/webhook",
      expect.objectContaining({ type: "intent.denied" }),
    );

    const stillUndelivered = await notifications.listUndelivered();
    expect(stillUndelivered.some((n) => n.clientId === clientId)).toBe(false);
  });

  it("marks a notification with no webhook URL as delivered immediately (row itself is the delivery mechanism)", async () => {
    const clientId = `client-${randomBytes(4).toString("hex")}`;
    await notifications.enqueue({
      clientId,
      notificationType: "intent.approved",
      payload: { intentId: "some-intent" },
    });

    const deliver = vi.fn();
    const { delivered } = await runDispatchNotificationsJob({ notifications, logger, deliver });

    expect(delivered).toBeGreaterThanOrEqual(1);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("records a failed attempt without throwing when delivery fails, and does not mark it delivered", async () => {
    const clientId = `client-${randomBytes(4).toString("hex")}`;
    await notifications.enqueue({
      clientId,
      notificationType: "execution.failed",
      webhookUrl: "https://example.com/broken-webhook",
      payload: { reason: "nonce collision" },
    });

    const deliver = vi.fn().mockRejectedValue(new Error("connection refused"));
    const { failed } = await runDispatchNotificationsJob({ notifications, logger, deliver });

    expect(failed).toBeGreaterThanOrEqual(1);

    const stillUndelivered = await notifications.listUndelivered();
    const match = stillUndelivered.find((n) => n.clientId === clientId);
    expect(match).toBeDefined();
    expect(match?.attemptCount).toBeGreaterThanOrEqual(1);
    expect(match?.lastError).toContain("connection refused");
  });
});
