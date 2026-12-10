import { useQuery } from '@tanstack/react-query';
import { api } from '../http';

type Quota = { realAi: boolean; requestsLeft?: number };

/**
 * The "Real AI" choice with today's remaining requests. When real AI is off or used up it is disabled
 * and points to fake mode, so a reviewer always has a way forward. Fetched when the form opens; no
 * polling (zero-cost rules).
 */
export function RealAiOption(props: {
  workspaceId: string | undefined;
  checked: boolean;
  onSelect: () => void;
  label: string;
  perUse: string;
}) {
  const quota = useQuery({
    queryKey: ['quota', props.workspaceId],
    queryFn: () => api.get<Quota>(`/api/ws/${props.workspaceId}/quota`),
    enabled: Boolean(props.workspaceId),
  });
  const left = quota.data?.requestsLeft ?? 0;
  const unavailable = quota.data ? !quota.data.realAi || left < 1 : false;
  const note = !quota.data
    ? ''
    : !quota.data.realAi
      ? 'Not configured on this server: use fake AI.'
      : left < 1
        ? "Today's free real-AI requests are used up: use fake AI (all features work there). Resets 00:00 UTC."
        : `${left} real-AI requests left today; ${props.perUse}.`;
  return (
    <label className="inline">
      <input type="radio" checked={props.checked} disabled={unavailable} onChange={props.onSelect} />{' '}
      {props.label} <span className="muted">{note}</span>
    </label>
  );
}
