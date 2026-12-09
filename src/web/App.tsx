import { useState } from 'react';

type Readiness = { status: string; reason?: string; migrations?: number };

/**
 * Phase 0 page. The database check runs only when the button is clicked, never on load or on a
 * timer, so viewing the page doesn't keep the free database awake (SPEC §10.11).
 */
export function App() {
  const [result, setResult] = useState<string>('Not checked yet.');
  const [busy, setBusy] = useState(false);

  async function checkDatabase() {
    setBusy(true);
    try {
      const res = await fetch('/readyz');
      const body = (await res.json()) as Readiness;
      setResult(
        body.status === 'ready'
          ? `Database ready (${body.migrations ?? 0} migrations applied).`
          : `Not ready: ${body.reason ?? 'unknown reason'}.`,
      );
    } catch {
      setResult('Could not reach the server.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main
      style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 640, margin: '3rem auto', lineHeight: 1.5 }}
    >
      <h1>AgentCompiler</h1>
      <p>Phase 0: the skeleton is deployed. The agent features arrive in later phases.</p>
      <button onClick={() => void checkDatabase()} disabled={busy}>
        {busy ? 'Checking…' : 'Check database'}
      </button>
      <p>{result}</p>
      <footer style={{ marginTop: '3rem', fontSize: '0.85rem', color: '#555' }}>
        Runs on free hosting: the app sleeps after 15 minutes without visitors and takes about a minute to
        wake. Background work pauses while it sleeps.
      </footer>
    </main>
  );
}
