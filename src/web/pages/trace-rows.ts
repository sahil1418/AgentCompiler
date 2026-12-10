import { inr, type Approval, type Step, type ToolCall, type Trace } from '../http.js';

/**
 * Turns a run's execution records into one timeline row per model decision, merged with the tool call
 * it proposed and that call's result. Honesty rules: every time, amount and outcome shown here is read
 * from the records; anything missing is left out, never estimated.
 */
export type Tone = 'neutral' | 'executed' | 'awaiting' | 'blocked' | 'retry';

export type Stamp = {
  title: string;
  tone: Tone;
  /** Integer paise from the backend's records (refund amounts are computed by code, never by the AI). */
  amountPaise: number | null;
  detail: string | null;
  /** The approval decision, when one was recorded. */
  decision: string | null;
};

/**
 * The database records how many attempts a tool call took and its final error or result, not each
 * attempt's time or cause. So earlier attempts are listed without times, and the final attempt carries
 * the time its result was recorded (the tool step), which explains the gap a retry backoff leaves.
 */
export type AttemptLine = { text: string; tone: Tone; offsetMs: number | null };

export type Row = {
  key: string;
  /** Milliseconds from the run's first recorded step, or null if the record has no time. */
  offsetMs: number | null;
  sentence: string;
  tone: Tone;
  stamp: Stamp | null;
  denial: string | null;
  /** One line per recorded attempt, only when the call took more than one. */
  attemptLines: AttemptLine[];
  skipped: string[];
  tokens: string | null;
  inspect: Record<string, unknown>;
};

type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec => (v && typeof v === 'object' ? (v as Rec) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const ms = (iso: string | null | undefined): number | null => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : null;
};

