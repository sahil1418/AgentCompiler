import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router';
import { api, type CompileResult, type LlmMode, type Presets } from '../http';
import { useWorkspace } from '../session';
import { presetLabel } from '../labels';
import { CompilePipeline } from './CompilePipeline';
import { CompileReview } from './CompileReview';
import { Working } from '../Working';
import { RealAiOption } from './RealAiOption';

/** Screen 3: describe a new agent (fake presets or free text in real mode), then review the result. */
export function Compile() {
  const { sessionId } = useParams();
  const ws = useWorkspace();
  const session = useQuery({
    queryKey: ['compile', sessionId],
    queryFn: () => api.get<CompileResult>(`/api/ws/${ws?.id}/compile-sessions/${sessionId}`),
    enabled: Boolean(ws && sessionId),
  });
  if (!sessionId) return <Describe />;
  if (session.isPending) return <p>Loading…</p>;
  if (session.error) return <p className="error">{session.error.message}</p>;
  return <CompileReview result={session.data} />;
}

function Describe() {
  const ws = useWorkspace();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [mode, setMode] = useState<LlmMode>('fake');
  const [presetKey, setPresetKey] = useState<string>('');
  const [freeText, setFreeText] = useState('');
  const presets = useQuery({
    queryKey: ['fake-presets'],
    queryFn: () => api.get<Presets>('/api/fake-presets'),
    staleTime: Infinity,
  });
  const preset = presets.data?.agentDescriptions.find((p) => p.key === presetKey);
  const description = mode === 'fake' ? (preset?.text ?? '') : freeText;

  const start = useMutation({
    mutationFn: () =>
      api.post<CompileResult>(`/api/ws/${ws?.id}/compile-sessions`, {
        domain: 'customer_support',
        description,
        llmMode: mode,
      }),
    onSuccess: (result) => {
      qc.setQueryData(['compile', result.sessionId], result);
      void navigate(`/compile/${result.sessionId}`);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    start.mutate();
  };

  return (
    <section className="stack">
      <h1>Compile a new agent</h1>
      <CompilePipeline result={null} saved={null} />
      <form onSubmit={submit} className="stack">
        <fieldset>
          <legend>Domain</legend>
          <label className="inline">
            <input type="radio" checked readOnly /> Customer support
          </label>
          <label className="inline muted">
            <input type="radio" disabled /> Inventory (not available yet)
          </label>
        </fieldset>
        <fieldset>
          <legend>AI mode (fixed for this compile)</legend>
          <label className="inline">
            <input type="radio" checked={mode === 'fake'} onChange={() => setMode('fake')} /> Fake AI,
            scripted: preset descriptions only, no quota used
          </label>
          <RealAiOption
            workspaceId={ws?.id}
            checked={mode === 'real'}
            onSelect={() => setMode('real')}
            label="Real AI, any description"
            perUse="a compile uses 2–4"
          />
        </fieldset>
        {mode === 'fake' ? (
          <fieldset>
            <legend>Preset description</legend>
            {presets.data?.agentDescriptions.map((p) => (
              <label key={p.key} className="preset">
                <input
                  type="radio"
                  name="preset"
                  checked={presetKey === p.key}
                  onChange={() => setPresetKey(p.key)}
                />
                <span>
                  <strong>{presetLabel(p.label)}</strong>
                  <br />“{p.text}”<br />
                  <span className="muted">Expect: {p.expect}</span>
                </span>
              </label>
            ))}
          </fieldset>
        ) : (
          <label>
            Describe the agent
            <textarea
              rows={5}
              value={freeText}
              onChange={(e) => setFreeText(e.target.value)}
              maxLength={4000}
            />
          </label>
        )}
        <div>
          <button type="submit" disabled={!description.trim() || start.isPending}>
            <Working busy={start.isPending} idle="Compile" working="Compiling…" />
          </button>
        </div>
        {start.error && <p className="error">{start.error.message}</p>}
      </form>
    </section>
  );
}
