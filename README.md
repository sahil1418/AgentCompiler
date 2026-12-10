# AgentCompiler

Describe an agent in plain English. AgentCompiler turns it into a checked, versioned agent spec and runs it with its own agent loop. Permissions, approvals, limits and duplicate protection are enforced by the backend and the database, never by the AI.

- What it does and how: [SPEC.md](SPEC.md)
- Build order and progress: [PLAN.md](PLAN.md)
- Working rules: [CLAUDE.md](CLAUDE.md)

**Live app:** https://agentcompiler.onrender.com

**Status:** phases 0–7 are done: compiler, versions, the agent runtime with approvals, traces, fault injection, Try demo, and real AI (Groq) with quotas. Not built yet: evals and improvement (phase 9 onwards), hard-crash tests (phase 8), the inventory domain.

## Start here (reviewers)

The app runs on free hosting. An uptime check keeps it awake during the review period, so it should answer straight away. **If you see Render's page "This service is currently unavailable" (HTTP 502)**, the free instance went to sleep and failed to wake; it needs a redeploy from the Render dashboard, so please tell me. See Known limitations.

1. **Try demo.** Open the live app and click **Try demo**. You get your own demo workspace for 24 hours, with test customers, orders and an active *Refund assistant* agent. No sign-up. **Demo · acting as** in the header switches between the builder, approver and admin users; the left navigation shows only what the current user may use, and **Start here** repeats this walkthrough.
2. **Compile an agent.** *Compile* in the left navigation. Pick **Fake AI** and the preset *Refund helper, amounts not given (asks questions)*, click **Compile**, answer the questions, then **Save as new version**. The pipeline at the top (Describe → Questions → Review → Saved) shows what was mapped, what was unsupported, which values were defaulted, and the saved version's spec hash. **Open the agent** and **Activate** the version. Try the preset *VIP gift cards, Slack and address changes (partly unsupported)* to see unsupported requests reported instead of invented. With **Real AI** you can type any description.
3. **Chat as a customer.** *Test console.* Choose the agent and the customer *Asha Verma*, keep **Fake AI**, and **Start conversation**. **Send** the preset *Broken mugs (₹1,798 refund, automatic)*: the refund goes through by itself. Send it again: the agent says it is already refunded (no double refund).
4. **Approval.** Send *Faulty headphones (₹7,499 refund, needs approval)*. The run stops and an amber banner says it is waiting for approval; sending is paused meanwhile. Click **Switch to Demo Approver to review**: it opens that approval, with the amount computed by code and the frozen arguments. **Approve** (or **Reject**), here or straight from the **Approvals** list. The person who started a run can never approve it.
5. **Trace.** Beside the conversation is the latest run's trace, a timeline with one row per model decision merged with its tool result, times measured from the run's recorded steps, stamped money events (*Approval requested*, *Refund executed*, marked "computed by code"), policy denials in red, and an **Inspect** section per row with the arguments, policy decision, result and raw model response. **Open run detail** adds a summary: outcome, mode, model, steps, tool calls and approval.
6. **Fault injection.** Open *Fault injection (demo only)* under the conversation, make `create_refund` fail on its next 2 calls, and send a refund preset. The trace lists each attempt in violet (two failed with a temporary error, then success), the gap the retry backoff left, and exactly one refund.

Other presets show the rules holding: a refund outside the 30-day window, an already-refunded item, *someone else's order* (the agent can't see it), and asking for a person.

### Real AI and fake AI

- **Fake AI** replaces only the model's answers with a script for the preset messages and descriptions; everything else (database, policy, approvals, tools, retries, traces) is the real code. It is labelled *Fake AI · scripted* everywhere (header, trace, run detail, approvals) and uses no AI quota.
- **Real AI** uses Groq's free tier (`openai/gpt-oss-120b`) and accepts any text. **The daily quota is small**: each demo visitor gets about 24 real-AI requests a day; one agent reply uses 2–5 and a compile 2–4. The header and the Real AI option show how many are left. When they run out, the option is disabled and the message says to continue with fake AI, where every feature still works. The quota resets at 00:00 UTC. A burst may also hit the per-minute limit: a run then waits about 20 seconds and continues by itself; a compile asks you to try again in a minute.


## Runs entirely on free tiers

