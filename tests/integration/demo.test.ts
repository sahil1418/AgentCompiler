import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEMO_ACTIVE_CAP } from '../../src/core/demo/create.js';
import { CUSTOMER_PRESETS } from '../../src/core/llm/fake/presets.js';
import { cleanupExpiredWorkspaces } from '../../src/core/runtime/sweep.js';
import { createDb, createPool } from '../../src/db/client.js';
import { createSession } from '../../src/db/repos/sessions.js';
import { runStandardSeed } from '../../src/seed/standard.js';
import { buildApp } from '../../src/server/app.js';
import { freshMigratedDatabase } from '../helpers/db.js';
import { drain, runtimeDeps } from '../helpers/runtime.js';

// Test-only accounts for the local/CI test database (never a real password).
const OWNER = { email: 'owner@example.test', password: 'owner-test-password-1' };
const SALT = 'test-visitor-salt-0123456789';

let pool: pg.Pool;
let app: FastifyInstance;
let standardWs: string;

/** Behind one trusted proxy hop, the proxy appends the real client IP as the LAST X-Forwarded-For entry. */
const viaProxy = (realIp: string, faked?: string) => ({
  'x-forwarded-for': faked ? `${faked}, ${realIp}` : realIp,
});
const cookieOf = (res: { headers: Record<string, unknown> }) =>
  String(res.headers['set-cookie']).split(';')[0]!;
const tryDemo = (headers: Record<string, string>) =>
  app.inject({ method: 'POST', url: '/api/demo', headers });
