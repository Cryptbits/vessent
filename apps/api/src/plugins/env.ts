import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { loadEnv, type Env } from "@vessent/shared";

declare module "fastify" {
  interface FastifyInstance {
    vessentEnv: Env;
  }
}

/**
 * Thin wrapper so every other plugin can declare an explicit dependency
 * on "env-plugin" (via fastify-plugin's `dependencies` option) instead
 * of each one calling loadEnv() independently. loadEnv() itself is
 * still a validated, cached singleton (see packages/shared) - this
 * plugin just exposes it through the standard Fastify decoration
 * pattern so route handlers can access `app.vessentEnv` like any other
 * dependency.
 */
export default fp(
  async function envPlugin(app: FastifyInstance) {
    app.decorate("vessentEnv", loadEnv());
  },
  { name: "env-plugin" },
);
