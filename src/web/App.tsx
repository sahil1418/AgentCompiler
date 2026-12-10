import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router';
import { HeaderInstrument } from './Instrument';
import { WhatToTry } from './pages/StartHere';
import { api, ApiError } from './http';
import { Working } from './Working';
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
      <div className={me.data && ws ? 'frame' : 'frame bare'}>
        {me.data && ws && <SideNav roles={ws.roles} />}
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
                <p>
                  You are not a member of any workspace{me.data.isDemo ? ' (this demo has expired)' : ''}.
                </p>
                <TryDemo />
              </div>
            )
          ) : (
            <SignIn />
          )}
        </main>
      </div>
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
                <Working busy={login.isPending} idle="Sign in" working="Signing in…" />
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
      <WhatToTry />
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
          <Working busy={start.isPending} idle="Try demo" working="Creating your demo workspace…" />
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

/**
 * Narrow left navigation. It lists only what the current role can use; the server still enforces every
 * role (builder: compile and the test console; approver: approvals).
 */
function SideNav({ roles }: { roles: string[] }) {
  const builder = roles.includes('builder');
  return (
    <nav className="side" aria-label="Main">
      <NavLink to="/start">Start here</NavLink>
      <NavLink to="/" end>
        Agents
      </NavLink>
      {builder && <NavLink to="/agents/new">Compile</NavLink>}
      {builder && <NavLink to="/console">Test console</NavLink>}
      {roles.includes('approver') && <NavLink to="/approvals">Approvals</NavLink>}
    </nav>
  );
}
