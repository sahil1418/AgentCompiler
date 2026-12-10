import { inr, UNFINISHED, type LlmMode, type Trace } from '../http';
import { buildRows, formatOffset, type Row } from './trace-rows';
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

const json = (v: unknown) => JSON.stringify(v, null, 2);

function TraceRow({ row }: { row: Row }) {
  return (
    <li className={`tl-row tone-${row.tone}`}>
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
        {row.stamp && (
          <div className={`stamp tone-${row.stamp.tone}`}>
            <div className="stamp-head">
              <span className="stamp-title">{row.stamp.title}</span>
              {row.stamp.amountPaise !== null && <span className="stamp-computed">computed by code</span>}
            </div>
            {row.stamp.amountPaise !== null && (
              <div className="stamp-amount num">{inr(row.stamp.amountPaise)}</div>
            )}
            {row.stamp.detail && <div className="stamp-detail">{row.stamp.detail}</div>}
            {row.stamp.decision && <div className="stamp-detail">{row.stamp.decision}</div>}
          </div>
        )}
        <div className="tl-meta">
          {row.attempts !== null && <span className="tl-retry num">{row.attempts} attempts</span>}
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
export function TraceView({ trace }: { trace: Trace }) {
  const { run } = trace;
  const rows = buildRows(trace);
  const live = UNFINISHED.includes(run.status);
  const tokens =
    run.llmMode === 'fake'
      ? 'scripted'
      : `${run.inputTokens.toLocaleString('en-IN')} + ${run.outputTokens.toLocaleString('en-IN')} tokens`;
  return (
    <div className="trace-view">
      <div className="trace-summary">
        <StatusBadge status={run.status} />
        {run.outcome && <span>Outcome: {run.outcome.replace(/_/g, ' ')}</span>}
        {run.failureReason && <span className="error">Failure: {run.failureReason}</span>}
        <span className="muted num">
          {run.stepCount} steps · {run.toolCallCount} tool calls · {tokens}
          {run.reclaimCount > 0 ? ` · taken over after a restart ${run.reclaimCount}×` : ''}
        </span>
      </div>
      {rows.length === 0 ? (
        <p className="placeholder">{live ? 'Waiting for the first step…' : 'No steps were recorded.'}</p>
      ) : (
        <ol className={`timeline${live ? ' live' : ''}`}>
          {rows.map((r) => (
            <TraceRow key={r.key} row={r} />
          ))}
        </ol>
      )}
    </div>
  );
}
