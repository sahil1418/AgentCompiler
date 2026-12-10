import type { CSSProperties } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type CompileResult } from '../http';
import { useWorkspace } from '../session';

export type Saved = { agentId: string; versionId: string; versionNumber: number };
type State = 'done' | 'current' | 'stopped' | 'todo';

/**
 * The compiler as a pipeline: Describe → Questions → Review → Saved. Each stage's note comes from the
 * compile result or the saved version record; the spec hash is read back from the saved version.
 */
export function CompilePipeline({ result, saved }: { result: CompileResult | null; saved: Saved | null }) {
  const ws = useWorkspace();
  const version = useQuery({
    queryKey: ['version', saved?.versionId],
    queryFn: () =>
      api.get<{ version: { specHash: string } }>(`/api/ws/${ws?.id}/versions/${saved?.versionId}`),
    enabled: Boolean(ws && saved),
    staleTime: Infinity, // versions are immutable
  });
  const status = result?.status;
  const nothing = status === 'nothing_supported';
  const stages: { name: string; state: State; note: string }[] = [
    {
      name: 'Describe',
      state: !result ? 'current' : nothing ? 'stopped' : 'done',
      note: !result
        ? 'Pick a description'
        : nothing
          ? 'Nothing maps to a supported tool'
          : `${result.supported.length} mapped · ${result.unsupported.length} unsupported`,
    },
    {
      name: 'Questions',
      state: !result || nothing ? 'todo' : status === 'needs_answers' ? 'current' : 'done',
      note:
        status === 'needs_answers'
          ? `${result?.questions.length ?? 0} to answer`
          : result && !nothing
            ? 'None open'
            : '',
    },
    {
      name: 'Review',
      state: status === 'ready' || status === 'needs_review' ? (saved ? 'done' : 'current') : 'todo',
      note:
        status === 'ready' || status === 'needs_review'
          ? `${result?.defaulted.length ?? 0} defaulted · ${
              result?.validation?.ok ? 'validation passed' : 'validation failed'
            }`
          : '',
    },
    {
      name: 'Saved',
      state: saved ? 'done' : 'todo',
      note: saved
        ? `v${saved.versionNumber}${version.data ? ` · ${version.data.version.specHash.slice(0, 12)}` : ''}`
        : '',
    },
  ];
  // The bar marks the current stage and slides when a stage completes (CSS transition on --stage).
  const current = stages.findIndex((st) => st.state === 'current');
  const at = current >= 0 ? current : saved ? 3 : -1;
  return (
    <div className="pipeline-wrap">
      <ol className="pipeline" aria-label="Compile progress">
        {stages.map((s) => (
          <li key={s.name} className={s.state} aria-current={s.state === 'current' ? 'step' : undefined}>
            <strong>{s.name}</strong>
            <span className="num">{s.note || ' '}</span>
          </li>
        ))}
      </ol>
      {at >= 0 && <span className="pipe-bar" aria-hidden="true" style={{ '--stage': at } as CSSProperties} />}
    </div>
  );
}
