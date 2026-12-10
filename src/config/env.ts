import { existsSync } from 'node:fs';
import { z } from 'zod';

/**
 * Every environment variable the app reads, validated once at startup (CLAUDE.md: Zod at every boundary).
 *
 * AI provider keys are deliberately optional: the app must start, and fake AI mode must work,
 * without any key. Real AI is only checked when it is actually used (see core/llm/config.ts).
 */
const boolFromString = z.enum(['true', 'false']).transform((v) => v === 'true');

const postgresUrl = z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgres:// connection string');

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  // App queries run as the restricted app role; migrations run as the owner role (SPEC §16.7, D19).
  // Both must be Neon's DIRECT connection string, never the pooled one (SPEC §16).
  DATABASE_URL: postgresUrl,
  DATABASE_URL_MIGRATIONS: postgresUrl,

  SESSION_SECRET: z.string().min(32, 'must be at least 32 characters'),
  VISITOR_HASH_SALT: z.string().min(16, 'must be at least 16 characters'),

  // The worker runs inside the web process on Render Free (SPEC §5.1).
  RUN_WORKER_IN_API: boolFromString.default(true),

  // Reverse-proxy hops to trust for the client IP. Never "trust everything" (PLAN P7).
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),

  // Optional. Unset means real AI is unavailable and only fake mode can be used.
  LLM_PROVIDER: z.enum(['gemini', 'groq']).optional(),
  GEMINI_API_KEY: z.string().min(1).optional(),
  GROQ_API_KEY: z.string().min(1).optional(),
  GROQ_MODEL: z.string().min(1).default('openai/gpt-oss-120b'),
  // The provider's free requests per day for the model (Groq's x-ratelimit-limit-requests header said
  // 1000 on 10 Dec 2026). Default 100: SPEC §12.2 plans for Groq's reported cut to 100 from 14 Dec.
  GROQ_REQUESTS_PER_DAY: z.coerce.number().int().min(1).default(100),
  // Tokens per minute for the model (x-ratelimit-limit-tokens: 8000 on 10 Dec 2026).
  GROQ_TOKENS_PER_MINUTE: z.coerce.number().int().min(1000).default(8000),
});

export type Env = z.infer<typeof envSchema>;

/** Parses and validates the environment. Throws one readable error listing every problem. */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  // Treat empty strings as "not set", so an empty optional key in .env doesn't fail validation.
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v !== ''));
  const result = envSchema.safeParse(cleaned);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment variables:\n${problems}`);
  }
  return result.data;
}

/**
 * Loads a local .env file into process.env if one exists. Used for local development only;
 * on Render there is no .env file and variables come from the dashboard.
 */
export function loadDotEnvIfPresent(path = '.env'): void {
  if (existsSync(path)) {
    process.loadEnvFile(path);
  }
}
