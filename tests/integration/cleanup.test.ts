import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { seedSupportData } from '../../src/seed/support-data.js';
import { freshMigratedDatabase } from '../helpers/db.js';
import { expectPgError, inRolledBackTx } from '../helpers/pg.js';

let client: pg.Client;

/** Creates a workspace with support data, an agent, one version, a version event and an audit entry. */
async function makeWorkspace(
  kind: 'standard' | 'demo' | 'eval_sandbox',
  expiresSql: string,
): Promise<string> {
  const { rows } = await client.query(
    `INSERT INTO workspaces (id, name, kind, expires_at) VALUES (gen_random_uuid(), $1, $2, ${expiresSql}) RETURNING id`,
    [`${kind} ws`, kind],
  );
  const ws = rows[0].id as string;
  await seedSupportData(drizzle(client), ws); // includes a refund (ORD-1004)
  const agent = await client.query(
    `INSERT INTO agents (id, workspace_id, name, domain) VALUES (gen_random_uuid(), $1, 'Agent', 'customer_support') RETURNING id`,
    [ws],
  );
  const agentId = agent.rows[0].id as string;
  const version = await client.query(
    `INSERT INTO agent_versions (id, workspace_id, agent_id, version_number, spec, spec_hash, platform_policy_version, source)
     VALUES (gen_random_uuid(), $1, $2, 1, '{}', 'h', 1, 'demo_seed') RETURNING id`,
    [ws, agentId],
  );
  await client.query(
    `INSERT INTO agent_version_events (workspace_id, agent_id, version_id, action) VALUES ($1, $2, $3, 'activated')`,
    [ws, agentId, version.rows[0].id],
  );
  await client.query(`UPDATE agents SET active_version_id = $1 WHERE id = $2`, [version.rows[0].id, agentId]);
  await client.query(
    `INSERT INTO audit_log (workspace_id, actor_type, action) VALUES ($1, 'system', 'test')`,
    [ws],
  );
  return ws;
}

