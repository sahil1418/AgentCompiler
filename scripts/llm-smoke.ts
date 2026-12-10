import { writeFileSync } from 'node:fs';
import { z } from 'zod';
import { buildCatalog } from '../src/core/compiler/stages.js';
import { extractOutputSchema } from '../src/core/compiler/types.js';
import { createGroqClient, GROQ_DEFAULT_MODEL, type GroqClient } from '../src/core/llm/groq.js';
import { encodeToolResult, SKIPPED_RESULT } from '../src/core/llm/tool-results.js';
import type { NeutralRequest, NeutralTurn } from '../src/core/llm/types.js';
import { getTool, toolJsonSchema } from '../src/core/tools/registry.js';
import { loadDotEnvIfPresent } from '../src/config/env.js';

/**
 * `npm run llm:smoke -- groq` (SPEC §12.2). USES REAL FREE QUOTA: about 6 chat requests. Ask first.
 * Talks to the provider only (no database). Never prints the key; prints the rate-limit headers and
 * saves the raw responses under tests/fixtures/groq/ for the adapter tests.
 */
loadDotEnvIfPresent();
const provider = process.argv[2];
if (provider !== 'groq') {
  console.error('Usage: npm run llm:smoke -- groq   (Gemini is on the cut list)');
  process.exit(2);
}
const env = z
  .object({
    GROQ_API_KEY: z.string().min(1, 'GROQ_API_KEY is not set in .env'),
    GROQ_MODEL: z.string().optional(),
  })
  .parse(process.env);
const model = env.GROQ_MODEL ?? GROQ_DEFAULT_MODEL;
const client = createGroqClient({ apiKey: env.GROQ_API_KEY, model });
const results: { check: string; ok: boolean; note: string }[] = [];
const record = (check: string, ok: boolean, note: string) => {
  results.push({ check, ok, note });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${check}: ${note}`);
};
const save = (name: string, raw: unknown) =>
  writeFileSync(`tests/fixtures/groq/recorded-${name}.json`, `${JSON.stringify(raw, null, 2)}\n`);
const limits = (c: GroqClient) => console.log('      rate-limit headers:', JSON.stringify(c.lastLimits()));

const tool = (name: string) => {
  const t = getTool(name);
  if (!t) throw new Error(`no tool ${name}`);
  return { name: t.name, description: t.description, parameters: toolJsonSchema(t) };
};
const system = 'You are a customer support agent. Use the tools to look things up. Answer briefly.';

async function step(name: string, fn: () => Promise<void>) {
  try {
    await fn();
  } catch (err) {
    record(name, false, err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  }
}

// 0. The model exists on this account (lists models; not a chat request).
await step('model available', async () => {
  const res = await fetch('https://api.groq.com/openai/v1/models', {
    headers: { authorization: `Bearer ${env.GROQ_API_KEY}` },
  });
  const ids = z
    .object({ data: z.array(z.object({ id: z.string() })) })
    .parse(await res.json())
    .data.map((m) => m.id);
  record(
    'model available',
    ids.includes(model),
    `${model}; gpt-oss/llama models: ${ids.filter((i) => /gpt-oss|llama/.test(i)).join(', ')}`,
  );
});

// 1. Structured output against the compiler's extract schema.
await step('structured output', async () => {
  const r = await client.generateStructured({
    system:
      'Map the description onto the tool catalog. Return only JSON matching the schema. Money in integer paise.',
    user: `Tool catalog:\n${JSON.stringify(buildCatalog('customer_support'))}\n\nDescription:\n"""Refund damaged items up to Rs 5,000 automatically, look up orders, and send the customer an SMS."""`,
    schemaName: 'extract',
    schema: z.toJSONSchema(extractOutputSchema, { io: 'input' }) as Record<string, unknown>,
    maxOutputTokens: 2000,
  });
  limits(client);
  save('structured', r.raw);
  const ok = extractOutputSchema.safeParse(r.value);
  record(
    'structured output',
    ok.success,
    ok.success ? `valid; ${JSON.stringify(r.value).slice(0, 160)}…` : ok.error.message.slice(0, 300),
  );
});

// 2 + 4. Tool calling, the result sent back, a final answer, then a third turn rebuilt from raw (replay).
await step('tool calling + replay', async () => {
  const req = (turns: NeutralTurn[]): NeutralRequest => ({ system, turns, tools: [tool('get_order')] });
  const turns: NeutralTurn[] = [{ role: 'user', text: 'What is the status of my order ORD-1002?' }];
  const a = await client.generate(req(turns), { purpose: 'agent_step', maxOutputTokens: 1024 });
  limits(client);
  save('tool-call', a.raw);
  const call = a.toolCalls?.[0];
  record(
    'tool call proposed',
    a.outcome === 'tool_calls' && call?.name === 'get_order',
    `${a.outcome} ${JSON.stringify(a.toolCalls)}`,
  );
  if (!call) return;
  turns.push(client.replayTurn(a.raw), {
    role: 'tool',
    callId: call.id,
    name: call.name,
    content: encodeToolResult({ orderNumber: 'ORD-1002', status: 'delivered', deliveredOn: '2026-12-02' }),
    isError: false,
  });
  const b = await client.generate(req(turns), { purpose: 'agent_step', maxOutputTokens: 1024 });
  limits(client);
  save('final-text', b.raw);
  record('tool result accepted → final text', b.outcome === 'final_text', (b.text ?? '').slice(0, 120));
  turns.push(client.replayTurn(b.raw), { role: 'user', text: 'Thanks. And what about ORD-1001?' });
  const c = await client.generate(req(turns), { purpose: 'agent_step', maxOutputTokens: 1024 });
  limits(client);
  record(
    'replay of a 3-turn exchange accepted',
    c.outcome === 'tool_calls' || c.outcome === 'final_text',
    c.outcome,
  );
});

// 3. One tool call per step: ask for two lookups at once; answer the first, SKIPPED for the rest.
await step('one tool per step', async () => {
  const turns: NeutralTurn[] = [
    { role: 'user', text: 'Look up both of my orders, ORD-1001 and ORD-1002, at the same time.' },
  ];
  const req = (): NeutralRequest => ({ system, turns, tools: [tool('get_order')] });
  const a = await client.generate(req(), { purpose: 'agent_step', maxOutputTokens: 1024 });
  limits(client);
  save('two-lookups', a.raw);
  const calls = a.toolCalls ?? [];
  record('parallel calls off', calls.length <= 1, `${calls.length} call(s) with parallel_tool_calls=false`);
  if (!calls.length) return;
  turns.push(client.replayTurn(a.raw));
  calls.forEach((c, i) =>
    turns.push({
      role: 'tool',
      callId: c.id,
      name: c.name,
      content: i === 0 ? encodeToolResult({ orderNumber: 'ORD-1001', status: 'delivered' }) : SKIPPED_RESULT,
      isError: i !== 0,
    }),
  );
  const b = await client.generate(req(), { purpose: 'agent_step', maxOutputTokens: 1024 });
  limits(client);
  record('first-run, rest-skipped round trip accepted', true, `next outcome: ${b.outcome}`);
});

console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed for ${model}.`);
console.log(
  'Not tested live: telling a per-minute 429 from a per-day 429 (tested on the documented error format).',
);
process.exit(results.every((r) => r.ok) ? 0 : 1);
