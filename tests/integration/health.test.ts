import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createPool } from '../../src/db/client.js';
import { buildApp } from '../../src/server/app.js';
import { freshMigratedDatabase } from '../helpers/db.js';

// Nothing listens on port 1, so connections are refused immediately.
const UNREACHABLE = 'postgres://nobody:nothing@127.0.0.1:1/agentcompiler_test';

describe('T-INFRA-03 /healthz never touches the database; /readyz does', () => {
  let deadPool: pg.Pool;
  let livePool: pg.Pool;

  beforeAll(async () => {
    deadPool = createPool(UNREACHABLE);
    livePool = createPool(await freshMigratedDatabase());
  });

  afterAll(async () => {
    await deadPool.end();
    await livePool.end();
  });

  it('answers /healthz 200 with the database unreachable, without querying it', async () => {
    const querySpy = vi.spyOn(deadPool, 'query');
    const connectSpy = vi.spyOn(deadPool, 'connect');
    const app = await buildApp({ pool: deadPool, logLevel: 'silent' });
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    expect(querySpy).not.toHaveBeenCalled();
    expect(connectSpy).not.toHaveBeenCalled();
    await app.close();
  });

  it('answers /readyz 503 with the database unreachable, without leaking details', async () => {
    const app = await buildApp({ pool: deadPool, logLevel: 'silent' });
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'not_ready', reason: 'database_unreachable' });
    await app.close();
  });

  it('answers /readyz 200 when the database is up and migrations are current', async () => {
    const app = await buildApp({ pool: livePool, logLevel: 'silent' });
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ready' });
    await app.close();
  });
});
