import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { loadEnv, isAppError } from "@vessent/shared";
import { healthRoutes } from "./routes/health.js";
import { authRoutes } from "./routes/auth.routes.js";
import { policyRoutes } from "./routes/policy.routes.js";
import { intentRoutes } from "./routes/intent.routes.js";
import { auditRoutes } from "./routes/audit.routes.js";
import { notificationRoutes } from "./routes/notification.routes.js";
import { proofRoutes } from "./routes/proof.routes.js";
import envPlugin from "./plugins/env.js";
import dbPlugin from "./plugins/db.js";
import redisPlugin from "./plugins/redis.js";
import authPlugin from "./plugins/auth.js";
import chainReaderPlugin from "./plugins/chain-reader.js";

/**
 * Builds (but does not start) the Fastify instance. Kept separate from
 * server.ts so integration tests can build an app instance without
 * binding a real port.
 *
 * Note: Fastify constructs its own pino instance from `logger` options
 * rather than accepting our `@vessent/shared` createLogger() output
 * directly — Fastify's internal logger type (FastifyBaseLogger) is
 * structurally narrower than pino's full Logger type (e.g. it omits
 * `msgPrefix`), so passing a hand-built pino instance in breaks Fastify's
 * own route-level type inference. The redaction/formatting config is
 * duplicated here to keep output shape consistent with the shared
 * logger used by the worker and other non-Fastify services.
 */
export function buildApp(): FastifyInstance {
  const env = loadEnv();

  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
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
      transport:
        env.NODE_ENV === "development"
          ? { target: "pino-pretty", options: { colorize: true, translateTime: "SYS:standard" } }
          : undefined,
    },
    trustProxy: true,
  });

  app.register(cors, {
    origin: true, // reflects the request's Origin - the prototype is a static file/local server on an arbitrary port, not a fixed known origin
    methods: ["GET", "POST"],
    allowedHeaders: ["content-type", "authorization", "x-api-key"],
  });
  app.register(rateLimit, {
    max: env.RATE_LIMIT_MAX_REQUESTS,
    timeWindow: env.RATE_LIMIT_WINDOW_MS,
    // Per blueprint §6: rate limiting is per API key where available,
    // falling back to IP for unauthenticated routes like /health.
    keyGenerator: (req) => (req.headers["x-api-key"] as string | undefined) ?? req.ip,
  });

  app.register(swagger, {
    openapi: {
      info: {
        title: "Vessent API",
        description: "The authorization layer autonomous systems cannot bypass.",
        version: "0.1.0",
      },
      servers: [{ url: `http://${env.API_HOST}:${env.API_PORT}` }],
    },
  });
  app.register(swaggerUi, { routePrefix: "/docs" });

  app.register(envPlugin);
  app.register(dbPlugin);
  app.register(redisPlugin);
  app.register(authPlugin);
  app.register(chainReaderPlugin);

  app.register(healthRoutes);
  app.register(authRoutes);
  app.register(policyRoutes);
  app.register(intentRoutes);
  app.register(auditRoutes);
  app.register(notificationRoutes);
  app.register(proofRoutes);

  // Central error handler: AppError -> stable {code,message,details} JSON,
  // anything else -> logged, generic 500, never leaks internals to the client.
  app.setErrorHandler((err, req, reply) => {
    if (isAppError(err)) {
      req.log.warn({ err, code: err.code }, "handled application error");
      reply.status(err.httpStatus).send(err.toJSON());
      return;
    }
    // Fastify's own framework-level errors (malformed/empty JSON body,
    // payload too large, unsupported content-type, etc.) carry a real
    // statusCode and a useful message - these are client errors (4xx),
    // not server failures, and were previously being masked as 500s
    // here, which is exactly what broke every no-body POST (revoke
    // policy, revoke key) sent with a JSON content-type header, since
    // that's what the frontend's shared request helper always sends.
    const fastifyErr = err as { statusCode?: number; code?: string; message: string };
    const statusCode = fastifyErr.statusCode;
    if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
      req.log.warn({ err, code: fastifyErr.code }, "handled framework error");
      reply.status(statusCode).send({
        error: {
          code: fastifyErr.code ?? "BAD_REQUEST",
          message: fastifyErr.message,
        },
      });
      return;
    }
    req.log.error({ err }, "unhandled error");
    reply.status(500).send({
      error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred." },
    });
  });

  return app;
}
