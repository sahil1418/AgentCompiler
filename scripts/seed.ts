import { z } from 'zod';
import { loadDotEnvIfPresent } from '../src/config/env.js';
import { createDb, createPool } from '../src/db/client.js';
import { runStandardSeed } from '../src/seed/standard.js';

// `npm run db:seed`: see src/seed/standard.ts. Passwords come from .env, never from the repo.
loadDotEnvIfPresent();
const env = z
  .object({
    DATABASE_URL: z.string().min(1),
    SEED_WORKSPACE_NAME: z.string().min(1).default('AgentCompiler'),
    SEED_OWNER_EMAIL: z.string().email(),
    SEED_OWNER_PASSWORD: z.string().min(12, 'use at least 12 characters'),
    SEED_APPROVER_EMAIL: z.string().email(),
    SEED_APPROVER_PASSWORD: z.string().min(12, 'use at least 12 characters'),
  })
  .parse(process.env);

const pool = createPool(env.DATABASE_URL);
try {
  await runStandardSeed(createDb(pool), {
    workspaceName: env.SEED_WORKSPACE_NAME,
    owner: { email: env.SEED_OWNER_EMAIL, password: env.SEED_OWNER_PASSWORD },
    approver: { email: env.SEED_APPROVER_EMAIL, password: env.SEED_APPROVER_PASSWORD },
    log: (m) => console.log(m),
  });
  console.log('Seed complete.');
} finally {
  await pool.end();
}
