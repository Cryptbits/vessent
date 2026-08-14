import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";

declare module "fastify" {
  interface FastifyInstance {
    redis: Redis;
  }
}

export default fp(
  async function redisPlugin(app: FastifyInstance) {
    const redis = new Redis(app.vessentEnv.REDIS_URL, {
      maxRetriesPerRequest: 3,
      lazyConnect: false,
    });

    redis.on("error", (err: Error) => {
      app.log.error({ err }, "redis connection error");
    });

    app.decorate("redis", redis);

    app.addHook("onClose", async () => {
      redis.disconnect();
    });
  },
  { name: "redis-plugin", dependencies: ["env-plugin"] },
);
