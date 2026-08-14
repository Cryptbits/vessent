import { z } from "zod";

/**
 * Canonical environment schema for every Vessent service.
 * Fails fast (process exit) on missing/invalid config rather than
 * limping forward with undefined values — this is a security-sensitive
 * system and silent misconfiguration is not acceptable.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),

  API_PORT: z.coerce.number().int().positive().default(3000),
  API_HOST: z.string().default("0.0.0.0"),

  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
  SUPABASE_ANON_KEY: z.string().optional(),

  REDIS_URL: z.string().min(1, "REDIS_URL is required"),

  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  JWT_EXPIRY: z.string().default("15m"),
  API_KEY_PEPPER: z.string().min(16, "API_KEY_PEPPER must be at least 16 characters"),

  FLARE_NETWORK: z.enum(["coston2", "coston", "songbird", "flare"]).default("coston2"),
  FLARE_RPC_URL: z.string().url(),
  FLARE_CHAIN_ID: z.coerce.number().int().positive().default(114),
  DEPLOYER_PRIVATE_KEY: z.string().optional(),
  POLICY_ENGINE_ADDRESS: z.string().optional(),
  INTENT_REGISTRY_ADDRESS: z.string().optional(),
  AUTHORIZATION_MANAGER_ADDRESS: z.string().optional(),
  PROOF_REGISTRY_ADDRESS: z.string().optional(),
  FCC_INSTRUCTION_SENDER_ADDRESS: z.string().optional(),
  FCC_MODE: z.enum(["tee", "simulated"]).default("simulated"),
  /**
   * The key that plays the role AuthorizationManager.authorizedSigner
   * expects. In FCC_MODE=tee this would instead be a key held only
   * inside the TEE extension, never touching application memory; in
   * FCC_MODE=simulated (the only mode this codebase can actually run,
   * since FCC extension provisioning access is not yet generally
   * available - see the blueprint's FCC maturity note) it is an
   * ordinary environment-provided key for a clearly-labeled software
   * stand-in signer service.
   */
  SIGNER_PRIVATE_KEY: z.string().optional(),

  FDC_VERIFIER_URL: z.string().url().optional(),
  FDC_DA_LAYER_URL: z.string().url().optional(),
  FDC_API_KEY: z.string().optional(),

  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(10),

  METRICS_PORT: z.coerce.number().int().positive().default(9100),
});

export type Env = z.infer<typeof envSchema>;

let cachedEnv: Env | undefined;

/**
 * Loads and validates process.env once per process. Subsequent calls
 * return the cached, validated object instead of re-parsing.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  if (cachedEnv) return cachedEnv;

  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    // eslint-disable-next-line no-console
    console.error(`Invalid environment configuration:\n${issues}`);
    throw new Error("Environment validation failed. See stderr for details.");
  }

  cachedEnv = parsed.data;
  return cachedEnv;
}

/** Test-only helper to reset the cache between test files. */
export function __resetEnvCacheForTests(): void {
  cachedEnv = undefined;
}
