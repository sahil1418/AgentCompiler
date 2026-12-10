import { useQuery } from '@tanstack/react-query';
import { useMatch } from 'react-router';
import { api, type LlmMode, type Trace } from './http';
import { ModeBadge } from './pages/Trace';
import { useWorkspace } from './session';

type Quota = { realAi: boolean; requestsLeft?: number };
type ConversationHead = { conversation: { llmMode: LlmMode }; runs: { id: string }[] };

/**
 * The header's instrument label. Inside a conversation or a run it shows the mode that run actually
 * used, read from data the page has already loaded (enabled: false, so it never adds a request). The
 * provider name appears only when a run recorded it. Elsewhere it shows whether real AI is available
 * and today's remaining requests from /quota, fetched once (no polling).
 */
export function HeaderInstrument() {
  const ws = useWorkspace();
  const conv = useMatch('/console/:conversationId')?.params.conversationId;
  const runMatch = useMatch('/runs/:runId')?.params.runId;
  const base = `/api/ws/${ws?.id}`;
  const conversation = useQuery({
    queryKey: ['conversation', conv],
    queryFn: () => api.get<ConversationHead>(`${base}/conversations/${conv}`),
    enabled: false,
  });
  const runId = runMatch ?? conversation.data?.runs[0]?.id;
  const trace = useQuery({
    queryKey: ['trace', runId],
    queryFn: () => api.get<Trace>(`${base}/runs/${runId}`),
    enabled: false,
  });
  const inRun = Boolean(conv ?? runMatch);
  const quota = useQuery({
    queryKey: ['quota', ws?.id],
    queryFn: () => api.get<Quota>(`${base}/quota`),
    enabled: Boolean(ws) && !inRun,
  });

  if (inRun) {
    const mode = trace.data?.run.llmMode ?? conversation.data?.conversation.llmMode ?? null;
    return <ModeBadge mode={mode} provider={trace.data?.run.provider ?? null} />;
  }
  if (!quota.data) return null;
  if (!quota.data.realAi)
    return (
      <span className="instrument off" title="This server has no real AI provider configured">
        <span className="dot" /> Real AI off · fake AI only
      </span>
    );
  const left = quota.data.requestsLeft ?? 0;
  return (
    <span
      className={`instrument${left < 1 ? ' off' : ''}`}
      title="Real-AI requests left today for this workspace"
    >
      <span className="dot" />{' '}
      {left < 1 ? (
        'Real AI used up today · fake AI only'
      ) : (
        <>
          Real AI available · <span className="num">{left}</span> requests left today
        </>
      )}
    </span>
  );
}