const me = async (cookie: string) =>
  (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json();
const switchTo = (cookie: string, role: string) =>
  app.inject({ method: 'POST', url: '/api/demo/switch', headers: { cookie }, payload: { role } });

/**
 * The rate limits use fixed windows from database time (date_bin), so a burst that crosses a window
 * boundary starts a fresh count and the last attempt is wrongly allowed. That made the login test
 * flaky in CI. Wait until at least `margin` seconds remain in the current window before the burst.
 */
async function awayFromWindowEdge(windowSeconds: number, margin = 10) {
  const r = await pool.query(
    `SELECT extract(epoch FROM (date_bin(make_interval(secs => $1), now(), timestamptz '2000-01-01')
                               + make_interval(secs => $1) - now()))::float AS left`,
    [windowSeconds],
  );
  const left = Number(r.rows[0].left);
  if (left < margin) await new Promise((res) => setTimeout(res, left * 1000 + 250));
}

let ipSeq = 0;
const freshIp = () => `198.51.100.${++ipSeq}`;

beforeAll(async () => {
  pool = createPool(await freshMigratedDatabase());
  ({ workspaceId: standardWs } = await runStandardSeed(createDb(pool), {
    workspaceName: 'Standard',
    owner: OWNER,
    approver: { email: 'approver@example.test', password: 'approver-test-password-1' },
  }));
  app = await buildApp({ pool, logLevel: 'silent', trustProxyHops: 1, visitorHashSalt: SALT });
});

afterAll(async () => {
  await app?.close();
  await pool?.end();
});

beforeEach(async () => {
  await pool.query(`DELETE FROM rate_limits`);
});

describe('T-DEMO-01 Try demo creates an isolated workspace with three demo users and seeded data', () => {
  it('signs the visitor in as Demo Builder of a new demo workspace with data and an active agent', async () => {
    const res = await tryDemo(viaProxy(freshIp()));
    expect(res.statusCode).toBe(201);
    const ws = res.json().workspaceId as string;
    const who = await me(cookieOf(res));
    expect(who).toMatchObject({ isDemo: true, user: { name: 'Demo Builder' } });
    expect(who.workspaces).toEqual([{ id: ws, name: 'Demo workspace', kind: 'demo', roles: ['builder'] }]);

    const row = await pool.query(
      `SELECT kind, expires_at > now() + interval '23 hours' AS long_enough, visitor_key FROM workspaces WHERE id = $1`,
      [ws],
    );
    expect(row.rows[0]).toMatchObject({ kind: 'demo', long_enough: true });
    expect(row.rows[0].visitor_key).toMatch(/^[0-9a-f]{64}$/); // a salted hash, never the raw IP
    const people = await pool.query(
      `SELECT u.name, m.role, u.password_hash IS NULL AS no_password FROM users u JOIN memberships m ON m.user_id = u.id
        WHERE u.demo_workspace_id = $1 ORDER BY m.role`,
      [ws],
    );
    expect(people.rows).toEqual([
      { name: 'Demo Admin', role: 'admin', no_password: true },
      { name: 'Demo Approver', role: 'approver', no_password: true },
      { name: 'Demo Builder', role: 'builder', no_password: true },
    ]);
    const data = await pool.query(
      `SELECT (SELECT count(*) FROM customers WHERE workspace_id = $1)::int AS customers,
              (SELECT count(*) FROM agents WHERE workspace_id = $1 AND active_version_id IS NOT NULL)::int AS active_agents`,
      [ws],
    );
    expect(data.rows[0].customers).toBeGreaterThan(0);
    expect(data.rows[0].active_agents).toBe(1);
    // The demo user can't see the standard workspace.
    const other = await app.inject({
      method: 'GET',
      url: `/api/ws/${standardWs}/agents`,
      headers: { cookie: cookieOf(res) },
    });
    expect(other.statusCode).toBe(404);
  });
});

describe('T-DEMO-02 switching works only between users of the same demo workspace', () => {
  it('switches builder → approver → admin in the same workspace, and the old session stops working', async () => {
    const res = await tryDemo(viaProxy(freshIp()));
    const ws = res.json().workspaceId;
    const builder = cookieOf(res);
    const sw = await switchTo(builder, 'approver');
    expect(sw.statusCode).toBe(200);
    const approver = cookieOf(sw);
    expect((await me(approver)).workspaces).toEqual([
      { id: ws, name: 'Demo workspace', kind: 'demo', roles: ['approver'] },
    ]);
    expect(
      (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: builder } })).statusCode,
    ).toBe(401);
    expect((await me(cookieOf(await switchTo(approver, 'admin')))).user.name).toBe('Demo Admin');
  });

  it('a normal user can never switch, and an unknown role is rejected', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: OWNER,
      headers: viaProxy(freshIp()),
    });
    const owner = cookieOf(login);
    const sw = await switchTo(owner, 'approver');
    expect(sw.statusCode).toBe(403);
    expect(sw.json().error.code).toBe('NOT_DEMO_USER');
    const demo = cookieOf(await tryDemo(viaProxy(freshIp())));
    expect((await switchTo(demo, 'owner')).statusCode).toBe(400);
  });

  it('cannot switch once the demo workspace has expired', async () => {
    // expires_at can't be changed after insert (D22 trigger), so build an already-expired demo directly.
    const w = await pool.query(
      `INSERT INTO workspaces (id, name, kind, expires_at) VALUES (gen_random_uuid(), 'expired demo', 'demo', now() - interval '1 minute') RETURNING id`,
    );
    const ws = w.rows[0].id;
    const ids: Record<string, string> = {};
    for (const role of ['builder', 'approver']) {
      const u = await pool.query(
        `INSERT INTO users (id, email, name, demo_workspace_id) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`,
        [`expired-${role}-${ws}@demo.invalid`, role, ws],
      );
      ids[role] = u.rows[0].id;
      await pool.query(`INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1, $2, $3)`, [
        ws,
        ids[role],
        role,
      ]);
    }
    const cookie = `sid=${await createSession(createDb(pool), ids.builder!)}`;
    expect((await me(cookie)).workspaces).toEqual([]); // an expired demo grants nothing
    expect((await switchTo(cookie, 'approver')).statusCode).toBe(404);
  });
});

