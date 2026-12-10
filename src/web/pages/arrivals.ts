import { useRef } from 'react';

/**
 * Which records are news. Records present when a run is first shown are history and never animate;
 * a record animates only on the render where it first appears, so polls that bring nothing new (or a
 * re-render) never replay an animation.
 */
export type ArrivalState = { scope: string; seen: Set<string>; fresh: Set<string> };

export function trackArrivals(
  state: ArrivalState | null,
  scope: string,
  keys: string[],
  startedHere = false,
): ArrivalState {
  // A run started from this page is news from its first step; any other run starts as history.
  if (!state || state.scope !== scope)
    return { scope, seen: new Set(keys), fresh: startedHere ? new Set(keys) : new Set() };
  const fresh = keys.filter((k) => !state.seen.has(k));
  if (fresh.length === 0) return state; // keep the last fresh set: its classes are already applied
  return { scope, seen: new Set([...state.seen, ...fresh]), fresh: new Set(fresh) };
}

/** The keys that arrived since the last render for this scope (a run id). */
export function useArrivals(scope: string, keys: string[], startedHere = false): Set<string> {
  const ref = useRef<ArrivalState | null>(null);
  ref.current = trackArrivals(ref.current, scope, keys, startedHere);
  return ref.current.fresh;
}

/** Stable keys for a trace's rows, attempt lines and stamps. */
export const rowKey = (row: string) => `r:${row}`;
export const attemptKey = (row: string, i: number, text: string) => `a:${row}:${i}:${text}`;
export const stampKey = (row: string) => `s:${row}`;
