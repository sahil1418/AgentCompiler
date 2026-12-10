import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { activateVersion, saveCompile } from '../../src/core/compiler/save.js';
import { startCompile } from '../../src/core/compiler/service.js';
import type { CompilerModel } from '../../src/core/compiler/types.js';
import { COMPILE_PRESETS, fakeCompilerModel } from '../../src/core/llm/fake/compile-presets.js';
import { createDb, createPool } from '../../src/db/client.js';
import { runStandardSeed } from '../../src/seed/standard.js';
import { DEMO_SUPPORT_SPEC } from '../../src/seed/support-spec.js';
import { freshMigratedDatabase } from '../helpers/db.js';
import { expectPgError, inRolledBackTx } from '../helpers/pg.js';

/** Compiler guarantees checked against the database directly, without HTTP. */
const MAX = 'tools.create_refund.constraints.maxAmountPaise';
const APPROVAL = 'tools.create_refund.constraints.approvalAbovePaise';

let url: string;
let pool: pg.Pool;
let ws: string;
let ownerId: string;

beforeAll(async () => {
  url = await freshMigratedDatabase();
  pool = createPool(url);
  ({ workspaceId: ws } = await runStandardSeed(createDb(pool), {
    workspaceName: 'Test',
    // Test-only accounts for the local/CI test database (never a real password).
    owner: { email: 'owner@example.test', password: 'owner-test-password-1' },
    approver: { email: 'approver@example.test', password: 'approver-test-password-1' },
  }));
  ownerId = (await pool.query(`SELECT id FROM users WHERE email = 'owner@example.test'`)).rows[0].id;
  // One saved and activated version, so the immutability checks below have rows to hit.
  const db = createDb(pool);
  const text = COMPILE_PRESETS.find((p) => p.key === 'full_detail')!.text;
  const r = await startCompile(db, fakeCompilerModel, {
    workspaceId: ws,
    userId: ownerId,
    domain: 'customer_support',
    description: text,
  });
  const v = await saveCompile(db, {
    workspaceId: ws,
    sessionId: r.sessionId,
    userId: ownerId,
    acknowledgeUnsupported: false,
  });
  await activateVersion(db, { workspaceId: ws, agentId: v.agentId, versionId: v.versionId, userId: ownerId });
});

afterAll(async () => {
  await pool?.end();
});

describe('T-COMP-03 (save part) a model that invents a tool cannot get it saved', () => {
  const extract = {
    supported: [{ request: 'Refunds', mappedTo: ['get_order', 'create_refund', 'handoff_to_human'] }],
    unsupported: [],
    providedValues: [
      { field: MAX, value: 1_000_000 },
      { field: APPROVAL, value: 500_000 },
    ],
  };
  const scripted = (spec: unknown, extractOut: unknown = extract): CompilerModel => ({
    mode: 'fake',
    extract: async () => ({ raw: { scripted: true }, output: extractOut }),
    draft: async () => ({ raw: { scripted: true }, output: { spec } }),
  });

  it('reports UNKNOWN_TOOL and refuses to save, even with unsupported items acknowledged', async () => {
    const db = createDb(pool);
    const spec = { ...DEMO_SUPPORT_SPEC, tools: [...DEMO_SUPPORT_SPEC.tools, { name: 'send_email' }] };
    const r = await startCompile(db, scripted(spec), {
      workspaceId: ws,
      userId: ownerId,
      domain: 'customer_support',
      description: 'scripted',
    });
    expect(r.status).toBe('needs_review');
    expect(r.validation?.ok).toBe(false);
    expect(r.validation?.errors.map((e) => e.code)).toEqual(['UNKNOWN_TOOL']);
    await expect(
      saveCompile(db, {
        workspaceId: ws,
        sessionId: r.sessionId,
        userId: ownerId,
        acknowledgeUnsupported: true,
      }),
    ).rejects.toMatchObject({ code: 'SPEC_INVALID' });
    const row = await pool.query(`SELECT status, agent_id FROM compile_sessions WHERE id = $1`, [
      r.sessionId,
    ]);
    expect(row.rows[0]).toEqual({ status: 'open', agent_id: null });
  });

  it('rejects model output that does not match the stage schema (no repair, no session)', async () => {
    const bad = scripted(DEMO_SUPPORT_SPEC, { supported: 'everything' });
    await expect(
      startCompile(createDb(pool), bad, {
        workspaceId: ws,
        userId: ownerId,
        domain: 'customer_support',
        description: 'x',
      }),
    ).rejects.toMatchObject({ code: 'COMPILER_OUTPUT_INVALID' });
  });
});

describe('T-DB-03 (versions part) versions and version events cannot change', () => {
  it('rejects UPDATE and DELETE for the owner (trigger) and for app_user (no grant)', async () => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      const counts = await client.query(
        `SELECT (SELECT count(*) FROM agent_versions)::int AS v, (SELECT count(*) FROM agent_version_events)::int AS e`,
      );
      // Row triggers only fire on existing rows: the tests above created both kinds.
      expect(counts.rows[0].v).toBeGreaterThan(0);
      expect(counts.rows[0].e).toBeGreaterThan(0);
      const statements = [
        `UPDATE agent_versions SET spec_hash = 'x'`,
        `DELETE FROM agent_versions`,
        `UPDATE agent_version_events SET reason = 'x'`,
        `DELETE FROM agent_version_events`,
      ];
      for (const sql of statements) {
        await inRolledBackTx(client, () => expectPgError(() => client.query(sql), '23001'));
        await inRolledBackTx(client, async () => {
          await client.query('SET LOCAL ROLE app_user');
          await expectPgError(() => client.query(sql), '42501');
        });
      }
    } finally {
      await client.end();
    }
  });
});
