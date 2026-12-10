import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { api, type Spec, type VersionRow } from '../http';
import { useWorkspace } from '../session';
import { showValue } from './CompileReview';
import { ModeBadge } from './Trace';

type AgentDetailData = {
  agent: { id: string; name: string; domain: string; activeVersionId: string | null };
  versions: VersionRow[];
};

/** Screen 4 (thin): versions, activation, and the way into the test console. */
export function AgentDetail() {
  const { agentId } = useParams();
  const ws = useWorkspace();
  const qc = useQueryClient();
  const [openVersion, setOpenVersion] = useState<string | null>(null);
  const detail = useQuery({
    queryKey: ['agent', agentId],
    queryFn: () => api.get<AgentDetailData>(`/api/ws/${ws?.id}/agents/${agentId}`),
    enabled: Boolean(ws && agentId),
  });
  const activate = useMutation({
    mutationFn: (versionId: string) =>
      api.post(`/api/ws/${ws?.id}/agents/${agentId}/activate`, { versionId }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['agent', agentId] });
      void qc.invalidateQueries({ queryKey: ['agents'] });
    },
  });
  const isBuilder = ws?.roles.includes('builder') ?? false;

  if (detail.isPending) return <p>Loading…</p>;
  if (detail.error) return <p className="error">{detail.error.message}</p>;
  const { agent, versions } = detail.data;

  return (
    <section className="stack">
      <div className="row">
        <h1>{agent.name}</h1>
        <span className="muted">{agent.domain}</span>
        <span className="spacer" />
        {agent.activeVersionId && isBuilder && (
          <Link className="button" to={`/console?agent=${agent.id}`}>
            Open test console
          </Link>
        )}
      </div>
      {!agent.activeVersionId && (
        <p className="card warn">No active version yet. Activate one to run conversations with it.</p>
      )}
      <table>
        <thead>
          <tr>
            <th>Version</th>
            <th>Source</th>
            <th>Created</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {versions.map((v) => {
            const active = v.id === agent.activeVersionId;
            return (
              <tr key={v.id}>
                <td>
                  <button className="link" onClick={() => setOpenVersion(openVersion === v.id ? null : v.id)}>
                    v{v.versionNumber}
                  </button>{' '}
                  {active && <span className="badge st-succeeded">active</span>}
                </td>
                <td>
                  {v.source} <ModeBadge mode={v.llmMode} />
                </td>
                <td>{new Date(v.createdAt).toLocaleString()}</td>
                <td>
                  {!active && isBuilder && (
                    <button onClick={() => activate.mutate(v.id)} disabled={activate.isPending}>
                      Activate
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {activate.error && <p className="error">{activate.error.message}</p>}
      {openVersion && <VersionSpec versionId={openVersion} />}
    </section>
  );
}

function VersionSpec({ versionId }: { versionId: string }) {
  const ws = useWorkspace();
  const v = useQuery({
    queryKey: ['version', versionId],
    queryFn: () =>
      api.get<{ version: { versionNumber: number; spec: Spec } }>(`/api/ws/${ws?.id}/versions/${versionId}`),
    staleTime: Infinity, // versions are immutable
  });
  if (!v.data) return null;
  const { spec, versionNumber } = v.data.version;
  return (
    <div className="card">
      <h2>
        v{versionNumber}: {spec.name}
      </h2>
      <p>{spec.purpose}</p>
      <ul>
        {spec.tools.map((t) => (
          <li key={t.name}>
            <code>{t.name}</code>
            {Object.entries(t.constraints ?? {}).map(([k, val]) => (
              <span key={k} className="muted">
                {' '}
                · {k}: {showValue(k, val)}
              </span>
            ))}
          </li>
        ))}
      </ul>
      <details>
        <summary>Full spec (JSON)</summary>
        <pre>{JSON.stringify(spec, null, 2)}</pre>
      </details>
    </div>
  );
}
