import { z } from 'zod';
import { AppError } from '../errors.js';
import { ProviderLimitError } from './gated.js';
import type { LlmOutcome, LlmProvider, NeutralRequest, NeutralTurn } from './types.js';

/**
 * Groq adapter (SPEC §12.1, D1 decided in phase 3). Plain fetch against Groq's OpenAI-compatible
 * endpoint instead of the SDK: no dependency, no hidden auto-retry (invariant 13: every attempt goes
 * through our quota), and the raw response is stored exactly as received for replay.
 */
export const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
export const GROQ_DEFAULT_MODEL = 'openai/gpt-oss-120b';
const TIMEOUT_MS = 45_000;

const toolCall = z.looseObject({
  id: z.string().min(1),
  type: z.literal('function'),
  function: z.looseObject({ name: z.string().min(1), arguments: z.string() }),
});
const groqMessage = z.looseObject({
  role: z.literal('assistant'),
  content: z.string().nullish(),
  tool_calls: z.array(toolCall).nullish(),
});
export const groqResponse = z.looseObject({
  choices: z.array(z.looseObject({ finish_reason: z.string().nullish(), message: groqMessage })).min(1),
  usage: z.looseObject({
    prompt_tokens: z.number().int().min(0),
    completion_tokens: z.number().int().min(0),
  }),
});
export type GroqResponse = z.infer<typeof groqResponse>;

/** Rate-limit headers Groq sends: requests are per DAY, tokens per MINUTE (read in the smoke test). */
export type GroqLimits = {
  limitRequestsPerDay: number | null;
  remainingRequestsToday: number | null;
  limitTokensPerMinute: number | null;
  remainingTokensThisMinute: number | null;
};

function readLimits(h: Headers): GroqLimits {
  const n = (k: string) => (h.get(k) === null ? null : Number(h.get(k)));
  return {
    limitRequestsPerDay: n('x-ratelimit-limit-requests'),
    remainingRequestsToday: n('x-ratelimit-remaining-requests'),
    limitTokensPerMinute: n('x-ratelimit-limit-tokens'),
    remainingTokensThisMinute: n('x-ratelimit-remaining-tokens'),
  };
}

type GroqChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content?: string | null; tool_calls?: z.infer<typeof toolCall>[] }
  | { role: 'tool'; tool_call_id: string; content: string };

/** Neutral turns → Groq messages. Model turns are replayed from their stored raw response (§10.2). */
export function toGroqMessages(req: NeutralRequest): GroqChatMessage[] {
  const out: GroqChatMessage[] = [{ role: 'system', content: req.system }];
  for (const t of req.turns) {
    if (t.role === 'user') out.push({ role: 'user', content: t.text });
    else if (t.role === 'tool') out.push({ role: 'tool', tool_call_id: t.callId, content: t.content });
    else {
      const parsed = t.raw === undefined ? null : groqResponse.safeParse(t.raw);
      if (parsed?.success) {
        const m = parsed.data.choices[0]!.message; // min(1) checked by the schema
        out.push({
          role: 'assistant',
          content: m.content ?? null,
          ...(m.tool_calls?.length ? { tool_calls: m.tool_calls } : {}),
        });
      } else {
        out.push({ role: 'assistant', content: t.text ?? '' });
      }
    }
  }
  return out;
}

/** Groq response → our normalized outcome. Tool arguments arrive as a JSON string. */
export function normalizeGroq(raw: unknown): LlmOutcome {
  const r = groqResponse.safeParse(raw);
  if (!r.success)
    throw new AppError('LLM_RESPONSE_INVALID', 'The AI returned a response we could not read.', 502);
  const choice = r.data.choices[0]!; // min(1) checked by the schema
  const usage = { inputTokens: r.data.usage.prompt_tokens, outputTokens: r.data.usage.completion_tokens };
  const calls = choice.message.tool_calls ?? [];
  if (calls.length) {
    return {
      outcome: 'tool_calls',
      toolCalls: calls.map((c) => ({
        id: c.id,
        name: c.function.name,
        args: parseArgs(c.function.arguments),
      })),
      usage,
      raw,
    };
  }
  if (choice.finish_reason === 'length')
    return { outcome: 'truncated', text: choice.message.content ?? '', usage, raw };
  return { outcome: 'final_text', text: choice.message.content ?? '', usage, raw };
}

