import { inr, type LlmMode, type Trace } from '../http';

/** FAKE AI is labelled wherever it applies (SPEC §12.5). */
export function ModeBadge({ mode }: { mode: LlmMode | null }) {
  if (mode === 'fake') return <span className="badge fake">FAKE AI</span>;
  if (mode === 'real') return <span className="badge real">REAL AI</span>;
  return null;
}

export function StatusBadge({ status }: { status: string }) {
  return <span className={`badge st-${status}`}>{status.replace('_', ' ')}</span>;
}

const json = (v: unknown) => JSON.stringify(v, null, 2);

/** What the model did in one step, in a line: its tool calls, its reply, or why it stopped. */
function stepSummary(normalized: unknown): string {
  const n = normalized as { outcome?: string; text?: string; toolCalls?: { name: string }[] } | null;
  if (!n) return '';
  if (n.toolCalls?.length) return `calls ${n.toolCalls.map((c) => c.name).join(', ')}`;
  if (n.text) return `“${n.text}”`;
  return n.outcome ?? '';
}

/** Screen 6 body: every model step, tool call, policy decision and approval of one run (SPEC §4.2 step 6). */
export function TraceView({ trace }: { trace: Trace }) {
  const { run, steps, toolCalls, approvals } = trace;
  return (
    <div className="stack">
      <div className="row">
        <StatusBadge status={run.status} />
        <ModeBadge mode={run.llmMode} />
        {run.outcome && <span>outcome: {run.outcome}</span>}
        {run.failureReason && <span className="error">failure: {run.failureReason}</span>}
        <span className="muted">
          {run.stepCount} steps · {run.toolCallCount} tool calls · {run.inputTokens}+{run.outputTokens} tokens
          {run.reclaimCount > 0 ? ` · reclaimed ${run.reclaimCount}×` : ''}
        </span>
      </div>

      {approvals.map((a) => (
        <div key={a.id} className={`card ${a.status === 'pending' ? 'warn' : ''}`}>
          <strong>Approval {a.status}</strong>: {a.summary}
          {a.amountPaise !== null && <> · {inr(a.amountPaise)}</>}
          {a.note && <> · note: {a.note}</>}
        </div>
      ))}

      <table className="trace">
        <thead>
          <tr>
            <th>#</th>
            <th>Step</th>
            <th>Detail</th>
          </tr>
        </thead>
        <tbody>
          {steps.map((s) => {
            const calls = toolCalls.filter((c) => c.stepIndex === s.stepIndex);
            return (
              <tr key={s.id}>
                <td>{s.stepIndex}</td>
                <td>
                  {s.kind} <StatusBadge status={s.status} />
                  {s.inputTokens !== null && (
                    <div className="muted">
                      {s.inputTokens}+{s.outputTokens ?? 0} tokens
                    </div>
                  )}
                </td>
                <td>
                  {s.kind === 'llm' && <div>{stepSummary(s.llmNormalized)}</div>}
                  {calls.map((c) => (
                    <div key={c.id} className="call">
                      <code>{c.toolName}</code> <StatusBadge status={c.status} />
                      {c.attempts > 1 && <span className="muted"> {c.attempts} attempts</span>}
                      <details>
                        <summary>arguments, policy, result</summary>
                        <pre>
                          {json({ args: c.args, policy: c.policyDecision, result: c.result, error: c.error })}
                        </pre>
                      </details>
                    </div>
                  ))}
                  {s.error !== null && s.error !== undefined && <pre className="error">{json(s.error)}</pre>}
                  {s.llmRawResponse !== null && s.llmRawResponse !== undefined && (
                    <details>
                      <summary>raw model response</summary>
                      <pre>{json(s.llmRawResponse)}</pre>
                    </details>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
