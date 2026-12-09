import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { privilegeProbe } from '../../src/db/schema/index.js';
import { freshMigratedDatabase } from '../helpers/db.js';

let client: pg.Client;

beforeAll(async () => {
  const url = await freshMigratedDatabase();
  client = new pg.Client({ connectionString: url });
  await client.connect();
});

afterAll(async () => {
  await client?.end();
});

/** Runs `fn` as app_user inside a transaction that is always rolled back. */
async function asAppUser<T>(fn: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query('SET LOCAL ROLE app_user');
    return await fn();
  } finally {
    await client.query('ROLLBACK');
  }
}

describe('T-INFRA-01 write and read real Postgres', () => {
  it('inserts and reads back a row through Drizzle', async () => {
    const db = drizzle(client);
    const [inserted] = await db.insert(privilegeProbe).values({ note: 'hello' }).returning();
    expect(inserted?.id).toBeGreaterThan(0);

    const rows = await db.select().from(privilegeProbe).where(eq(privilegeProbe.id, inserted!.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.note).toBe('hello');
    expect(rows[0]?.createdAt).toBeInstanceOf(Date);
  });
});

describe('T-INFRA-05 the app role cannot change or delete append-only rows (D19)', () => {
  it('lets app_user select and insert', async () => {
    await asAppUser(async () => {
      await client.query("INSERT INTO privilege_probe (note) VALUES ('from app_user')");
      const { rows } = await client.query('SELECT count(*)::int AS n FROM privilege_probe');
      expect(rows[0].n).toBeGreaterThan(0);
    });
  });

  it.each([
    ['UPDATE', "UPDATE privilege_probe SET note = 'changed'"],
    ['DELETE', 'DELETE FROM privilege_probe'],
    ['TRUNCATE', 'TRUNCATE privilege_probe'],
  ])('refuses %s with permission denied (42501)', async (_label, sql) => {
    await expect(asAppUser(() => client.query(sql))).rejects.toMatchObject({ code: '42501' });
  });

  it('does not let app_user call apply_app_grants()', async () => {
    await expect(asAppUser(() => client.query('SELECT apply_app_grants()'))).rejects.toMatchObject({
      code: '42501',
    });
  });
});
