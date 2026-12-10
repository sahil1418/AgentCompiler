import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { api, type AgentRow, type LlmMode, type Message, type Presets, type Trace } from '../http';
import { pollWhileUnfinished, useWorkspace } from '../session';
import { FaultPanel } from './FaultPanel';
import { RealAiOption } from './RealAiOption';
import { Working } from '../Working';
import { TraceView } from './Trace';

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
    <section className="stack">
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
            <input type="radio" checked={mode === 'fake'} onChange={() => setMode('fake')} /> Fake AI,
            scripted: preset messages only, no quota used
          </label>
          <RealAiOption
            workspaceId={ws?.id}
            checked={mode === 'real'}
            onSelect={() => setMode('real')}
            label="Real AI, any message"
            perUse="one reply uses 2–5"
          />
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
          <span className="spacer" />
          <Link to="/console">Start a new conversation</Link>
        </div>
        <div className="messages">
          {messages.length === 0 && <p className="placeholder">No messages yet. Send one as the customer.</p>}
          {messages.map((m) => (
            <div key={m.id} className={`msg ${m.role}`}>
              <span className="who-said">
                {m.role === 'customer' ? 'Customer' : m.role === 'agent' ? 'Agent' : 'System'}
              </span>
              <div>{m.content}</div>
            </div>
          ))}
        </div>
        {conversation.llmMode === 'fake' ? (
          <div className="stack">
            <h3>Send a preset message</h3>
            <ul className="presets">
              {presets.data?.customerMessages.map((p) => (
                <li key={p.key}>
                  <button
                    disabled={busy || send.isPending}
                    onClick={() => send.mutate(p.text)}
                    title={`${p.text}\nExpect: ${p.expect}`}
                  >
                    <span>
                      <span className="label">{p.label}</span>
                      <span className="text">{p.text}</span>
                    </span>
                    <span className="send">
                      <Working
                        busy={send.isPending && send.variables === p.text}
                        idle="Send"
                        working="Sending…"
                      />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <form onSubmit={submit} className="row message-composer">
            <label>
              Customer message
              <input
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="Message as the customer"
              />
            </label>
            <button type="submit" disabled={busy || !text.trim() || send.isPending}>
              <Working busy={send.isPending} idle="Send" working="Sending…" />
            </button>
          </form>
        )}
        {busy && (
          // D27: one run per conversation; the API refuses a new message with RUN_IN_PROGRESS anyway.
          <p className="muted">
            {latestRun?.status === 'waiting_approval'
              ? 'Sending is paused until an approver decides the pending refund.'
              : 'Sending is paused until the agent finishes the current run.'}
          </p>
        )}
        {send.error && <p className="error">{send.error.message}</p>}
        {ws?.kind === 'demo' && <FaultPanel />}
      </div>
      <div className="stack">
        <div className="row">
          <h2>Trace of the latest run</h2>
          <span className="spacer" />
          {latestRun && <Link to={`/runs/${latestRun.id}`}>Open run detail</Link>}
        </div>
        {latestRun?.status === 'waiting_approval' && <ApprovalBanner trace={trace.data} />}
        {trace.data ? (
          <TraceView trace={trace.data} startedHere={trace.data.run.id === send.data?.runId} />
        ) : (
          <p className="placeholder">
            {latestRun ? 'Loading the trace…' : 'No run yet. Send a message to start one.'}
          </p>
        )}
      </div>
    </section>
  );
}

/**
 * One banner for the run that waits on a person. In a demo workspace it offers the existing demo switch
 * to the approver user; the backend still decides who may approve (the run's starter never can).
 */
function ApprovalBanner({ trace }: { trace: Trace | undefined }) {
  const ws = useWorkspace();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const pending = trace?.approvals.find((a) => a.status === 'pending');
  const isApprover = ws?.roles.includes('approver') ?? false;
  const toApprover = useMutation({
    mutationFn: () => api.post('/api/demo/switch', { role: 'approver' }),
    onSuccess: () => {
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
      void qc.invalidateQueries({ queryKey: ['me'] });
      void navigate(pending ? `/approvals/${pending.id}` : '/approvals');
    },
  });
  return (
    <div className="banner" role="status">
      <span>
        <strong>Waiting for approval.</strong> {pending?.summary ?? 'An approver must decide this refund.'}
      </span>
      <span className="spacer" />
      {isApprover && pending ? (
        <Link className="button" to={`/approvals/${pending.id}`}>
          Review this approval
        </Link>
      ) : ws?.kind === 'demo' ? (
        <button className="amber" onClick={() => toApprover.mutate()} disabled={toApprover.isPending}>
          <Working
            busy={toApprover.isPending}
            idle="Switch to Demo Approver to review"
            working="Switching…"
          />
        </button>
      ) : (
        <span className="muted">A user with the approver role decides it.</span>
      )}
      {toApprover.error && <p className="error">{toApprover.error.message}</p>}
    </div>
  );
}