/** Rows left anywhere for a workspace, across the tables cleanup must empty. */
async function rowsFor(ws: string): Promise<number> {
  const tables = [
    'workspaces',
    'customers',
    'orders',
    'order_items',
    'payments',
    'refunds',
    'agents',
    'agent_versions',
    'agent_version_events',
  ];
  let total = 0;
  for (const t of tables) {
    const col = t === 'workspaces' ? 'id' : 'workspace_id';
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${t} WHERE ${col} = $1`, [ws]);
    total += rows[0].n as number;
  }
  return total;
}

async function asAppUser<T>(fn: () => Promise<T>): Promise<T> {
  await client.query('SET ROLE app_user');
  try {
    return await fn();
  } finally {
    await client.query('RESET ROLE');
  }
}

let standard: string;
let standardWithPastExpiry: string;
let expiredDemo: string;
let expiredSandbox: string;
let liveDemo: string;

beforeAll(async () => {
  client = new pg.Client({ connectionString: await freshMigratedDatabase() });
  await client.connect();
  standard = await makeWorkspace('standard', 'NULL');
  // A standard workspace with a past expiry must still never be deleted: only demo and sandbox kinds are.
  standardWithPastExpiry = await makeWorkspace('standard', "now() - interval '1 day'");
  expiredDemo = await makeWorkspace('demo', "now() - interval '1 minute'");
  expiredSandbox = await makeWorkspace('eval_sandbox', "now() - interval '1 hour'");
  liveDemo = await makeWorkspace('demo', "now() + interval '1 day'");
});

afterAll(async () => {
  await client?.end();
});

describe('cleanup_expired_workspaces() (D22)', () => {
  it('app_user cannot delete a workspace directly, even a demo one', async () => {
    await asAppUser(() =>
      expectPgError(() => client.query('DELETE FROM workspaces WHERE id = $1', [expiredDemo]), '42501'),
    );
  });

  it('app_user cannot change a workspace kind or expiry (trigger), and neither can the owner', async () => {
    for (const sql of [
      `UPDATE workspaces SET kind = 'demo' WHERE id = $1`,
      `UPDATE workspaces SET expires_at = now() - interval '1 day' WHERE id = $1`,
    ]) {
      await inRolledBackTx(client, async () => {
        await client.query('SET LOCAL ROLE app_user');
        await expectPgError(() => client.query(sql, [standard]), '23001');
      });
      await inRolledBackTx(client, () => expectPgError(() => client.query(sql, [standard]), '23001'));
    }
  });

  it('app_user can still rename a workspace (only kind and expiry are frozen)', async () => {
    await inRolledBackTx(client, async () => {
      await client.query('SET LOCAL ROLE app_user');
      await client.query(`UPDATE workspaces SET name = 'Renamed' WHERE id = $1`, [standard]);
    });
  });

  it('app_user still cannot update or delete agent versions, version events or audit records', async () => {
    for (const sql of [
      'UPDATE agent_versions SET spec_hash = $$x$$',
      'DELETE FROM agent_versions',
      'DELETE FROM agent_version_events',
      'UPDATE audit_log SET action = $$x$$',
      'DELETE FROM audit_log',
    ]) {
      await inRolledBackTx(client, async () => {
        await client.query('SET LOCAL ROLE app_user');
        await expectPgError(() => client.query(sql), '42501');
      });
    }
  });

  it('removes expired demo and sandbox workspaces with all their data, and nothing else', async () => {
    const beforeStandard = await rowsFor(standard);
    const beforePastStandard = await rowsFor(standardWithPastExpiry);
    const beforeLive = await rowsFor(liveDemo);
    expect(await rowsFor(expiredDemo)).toBeGreaterThan(0);

    const { rows } = await asAppUser(() => client.query('SELECT cleanup_expired_workspaces() AS n'));
    expect(rows[0].n).toBe(2);

    expect(await rowsFor(expiredDemo)).toBe(0);
    expect(await rowsFor(expiredSandbox)).toBe(0);
    // Untouched: a standard workspace, a standard one with a past expiry, and a demo that hasn't expired.
    expect(await rowsFor(standard)).toBe(beforeStandard);
    expect(await rowsFor(standardWithPastExpiry)).toBe(beforePastStandard);
    expect(await rowsFor(liveDemo)).toBe(beforeLive);
  });

  it('writes one audit entry per deleted workspace, with no workspace attached', async () => {
    const { rows } = await client.query(
      `SELECT workspace_id, target_id, details->>'kind' AS kind FROM audit_log WHERE action = 'workspace_deleted' ORDER BY target_id`,
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.workspace_id === null)).toBe(true);
    expect(rows.map((r) => r.target_id).sort()).toEqual([expiredDemo, expiredSandbox].sort());
  });

  it('keeps the audit entries of deleted workspaces (audit_log has no cascade)', async () => {
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM audit_log WHERE workspace_id = $1`, [
      expiredDemo,
    ]);
    expect(rows[0].n).toBe(1);
  });

  it('running again deletes nothing more', async () => {
    const { rows } = await asAppUser(() => client.query('SELECT cleanup_expired_workspaces() AS n'));
    expect(rows[0].n).toBe(0);
  });

  it('is not callable by roles other than app_user and the owner', async () => {
    await client.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cleanup_probe_role') THEN CREATE ROLE cleanup_probe_role NOLOGIN; END IF;
    END $$`);
    await inRolledBackTx(client, async () => {
      // Schema access is granted, so a refusal can only come from the function's EXECUTE grant.
      await client.query('GRANT USAGE ON SCHEMA public TO cleanup_probe_role');
      await client.query('SET LOCAL ROLE cleanup_probe_role');
      await expectPgError(() => client.query('SELECT public.cleanup_expired_workspaces()'), '42501');
    });
  });
});
