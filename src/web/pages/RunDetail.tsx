import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { api, type Trace } from '../http';
import { pollWhileUnfinished, useWorkspace } from '../session';
import { TraceView } from './Trace';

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
      <p className="muted">
        Model: {run.provider}/{run.model} · started {new Date(run.createdAt).toLocaleString()}
        {run.finishedAt && ` · finished ${new Date(run.finishedAt).toLocaleString()}`}
      </p>
      <TraceView trace={trace.data} />
    </section>
  );
}