/** Invalid JSON is passed on as the string: the gateway's Zod check then rejects it as bad arguments. */
function parseArgs(s: string): unknown {
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return s;
  }
}

const errorBody = z.looseObject({
  error: z.looseObject({ message: z.string().optional(), code: z.string().optional() }),
});

/** A 429 is a per-minute or a per-day limit; Groq says which in the message ("per day (RPD)", "(TPD)"). */
export function classifyGroqError(status: number, body: unknown): Error {
  const e = errorBody.safeParse(body);
  const message = e.success ? (e.data.error.message ?? '') : '';
  if (status === 429) {
    return new ProviderLimitError(
      /per day|\(RPD\)|\(TPD\)/i.test(message) ? 'day' : 'minute',
      'Groq rate limit',
    );
  }
  const code = e.success ? (e.data.error.code ?? 'unknown') : 'unknown';
  return new AppError('LLM_ERROR', `The AI provider returned HTTP ${status} (${code}).`, 502);
}

export type GroqClient = LlmProvider & {
  /** Structured output (compiler): a JSON object matching `schema`; validated by the caller with Zod. */
  generateStructured(input: {
    system: string;
    user: string;
    schemaName: string;
    schema: Record<string, unknown>;
    maxOutputTokens: number;
  }): Promise<{ value: unknown; raw: unknown; usage: LlmOutcome['usage'] }>;
  /** The rate-limit headers from the latest response (smoke test). */
  lastLimits(): GroqLimits | null;
};

export function createGroqClient(opts: {
  apiKey: string;
  model?: string;
  fetchImpl?: typeof fetch;
}): GroqClient {
  const model = opts.model ?? GROQ_DEFAULT_MODEL;
  const doFetch = opts.fetchImpl ?? fetch;
  let limits: GroqLimits | null = null;
  // gpt-oss models think before answering; 'low' keeps that short. Other models reject the field.
  const reasoning = model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low' } : {};

  async function post(body: Record<string, unknown>): Promise<unknown> {
    let res: Response;
    try {
      res = await doFetch(GROQ_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${opts.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, ...body }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const timeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new AppError(timeout ? 'LLM_TIMEOUT' : 'LLM_UNREACHABLE', 'The AI provider did not answer.', 504);
    }
    limits = readLimits(res.headers);
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) throw classifyGroqError(res.status, json);
    return json;
  }

  return {
    provider: 'groq',
    model,
    mode: 'real',
    lastLimits: () => limits,
    async generate(req, o) {
      const raw = await post({
        messages: toGroqMessages(req),
        tools: req.tools.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        })),
        tool_choice: req.tools.length ? 'auto' : 'none',
        parallel_tool_calls: false, // one tool call per step (D3); extras still get a SKIPPED result
        max_completion_tokens: o.maxOutputTokens,
        ...reasoning,
        temperature: 0.2,
      });
      return normalizeGroq(raw);
    },
    replayTurn(raw): NeutralTurn {
      const out = normalizeGroq(raw);
      return out.toolCalls?.length
        ? { role: 'assistant', toolCalls: out.toolCalls, raw }
        : { role: 'assistant', text: out.text ?? '', raw };
    },
    async generateStructured(input) {
      const raw = await post({
        messages: [
          { role: 'system', content: input.system },
          { role: 'user', content: input.user },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: { name: input.schemaName, schema: input.schema },
        },
        max_completion_tokens: input.maxOutputTokens,
        ...reasoning,
        temperature: 0.2,
      });
      const out = normalizeGroq(raw);
      if (out.outcome !== 'final_text') {
        throw new AppError('COMPILER_OUTPUT_INVALID', 'The AI did not return a complete answer.', 502);
      }
      let value: unknown;
      try {
        value = JSON.parse(out.text ?? '');
      } catch {
        throw new AppError('COMPILER_OUTPUT_INVALID', 'The AI did not return valid JSON.', 502);
      }
      return { value, raw, usage: out.usage };
    },
  };
}
