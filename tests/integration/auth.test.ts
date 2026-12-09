import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '../../src/db/client.js';
import { runStandardSeed } from '../../src/seed/standard.js';
import { requireWorkspaceRole } from '../../src/server/auth/guards.js';
import { buildApp } from '../../src/server/app.js';
import { freshMigratedDatabase } from '../helpers/db.js';

// Test-only accounts for the local/CI test database (never a real password).
const OWNER = { email: 'owner@example.test', password: 'owner-test-password-1' };
const APPROVER = { email: 'approver@example.test', password: 'approver-test-password-1' };

let pool: pg.Pool;
let app: FastifyInstance;
let workspaceId: string;

async function login(creds: { email: string; password: string }, ip = '10.0.0.1'): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: creds, remoteAddress: ip });
  expect(res.statusCode).toBe(200);
  const cookie = String(res.headers['set-cookie']);
  return cookie.split(';')[0]!; // "sid=<token>"
}

beforeAll(async () => {
  pool = createPool(await freshMigratedDatabase());
  ({ workspaceId } = await runStandardSeed(createDb(pool), {
    workspaceName: 'Test',
    owner: OWNER,
    approver: APPROVER,
  }));
  app = await buildApp({
    pool,
    logLevel: 'silent',
    // Two guarded test routes, so the guards can be checked before the real workspace routes exist.
    register: (a) => {
      a.get('/api/ws/:ws/test/builder', async (req) => {
        requireWorkspaceRole(req, (req.params as { ws: string }).ws, ['builder']);
        return { ok: true };
      });
      a.get('/api/ws/:ws/test/approver', async (req) => {
        requireWorkspaceRole(req, (req.params as { ws: string }).ws, ['approver']);
        return { ok: true };
      });
    },
  });
});

afterAll(async () => {
  await app?.close();
  await pool?.end();
});

describe('seed', () => {
  it('is idempotent: running it again adds nothing', async () => {
    const count = async () =>
      (
        await pool.query(`SELECT (SELECT count(*) FROM users) AS u, (SELECT count(*) FROM memberships) AS m,
                                 (SELECT count(*) FROM orders) AS o, (SELECT count(*) FROM audit_log) AS a`)
      ).rows[0];
    const before = await count();
    await runStandardSeed(createDb(pool), { workspaceName: 'Test', owner: OWNER, approver: APPROVER });
    expect(await count()).toEqual(before);
  });
});

describe('login and sessions', () => {
  it('signs in, sets a hardened cookie, and /api/me shows workspaces and roles', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: OWNER });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);

    const me = await app.inject({
      method: 'GET',
      url: '/api/me',
      headers: { cookie: cookie.split(';')[0]! },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({
      user: { email: OWNER.email },
      isDemo: false,
      workspaces: [{ id: workspaceId, roles: ['admin', 'builder'] }],
    });
  });

  it('rejects a wrong password with 401 and writes a login_failed audit entry', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { ...OWNER, password: 'nope' },
      remoteAddress: '10.0.0.2',
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('INVALID_CREDENTIALS');
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM audit_log WHERE action = 'login_failed'`,
    );
    expect(rows[0].n).toBeGreaterThan(0);
  });

  it('writes a login audit entry on success', async () => {
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'login'`);
    expect(rows[0].n).toBeGreaterThan(0);
  });

  it('T-AUTH-03 demo users can never sign in with a password', async () => {
    const ws = await pool.query(
      `INSERT INTO workspaces (id, name, kind, expires_at) VALUES (gen_random_uuid(), 'D', 'demo', now() + interval '1 day') RETURNING id`,
    );
    await pool.query(
      `INSERT INTO users (id, email, name, demo_workspace_id) VALUES (gen_random_uuid(), 'demo-builder@demo.invalid', 'Demo', $1)`,
      [ws.rows[0].id],
    );
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'demo-builder@demo.invalid', password: 'anything-at-all' },
      remoteAddress: '10.0.0.3',
    });
    expect(res.statusCode).toBe(401);
  });

  it('logout ends the session', async () => {
    const sid = await login(OWNER, '10.0.0.4');
    const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: sid } });
    expect(out.statusCode).toBe(200);
    const me = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: sid } });
    expect(me.statusCode).toBe(401);
  });

  it('accepts only JSON bodies (no text/plain, which a cross-site form could send)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'text/plain' },
      payload: JSON.stringify(OWNER),
    });
    expect(res.statusCode).toBe(415);
  });
});

