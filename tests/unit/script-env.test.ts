import { describe, expect, it } from 'vitest';
import { urlProblem } from '../../src/config/script-env.js';

// Placeholder URLs only (no real hosts or passwords).
const NEON_DIRECT =
  'postgresql://neondb_owner:pw@ep-cool-name-123.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full';
const NEON_POOLED =
  'postgresql://neondb_owner:pw@ep-cool-name-123-pooler.ap-southeast-1.aws.neon.tech/neondb';
const LOCAL = 'postgresql://app_user:pw@localhost:5432/agentcompiler_dev';

describe('database scripts can only reach the database they were pointed at', () => {
  it('.env.neon: accepts a Neon direct endpoint, refuses pooled and non-Neon hosts', () => {
    expect(urlProblem('DATABASE_URL', NEON_DIRECT, 'neon')).toBeNull();
    expect(urlProblem('DATABASE_URL', NEON_POOLED, 'neon')).toMatch(/pooled endpoint/);
    expect(urlProblem('DATABASE_URL', LOCAL, 'neon')).toMatch(/not a Neon host/);
  });

  it('.env (local): refuses any Neon URL', () => {
    expect(urlProblem('DATABASE_URL', LOCAL, 'local')).toBeNull();
    expect(urlProblem('DATABASE_URL', NEON_DIRECT, 'local')).toMatch(/points at Neon/);
  });

  it('never repeats the value in its message', () => {
    for (const msg of [
      urlProblem('DATABASE_URL', 'not a url with secret-pw', 'neon'),
      urlProblem('DATABASE_URL', NEON_POOLED, 'neon'),
      urlProblem('DATABASE_URL', NEON_DIRECT, 'local'),
      urlProblem('DATABASE_URL', undefined, 'neon'),
    ]) {
      expect(msg).not.toMatch(/secret-pw|pw@|neon\.tech\//);
    }
  });
});