/** "+0.41s", "+12.3s", "+3m 05s": an offset from recorded times. */
export function formatOffset(offsetMs: number | null): string {
  if (offsetMs === null) return '';
  const s = Math.max(0, offsetMs) / 1000;
  if (s < 10) return `+${s.toFixed(2)}s`;
  if (s < 60) return `+${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `+${m}m ${String(Math.floor(s % 60)).padStart(2, '0')}s`;
  return `+${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

function errorText(e: unknown): string | null {
  const o = obj(e);
  return str(o.message) ?? str(o.code) ?? (typeof e === 'string' ? e : null);
}

const STATUS_WORDS: Record<string, string> = {
  proposed: 'proposed',
  skipped: 'skipped',
  denied: 'blocked by policy',
  awaiting_approval: 'waiting for approval',
  succeeded: 'done',
  failed_retryable: 'failed, retrying',
  failed: 'failed',
  rejected: 'rejected by the approver',
  expired: 'approval expired',
};

function toneOf(call: ToolCall): Tone {
  if (
    call.status === 'denied' ||
    call.status === 'failed' ||
    call.status === 'rejected' ||
    call.status === 'expired'
  )
    return 'blocked';
  if (call.status === 'awaiting_approval') return 'awaiting';
  if (call.attempts > 1 || call.status === 'failed_retryable') return 'retry';
  if (call.status === 'succeeded') return 'executed';
  return 'neutral';
}

/** One short sentence for a tool call and its result, from the recorded arguments and result only. */
function callSentence(call: ToolCall, approved: boolean): string {
  const args = obj(call.args);
  const res = obj(call.result);
  const failed = call.status === 'failed' || call.status === 'failed_retryable';
  const err = failed ? errorText(call.error) : null;
  const status = STATUS_WORDS[call.status] ?? call.status;
  switch (call.toolName) {
    case 'get_order': {
      const order = str(args.orderNumber) ?? 'an order';
      if (call.status !== 'succeeded') return `Looked up order ${order} → ${err ?? status}`;
      const st = str(res.status);
      return `Looked up order ${order} → found${st ? ` (${st})` : ''}`;
    }
    case 'list_customer_orders': {
      if (call.status !== 'succeeded') return `Listed the customer's orders → ${err ?? status}`;
      const orders = Array.isArray(res.orders) ? res.orders.length : null;
      return `Listed the customer's orders → ${orders === null ? 'done' : `${orders} found`}`;
    }
    case 'check_refund_eligibility': {
      if (call.status !== 'succeeded') return `Checked refund eligibility → ${err ?? status}`;
      if (res.eligible === true) {
        const parts = ['eligible'];
        const amount = num(res.amountPaise);
        if (amount !== null) parts.push(inr(amount));
        if (res.needsApproval === true) parts.push('needs approval');
        return `Checked refund eligibility → ${parts.join(' · ')}`;
      }
      const reasons = Array.isArray(res.reasons) ? res.reasons.filter((r) => typeof r === 'string') : [];
      return `Checked refund eligibility → not eligible${reasons[0] ? `: ${String(reasons[0])}` : ''}`;
    }
    case 'create_refund': {
      const amount = num(res.amountPaise);
      if (call.status === 'succeeded' && amount !== null)
        return `Refund ${inr(amount)} → executed${approved ? ' after approval' : ''}`;
      return `Requested a refund → ${err ?? status}`;
    }
    case 'handoff_to_human':
      return `Handed the conversation to a person → ${err ?? status}`;
    default:
      return `Called ${call.toolName} → ${err ?? status}`;
  }
}

/** Money events get a stamped block: approval requested, refund executed, or blocked. */
function stampFor(call: ToolCall, approval: Approval | undefined, base: number | null): Stamp | null {
  if (call.toolName !== 'create_refund') return null;
  const policy = obj(call.policyDecision);
  const res = obj(call.result);
  const detail = str(policy.summary);
  const decided =
    approval && approval.status !== 'pending'
      ? `${approval.status === 'approved' ? 'Approved' : approval.status === 'rejected' ? 'Rejected' : 'Expired'}${
          approval.decidedAt && base !== null
            ? ` at ${formatOffset((ms(approval.decidedAt) ?? base) - base)}`
            : ''
        }${approval.note ? ` · “${approval.note}”` : ''}`
      : null;
  if (call.status === 'succeeded') {
    return {
      title: 'Refund executed',
      tone: 'executed',
      amountPaise: num(res.amountPaise) ?? num(policy.amountPaise),
      detail,
      decision: decided,
    };
  }
  if (call.status === 'awaiting_approval') {
    return {
      title: 'Approval requested',
      tone: 'awaiting',
      amountPaise: num(policy.amountPaise),
      detail,
      decision: null,
    };
  }
  if (call.status === 'rejected' || call.status === 'expired') {
    return {
      title: call.status === 'rejected' ? 'Refund rejected by the approver' : 'Approval expired',
      tone: 'blocked',
      amountPaise: num(policy.amountPaise),
      detail,
      decision: decided,
    };
  }
  return null;
}

function attemptLinesOf(call: ToolCall, resultOffset: number | null): AttemptLine[] {
  // attempts counts executions: each temporary failure (failed_retryable) and the final execution.
  const finalExecuted = call.status === 'succeeded' || call.status === 'failed';
  if (call.attempts < 2 && call.status !== 'failed_retryable') return [];
  const earlier = finalExecuted ? call.attempts - 1 : call.attempts;
  const lines: AttemptLine[] = [];
  for (let i = 1; i <= earlier; i++)
    lines.push({ text: `Attempt ${i} failed: temporary error, retried`, tone: 'retry', offsetMs: null });
  if (call.status === 'succeeded')
    lines.push({ text: `Attempt ${call.attempts} succeeded`, tone: 'executed', offsetMs: resultOffset });
  else if (call.status === 'failed')
    lines.push({
      text: `Attempt ${call.attempts} failed: ${errorText(call.error) ?? 'error'}`,
      tone: 'blocked',
      offsetMs: resultOffset,
    });
  else if (call.status === 'failed_retryable')
    lines.push({ text: `Attempt ${call.attempts + 1} scheduled`, tone: 'retry', offsetMs: null });
  return lines;
}

function tokensOf(step: Step, fake: boolean): string | null {
  if (fake) return 'scripted';
  if (step.inputTokens === null) return null;
  return `${step.inputTokens.toLocaleString('en-IN')} + ${(step.outputTokens ?? 0).toLocaleString('en-IN')} tokens`;
}

export function buildRows(trace: Trace): Row[] {
  const { run, steps, toolCalls, approvals } = trace;
  const fake = run.llmMode === 'fake';
  const base = ms(steps[0]?.startedAt);
  const offset = (iso: string | null | undefined) => {
    const t = ms(iso);
    return t === null || base === null ? null : t - base;
  };
  const rows: Row[] = [];
  for (const step of steps) {
    if (step.kind !== 'llm') continue; // tool steps are merged into the decision that proposed them
    const calls = toolCalls.filter((c) => c.stepIndex === step.stepIndex);
    const main = calls.find((c) => c.callIndex === 0) ?? calls[0];
    const skipped = calls.filter((c) => c !== main).map((c) => c.toolName);
    const toolStep = steps.find((s) => s.stepIndex === step.stepIndex + 1 && s.kind === 'tool');
    const n = obj(step.llmNormalized);
    const inspect: Rec = {};
    if (main) {
      inspect.arguments = main.args;
      inspect.policy = main.policyDecision;
      inspect.result = main.result;
      if (main.error !== null) inspect.error = main.error;
    }
    if (step.error !== null && step.error !== undefined) inspect.stepError = step.error;
    if (toolStep?.error !== null && toolStep?.error !== undefined) inspect.toolStepError = toolStep.error;
    if (step.llmRawResponse !== null && step.llmRawResponse !== undefined)
      inspect.rawModelResponse = step.llmRawResponse;

    if (main) {
      const policy = obj(main.policyDecision);
      const approval = approvals.find((a) => a.toolCallId === main.id);
      rows.push({
        key: step.id,
        offsetMs: offset(step.startedAt),
        sentence: callSentence(main, approval?.status === 'approved'),
        tone: toneOf(main),
        stamp: stampFor(main, approval, base),
        denial:
          policy.kind === 'deny' ? (str(policy.reason) ?? str(policy.code) ?? 'Denied by policy') : null,
        attemptLines: attemptLinesOf(main, offset(toolStep?.startedAt)),
        skipped,
        tokens: tokensOf(step, fake),
        inspect,
      });
      continue;
    }
    const text = str(n.text);
    const outcome = str(n.outcome);
    const err = errorText(step.error);
    rows.push({
      key: step.id,
      offsetMs: offset(step.startedAt),
      sentence: text
        ? `Replied: “${text}”`
        : err
          ? `Model step failed → ${err}`
          : outcome
            ? `Stopped: ${outcome.replace(/_/g, ' ')}`
            : 'Model step',
      tone: err ? 'blocked' : text ? 'executed' : 'neutral',
      stamp: null,
      denial: null,
      attemptLines: [],
      skipped: [],
      tokens: tokensOf(step, fake),
      inspect,
    });
  }
  return rows;
}