/**
 * The limit uses a fixed one-minute window from database time. 11 attempts take a few seconds (each
 * runs scrypt), so start only when at least 15 seconds are left in the current minute; otherwise the
 * attempts would be split across two windows.
 */
async function awayFromWindowEdge(): Promise<void> {
  const { rows } = await pool.query(`SELECT extract(second FROM now())::float AS s`);
  const s = rows[0].s as number;
  if (s > 45) await new Promise((r) => setTimeout(r, (61 - s) * 1000));
}

describe('login rate limit (10 per minute per client IP)', () => {
  it('blocks the 11th attempt from one IP', async () => {
    await awayFromWindowEdge();
    const attempt = () =>
      app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { ...OWNER, password: 'wrong' },
        remoteAddress: '10.9.9.9',
      });
    for (let i = 0; i < 10; i++) expect((await attempt()).statusCode).toBe(401);
    const blocked = await attempt();
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('RATE_LIMITED');
  }, 90_000);

  it('counts a faked X-Forwarded-For against the real socket IP when no proxy hop is trusted', async () => {
    for (let i = 0; i < 3; i++) {
      await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { ...OWNER, password: 'wrong' },
        remoteAddress: '10.8.8.8',
        headers: { 'x-forwarded-for': `203.0.113.${i}` },
      });
    }
    const { rows } = await pool.query(
      `SELECT key, sum(count)::int AS n FROM rate_limits WHERE bucket = 'login' AND (key = '10.8.8.8' OR key LIKE '203.0.113.%') GROUP BY key`,
    );
    expect(rows).toEqual([{ key: '10.8.8.8', n: 3 }]);
  });
});

describe('GET /api/tools', () => {
  it('lists the support tools with their JSON schemas and constraints, for signed-in users only', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/tools' })).statusCode).toBe(401);
    const sid = await login(OWNER, '10.0.2.1');
    const res = await app.inject({
      method: 'GET',
      url: '/api/tools?domain=customer_support',
      headers: { cookie: sid },
    });
    expect(res.statusCode).toBe(200);
    const tools = res.json().tools as { name: string; argsSchema: { properties: Record<string, unknown> } }[];
    expect(tools.map((t) => t.name)).toContain('create_refund');
    const refund = tools.find((t) => t.name === 'create_refund')!;
    expect(Object.keys(refund.argsSchema.properties).sort()).toEqual(['orderItemId', 'quantity', 'reason']);
  });
});

describe('T-AUTH-01 / T-AUTH-02 role and workspace guards', () => {
  it('rejects signed-out requests with 401', async () => {
    for (const url of ['/api/me', `/api/ws/${workspaceId}/test/builder`]) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    }
    expect((await app.inject({ method: 'POST', url: '/api/auth/logout' })).statusCode).toBe(401);
  });

  it('allows the right role and rejects the wrong one with 403', async () => {
    const owner = await login(OWNER, '10.0.1.1');
    const approver = await login(APPROVER, '10.0.1.2');
    const get = (url: string, cookie: string) => app.inject({ method: 'GET', url, headers: { cookie } });
    expect((await get(`/api/ws/${workspaceId}/test/builder`, owner)).statusCode).toBe(200);
    expect((await get(`/api/ws/${workspaceId}/test/approver`, owner)).statusCode).toBe(403);
    expect((await get(`/api/ws/${workspaceId}/test/approver`, approver)).statusCode).toBe(200);
    expect((await get(`/api/ws/${workspaceId}/test/builder`, approver)).statusCode).toBe(403);
  });

  it('answers 404 for a workspace the user is not a member of', async () => {
    const owner = await login(OWNER, '10.0.1.3');
    const other = await pool.query(
      `INSERT INTO workspaces (id, name) VALUES (gen_random_uuid(), 'Other') RETURNING id`,
    );
    const res = await app.inject({
      method: 'GET',
      url: `/api/ws/${other.rows[0].id}/test/builder`,
      headers: { cookie: owner },
    });
    expect(res.statusCode).toBe(404);
  });
});
