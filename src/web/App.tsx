import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router';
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
        <strong>AgentCompiler</strong>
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
          <p>Loading… (the free host can take about a minute to wake up)</p>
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
      <footer>
        Runs on free hosting (Render and Neon free tiers). If you ever see Render&apos;s &quot;service is
        currently unavailable&quot; page, the instance failed to wake: please tell the owner.
      </footer>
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
    <section className="stack narrow">
      <div className="card stack">
        <h1>Try the demo</h1>
        <p className="muted">
          No sign-up: you get a private demo workspace for 24 hours, with sample orders, an active refund
          agent, and three demo users (builder, approver, admin) you can switch between.
        </p>
        <TryDemo />
      </div>
      <div className="card">
        <h1>Sign in</h1>
        <p className="muted">
          Describe an agent in plain English, compile it into a validated spec, and run it with approvals and
          full traces.
        </p>
        <form onSubmit={submit} className="stack">
          <label>
            Email
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </label>
          <label>
            Password
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </label>
          <button type="submit" disabled={login.isPending}>
            {login.isPending ? 'Signing in…' : 'Sign in'}
          </button>
          {login.error && (
            <p className="error">
              {login.error instanceof ApiError ? login.error.message : 'Could not sign in.'}
            </p>
          )}
        </form>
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
      <span className="badge">DEMO</span> Acting as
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
