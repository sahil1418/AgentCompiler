import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { api, type AgentRow, type LlmMode, type Message, type Presets, type Trace } from '../http';
import { pollWhileUnfinished, useWorkspace } from '../session';
import { FaultPanel } from './FaultPanel';
import { ModeBadge, StatusBadge, TraceView } from './Trace';

type ConversationView = {
  conversation: { id: string; agentId: string; llmMode: LlmMode; customerId: string };
  messages: Message[];
  runs: { id: string; status: string; outcome: string | null; createdAt: string }[];
};

/** Screen 5: start a conversation as a test customer, chat, and watch the live trace. */
export function Console() {
  const { conversationId } = useParams();
  return conversationId ? <Conversation id={conversationId} /> : <StartConversation />;
}

function StartConversation() {
  const ws = useWorkspace();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [agentId, setAgentId] = useState(params.get('agent') ?? '');
  const [customerId, setCustomerId] = useState('');
  const [mode, setMode] = useState<LlmMode>('fake');
  const agents = useQuery({
    queryKey: ['agents', ws?.id],
    queryFn: () => api.get<{ agents: AgentRow[] }>(`/api/ws/${ws?.id}/agents`),
    enabled: Boolean(ws),
  });
  const customers = useQuery({
    queryKey: ['customers', ws?.id],
    queryFn: () =>
      api.get<{ customers: { id: string; name: string; email: string }[] }>(`/api/ws/${ws?.id}/customers`),
    enabled: Boolean(ws),
  });
  // Fetched once when the form opens; no polling (CLAUDE.md zero-cost rules).
  const quota = useQuery({
    queryKey: ['quota', ws?.id],
    queryFn: () => api.get<{ realAi: boolean; requestsLeft?: number }>(`/api/ws/${ws?.id}/quota`),
    enabled: Boolean(ws),
  });
  const runnable = agents.data?.agents.filter((a) => a.activeVersionId) ?? [];
  const start = useMutation({
    mutationFn: () =>
      api.post<{ conversationId: string }>(`/api/ws/${ws?.id}/conversations`, {
        agentId,
        customerId,
        llmMode: mode,
      }),
    onSuccess: (r) => void navigate(`/console/${r.conversationId}`),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    start.mutate();
  };

  if (!ws?.roles.includes('builder')) return <p>Only builders can use the test console.</p>;
  return (
    <section>
      <h1>Test console</h1>
      <form className="stack card narrow" onSubmit={submit}>
        <label>
          Agent (active version)
          <select value={agentId} onChange={(e) => setAgentId(e.target.value)} required>
            <option value="">Choose…</option>
            {runnable.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name} (v{a.activeVersionNumber})
              </option>
            ))}
          </select>
        </label>
        <label>
          Act as test customer
          <select value={customerId} onChange={(e) => setCustomerId(e.target.value)} required>
            <option value="">Choose…</option>
            {customers.data?.customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.email})
              </option>
            ))}
          </select>
        </label>
        <fieldset>
          <legend>AI mode (fixed for the whole conversation)</legend>
          <label className="inline">
            <input type="radio" checked={mode === 'fake'} onChange={() => setMode('fake')} />{' '}
            <span className="badge fake">FAKE AI</span> preset messages only
          </label>
          <label className="inline">
            <input type="radio" checked={mode === 'real'} onChange={() => setMode('real')} /> Real AI
            <span className="muted">
              {quota.data
                ? quota.data.realAi
                  ? `(${quota.data.requestsLeft ?? 0} AI requests left today; a reply uses several)`
                  : '(not configured on this server)'
                : ''}
            </span>
          </label>
        </fieldset>
        <div>
          <button type="submit" disabled={!agentId || !customerId || start.isPending}>
            Start conversation
          </button>
        </div>
        {start.error && <p className="error">{start.error.message}</p>}
      </form>
    </section>
  );
}

function Conversation({ id }: { id: string }) {
  const ws = useWorkspace();
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const base = `/api/ws/${ws?.id}`;
  const view = useQuery({
    queryKey: ['conversation', id],
    queryFn: () => api.get<ConversationView>(`${base}/conversations/${id}`),
    enabled: Boolean(ws),
    refetchInterval: (q) => pollWhileUnfinished(q.state.data?.runs[0]?.status),
  });
  const latestRun = view.data?.runs[0];
  // A run uses up injected faults, so refresh the fault panel's count whenever the run's status changes.
  useEffect(() => {
    void qc.invalidateQueries({ queryKey: ['faults', ws?.id] });
  }, [qc, ws?.id, latestRun?.status]);
  const trace = useQuery({
    queryKey: ['trace', latestRun?.id],
    queryFn: () => api.get<Trace>(`${base}/runs/${latestRun?.id}`),
    enabled: Boolean(ws && latestRun),
    refetchInterval: (q) => pollWhileUnfinished(q.state.data?.run.status ?? latestRun?.status),
  });
  const presets = useQuery({
    queryKey: ['fake-presets'],
    queryFn: () => api.get<Presets>('/api/fake-presets'),
    staleTime: Infinity,
  });
  const send = useMutation({
    mutationFn: (content: string) =>
      api.post<{ runId: string }>(`${base}/conversations/${id}/messages`, { content }),
    onSuccess: () => {
      setText('');
      void qc.invalidateQueries({ queryKey: ['conversation', id] });
    },
  });

  if (view.isPending) return <p>Loading…</p>;
  if (view.error) return <p className="error">{view.error.message}</p>;
  const { conversation, messages } = view.data;
  const busy = Boolean(latestRun && pollWhileUnfinished(latestRun.status) !== false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send.mutate(text);
  };

  return (
    <section className="console">
      <div className="chat stack">
        <div className="row">
          <h1>Conversation</h1>
          <ModeBadge mode={conversation.llmMode} />
          <span className="spacer" />
          <Link to="/console">New conversation</Link>
        </div>
        <div className="messages">
          {messages.length === 0 && <p className="muted">Send a message as the customer.</p>}
          {messages.map((m) => (
            <div key={m.id} className={`msg ${m.role}`}>
              <span className="muted">{m.role}</span>
              <div>{m.content}</div>
            </div>
          ))}
        </div>
        {conversation.llmMode === 'fake' ? (
          <div className="stack">
            <span className="muted">Fake AI answers these preset messages only:</span>
            {presets.data?.customerMessages.map((p) => (
              <button
                key={p.key}
                className="preset-button"
                disabled={busy || send.isPending}
                onClick={() => send.mutate(p.text)}
              >
                <strong>{p.label}</strong>
                <br />
                {p.text}
              </button>
            ))}
          </div>
        ) : (
          <form onSubmit={submit} className="row">
            <input
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Message as the customer"
            />
            <button type="submit" disabled={busy || !text.trim() || send.isPending}>
              Send
            </button>
          </form>
        )}
        {send.error && <p className="error">{send.error.message}</p>}
        {ws?.kind === 'demo' && <FaultPanel />}
      </div>
      <div className="stack">
        <div className="row">
          <h2>Live trace</h2>
          {latestRun && <StatusBadge status={latestRun.status} />}
          <span className="spacer" />
          {latestRun && <Link to={`/runs/${latestRun.id}`}>Run detail</Link>}
        </div>
        {latestRun?.status === 'waiting_approval' && (
          <p className="card warn">
            Waiting for an approver. A different user with the approver role decides it.
          </p>
        )}
        {trace.data ? <TraceView trace={trace.data} /> : <p className="muted">No run yet.</p>}
      </div>
    </section>
  );
}
