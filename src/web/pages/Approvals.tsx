import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { api, inr, type Approval, type LlmMode, type Message, type Run, type ToolCall } from '../http';
import { useMe, useWorkspace } from '../session';
import { Working } from '../Working';
import { ModeBadge, MoneyStamp, StatusBadge } from './Trace';
import type { Stamp } from './trace-rows';

type InboxRow = Approval & { llmMode: LlmMode; startedByUserId: string | null };

/**
 * Screen 7: approvals inbox. Read when opened or refreshed by hand, never polled, so an open inbox
 * doesn't keep the free database awake. Past-due approvals show as expired (the server expires on read).
 */
export function Approvals() {
  const ws = useWorkspace();
  const [showAll, setShowAll] = useState(false);
  const inbox = useQuery({
    queryKey: ['approvals', ws?.id, showAll],
    queryFn: () =>
      api.get<{ approvals: InboxRow[] }>(`/api/ws/${ws?.id}/approvals${showAll ? '' : '?status=pending'}`),
    enabled: Boolean(ws),
  });
  if (!ws?.roles.includes('approver')) return <p>Only approvers can see the approvals inbox.</p>;
  return (
    <section className="stack">
      <div className="row">
        <h1>Approvals</h1>
        <label className="inline">
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> show
          decided
        </label>
        <span className="spacer" />
        <button className="secondary" onClick={() => void inbox.refetch()} disabled={inbox.isFetching}>
          Refresh
        </button>
      </div>
      {inbox.error && <p className="error">{inbox.error.message}</p>}
      {inbox.data?.approvals.length === 0 && <p className="muted">Nothing waiting for a decision.</p>}
      {inbox.data && inbox.data.approvals.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Request</th>
              <th>Amount</th>
              <th>Status</th>
              <th>Expires</th>
              <th>Decision</th>
            </tr>
          </thead>
          <tbody>
            {inbox.data.approvals.map((a) => (
              <tr key={a.id}>
                <td>
                  <Link to={`/approvals/${a.id}`}>{a.summary}</Link> <ModeBadge mode={a.llmMode} />
                </td>
                <td>{a.amountPaise !== null ? inr(a.amountPaise) : '—'}</td>
                <td>
                  <StatusBadge status={a.status} />
                </td>
                <td>{new Date(a.expiresAt).toLocaleString()}</td>
                <td>{a.status === 'pending' ? <RowDecision row={a} /> : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/**
 * Approve or reject from the list. Shown only to an approver who did not start the run (SPEC
 * separation of duties); the server re-checks both and decides atomically, so this only hides
 * buttons that would be refused.
 */
function RowDecision({ row }: { row: InboxRow }) {
  const ws = useWorkspace();
  const me = useMe().data;
  const qc = useQueryClient();
  const decide = useMutation({
    mutationFn: (path: 'approve' | 'reject') => api.post(`/api/ws/${ws?.id}/approvals/${row.id}/${path}`, {}),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['approvals'] });
      void qc.invalidateQueries({ queryKey: ['approval', row.id] });
    },
  });
  if (!ws?.roles.includes('approver')) return null;
  if (me && row.startedByUserId === me.user.id)
    return <span className="muted">You started this run; another approver decides.</span>;
  return (
    <div className="stack" style={{ gap: 'var(--space-1)' }}>
      <div className="row-actions">
        <button onClick={() => decide.mutate('approve')} disabled={decide.isPending}>
          <Working
            busy={decide.isPending && decide.variables === 'approve'}
            idle="Approve"
            working="Approving…"
          />
        </button>
        <button className="secondary" onClick={() => decide.mutate('reject')} disabled={decide.isPending}>
          <Working
            busy={decide.isPending && decide.variables === 'reject'}
            idle="Reject"
            working="Rejecting…"
          />
        </button>
      </div>
      {decide.error && <span className="error">{decide.error.message}</span>}
    </div>
  );
}

type ApprovalDetailData = {
  approval: Approval;
  run: Run | null;
  toolCalls: ToolCall[];
  messages: Omit<Message, 'id' | 'runId'>[];
};

/** One approval: the frozen arguments and amount, the conversation, the run's tool calls, and the decision. */
export function ApprovalDetail() {
  const { approvalId } = useParams();
  const ws = useWorkspace();
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const detail = useQuery({
    queryKey: ['approval', approvalId],
    queryFn: () => api.get<ApprovalDetailData>(`/api/ws/${ws?.id}/approvals/${approvalId}`),
    enabled: Boolean(ws && approvalId),
  });
  const decide = useMutation({
    mutationFn: (path: 'approve' | 'reject') =>
      api.post(`/api/ws/${ws?.id}/approvals/${approvalId}/${path}`, note.trim() ? { note: note.trim() } : {}),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['approval', approvalId] });
      void qc.invalidateQueries({ queryKey: ['approvals'] });
    },
  });
  if (detail.isPending) return <p>Loading…</p>;
  if (detail.error) return <p className="error">{detail.error.message}</p>;
  const { approval, run, toolCalls, messages } = detail.data;
  return (
    <section className="stack">
      <div className="row">
        <h1>Approval</h1>
        <StatusBadge status={approval.status} />
        {run && <ModeBadge mode={run.llmMode} />}
        <span className="spacer" />
        {run && <Link to={`/runs/${run.id}`}>Full trace</Link>}
      </div>
      <div className="card stack">
        <MoneyStamp stamp={approvalStamp(approval)} />
        <p className="muted">
          Frozen arguments: exactly these run if approved, after the data is checked again.
        </p>
        <pre>{JSON.stringify(approval.requestedArgs, null, 2)}</pre>
      </div>
      {approval.status === 'pending' && (
        <div className="card stack">
          <label>
            Note (optional)
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
          </label>
          <div className="row">
            <button onClick={() => decide.mutate('approve')} disabled={decide.isPending}>
              <Working
                busy={decide.isPending && decide.variables === 'approve'}
                idle="Approve"
                working="Approving…"
              />
            </button>
            <button className="secondary" onClick={() => decide.mutate('reject')} disabled={decide.isPending}>
              <Working
                busy={decide.isPending && decide.variables === 'reject'}
                idle="Reject"
                working="Rejecting…"
              />
            </button>
          </div>
          {decide.error && <p className="error">{decide.error.message}</p>}
        </div>
      )}
      <div className="card">
        <h2>Conversation</h2>
        {messages.map((m, i) => (
          <div key={i} className={`msg ${m.role}`}>
            <span className="muted">{m.role}</span>
            <div>{m.content}</div>
          </div>
        ))}
      </div>
      <div className="card">
        <h2>Tool calls so far</h2>
        <ul>
          {toolCalls.map((c) => (
            <li key={c.id}>
              <code>{c.toolName}</code> <StatusBadge status={c.status} />
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

/** The same stamp the trace uses, from the approval record (its amount was computed by the backend). */
function approvalStamp(a: Approval): Stamp {
  const decided: Record<string, { title: string; tone: Stamp['tone'] }> = {
    approved: { title: 'Approved', tone: 'executed' },
    rejected: { title: 'Rejected', tone: 'blocked' },
    expired: { title: 'Approval expired', tone: 'blocked' },
  };
  const head = decided[a.status] ?? { title: 'Approval requested', tone: 'awaiting' as const };
  return {
    ...head,
    amountPaise: a.amountPaise,
    detail: a.summary,
    decision: a.note ? `Note: “${a.note}”` : null,
  };
}