describe('T-DEMO-03 demo creation limits, faked X-Forwarded-For, and expiry', () => {
  it('allows 3 per hour per visitor; a faked X-Forwarded-For prefix does not make a new visitor', async () => {
    await awayFromWindowEdge(3600);
    const ip = freshIp();
    for (let i = 0; i < 3; i++) expect((await tryDemo(viaProxy(ip, `203.0.113.${i}`))).statusCode).toBe(201);
    const blocked = await tryDemo(viaProxy(ip, '203.0.113.250'));
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('RATE_LIMITED');
    // A genuinely different client IP (as appended by the proxy) is a different visitor.
    expect((await tryDemo(viaProxy(freshIp()))).statusCode).toBe(201);
  }, 40_000);

  it('login rate limit: a faked X-Forwarded-For prefix does not reset it', async () => {
    await awayFromWindowEdge(60);
    const ip = freshIp();
    const attempt = (i: number) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: viaProxy(ip, `203.0.113.${i}`),
        payload: { email: OWNER.email, password: 'wrong-password-123' },
      });
    for (let i = 0; i < 10; i++) expect((await attempt(i)).statusCode).toBe(401);
    expect((await attempt(99)).statusCode).toBe(429);
  }, 40_000);

  it('refuses a new demo when the global cap of active demos is reached', async () => {
    const active = await pool.query(
      `SELECT count(*)::int AS n FROM workspaces WHERE kind = 'demo' AND expires_at > now()`,
    );
    const missing = DEMO_ACTIVE_CAP - active.rows[0].n;
    await pool.query(
      `INSERT INTO workspaces (id, name, kind, expires_at)
       SELECT gen_random_uuid(), 'filler', 'demo', now() + interval '1 hour' FROM generate_series(1, $1)`,
      [missing],
    );
    const res = await tryDemo(viaProxy(freshIp()));
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('DEMO_CAP_REACHED');
    await pool.query(`DELETE FROM workspaces WHERE name = 'filler'`);
  });

  it('deletes expired demo workspaces with everything in them', async () => {
    const w = await pool.query(
      `INSERT INTO workspaces (id, name, kind, expires_at) VALUES (gen_random_uuid(), 'old demo', 'demo', now() - interval '1 minute') RETURNING id`,
    );
    expect(await cleanupExpiredWorkspaces(createDb(pool))).toBeGreaterThanOrEqual(1);
    const left = await pool.query(`SELECT count(*)::int AS n FROM workspaces WHERE id = $1`, [w.rows[0].id]);
    expect(left.rows[0].n).toBe(0);
  });
});

describe('fault injection (demo workspaces only)', () => {
  it('makes create_refund fail twice, then the run retries and refunds exactly once', async () => {
    const res = await tryDemo(viaProxy(freshIp()));
    const ws = res.json().workspaceId as string;
    const cookie = cookieOf(res);
    const post = (url: string, payload: object) =>
      app.inject({ method: 'POST', url, headers: { cookie }, payload });
    expect((await post(`/api/ws/${ws}/faults`, { toolName: 'create_refund', remaining: 2 })).statusCode).toBe(
      201,
    );
    expect((await post(`/api/ws/${ws}/faults`, { toolName: 'send_email', remaining: 1 })).statusCode).toBe(
      400,
    );

    const agentId = (await pool.query(`SELECT id FROM agents WHERE workspace_id = $1`, [ws])).rows[0].id;
    const customerId = (
      await pool.query(
        `SELECT id FROM customers WHERE workspace_id = $1 AND email = 'asha.verma@example.com'`,
        [ws],
      )
    ).rows[0].id;
    const conv = (await post(`/api/ws/${ws}/conversations`, { agentId, customerId, llmMode: 'fake' })).json()
      .conversationId;
    const text = CUSTOMER_PRESETS.find((p) => p.key === 'refund_small')!.text;
    const runId = (await post(`/api/ws/${ws}/conversations/${conv}/messages`, { content: text })).json()
      .runId;
    await drain(runtimeDeps(createDb(pool)));
    const call = await pool.query(
      `SELECT status, attempts FROM tool_calls WHERE run_id = $1 AND tool_name = 'create_refund'`,
      [runId],
    );
    expect(call.rows[0]).toEqual({ status: 'succeeded', attempts: 3 });
    const refunds = await pool.query(`SELECT count(*)::int AS n FROM refunds WHERE created_by_run_id = $1`, [
      runId,
    ]);
    expect(refunds.rows[0].n).toBe(1);
  });

  it('is refused in a standard workspace', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: OWNER,
      headers: viaProxy(freshIp()),
    });
    const res = await app.inject({
      method: 'POST',
      url: `/api/ws/${standardWs}/faults`,
      headers: { cookie: cookieOf(login) },
      payload: { toolName: 'create_refund', remaining: 1 },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('FAULTS_NOT_ALLOWED');
  });
});