| Piece | Service |
|---|---|
| App (API + worker + web page) | Render Free web service |
| Database | Neon Free (PostgreSQL 17) |
| AI | Groq free tier, `openai/gpt-oss-120b` (see [docs/providers.md](docs/providers.md)). Optional: fake AI mode works without it. |

What that means in practice:
- **The app would sleep** after 15 minutes without visitors, and on 10 December 2026 a sleeping instance did not wake on request (see Known limitations). An external uptime check (UptimeRobot, free) requests `/healthz` every 5 minutes during the review period so it stays awake. `/healthz` never touches the database, so the database still sleeps.
- **The database sleeps** after 5 minutes without queries. The app is built to let it: health checks never touch the database, and nothing polls it while idle.

## Known limitations

- **No evals or improvement loop yet.** Phase 9 onwards (eval sets, scoring, promotion) is not built. Fake runs never count toward promotion, by design.
- **Only the customer support domain.** The inventory domain is shown as "not available yet".
- **Recovery after a restart was tested; a hard crash at every point was not.** On the live app, a run interrupted by an instance restart (after its refund was proposed, before it ran) was taken over by the new instance when its 30-second lease expired, and finished with exactly one refund. The app now also receives Render's shutdown signal and stops cleanly. Hard-crash recovery at every crash point (T-RUN-04) is planned for phase 8 and is not verified.
- **Per-visitor limits are approximate.** Demo creation (3 per hour), sign-in attempts (10 per minute) and the per-visitor real-AI quota are keyed on the client IP. The proxy setting (3 trusted hops: Cloudflare, then Render) was checked from one machine only: the IP matches Cloudflare's client IP and a faked `X-Forwarded-For` header is ignored. Not verified: that two different devices get different keys. Mobile carriers often put many users behind one shared, changing address (carrier-grade NAT), so one visitor can appear as several, and several reviewers can share one. The global cap of 30 active demo workspaces and the app-wide daily AI quota still bound the total. IPv6 clients are keyed on their /64 network.
- **Real AI is limited by the free tier.** About 80 requests a day for the whole app (20 kept for the owner), planned for Groq's reported cut to 100 a day from 14 December 2026. Telling a per-minute from a per-day provider limit is tested against Groq's documented error format, not live.
- **Render's free instance did not wake from sleep.** Twice on 10 December 2026 the instance stopped after 15 minutes without visitors (our process shut down cleanly) and then every request got Render's 502 "service is currently unavailable" for 5–8 minutes; Render's log shows it never started the process again, and "Restart service" didn't either. Only a deploy brought it back. Our startup was ruled out: a cold boot takes about 11 seconds, migrations included.
- **Retry attempts are counted, not timed.** A tool call records how many attempts it took and its final result, not each attempt's time or cause, so the trace shows earlier attempts as "temporary error" without times (an injected fault is recorded the same way as a real temporary error).
- **Compile isn't retried automatically.** The per-minute limit and the daily quota are separate errors, but one compile can be limited after spending a request, so the app asks you to try again in a minute instead of retrying blindly.
- **An uptime check keeps the app awake during review** (SPEC D33). It's a deliberate, temporary exception to the project's no-pinger rule, which exists to protect the database's free compute hours: `/healthz` never touches the database and the idle worker doesn't poll, so the database still sleeps (checked live). It fits Render's 750 free hours a month only while this is the only free Render service, and it is removed after the interview. If the instance ever sleeps anyway, background work (a queued run, a retry) pauses until it is running again.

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
| `npm run llm:smoke -- groq` | Check the real provider (structured output, tool calls, replay) and print its rate limits. **Uses real free quota.** Behind an HTTP proxy, set `NODE_USE_ENV_PROXY=1`. |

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
4. Optional, for real AI: add `LLM_PROVIDER` = `groq` and `GROQ_API_KEY` (a free key from Groq's console), then **Save, rebuild, and deploy**. Without both, the app runs in fake AI mode only. `GROQ_REQUESTS_PER_DAY` defaults to 100.
5. Deploy. Then `/healthz` should return `{"status":"ok"}` and `/readyz` should return `{"status":"ready",…}`.

## CI

GitHub Actions runs typecheck, lint, tests and build on every push, against its own throwaway Postgres 17 container. CI never connects to Neon and never has an AI key.
