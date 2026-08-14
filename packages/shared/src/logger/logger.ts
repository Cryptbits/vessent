import pino from "pino";
import type { Logger } from "pino";

export interface LoggerOptions {
  level: string;
  service: string;
  pretty?: boolean;
}

/**
 * Creates a namespaced, structured logger. Every service in the system
 * (api, worker, contracts scripts) should call this once at startup and
 * pass the resulting logger through dependency injection rather than
 * importing a global singleton — this keeps request-scoped child loggers
 * (with intent_id / trace_id bindings) cheap and explicit.
 */
export function createLogger(options: LoggerOptions): Logger {
  const { level, service, pretty = false } = options;

  return pino({
    level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        "req.headers.authorization",
        "*.apiKey",
        "*.api_key",
        "*.privateKey",
        "*.private_key",
        "*.jwt",
        "*.password",
      ],
      censor: "[REDACTED]",
    },
    transport: pretty
      ? {
          target: "pino-pretty",
          options: { colorize: true, translateTime: "SYS:standard" },
        }
      : undefined,
  });
}

export type { Logger };
