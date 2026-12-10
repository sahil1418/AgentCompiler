# CLAUDE.md — working rules for AgentCompiler

AgentCompiler turns an English description into a validated, versioned agent spec and runs it with our own agent loop, with safety enforced by the backend and the database.

- **What we're building:** `SPEC.md` (the source of truth for behaviour, data model and security).
- **Build order:** `PLAN.md` (phases, dependencies and the checks that define "done").
- If the code and the SPEC disagree, stop and ask. Don't silently "fix" either one.

## How we work

- **One phase at a time,** in the order given in `PLAN.md`. Before starting a phase, re-read its section in PLAN and the SPEC sections it references.
- **For anything non-trivial, plan first:** list the files to touch, the approach and the tests, and wait for a go-ahead.
- **Keep changes small and focused.** A change does one thing. Don't touch unrelated working code: no drive-by refactors, renames or reformatting. If you spot something worth fixing elsewhere, mention it instead of changing it.
- **Ask before adding a dependency or any infrastructure.** Say what it's for and what the no-dependency alternative is. The default answer is no.
- **Push back.** The user relays suggestions from other AI tools (Claude, ChatGPT). Judge every suggestion, theirs or the user's, on its merits. If it's wrong or a worse option, say so and give concrete reasons before acting. The user makes the final call.
- **Report honestly.** If tests fail, show the failure. If you skipped something or couldn't verify it, say so. Never claim "done" without the phase's checks passing.

## Explaining decisions

- Important decisions (anything that changes the data model, a security rule, a public API, or a choice between real alternatives) are recorded in **SPEC.md §22** with the decision, the reason and the alternatives considered. Update the SPEC in the same change as the code.
- In code, comments explain **why**, not what. Every DB constraint, trigger and lock has a comment naming the failure it prevents.

## Non-negotiable invariants

These protect money and data. Never weaken one to make a test pass or to save time. If one seems wrong, raise it.

1. **Only the tool gateway (`src/core/runtime/gateway`) calls tool handlers.** Nothing else executes tools.
2. **`workspaceId` and `customerId` come from the run context,** never from LLM arguments or prompts. Tool argument schemas never contain them.
3. **The effective policy is the strictest of the platform and the agent.** A spec looser than the platform is a compile error, never silently clamped. The runtime recomputes the policy on every call.
4. **Write tools run inside one transaction** that also checks the lease token (fencing) and records the result. The effect and the checkpoint commit together.
5. **DB constraints are the last line of defence:** idempotency uniques, the over-refund CHECK, composite foreign keys, and immutability triggers. Never drop or relax them, and never catch-and-ignore their violations.
6. **Agent versions, version events and the audit log are append-only.**
7. **Approvals cover frozen arguments,** are decided atomically, and are re-checked before execution. The run's starter cannot approve.
8. **Fake AI mode replaces only the model response.** It is labelled everywhere and never counts toward promotion. A missing fake script entry is an error, not a default.
9. **Secrets** (API keys, session secret, passwords) never go in code, specs, traces, logs or the repo.
10. **Use database time (`now()`)** for leases, expiries and ordering, never the worker's clock.
11. **Every check that depends on current data is repeated inside the write transaction,** after locking the rows it reads. A check done before the transaction is only a preview.
12. **Refund amounts are computed by code** from whole units of an order item. The AI never supplies a money amount.
13. **Every real AI attempt, including retries, goes through the quota reservation.** SDK auto-retries stay off. Fake mode is never switched on automatically.

## Zero-cost rules

The project must build and run at zero cost (SPEC §24).

- Never add a paid service, a paid model, or anything that needs a credit card. If a free limit blocks something, say so and stop; don't look for a paid workaround.
- `/healthz` never touches the database. Nothing polls the database while the worker is idle, and there is no keep-alive pinger (one temporary, recorded exception: the external uptime check in SPEC D33, removed after the interview).
- UI polling stops when the tab is hidden or the thing being watched has finished.
- Use Neon's **direct** connection string, never the pooled one.
- Keep memory use within the 512 MB instance: no large in-memory caches, and stream or page anything big.

## Code style

- TypeScript `strict`. No `any` (use `unknown` and narrow it). No non-null `!` without a comment.
- **Validate with Zod at every boundary:** HTTP bodies, LLM outputs, tool arguments and results, eval case files, and environment variables.
- Prefer small, plain functions and modules over classes and frameworks. Name things after the SPEC's glossary (`run`, `step`, `toolCall`, `effectivePolicy`, …).
- Errors: throw typed errors with a stable `code` (for example `POLICY_DENIED`). Don't use string-matched messages. Never swallow an error silently.
- **Money is integer paise (INR).** Never use floats for money.
- `src/core` must not import from `src/server`, `src/worker` or `src/web`.
- Every query against a tenant table goes through a repository that requires `workspaceId`.
- Keep files under about 300 lines. Split by responsibility when they grow.
- The frontend uses React Router + TanStack Query, with no global state library. Keep components simple.

## Database and migrations

- Change the schema only through migrations. **Never edit a migration that has already been applied;** add a new one.
- Triggers, partial indexes and grants go in custom SQL migrations, each with a comment explaining why.
- A migration must work with the previous release's code (the API and worker deploy separately).

## Testing

- **Vitest.** Tests that touch data use a **real PostgreSQL** test database. **Never mock the database.**
- Every change comes with tests. Every bug fix starts with a failing test that reproduces it.
- Run the relevant tests before saying something works. Before finishing a phase, run the full suite.
- Concurrency and crash tests use separate DB connections and real commits, not rolled-back transactions.
- Never delete, skip (`.skip`), or loosen an assertion to make a test pass. If a test is wrong, explain why and fix it deliberately.
- **No automated test calls a real AI provider.** Provider adapters are tested against recorded response fixtures.
- Real-AI runs (the smoke test, real evals, improvement attempts) use the shared free quota. **Ask before running them;** fake mode needs no permission.
- Test IDs from SPEC §20.1 (for example `T-RUN-04`) appear in test names, so the PLAN checks can be traced.

## Commands

These are planned and will be created in phase 0. Update this list whenever they change.

```
npm run dev          # API + worker + Vite dev server
npm run build        # compile server/worker, build web
npm test             # unit + integration (needs TEST_DATABASE_URL)
npm run test:unit    # no database needed
npm run db:migrate   # apply migrations (also runs automatically at app start)
npm run db:create-app-role   # one-off: create the restricted app_user role
npm run db:neon:migrate | db:neon:create-app-role | db:neon:verify-roles   # same, against Neon (.env.neon only)
npm run db:seed      # your workspace and users (password from an env var)
npm run typecheck
npm run lint
npm run llm:smoke -- groq    # real AI (Groq), ask first; NODE_USE_ENV_PROXY=1 behind a proxy
npm run eval:export -- <evalRunId> # save a real eval as a historical record
```

## Git

- **Commit when all of a phase's checks pass** (the user's standing instruction). Don't commit at other times unless asked. Use one branch per phase (`phase-05-runtime`).
- Commit messages say what changed and why, and reference the PLAN phase and the test IDs.
- Never commit `.env` files, seed credentials or API keys.
