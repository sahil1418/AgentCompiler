import type pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { fakeProvider } from '../../src/core/llm/fake/provider.js';
import { CUSTOMER_PRESETS } from '../../src/core/llm/fake/presets.js';
import { claimNext } from '../../src/core/runtime/lease.js';
import type { Db } from '../../src/db/client.js';
import { startWorker, type Worker } from '../../src/worker/index.js';
import { freshMigratedDatabase } from '../helpers/db.js';
import {
  connect,
  createWorld,
  drain,
  newConversation,
  runRow,
  runtimeDeps,
  sendCustomerMessage,
} from '../helpers/runtime.js';

let client: pg.Client;
let pool: pg.Pool;
let db: Db;
let worker: Worker | null = null;
let acquired = 0; // connections checked out of the worker's pool = queries issued by the worker

const text = (key: string) => CUSTOMER_PRESETS.find((p) => p.key === key)!.text;
const silent = { info: () => undefined, error: () => undefined, warn: () => undefined };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function start(): Worker {
  worker = startWorker({
    db,
    log: silent,
    providerFor: () => fakeProvider,
    retryDelaysMs: [0],
    pollMs: 20,
    idleAfterMs: 150,
  });
  return worker;
}

async function until(check: () => Promise<boolean>, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(50);
  }
  throw new Error('condition not reached in time');
}

beforeAll(async () => {
  ({ client, pool, db } = await connect(await freshMigratedDatabase()));
  pool.on('acquire', () => acquired++);
});

afterEach(async () => {
  await worker?.stop();
  worker = null;
});

afterAll(async () => {
  await client?.end();
  await pool?.end();
});

describe('T-RUN-12 idle mode', () => {
  it('issues no queries while idle; a timer covers a future retry; queuing a run wakes it', async () => {
    const w = await createWorld(client);
    const later = await sendCustomerMessage(
      client,
      w,
      await newConversation(client, w),
      text('order_status'),
    );
    await client.query(
      `UPDATE runs SET next_attempt_at = now() + interval '1500 milliseconds' WHERE id = $1`,
      [later],
    );

    const wk = start();
    await wk.whenIdle();
    expect(wk.mode()).toBe('idle');
    const before = acquired;
    await sleep(500);
    expect(acquired).toBe(before); // idle: not a single query
    expect((await runRow(client, later)).status).toBe('queued');

    // The idle timer was set for the retry's next_attempt_at, so it runs without any wake event.
    await until(async () => (await runRow(client, later)).status === 'succeeded');

    await wk.whenIdle();
    const now = await sendCustomerMessage(
      client,
      w,
      await newConversation(client, w),
      text('ask_for_person'),
    );
    wk.wake();
    await until(async () => (await runRow(client, now)).status === 'succeeded', 3_000);
  });
});

describe('T-RUN-13 startup sweep', () => {
  it('on boot: reclaims an expired lease, runs an overdue retry, expires an overdue approval, removes expired demos', async () => {
    const w = await createWorld(client);
    // A: a crashed worker's run (lease long expired).
    const crashed = await sendCustomerMessage(
      client,
      w,
      await newConversation(client, w),
      text('refund_small'),
    );
    await claimNext(db, 'dead-worker');
    await client.query(`UPDATE runs SET lease_expires_at = now() - interval '1 minute' WHERE id = $1`, [
      crashed,
    ]);
    // C: a run waiting on an approval that expired while the app slept.
    const waiting = await sendCustomerMessage(
      client,
      w,
      await newConversation(client, w),
      text('refund_needs_approval'),
    );
    await drain(runtimeDeps(db));
    expect((await runRow(client, waiting)).status).toBe('waiting_approval');
    await client.query(`UPDATE approvals SET expires_at = now() - interval '1 minute' WHERE run_id = $1`, [
      waiting,
    ]);
    // B: a retry that became due while the app slept.
    const overdue = await sendCustomerMessage(
      client,
      w,
      await newConversation(client, w),
      text('order_status'),
    );
    await client.query(`UPDATE runs SET next_attempt_at = now() - interval '1 hour' WHERE id = $1`, [
      overdue,
    ]);
    // D: an expired demo workspace.
    const demo = await client.query(
      `INSERT INTO workspaces (id, name, kind, expires_at) VALUES (gen_random_uuid(), 'old demo', 'demo', now() - interval '1 hour') RETURNING id`,
    );

    const wk = start();
    await wk.whenIdle();

    expect(await runRow(client, crashed)).toMatchObject({
      status: 'succeeded',
      outcome: 'replied',
      reclaim_count: 1,
    });
    expect(await runRow(client, overdue)).toMatchObject({ status: 'succeeded' });
    expect(await runRow(client, waiting)).toMatchObject({ status: 'succeeded', outcome: 'handed_off' });
    const ap = await client.query(`SELECT status FROM approvals WHERE run_id = $1`, [waiting]);
    expect(ap.rows[0].status).toBe('expired');
    const tc = await client.query(
      `SELECT status, error->>'code' AS code FROM tool_calls WHERE run_id = $1 AND tool_name = 'create_refund'`,
      [waiting],
    );
    expect(tc.rows).toEqual([{ status: 'expired', code: 'APPROVAL_EXPIRED' }]);
    const gone = await client.query(`SELECT count(*)::int AS n FROM workspaces WHERE id = $1`, [
      demo.rows[0].id,
    ]);
    expect(gone.rows[0].n).toBe(0);
  });
});
