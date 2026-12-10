# AgentCompiler

Describe an agent in plain English. AgentCompiler turns it into a checked, versioned agent spec and runs it with its own agent loop. Permissions, approvals, limits and duplicate protection are enforced by the backend and the database, never by the AI.

- What it does and how: [SPEC.md](SPEC.md)
- Build order and progress: [PLAN.md](PLAN.md)
- Working rules: [CLAUDE.md](CLAUDE.md)

**Status:** Phase 0. A deployed skeleton: server, migrations, health checks and CI. No agent features yet.

## Runs entirely on free tiers

| Piece | Service |
|---|---|
| App (API + worker + web page) | Render Free web service |
| Database | Neon Free (PostgreSQL 17) |
| AI | A free-tier API, chosen in phase 3. Optional: fake AI mode works without it. |

What that means in practice:
- **The app sleeps** after 15 minutes without visitors and takes about a minute to wake. **Background work pauses while it sleeps** and resumes when someone opens the app.
- **The database sleeps** after 5 minutes without queries. The app is built to let it: health checks never touch the database, and nothing polls it while idle.

## Known limitations

- **Per-visitor limits are approximate.** Demo creation (3 per hour) and sign-in attempts (10 per minute) are limited per client IP. On the live app the client IP is taken 3 trusted proxy hops in (Cloudflare, then Render), which was checked from one machine: it matches Cloudflare's client IP, and a faked `X-Forwarded-For` header is ignored. Not verified: that two different devices get different keys. Mobile carriers often put many users behind one shared, changing address (carrier-grade NAT), so one visitor can appear as several, and several reviewers can share one. The global cap of 30 active demo workspaces still bounds the total. IPv6 clients are keyed on their /64 network.
- **Recovery after a restart was tested, a hard crash at every point was not.** On the live app, a run interrupted by an instance restart (after its refund was proposed, before it ran) was taken over by the new instance when its 30-second lease expired, and finished with exactly one refund. Hard-crash recovery at every crash point (T-RUN-04) is planned for Phase 8 and is not verified.

## Local setup (Windows)

You need **Node 24** and **Git**, then PostgreSQL 17, either native or through Docker.

### 1. PostgreSQL 17

Check what you have:

```powershell
docker --version
psql --version
```

**Native install (recommended if `docker` isn't found):**
1. Download the installer from https://www.postgresql.org/download/windows/ (EDB) and run it. Select *PostgreSQL Server* and *Command Line Tools*. Keep port 5432 and remember the `postgres` password.
2. Add `C:\Program Files\PostgreSQL\17\bin` to your PATH, open a new terminal, and check `psql --version`.
3. Open a **new** PowerShell window in the project folder and run the setup script. It asks for the `postgres` password and your two sign-in emails, and does the rest:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup-local-env.ps1
```

What it does:
- Creates the roles `agentcompiler_owner` (runs migrations) and `app_user` (the app's restricted role), with generated passwords.
- Creates the databases `agentcompiler_dev` and `agentcompiler_test` if they don't exist.
- Writes `.env` (git-ignored) with every connection string and generated secret. It prints only your two app sign-in passwords, once.

**Running it again is safe. It never drops or empties anything:**
- If `.env` already exists, it stops before touching PostgreSQL. Nothing changes.
- If `.env` is missing, it resets the two role passwords to new values, leaves existing databases and their data alone, and writes a fresh `.env`. It also prints new app sign-in passwords, but **if your users already exist in `agentcompiler_dev`, those new passwords don't apply**: the seed never changes an existing user's password, so keep using your old ones.

`TEST_DATABASE_URL` uses the `postgres` superuser, because the tests wipe and rebuild `agentcompiler_test` and create test roles. Tests refuse any database whose name doesn't end in `_test`, and any Neon host.

**Manual alternative:** `psql -U postgres -f scripts/dev-db-init.sql` creates the same roles and databases (it asks for two passwords), then copy `.env.example` to `.env` and fill it in. Generate secrets with:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

**With Docker Desktop instead:** start Postgres 17 with `docker run -d --name agentcompiler-pg -e POSTGRES_PASSWORD=<choose one> -p 5432:5432 postgres:17`, then follow the manual alternative against it.

### 2. Install and seed your workspace

```powershell
npm ci
```

```powershell
npm run db:migrate
```

```powershell
npm run db:seed
```

### 3. Test and run

```powershell
npm test
```

```powershell
npm run dev
```

The app opens at http://localhost:5173 (the API is on port 3000).

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | API (with the in-process worker) and the Vite dev server |
| `npm run build` | Compile the server to `dist/` and build the web app to `dist/web` |
| `npm start` | Run the built app (what Render runs) |
| `npm test` | Unit and integration tests. Needs `TEST_DATABASE_URL`; **wipes that database** (its name must end in `_test`). |
| `npm run test:unit` | Unit tests only, no database |
| `npm run typecheck` / `npm run lint` | Type-check / lint |
| `npm run db:migrate` | Apply migrations (the app also does this at startup) |
| `npm run db:create-app-role` | Create the restricted `app_user` role on a database |
| `npm run db:seed` | Create your standard workspace, your two users and the support data (idempotent) |
| `npm run db:verify-roles` | Prove `app_user` can't update or delete append-only rows |
| `npm run db:neon:migrate` · `db:neon:create-app-role` · `db:neon:verify-roles` | The same three, against Neon, reading only `.env.neon` |
| `npm run db:generate` | Write a new migration from schema changes |

## Deploying (Render Free + Neon Free)

### Neon
1. Create a project with **Postgres 17**, in the same region you'll pick on Render (for example Singapore).
2. In the project's compute settings, if the free plan allows it, set the size to **0.25 CU minimum and maximum**. That protects the 100 compute-hours a month.
3. Copy `.env.neon.example` to `.env.neon` (git-ignored; your local `.env` is never read by the Neon commands). Fill it in:
   - `DATABASE_URL_MIGRATIONS`: the **direct** connection string for `neondb_owner` (*Connect* dialog, connection pooling **off**, so the host has no `-pooler`).
   - `APP_USER_PASSWORD`: generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
   - `DATABASE_URL`: the same string with the user changed to `app_user` and that password.
4. Apply the migrations, create the restricted role, and check its restrictions. These commands read only `.env.neon` and refuse any host that isn't a Neon direct endpoint:

```powershell
npm run db:neon:migrate
```

```powershell
npm run db:neon:create-app-role
```

```powershell
npm run db:neon:verify-roles
```

### Render
1. Push this repository to GitHub.
2. In Render: **New → Blueprint**, pick the repository. It reads `render.yaml`: one **free** web service in Singapore. If Render asks for a credit card, stop: this project must stay free.
3. In the service's environment, enter `DATABASE_URL` (app_user) and `DATABASE_URL_MIGRATIONS` (neondb_owner), both Neon **direct** strings. `SESSION_SECRET` and `VISITOR_HASH_SALT` are generated for you.
4. Deploy. Then `/healthz` should return `{"status":"ok"}` and `/readyz` should return `{"status":"ready",…}`.

## CI

GitHub Actions runs typecheck, lint, tests and build on every push, against its own throwaway Postgres 17 container. CI never connects to Neon and never has an AI key.
