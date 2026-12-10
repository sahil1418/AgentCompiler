import { inr, UNFINISHED, type LlmMode, type Trace } from '../http';
import { attemptKey, rowKey, stampKey, useArrivals } from './arrivals';
import { buildRows, formatOffset, type Row, type Stamp } from './trace-rows';
import './trace.css';

/** The mode that drove the model, as an instrument label. FAKE AI is labelled wherever it applies (§12.5). */
export function ModeBadge({ mode, provider }: { mode: LlmMode | null; provider?: string | null }) {
  if (mode === 'fake')
    return (
      <span className="instrument fake" title="Fake AI: scripted model answers; everything else is real">
        <span className="dot" /> Fake AI · scripted
      </span>
    );
  if (mode === 'real')
    return (
      <span className="instrument">
        <span className="dot" /> Real AI{provider ? ` · ${providerName(provider)}` : ''}
      </span>
    );
  return null;
}

export function providerName(provider: string): string {
  return provider === 'groq' ? 'Groq' : provider === 'gemini' ? 'Gemini' : provider;
}

const STATUS_TEXT: Record<string, string> = {
  waiting_approval: 'Waiting for approval',
  needs_answers: 'Needs answers',
  needs_review: 'Needs review',
  nothing_supported: 'Nothing supported',
};

export function StatusBadge({ status }: { status: string }) {
  const text = STATUS_TEXT[status] ?? status.charAt(0).toUpperCase() + status.slice(1).replace(/_/g, ' ');
  return <span className={`badge st-${status}`}>{text}</span>;
}

/**
 * A money event as a stamped block: status-coloured border, the amount in large tabular figures, and
 * "computed by code" only when the backend recorded the amount (refunds are never AI-supplied).
 */
export function MoneyStamp({ stamp, printed = false }: { stamp: Stamp; printed?: boolean }) {
  return (
    <div className={`stamp tone-${stamp.tone}${printed ? ' is-printed' : ''}`}>
      <div className="stamp-head">
        <span className="stamp-title">{stamp.title}</span>
        {stamp.amountPaise !== null && <span className="stamp-computed">computed by code</span>}
      </div>
      {stamp.amountPaise !== null && <div className="stamp-amount num">{inr(stamp.amountPaise)}</div>}
      {stamp.detail && <div className="stamp-detail">{stamp.detail}</div>}
      {stamp.decision && <div className="stamp-detail">{stamp.decision}</div>}
    </div>
  );
}

/** "Fake AI · scripted" or "Groq · openai/gpt-oss-120b", from the run's recorded mode and model. */
export function modelLabel(run: { llmMode: LlmMode; provider: string; model: string }): string {
  return run.llmMode === 'fake' ? 'Fake AI · scripted' : `${providerName(run.provider)} · ${run.model}`;
}

const json = (v: unknown) => JSON.stringify(v, null, 2);

function TraceRow({ row, fresh }: { row: Row; fresh: Set<string> }) {
  return (
    <li className={`tl-row tone-${row.tone}${fresh.has(rowKey(row.key)) ? ' is-new' : ''}`}>
      <span className="tl-time num">{formatOffset(row.offsetMs)}</span>
      <span className="tl-rail" aria-hidden="true">
        <span className="tl-marker" />
      </span>
      <div className="tl-body">
        <p className="tl-sentence">{row.sentence}</p>
        {row.denial && (
          <p className="tl-denial">
            <strong>Blocked by policy.</strong> {row.denial}
          </p>
        )}
        {row.attemptLines.length > 0 && (
          <ol className="tl-attempts">
            {row.attemptLines.map((l, i) => (
              <li
                key={i}
                className={`tone-${l.tone}${fresh.has(attemptKey(row.key, i, l.text)) ? ' is-new' : ''}`}
              >
                <span className="num">{formatOffset(l.offsetMs)}</span>
                <span>{l.text}</span>
              </li>
            ))}
          </ol>
        )}
        {row.stamp && <MoneyStamp stamp={row.stamp} printed={fresh.has(stampKey(row.key))} />}
        <div className="tl-meta">
          {row.skipped.length > 0 && (
            <span>Also proposed {row.skipped.join(', ')}: skipped (one tool per step)</span>
          )}
          {row.tokens && <span className="num">{row.tokens}</span>}
          {Object.keys(row.inspect).length > 0 && (
            <details className="inspector">
              <summary>Inspect</summary>
              <pre>{json(row.inspect)}</pre>
            </details>
          )}
        </div>
      </div>
    </li>
  );
}

/** The flight recorder: every model decision, tool call, policy decision and approval of one run. */
export function TraceView({
  trace,
  summary = true,
  startedHere = false,
}: {
  trace: Trace;
  summary?: boolean;
  /** True for a run the user just started on this page: its steps animate as they are recorded. */
  startedHere?: boolean;
}) {
  const { run } = trace;
  const rows = buildRows(trace);
  const fresh = useArrivals(
    run.id,
    rows.flatMap((r) => [
      rowKey(r.key),
      ...r.attemptLines.map((l, i) => attemptKey(r.key, i, l.text)),
      ...(r.stamp ? [stampKey(r.key)] : []),
    ]),
    startedHere,
  );
  const live = UNFINISHED.includes(run.status);
  const tokens =
    run.llmMode === 'fake'
      ? 'scripted'
      : `${run.inputTokens.toLocaleString('en-IN')} + ${run.outputTokens.toLocaleString('en-IN')} tokens`;
  return (
    <div className="trace-view">
      {summary && (
        <div className="trace-summary">
          <StatusBadge status={run.status} />
          {run.outcome && <span>Outcome: {run.outcome.replace(/_/g, ' ')}</span>}
          {run.failureReason && <span className="error">Failure: {run.failureReason}</span>}
          <span className="muted num">
            {run.stepCount} steps · {run.toolCallCount} tool calls · {tokens}
            {run.reclaimCount > 0 ? ` · taken over after a restart ${run.reclaimCount}×` : ''}
          </span>
        </div>
      )}
      {rows.length === 0 ? (
        <p className="placeholder">{live ? 'Waiting for the first step…' : 'No steps were recorded.'}</p>
      ) : (
        <ol className={`timeline${live ? ' live' : ''}`}>
          {rows.map((r) => (
            <TraceRow key={r.key} row={r} fresh={fresh} />
          ))}
        </ol>
      )}
    </div>
  );
}
