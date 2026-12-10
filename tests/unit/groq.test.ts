import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/core/errors.js';
import { ProviderLimitError } from '../../src/core/llm/gated.js';
import {
  classifyGroqError,
  createGroqClient,
  GROQ_DEFAULT_MODEL,
  normalizeGroq,
  toGroqMessages,
} from '../../src/core/llm/groq.js';
import { DEFAULT_MODEL } from '../../src/core/policy/platform.js';

// T-LLM-02: the Groq adapter normalizes stored responses. No network: fixtures and a stubbed fetch.
const fx = JSON.parse(
  readFileSync(new URL('../fixtures/groq/documented.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;

function stubFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe('T-LLM-02 Groq adapter normalizes recorded responses', () => {
  it('tool call: arguments parsed from their JSON string, usage mapped', () => {
    const out = normalizeGroq(fx.toolCall);
    expect(out).toMatchObject({
      outcome: 'tool_calls',
      toolCalls: [{ id: 'fc_doc_1', name: 'get_order', args: { orderNumber: 'ORD-1001' } }],
      usage: { inputTokens: 812, outputTokens: 41 },
    });
    expect(out.raw).toBe(fx.toolCall);
  });

  it('two calls in one response are both reported (the runtime runs the first, skips the rest); bad JSON stays a string', () => {
    const out = normalizeGroq(fx.twoCalls);
    expect(out.toolCalls?.map((c) => c.args)).toEqual([{ orderNumber: 'ORD-1001' }, 'not json']);
  });

  it('final text and truncation', () => {
    expect(normalizeGroq(fx.finalText)).toMatchObject({
      outcome: 'final_text',
      text: 'Your order ORD-1001 was delivered.',
    });
    expect(normalizeGroq(fx.truncated)).toMatchObject({ outcome: 'truncated' });
  });

  it('an unreadable response is an error, never guessed at', () => {
    expect(() => normalizeGroq({ choices: [] })).toThrow(AppError);
  });

  it('replay: model turns are rebuilt from the raw response, tool results keep the provider call id', () => {
    const client = createGroqClient({ apiKey: 'test-key' });
    const turn = client.replayTurn(fx.twoCalls);
    const msgs = toGroqMessages({
      system: 'sys',
      tools: [],
      turns: [
        { role: 'user', text: 'refund my mugs' },
        turn,
        { role: 'tool', callId: 'fc_doc_2a', name: 'get_order', content: '{"ok":true}', isError: false },
        {
          role: 'tool',
          callId: 'fc_doc_2b',
          name: 'get_order',
          content: '{"error":{"code":"SKIPPED"}}',
          isError: true,
        },
      ],
    });
    expect(msgs[2]).toMatchObject({
      role: 'assistant',
      tool_calls: [{ id: 'fc_doc_2a' }, { id: 'fc_doc_2b' }],
    });
    expect(msgs[2]).not.toHaveProperty('reasoning');
    expect(msgs.slice(3).map((m) => ('tool_call_id' in m ? m.tool_call_id : null))).toEqual([
      'fc_doc_2a',
      'fc_doc_2b',
    ]);
  });

  it('429s are told apart: per minute vs per day; other errors are LLM_ERROR', () => {
    const m = classifyGroqError(429, fx.rateLimitMinute);
    const d = classifyGroqError(429, fx.rateLimitDay);
    expect(m).toBeInstanceOf(ProviderLimitError);
    expect((m as ProviderLimitError).window).toBe('minute');
    expect((d as ProviderLimitError).window).toBe('day');
    expect((classifyGroqError(500, null) as AppError).code).toBe('LLM_ERROR');
  });

  it('sends one request with parallel tool calls off and no auto-retry, and reads the rate-limit headers', async () => {
    const ok = stubFetch(200, fx.toolCall, {
      'x-ratelimit-limit-requests': '1000',
      'x-ratelimit-remaining-requests': '999',
      'x-ratelimit-limit-tokens': '8000',
      'x-ratelimit-remaining-tokens': '7100',
    });
    const client = createGroqClient({ apiKey: 'test-key', fetchImpl: ok.impl });
    await client.generate(
      {
        system: 's',
        turns: [{ role: 'user', text: 'hi' }],
        tools: [{ name: 'get_order', description: 'd', parameters: {} }],
      },
      { purpose: 'agent_step', maxOutputTokens: 512 },
    );
    const body = JSON.parse(String(ok.calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      parallel_tool_calls: false,
      max_completion_tokens: 512,
      model: 'openai/gpt-oss-120b',
    });
    expect(client.lastLimits()).toEqual({
      limitRequestsPerDay: 1000,
      remainingRequestsToday: 999,
      limitTokensPerMinute: 8000,
      remainingTokensThisMinute: 7100,
    });

    const fail = stubFetch(500, { error: { code: 'internal' } });
    const c2 = createGroqClient({ apiKey: 'test-key', fetchImpl: fail.impl });
    await expect(
      c2.generate({ system: 's', turns: [], tools: [] }, { purpose: 'agent_step', maxOutputTokens: 10 }),
    ).rejects.toMatchObject({ code: 'LLM_ERROR' });
    expect(fail.calls).toHaveLength(1);
  });

  it('structured output: JSON schema sent, JSON parsed; invalid JSON is COMPILER_OUTPUT_INVALID', async () => {
    const good = stubFetch(200, {
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"a":1}' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    const client = createGroqClient({ apiKey: 'test-key', fetchImpl: good.impl });
    const r = await client.generateStructured({
      system: 's',
      user: 'u',
      schemaName: 'x',
      schema: { type: 'object' },
      maxOutputTokens: 100,
    });
    expect(r.value).toEqual({ a: 1 });
    expect(JSON.parse(String(good.calls[0]!.init.body))).toMatchObject({
      response_format: { type: 'json_schema', json_schema: { name: 'x' } },
    });
    const bad = stubFetch(200, {
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'nope' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    const c2 = createGroqClient({ apiKey: 'test-key', fetchImpl: bad.impl });
    await expect(
      c2.generateStructured({ system: 's', user: 'u', schemaName: 'x', schema: {}, maxOutputTokens: 1 }),
    ).rejects.toMatchObject({ code: 'COMPILER_OUTPUT_INVALID' });
  });
});

describe('T-LLM-02 recorded Groq responses (from the smoke test)', () => {
  const rec = (name: string) =>
    JSON.parse(
      readFileSync(new URL(`../fixtures/groq/recorded-${name}.json`, import.meta.url), 'utf8'),
    ) as unknown;

  it('normalizes a recorded tool call, final text and structured answer', () => {
    expect(normalizeGroq(rec('tool-call'))).toMatchObject({
      outcome: 'tool_calls',
      toolCalls: [{ name: 'get_order', args: { orderNumber: 'ORD-1002' } }],
    });
    expect(normalizeGroq(rec('final-text')).outcome).toBe('final_text');
    const structured = normalizeGroq(rec('structured'));
    expect(structured.outcome).toBe('final_text');
    expect(() => JSON.parse(structured.text ?? '') as unknown).not.toThrow();
  });

  it('replays a recorded model turn without the reasoning text', () => {
    const client = createGroqClient({ apiKey: 'test-key' });
    const msgs = toGroqMessages({ system: 's', tools: [], turns: [client.replayTurn(rec('tool-call'))] });
    expect(msgs[1]).toMatchObject({ role: 'assistant', tool_calls: [{ type: 'function' }] });
    expect(msgs[1]).not.toHaveProperty('reasoning');
  });
});

describe('T-LLM-02 default spec model', () => {
  it('new specs name the model the Groq adapter calls (confirmed by the smoke test)', () => {
    expect(DEFAULT_MODEL).toEqual({ provider: 'groq', id: GROQ_DEFAULT_MODEL });
  });
});
