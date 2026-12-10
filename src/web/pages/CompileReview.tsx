import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api, inr, type CompileResult } from '../http';
import { useWorkspace } from '../session';
import { CompilePipeline, type Saved } from './CompilePipeline';
import { Working } from '../Working';
import { ModeBadge } from './Trace';

const STATUS_TEXT: Record<CompileResult['status'], string> = {
  needs_answers: 'Needs answers',
  needs_review: 'Review before saving',
  ready: 'Ready to save',
  nothing_supported: 'Nothing supported',
};

/** "tools.create_refund.constraints.maxAmountPaise" → "create_refund · maxAmountPaise". */
const fieldLabel = (f: string) => f.replace(/^tools\./, '').replace('.constraints.', ' · ');
const isMoney = (field: string) => field.endsWith('Paise');

export function showValue(field: string, v: unknown): string {
  if (typeof v === 'number' && isMoney(field)) return inr(v);
  if (Array.isArray(v)) return v.join(', ');
  return String(v);
}

/** "7,499.50" rupees → 749950 paise, exactly (no floating point). Null if not a valid amount. */
function rupeesToPaise(text: string): number | null {
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(text.replace(/,/g, '').trim());
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

/** The compile result: questions, unsupported items, defaults, validation, the draft, and Save. */
export function CompileReview({ result }: { result: CompileResult }) {
  const ws = useWorkspace();
  const qc = useQueryClient();
  const [saved, setSaved] = useState<Saved | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [ack, setAck] = useState(false);
  const base = `/api/ws/${ws?.id}/compile-sessions/${result.sessionId}`;

  const answer = useMutation({
    mutationFn: (answers: { field: string; value: number }[]) =>
      api.post<CompileResult>(`${base}/answers`, { answers }),
    onSuccess: (r) => qc.setQueryData(['compile', r.sessionId], r),
  });
  const save = useMutation({
    mutationFn: () => api.post<Saved>(`${base}/save`, { acknowledgeUnsupported: ack }),
    onSuccess: (r) => {
      setSaved(r);
      void qc.invalidateQueries({ queryKey: ['agents'] });
      void qc.invalidateQueries({ queryKey: ['agent', r.agentId] });
    },
  });

  const parsed = result.questions.map((q) => {
    const raw = values[q.field] ?? '';
    const value = isMoney(q.field) ? rupeesToPaise(raw) : /^\d+$/.test(raw.trim()) ? Number(raw) : null;
    return { field: q.field, value };
  });
  const allAnswered = parsed.every((p) => p.value !== null);
  const submitAnswers = (e: FormEvent) => {
    e.preventDefault();
    answer.mutate(parsed.flatMap((p) => (p.value === null ? [] : [{ field: p.field, value: p.value }])));
  };
  const canSave =
    (result.status === 'ready' || result.status === 'needs_review') &&
    result.validation?.ok === true &&
    (result.unsupported.length === 0 || ack);

  return (
    <section className="stack">
      <div className="row">
        <h1>Compile result</h1>
        <ModeBadge mode={result.llmMode} />
        <span className={`badge status-${result.status}`}>{STATUS_TEXT[result.status]}</span>
      </div>
      <CompilePipeline result={result} saved={saved} />
      {saved && (
        <div className="card row">
          <span>
            Saved as version {saved.versionNumber}. Activate it on the agent page to run conversations with
            it.
          </span>
          <span className="spacer" />
          <Link className="button" to={`/agents/${saved.agentId}`}>
            Open the agent
          </Link>
        </div>
      )}

      {result.supported.length > 0 && (
        <div className="card">
          <h2>Supported</h2>
          <ul>
            {result.supported.map((s) => (
              <li key={s.request}>
                {s.request} → <code>{s.mappedTo.join(', ')}</code>
              </li>
            ))}
          </ul>
        </div>
      )}

      {result.unsupported.length > 0 && (
        <div className="card warn">
          <h2>Not supported ({result.unsupported.length})</h2>
          <ul>
            {result.unsupported.map((u) => (
              <li key={u.request}>
                <strong>{u.request}</strong>: {u.reason} <span className="muted">{u.suggestion}</span>
              </li>
            ))}
          </ul>
          {result.status === 'nothing_supported' && (
            <p>
              Nothing in this description maps to a tool, so there is no draft.{' '}
              <Link to="/agents/new">Start over</Link>
            </p>
          )}
        </div>
      )}

      {result.questions.length > 0 && (
        <form className="card stack" onSubmit={submitAnswers}>
          <h2>Questions</h2>
          {result.questions.map((q) => (
            <label key={q.id}>
              {q.question} {isMoney(q.field) && <span className="muted">(₹)</span>}
              <input
                inputMode="decimal"
                value={values[q.field] ?? ''}
                onChange={(e) => setValues({ ...values, [q.field]: e.target.value })}
              />
              {q.hint && <span className="muted">{q.hint}</span>}
            </label>
          ))}
          <div>
            <button type="submit" disabled={!allAnswered || answer.isPending}>
              <Working busy={answer.isPending} idle="Send answers" working="Sending…" />
            </button>
          </div>
          {answer.error && <p className="error">{answer.error.message}</p>}
        </form>
      )}

      {result.defaulted.length > 0 && (
        <div className="card">
          <h2>Defaulted values (not in the description; platform defaults used)</h2>
          <ul>
            {result.defaulted.map((d) => (
              <li key={d.field}>
                {fieldLabel(d.field)} = <strong>{showValue(d.field, d.value)}</strong>{' '}
                <span className="badge">defaulted</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {result.validation &&
        (result.validation.errors.length > 0 || result.validation.warnings.length > 0) && (
          <div className={`card ${result.validation.ok ? 'warn' : 'bad'}`}>
            <h2>Validation</h2>
            <ul>
              {result.validation.errors.map((e) => (
                <li key={`e${e.path}${e.code}`} className="error">
                  {e.code} at {e.path}: {e.message}
                </li>
              ))}
              {result.validation.warnings.map((w) => (
                <li key={`w${w.path}${w.code}`}>
                  Warning {w.code}: {w.message}
                </li>
              ))}
            </ul>
          </div>
        )}

      {result.draftSpec && <DraftSummary result={result} />}

      {(result.status === 'ready' || result.status === 'needs_review') && !saved && (
        <div className="card stack">
          {result.unsupported.length > 0 && (
            <label className="inline">
              <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I understand
              these requests will not be part of the agent.
            </label>
          )}
          <div>
            <button onClick={() => save.mutate()} disabled={!canSave || save.isPending}>
              <Working busy={save.isPending} idle="Save as new version" working="Saving…" />
            </button>
          </div>
          {result.validation?.ok === false && <p className="error">Fix the validation errors first.</p>}
          {save.error && <p className="error">{save.error.message}</p>}
        </div>
      )}
    </section>
  );
}

function DraftSummary({ result }: { result: CompileResult }) {
  const spec = result.draftSpec;
  if (!spec) return null;
  return (
    <div className="card">
      <h2>Draft spec: {spec.name}</h2>
      <p>{spec.purpose}</p>
      <table>
        <thead>
          <tr>
            <th>Tool</th>
            <th>Constraints</th>
          </tr>
        </thead>
        <tbody>
          {spec.tools.map((t) => (
            <tr key={t.name}>
              <td>
                <code>{t.name}</code>
              </td>
              <td>
                {Object.entries(t.constraints ?? {}).map(([k, v]) => (
                  <div key={k}>
                    {k}: {showValue(k, v)}
                  </div>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <details>
        <summary>Full spec (JSON)</summary>
        <pre>{JSON.stringify(spec, null, 2)}</pre>
      </details>
    </div>
  );
}
