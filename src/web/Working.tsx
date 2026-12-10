/**
 * A button's label while its request runs: a small inline progress mark and a working label. The
 * button itself is disabled by its caller for the same span, so it can't be pressed twice.
 */
export function Working({ busy, idle, working }: { busy: boolean; idle: string; working: string }) {
  if (!busy) return <>{idle}</>;
  return (
    <span className="working">
      <span className="spinner" aria-hidden="true" />
      {working}
    </span>
  );
}
