import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router';
import { HeaderInstrument } from './Instrument';
import { api, ApiError } from './http';
import { useMe, useWorkspace } from './session';

/** App frame: header (user, workspace, navigation), the current screen, and the free-hosting note. */
export function Layout() {
  const me = useMe();
  const ws = useWorkspace();
  const qc = useQueryClient();
  const logout = useMutation({
    mutationFn: () => api.post('/api/auth/logout'),
    onSuccess: () => {
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
      qc.setQueryData(['me'], null);
    },
  });

  return (
    <div className="app">
      <header className="top">
        <span className="brand">AgentCompiler</span>
        {me.data && ws && (
          <nav>
            <NavLink to="/" end>
              Agents
            </NavLink>
            <NavLink to="/console">Test console</NavLink>
            {ws.roles.includes('approver') && <NavLink to="/approvals">Approvals</NavLink>}
          </nav>
        )}
        <span className="spacer" />
        {me.data && ws && <HeaderInstrument />}
        {me.data && (
          <span className="who">
            {me.data.isDemo && ws ? (
              <DemoSwitcher current={ws.roles[0] ?? 'builder'} />
            ) : (
              <>
                {me.data.user.name} · {ws?.name} · {ws?.roles.join(', ')}
              </>
            )}
            <button className="link" onClick={() => logout.mutate()}>
              Sign out
            </button>
          </span>
        )}
      </header>
      <main>
        {me.isPending ? (
          <p className="placeholder">Loading…</p>
        ) : me.isError ? (
          <p className="error">Could not reach the server: {me.error.message}</p>
        ) : me.data ? (
          ws ? (
            <Outlet />
          ) : (
            <div className="stack narrow">
              <p>You are not a member of any workspace{me.data.isDemo ? ' (this demo has expired)' : ''}.</p>
              <TryDemo />
            </div>
          )
        ) : (
          <SignIn />
        )}
      </main>
      <footer>Runs on free hosting tiers (Render, Neon, Groq); brief interruptions are possible.</footer>
    </div>
  );
}

function SignIn() {
  const qc = useQueryClient();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const login = useMutation({
    mutationFn: () => api.post('/api/auth/login', { email, password }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['me'] }),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    login.mutate();
  };
  return (
    <section className="landing">
      <div className="stack">
        <h1>A flight recorder for AI agents</h1>
        <p className="lede">
          Describe a customer-support agent in plain English. AgentCompiler compiles it into a validated,
          versioned spec, runs it under policy the backend enforces, and records every model decision, tool
          call, approval and refund.
        </p>
        <p className="muted">
          The demo gives you a private workspace for 24 hours, with sample orders, an active refund agent and
          three users (builder, approver, admin). No sign-up.
        </p>
        <TryDemo />
        <details className="card">
          <summary>Sign in with an account</summary>
          <form onSubmit={submit} className="stack">
            <label>
              Email
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
            </label>
            <label>
              Password
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </label>
            <div>
              <button type="submit" disabled={login.isPending}>
                {login.isPending ? 'Signing in…' : 'Sign in'}
              </button>
            </div>
            {login.error && (
              <p className="error">
                {login.error instanceof ApiError ? login.error.message : 'Could not sign in.'}
              </p>
            )}
          </form>
        </details>
      </div>
      <div className="card stack">
        <h2>What to try</h2>
        <ol className="steps-list">
          <li>
            <strong>Try demo.</strong> You start as the builder.
          </li>
          <li>
            <strong>Send a preset.</strong> In the test console, start a conversation and send “Faulty
            headphones”.
          </li>
          <li>
            <strong>Approve as the approver.</strong> The ₹7,499 refund waits for a different user; switch to
            Demo Approver and decide it.
          </li>
          <li>
            <strong>Inspect the trace.</strong> Each step shows the model’s decision, the tool result, the
            policy check and the approval, with recorded times.
          </li>
          <li>
            <strong>Try fault injection.</strong> Make the next refund call fail and watch the retry.
          </li>
          <li>
            <strong>Compile an agent.</strong> Describe one in English and review the spec it produces.
          </li>
        </ol>
      </div>
    </section>
  );
}

function TryDemo() {
  const qc = useQueryClient();
  const start = useMutation({
    mutationFn: () => api.post('/api/demo'),
    onSuccess: () => {
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
      void qc.invalidateQueries({ queryKey: ['me'] });
    },
  });
  return (
    <div className="stack">
      <div>
        <button onClick={() => start.mutate()} disabled={start.isPending}>
          {start.isPending ? 'Creating your demo workspace…' : 'Try demo'}
        </button>
      </div>
      {start.error && <p className="error">{start.error.message}</p>}
    </div>
  );
}

const DEMO_ROLE_NAMES: Record<string, string> = {
  builder: 'Demo Builder',
  approver: 'Demo Approver',
  admin: 'Demo Admin',
};

/** Demo only: switch between the three users of this demo workspace (SPEC §4.7). */
function DemoSwitcher({ current }: { current: string }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const sw = useMutation({
    mutationFn: (role: string) => api.post('/api/demo/switch', { role }),
    onSuccess: (_r, role) => {
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
      void qc.invalidateQueries({ queryKey: ['me'] });
      void navigate(role === 'approver' ? '/approvals' : '/');
    },
  });
  return (
    <label className="inline">
      Demo · acting as
      <select value={current} onChange={(e) => sw.mutate(e.target.value)} disabled={sw.isPending}>
        {Object.entries(DEMO_ROLE_NAMES).map(([role, name]) => (
          <option key={role} value={role}>
            {name} ({role})
          </option>
        ))}
      </select>
      {sw.error && <span className="error">{sw.error.message}</span>}
    </label>
  );
}
