import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api, type AgentRow, type LlmMode, type Spec } from '../http';
import { approvalRule } from '../labels';
import { useWorkspace } from '../session';

type VersionData = {
  version: { versionNumber: number; spec: Spec; specHash: string; source: string; llmMode: LlmMode | null };
};

/** Screen 2: one panel per agent with its active version, read from the existing version records. */
export function Agents() {
  const ws = useWorkspace();
  const agents = useQuery({
    queryKey: ['agents', ws?.id],
    queryFn: () => api.get<{ agents: AgentRow[] }>(`/api/ws/${ws?.id}/agents`),
    enabled: Boolean(ws),
  });
  const isBuilder = ws?.roles.includes('builder') ?? false;

  return (
    <section className="stack">
      <div className="row">
        <h1>Agents</h1>
        <span className="spacer" />
        {isBuilder && (
          <Link className="button" to="/agents/new">
            Compile a new agent
          </Link>
        )}
      </div>
      {agents.isPending && <p className="placeholder">Loading agents…</p>}
      {agents.error && <p className="error">{agents.error.message}</p>}
      {agents.data?.agents.length === 0 && (
        <p className="placeholder">
          No agents yet.{isBuilder ? ' Compile one from a plain-English description.' : ''}
        </p>
      )}
      <div className="agent-panels">
        {agents.data?.agents.map((a) => (
          <AgentPanel key={a.id} agent={a} />
        ))}
      </div>
    </section>
  );
}

function AgentPanel({ agent }: { agent: AgentRow }) {
  const ws = useWorkspace();
  const version = useQuery({
    queryKey: ['version', agent.activeVersionId],
    queryFn: () => api.get<VersionData>(`/api/ws/${ws?.id}/versions/${agent.activeVersionId}`),
    enabled: Boolean(ws && agent.activeVersionId),
    staleTime: Infinity, // versions are immutable
  });
  const v = version.data?.version;
  return (
    <article className="card agent-panel">
      <div className="stack" style={{ gap: 'var(--space-2)' }}>
        <h2>
          <Link to={`/agents/${agent.id}`}>{agent.name}</Link>
        </h2>
        {v && <p className="muted">{v.spec.purpose}</p>}
        {!agent.activeVersionId && <p className="muted">No active version yet.</p>}
        {agent.activeVersionId && !v && !version.error && (
          <p className="muted">Loading the active version…</p>
        )}
        {version.error && <p className="error">{version.error.message}</p>}
        {v && (
          <dl className="facts">
            <dt>Active version</dt>
            <dd className="num">
              v{v.versionNumber} · {v.source.replace(/_/g, ' ')}
              {v.llmMode ? ` · ${v.llmMode === 'fake' ? 'fake AI' : 'real AI'}` : ''}
            </dd>
            <dt>Spec hash</dt>
            <dd>
              <code title={v.specHash}>{v.specHash.slice(0, 16)}</code>
            </dd>
            <dt>Tools</dt>
            <dd>{v.spec.tools.map((t) => t.name).join(', ')}</dd>
            <dt>Approval rule</dt>
            <dd>{approvalRule(v.spec)}</dd>
          </dl>
        )}
      </div>
      <div>
        <span className="muted">{agent.domain.replace(/_/g, ' ')}</span>
      </div>
    </article>
  );
}
