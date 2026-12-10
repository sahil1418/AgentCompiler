import { useQuery } from '@tanstack/react-query';
import { api, ApiError, UNFINISHED, type Me } from './http';

/** The signed-in user, or null when signed out (401). Read once; no polling. */
export function useMe() {
  return useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      try {
        return await api.get<Me>('/api/me');
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
    staleTime: 60_000,
  });
}

/** The workspace the screens act in: the user's first one (seeded and demo users have exactly one). */
export function useWorkspace(): { id: string; name: string; kind: string; roles: string[] } | null {
  const me = useMe().data;
  const ws = me?.workspaces[0];
  return ws ? { id: ws.id, name: ws.name, kind: ws.kind, roles: ws.roles } : null;
}

/**
 * Polling rule (SPEC §18, D12): poll only while the thing watched is unfinished. A run waiting for an
 * approver is polled slowly, since a person decides it. TanStack Query also skips interval refetches
 * while the tab is hidden (refetchIntervalInBackground defaults to false), so a hidden tab never
 * keeps the free database awake.
 */
export function pollWhileUnfinished(status: string | null | undefined): number | false {
  if (!status || !UNFINISHED.includes(status)) return false;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
  return status === 'waiting_approval' ? 5_000 : 1_000;
}
