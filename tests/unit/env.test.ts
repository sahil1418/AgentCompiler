import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { AppError } from '../../src/core/errors.js';
import { requireRealAiConfig } from '../../src/core/llm/config.js';

const minimal = {
  DATABASE_URL: 'postgres://app_user:x@localhost:5432/agentcompiler_dev',
  DATABASE_URL_MIGRATIONS: 'postgres://owner:x@localhost:5432/agentcompiler_dev',
  SESSION_SECRET: 'a'.repeat(32),
  VISITOR_HASH_SALT: 'b'.repeat(16),
};

describe('T-INFRA-04 the app starts without an AI key; real AI fails clearly when used', () => {
  it('accepts an environment with no AI provider or keys', () => {
    const env = loadEnv(minimal);
    expect(env.LLM_PROVIDER).toBeUndefined();
    expect(env.RUN_WORKER_IN_API).toBe(true);
    expect(env.PORT).toBe(3000);
  });

  it('treats empty AI variables (as left in .env) as not set', () => {
    const env = loadEnv({ ...minimal, LLM_PROVIDER: '', GEMINI_API_KEY: '' });
    expect(env.LLM_PROVIDER).toBeUndefined();
  });

  it('throws REAL_AI_NOT_CONFIGURED when real AI is requested without a provider', () => {
    const env = loadEnv(minimal);
    expect(() => requireRealAiConfig(env)).toThrowError(AppError);
    try {
      requireRealAiConfig(env);
    } catch (err) {
      expect((err as AppError).code).toBe('REAL_AI_NOT_CONFIGURED');
      expect((err as AppError).httpStatus).toBe(409);
    }
  });

  it('throws REAL_AI_NOT_CONFIGURED when the provider is set but its key is missing', () => {
    const env = loadEnv({ ...minimal, LLM_PROVIDER: 'groq', GEMINI_API_KEY: 'only-gemini' });
    expect(() => requireRealAiConfig(env)).toThrow(/not configured/);
  });

  it('returns the provider and key when both are set', () => {
    const env = loadEnv({ ...minimal, LLM_PROVIDER: 'gemini', GEMINI_API_KEY: 'k' });
    expect(requireRealAiConfig(env)).toEqual({ provider: 'gemini', apiKey: 'k' });
  });
});

describe('environment validation', () => {
  it('lists every missing required variable in one error', () => {
    expect(() => loadEnv({})).toThrowError(/DATABASE_URL[\s\S]*SESSION_SECRET/);
  });

  it('rejects a non-postgres database URL and a short session secret', () => {
    expect(() => loadEnv({ ...minimal, DATABASE_URL: 'mysql://x' })).toThrow(/postgres/);
    expect(() => loadEnv({ ...minimal, SESSION_SECRET: 'short' })).toThrow(/SESSION_SECRET/);
  });
});
