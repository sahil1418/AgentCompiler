import { describe, expect, it } from 'vitest';
import type { Trace } from '../../src/web/http.js';
import { buildRows, formatOffset } from '../../src/web/pages/trace-rows.js';

// Shapes copied from a real fake-mode run's GET /runs/:id response (ids shortened).
const t0 = '2026-12-10T12:45:45.174Z';
const at = (ms: number) => new Date(Date.parse(t0) + ms).toISOString();

function llm(stepIndex: number, startMs: number, toolCalls: unknown[], text: string | null = null) {
  return {
    id: `s${stepIndex}`,
    stepIndex,
    kind: 'llm',
    status: text ? 'final_text' : 'tool_calls',
    llmNormalized: { text, outcome: text ? 'final_text' : 'tool_calls', toolCalls },
    llmRawResponse: null,
    inputTokens: null,
    outputTokens: null,
    error: null,
    startedAt: at(startMs),
    finishedAt: at(startMs),
  };
}
const tool = (stepIndex: number, startMs: number) => ({
  ...llm(stepIndex, startMs, []),
  kind: 'tool',
  status: 'succeeded',
  llmNormalized: null,
});

function trace(over: Partial<Trace>): Trace {
  return {
    run: {
      id: 'r1',
      status: 'succeeded',
      outcome: 'replied',
      llmMode: 'fake',
      provider: 'fake',
      model: 'fake',
      stepCount: 0,
      toolCallCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      reclaimCount: 0,
      failureReason: null,
      createdAt: t0,
      finishedAt: at(6000),
      conversationId: 'c1',
    },
    steps: [],
    toolCalls: [],
    approvals: [],
    ...over,
  } as unknown as Trace;
}

const call = (stepIndex: number, toolName: string, extra: Record<string, unknown>) => ({
  id: `call${stepIndex}`,
  runId: 'r1',
  stepIndex,
  callIndex: 0,
  toolName,
  args: {},
  status: 'succeeded',
  policyDecision: { kind: 'allow', summary: toolName, needsApproval: false },
  attempts: 1,
  result: null,
  error: null,
  ...extra,
});

describe('trace rows (round 1 UI): only recorded values, one row per model decision', () => {
  it('merges each decision with its tool result and offsets from recorded step times', () => {
    const rows = buildRows(
      trace({
        steps: [llm(0, 0, [{}]), tool(1, 15), llm(2, 410, [{}]), tool(3, 430), llm(4, 5341, [], 'Done.')],
        toolCalls: [
          call(0, 'get_order', { args: { orderNumber: 'ORD-1002' }, result: { status: 'delivered' } }),
          call(2, 'check_refund_eligibility', {
            result: { eligible: true, amountPaise: 749900, needsApproval: true, reasons: [] },
          }),
        ],
      } as Partial<Trace>),
    );
    expect(rows.map((r) => r.sentence)).toEqual([
      'Looked up order ORD-1002 → found (delivered)',
      'Checked refund eligibility → eligible · ₹7,499.00 · needs approval',
      'Replied: “Done.”',
    ]);
    expect(rows.map((r) => formatOffset(r.offsetMs))).toEqual(['+0.00s', '+0.41s', '+5.34s']);
    expect(rows.every((r) => r.tokens === 'scripted')).toBe(true);
  });

  it('stamps a refund with the amount the backend recorded, and shows nothing it did not record', () => {
    const executed = buildRows(
      trace({
        steps: [llm(0, 0, [{}]), tool(1, 5216)],
        toolCalls: [
          call(0, 'create_refund', {
            attempts: 3,
            policyDecision: { kind: 'allow', summary: 'Refund 2 × Ceramic mug set', amountPaise: 179800 },
            result: { amountPaise: 179800 },
          }),
        ],
      } as Partial<Trace>),
    )[0];
    expect(executed?.stamp).toMatchObject({
      title: 'Refund executed',
      amountPaise: 179800,
      tone: 'executed',
    });
    expect(executed?.sentence).toBe('Refund ₹1,798.00 → executed');
    expect(executed?.tone).toBe('retry');
    // Only the count and the final result's time are recorded, so earlier attempts carry no time.
    expect(executed?.attemptLines.map((l) => [formatOffset(l.offsetMs), l.text])).toEqual([
      ['', 'Attempt 1 failed: temporary error, retried'],
      ['', 'Attempt 2 failed: temporary error, retried'],
      ['+5.22s', 'Attempt 3 succeeded'],
    ]);

    const noAmount = buildRows(
      trace({
        steps: [llm(0, 0, [{}])],
        toolCalls: [
          call(0, 'create_refund', { status: 'awaiting_approval', policyDecision: { kind: 'allow' } }),
        ],
      } as Partial<Trace>),
    )[0];
    expect(noAmount?.stamp).toMatchObject({ title: 'Approval requested', amountPaise: null });
  });

  it('says a refund executed after approval only when the approval record says approved', () => {
    const rows = (status: string) =>
      buildRows(
        trace({
          steps: [llm(0, 0, [{}]), tool(1, 9000)],
          toolCalls: [call(0, 'create_refund', { attempts: 1, result: { amountPaise: 749900 } })],
          approvals: [
            { id: 'a1', toolCallId: 'call0', status, amountPaise: 749900, decidedAt: at(8900), note: null },
          ],
        } as unknown as Partial<Trace>),
      )[0];
    expect(rows('approved')?.sentence).toBe('Refund ₹7,499.00 → executed after approval');
    expect(rows('approved')?.attemptLines).toEqual([]);
    expect(rows('approved')?.stamp?.decision).toBe('Approved at +8.90s');
  });

  it('shows a policy denial with its recorded reason', () => {
    const row = buildRows(
      trace({
        steps: [llm(0, 0, [{}])],
        toolCalls: [
          call(0, 'create_refund', {
            status: 'denied',
            policyDecision: {
              kind: 'deny',
              code: 'POLICY_DENIED',
              reason: 'Refunds above ₹10,000 are not allowed.',
            },
          }),
        ],
      } as Partial<Trace>),
    )[0];
    expect(row?.denial).toBe('Refunds above ₹10,000 are not allowed.');
    expect(row?.tone).toBe('blocked');
    expect(row?.sentence).toBe('Requested a refund → blocked by policy');
  });

  it('leaves the offset out when a record has no usable time, and counts real tokens in real mode', () => {
    const t = trace({
      steps: [{ ...llm(0, 0, [], 'Hi'), startedAt: 'not a date', inputTokens: 1200, outputTokens: 80 }],
    } as Partial<Trace>);
    t.run.llmMode = 'real';
    const row = buildRows(t)[0];
    expect(formatOffset(row?.offsetMs ?? null)).toBe('');
    expect(row?.tokens).toBe('1,200 + 80 tokens');
  });
});
