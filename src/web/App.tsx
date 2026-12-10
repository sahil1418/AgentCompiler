import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { NavLink, Outlet } from 'react-router';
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
            {me.data.user.name} · {ws?.name} · {ws?.roles.join(', ')}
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
            <p>You are not a member of any workspace.</p>
          )
        ) : (
          <SignIn />
        )}
      </main>
      <footer>
        Runs on free hosting: the app sleeps after 15 minutes without visitors and takes about a minute to
        wake. Background work pauses while it sleeps.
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
    <section className="card narrow">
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
    </section>
  );
}
