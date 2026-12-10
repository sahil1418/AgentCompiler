import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../http';
import { useWorkspace } from '../session';

const TOOLS = [
  'create_refund',
  'check_refund_eligibility',
  'get_order',
  'add_ticket_note',
  'handoff_to_human',
];

/**
 * Demo workspaces only (SPEC §4.7 step 6): make a tool fail with a transient error on its next N
 * attempts, then watch the retries in the live trace. Three failures exhaust the retries.
 */
export function FaultPanel() {
  const ws = useWorkspace();
  const qc = useQueryClient();
  const [toolName, setToolName] = useState('create_refund');
  const [remaining, setRemaining] = useState(2);
  const base = `/api/ws/${ws?.id}/faults`;
  const faults = useQuery({
    queryKey: ['faults', ws?.id],
    queryFn: () => api.get<{ faults: { id: string; toolName: string; remaining: number }[] }>(base),
    enabled: Boolean(ws),
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['faults', ws?.id] });
  const add = useMutation({ mutationFn: () => api.post(base, { toolName, remaining }), onSuccess: refresh });
  const clear = useMutation({ mutationFn: () => api.del(base), onSuccess: refresh });
  const pending = faults.data?.faults.filter((f) => f.remaining > 0) ?? [];

  return (
    <details className="card">
      <summary>Fault injection (demo only)</summary>
      <div className="stack">
        <div className="row">
          Make
          <select value={toolName} onChange={(e) => setToolName(e.target.value)}>
            {TOOLS.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
          fail on its next
          <select value={remaining} onChange={(e) => setRemaining(Number(e.target.value))}>
            {[1, 2, 3, 4, 5].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
          attempts
          <button onClick={() => add.mutate()} disabled={add.isPending}>
            Add
          </button>
        </div>
        <span className="muted">
          Up to 3 attempts per call: 2 failures then success, 3 or more and the call fails.
        </span>
        {pending.length > 0 && (
          <div className="row">
            <span>Pending: {pending.map((f) => `${f.toolName} × ${f.remaining}`).join(', ')}</span>
            <button className="secondary" onClick={() => clear.mutate()} disabled={clear.isPending}>
              Clear
            </button>
          </div>
        )}
        {(add.error ?? clear.error) && <p className="error">{(add.error ?? clear.error)?.message}</p>}
      </div>
    </details>
  );
}
