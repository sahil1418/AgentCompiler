import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { api, type AgentRow } from '../http';
import { useWorkspace } from '../session';

/** Screen 2: the workspace's agents with their active version. */
export function Agents() {
  const ws = useWorkspace();
  const agents = useQuery({
    queryKey: ['agents', ws?.id],
    queryFn: () => api.get<{ agents: AgentRow[] }>(`/api/ws/${ws?.id}/agents`),
    enabled: Boolean(ws),
  });
  const isBuilder = ws?.roles.includes('builder') ?? false;

  return (
    <section>
      <div className="row">
        <h1>Agents</h1>
        <span className="spacer" />
        {isBuilder && (
          <Link className="button" to="/agents/new">
            New agent
          </Link>
        )}
      </div>
      {agents.isPending && <p>Loading…</p>}
      {agents.error && <p className="error">{agents.error.message}</p>}
      {agents.data?.agents.length === 0 && (
        <p className="muted">No agents yet. {isBuilder ? 'Click New agent to describe one.' : ''}</p>
      )}
      {agents.data && agents.data.agents.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Domain</th>
              <th>Active version</th>
            </tr>
          </thead>
          <tbody>
            {agents.data.agents.map((a) => (
              <tr key={a.id}>
                <td>
                  <Link to={`/agents/${a.id}`}>{a.name}</Link>
                </td>
                <td>{a.domain}</td>
                <td>
                  {a.activeVersionNumber ? `v${a.activeVersionNumber}` : <span className="muted">none</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
