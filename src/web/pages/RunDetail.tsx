import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { api, inr, type Approval, type Trace } from '../http';
import { pollWhileUnfinished, useWorkspace } from '../session';
import { modelLabel, StatusBadge, TraceView } from './Trace';

/** Screen 6: the full trace of one run, polled only while it is unfinished and the tab is visible. */
export function RunDetail() {
  const { runId } = useParams();
  const ws = useWorkspace();
  const trace = useQuery({
    queryKey: ['trace', runId],
    queryFn: () => api.get<Trace>(`/api/ws/${ws?.id}/runs/${runId}`),
    enabled: Boolean(ws && runId),
    refetchInterval: (q) => pollWhileUnfinished(q.state.data?.run.status),
  });
  if (trace.isPending) return <p>Loading…</p>;
  if (trace.error) return <p className="error">{trace.error.message}</p>;
  const { run } = trace.data;
  return (
    <section className="stack">
      <div className="row">
        <h1>Run</h1>
        <code className="muted">{run.id}</code>
        <span className="spacer" />
        {run.conversationId && <Link to={`/console/${run.conversationId}`}>Conversation</Link>}
      </div>
      <dl className="card run-summary">
        <div>
          <dt>Outcome</dt>
          <dd>
            {run.outcome ? (
              run.outcome.replace(/_/g, ' ')
            ) : run.failureReason ? (
              `Failed: ${run.failureReason}`
            ) : (
              <StatusBadge status={run.status} />
            )}
          </dd>
        </div>
        <div>
          <dt>Mode</dt>
          <dd>{run.llmMode === 'fake' ? 'Fake AI · scripted' : 'Real AI'}</dd>
        </div>
        <div>
          <dt>Model</dt>
          <dd>{run.llmMode === 'fake' ? 'Scripted answers' : modelLabel(run)}</dd>
        </div>
        <div>
          <dt>Steps</dt>
          <dd className="num">{run.stepCount}</dd>
        </div>
        <div>
          <dt>Tool calls</dt>
          <dd className="num">{run.toolCallCount}</dd>
        </div>
        <div>
          <dt>Approval</dt>
          <dd>{approvalText(trace.data.approvals)}</dd>
        </div>
        <div>
          <dt>Recorded</dt>
          <dd className="num">
            {new Date(run.createdAt).toLocaleTimeString()}
            {run.finishedAt ? ` → ${new Date(run.finishedAt).toLocaleTimeString()}` : ' → running'}
          </dd>
        </div>
      </dl>
      <TraceView trace={trace.data} summary={false} />
    </section>
  );
}

/** The approval line, from the run's approval records only. */
function approvalText(approvals: Approval[]): string {
  if (approvals.length === 0) return 'None needed';
  return approvals
    .map((a) => {
      const amount = a.amountPaise !== null ? `${inr(a.amountPaise)} ` : '';
      const words: Record<string, string> = {
        pending: 'waiting',
        approved: 'approved',
        rejected: 'rejected',
        expired: 'expired',
      };
      return `${amount}${words[a.status] ?? a.status}`;
    })
    .join(', ');
}
