# AgentCompiler — Build plan (revision 2, zero cost)

Each phase is small and ends with **checks that define "done"**. A phase is done when every check passes. Then it is **committed** (CLAUDE.md, Git) and you review it. Section numbers (§) refer to `SPEC.md`, and test IDs (T-…) refer to SPEC §20.1.

**Priority:** first the foundation, deployed; then one complete working flow. Nothing else starts until Milestone A is done.

## Overview

```
P0 Skeleton + free deploy ─► P1 DB, auth, audit ─► P2 Spec/registry/policy ─┐
                                    │                                       ├─► P4 Compiler ─┐
                                    └──────► P3 LLM layer + quotas ─────────┤                ├─► P6 Approvals + console ─► P7 Try demo + deploy ══ MILESTONE A
                                                                            └─► P5 Runtime ──┘
P7 ─► P8 Recovery hardening ─► P9 Evals ─► P10 Versions & gate ─► P11 Improvement ─► P12 Inventory ─► P13 Admin polish ══ MILESTONE B
```

- **Milestone A (after P7):** deployed at zero cost. A visitor clicks Try demo, then describe → compile → save → chat → approval → refund → reply, with full traces, quotas, and DB-level duplicate protection.
- **Milestone B (after P13):** everything else in the brief.

P2 and P3 can be built in parallel. P4 and P5 both need P2 and P3, but not each other.

## Execution order for the 10 December submission (Option A, chosen 10 Dec)

The submission deadline is **10 December** (interview 14 December), and it needs a deployed app reviewers can use. The phases below stay as written, but they are built **thin** and in this order:

**Stage 1: fake-AI flow, deployed (the safety net).** P0 → P1 → P2 → P5 → P6 → P4 → P7, each built thin (below), using the fake provider with **preset inputs only**. Deploy. → **Review point 1.**

**Stage 2: one real provider.** P3 with quotas and **one** provider: whichever has the higher daily limit in your consoles. Smoke test structured output, tool calling, and "one tool per step, skipped results for extras". The second provider is tested only if the first fails. Redeploy. → **Review point 2.**

**Cut-off:** keep at least **two hours before the submission deadline** for final deploy checks, the README, the demo video and the form. If real AI isn't working and deployed when that buffer starts, we submit the fake-AI version with an honest README note, and add real AI before the interview.

**Thin means:**

| Phase | Built for 10 Dec | Deferred until after submission |
|---|---|---|
| P1 | All support tables with every constraint and trigger, auth (scrypt), sessions, roles, audit log, rate limits, seed | Member-management routes and UI (users come from the seed) |
| P2 | Spec schema and validator, support tools, policy merge, gateway static checks | — |
| P5 | Leases, fencing, `reclaim_count`, idle mode, startup sweep, in-transaction rechecks, retries, fault injection (backend) | — |
| P6 | Approvals (frozen args, separation of duties, expiry on read and decide), console, run trace, approvals inbox | — |
| P4 | Compiler (questions, unsupported list, validation, save, activate), review screen | Editing the spec as JSON |
| P7 | Try demo, session-based visitors, IP limits behind Render's proxy, demo isolation, fault-injection panel, deploy | — |
| P3 | One provider, quotas (app, workspace, visitor, owner reserve), smoke test | Second provider |

**Never deferred:** anything that protects money or data. That means fencing, the DB constraints, checks inside the transaction, separation of duties, demo isolation and quotas.

**Fake mode accepts preset inputs only** (SPEC §12.5): the API rejects any agent description or customer message that isn't a preset, so no path can reach a missing script. Every preset must work when it is run several times (including in a new conversation), sent for approval then approved or rejected, hit by fault-injection retries, and used to refund the same item a second time (which ends in `ALREADY_REFUNDED` or a handoff, not an error). Tests T-FAKE-01 to 05 (SPEC §20.1) cover these.

**Process:** CI stays green, tests run with every chunk, and every chunk is committed when its checks pass. At each review point, a short summary covers what was built, what's tested, and anything uncertain.

## Cut list: what goes first if we fall behind

Cut from the top. Phases P0–P7 (the foundation and the one complete flow) are **never** cut, and neither are any DB guarantees or quotas.

| Order | Cut | Effect |
|---|---|---|
| 1 | Second AI provider adapter (P3) | Keep only the provider the smoke test picks |
| 2 | Inventory reduced to its trim version (P12) | 3 tools, cases I01–I03 |
| 3 | Inventory entirely (P12) | One domain only; generality shown by the registry design |
| 4 | Fault injection panel in the console (P8) | Retries still covered by tests and eval faults |
| 5 | Version compare UI (P10) | The compare API stays |
| 6 | Admin audit viewer UI (P13) | Audit entries are still written |
| 7 | Improvement loop (P11) | Gate, manual versions and rollback stay. No historical improvement record. |

**No new features** beyond SPEC revision 2. The optional list (O1–O12) stays parked.

---

## Phase 0: skeleton, deployed for free (E)

**Goal:** an empty app that builds, tests and runs locally and on **Render Free + Neon Free** from day one, with no AI key.

- One `package.json`. TypeScript strict, ESLint and Prettier. Folders as in §5.3.
- Fastify with `/healthz` (no DB) and `/readyz` (DB). The worker module starts in-process (a stub for now) with SIGTERM handling. React + Vite page served by Fastify.
- Env validation with Zod. **AI keys optional.**
- Drizzle with a first migration. Migration runner with a session-level advisory lock, run at startup (§21.3).
- `app_user` role: a script that creates it, a grants migration, and confirmation that this works on Neon (D19).
- Local Postgres: Docker Compose or native (D8). Separate dev and test databases.
- Vitest with a real-Postgres test helper.
- `render.yaml` for one free web service. The README covers local setup, Neon, Render, and what sleeps when.
- **CI:** a GitHub Actions workflow that runs typecheck, lint and tests against its own disposable Postgres 17 service container. CI never connects to Neon and never needs an AI API key.

**Depends on:** nothing.
**Done when:**
- [ ] `npm run build`, `typecheck`, `lint` and `test` pass on a clean clone.
- [ ] T-INFRA-01, 02, 03, 04 pass.
- [ ] The CI workflow passes on GitHub using only its own Postgres container (no Neon, no AI key).
- [ ] Deployed on Render Free against Neon Free: `/healthz` is 200, `/readyz` is 200, and the React page loads.
- [ ] On Neon, `app_user` is confirmed unable to `UPDATE` a table it was only granted `SELECT`/`INSERT` on (recorded in SPEC §16.7).
- [ ] After 15 minutes idle the service sleeps, and the next request wakes it and migrations are a no-op. Neon shows the compute suspended while the app is idle.

---

## Phase 1: database foundation, auth, workspaces, audit (E)

**Goal:** tenants, users, roles, audit, rate limits, and the support domain tables with every DB-level guarantee.

- Tables: §16.1, §16.4, and `conversations` and `messages` from §16.3.
- Custom SQL: refund triggers (units and amount), quantity and payment CHECKs, `UNIQUE (order_item_id)`, composite FKs, immutability trigger on `audit_log`, demo-isolation trigger and users CHECK.
- Auth with `crypto.scrypt` (§19.11), sessions, cookie settings, Postgres-backed rate limits.
- Role middleware and member routes. Scoped repositories.
- `npm run db:seed` creates your standard workspace and users (password from an env var), with customers, orders (INR) and payments.

**Depends on:** P0.
**Done when:**
- [ ] T-DB-01, 02, 03 (audit part), 04, 06 pass.
- [ ] T-AUTH-01 (routes so far), 02 and 03 pass.
- [ ] Login and member changes write audit entries. The seed is idempotent.
- [ ] Measure a scrypt hash on the deployed instance and record the time (it should be under 2 s on 0.1 CPU; otherwise we lower the cost and note it).

---

## Phase 2: spec format, tool registry, policy engine (E, no AI)

- Zod spec schema, validator pipeline and canonical hash (§6).
- Registry types and **support tools** (§8.2), with `recheck` functions and the refund rules of §8.2.1.
- Platform policy constants, strictest-of merge, gateway static steps 1–5 (§9.5).
- `GET /tools` and JSON-schema generation for tools.

**Depends on:** P1.
**Done when:**
- [ ] T-SPEC-01 to 05 and T-POL-01, 02, 03, 05, 06, 09 pass.
- [ ] Each support tool handler and `recheck` has a real-Postgres test, including `NOT_FOUND`, `ALREADY_REFUNDED` and `NEEDS_HUMAN`.
- [ ] Generated tool schemas contain no `workspaceId`, `customerId` or amount field (test).

---

## Phase 3: LLM layer, quotas, provider choice (E)

**Goal:** a provider-neutral interface, fake mode, quotas, and one measured free-tier provider.

- Neutral request and response types and the `LlmProvider` interface (§12.1). `FakeProvider`.
- `llm_quota_windows` and `llm_calls`, the reservation and settlement transaction, the owner reserve, and per-minute vs. daily handling (§12.4). `GET /quota`.
- Adapters for **Gemini** (`@google/genai`) and **Groq** (`groq-sdk`), both with SDK auto-retry off, plus response normalizers tested on recorded fixtures.
- `npm run llm:smoke -- <provider>` (§12.2). You read the limits, model IDs, reset time and training policy from each console into `docs/providers.md`.
- Pick the main provider. Set the quota values (D20). Record the training-policy note for the README.

**Depends on:** P0, P1.
**Done when:**
- [ ] T-QUO-01 to 05 and T-LLM-01, 02 pass.
- [ ] The smoke test passes for the chosen provider (with your OK; it uses real quota). The second provider either passes too or is cut (cut list #1).
- [ ] `docs/providers.md` is filled in from the consoles, and SPEC §24 is updated with the confirmed numbers.
- [ ] Only `src/core/llm` imports a provider SDK (lint rule).

---

## Phase 4: compiler and builder UI (E)

- Compiler stages and contract (§7). `agents`, `compile_sessions`, `agent_versions` (immutable), `agent_version_events`.
- Routes and UI screens 2–3, including the LLM mode choice and quota messages.
- Fake scripts: full-detail, missing-details, the §7.3 unsupported example, and "trading".

**Depends on:** P2, P3.
**Done when:**
- [ ] T-COMP-01 to 04, T-VER-02 and T-DB-03 (versions part) pass.
- [ ] The §7.3 example gives the documented shape end to end in fake mode.
- [ ] One real-mode compile of §7.3 (with your OK) lists every unsupported item and invents no tools.

**Review point:** you review the compiler's wording.

---

## Phase 5: runtime — worker, leases, gateway transaction, idle mode (E)

**Goal:** a saved version handles a customer message end to end, crash-safe and Neon-friendly from the start.

- `runs`, `run_steps`, `tool_calls`. Claim with `reclaim_count` (§10.5), heartbeat, fencing, `CRASH_LOOP`, graceful shutdown.
- `advance(run)`: one executed call per step plus `skipped` results (§10.1), raw-response replay (§10.2), quota reservation on each LLM attempt.
- Gateway steps 6–10 in one transaction with row locks and rechecks (§9.5, §10.6).
- Retry mechanics (§10.8), with fault-injection hooks for sandboxes and tests.
- **Idle mode, wake triggers and startup sweep** (§10.11).
- Conversation and message routes (with fixed LLM mode), run detail, cancel. Reply, holding and quota messages with unique indexes.

**Depends on:** P2, P3.
**Done when:**
- [ ] T-RUN-01, 02, 03, 06, 08, 10, 11, 12, 13 and T-POL-04, 07, 08 pass.
- [ ] Fake-mode integration test: damaged-item message → exactly one refund, one reply, complete trace.
- [ ] Killing the process mid-run (by hand) → the run completes after restart with no duplicate refund.

---

## Phase 6: approvals, test console, trace view (E)

- `approvals` with frozen arguments and amount, atomic decisions, re-check, separation of duties, **expiry on read and decide** plus the sweep (§11).
- Holding message, resume through the queue, wake on decision.
- UI: test console (mode picker, polling only while visible and unfinished), run detail, approvals inbox, first activation.

**Depends on:** P4, P5.
**Done when:**
- [ ] T-APR-01 to 05 and T-RUN-09 pass.
- [ ] E2E (fake AI, HTTP): describe → compile → save → activate → ₹7,499 headphones (`refund_needs_approval` preset) → approval by the approver → one refund → reply.
- [ ] The same flow by hand in the browser with **real AI** (with your OK), staying within quota.

---

## Phase 7: Try demo, then deploy Milestone A (E)

- Demo seed definition (§21.5), `POST /demo`, `POST /demo/switch`, isolation (§9.8), rate limit and cap, cleanup in the startup sweep. Landing page and header user switcher.
- **Client IP behind Render's proxy:** do not set `trustProxy: true` (anyone could fake their IP with a forwarded header). Check how Render's proxy sets the forwarded header, and trust only Render's proxy hop. Use that client IP for login and demo-creation rate limits.
- **Demo visitors are identified by a server-generated session, not by IP,** because several reviewers may share one IP. On top of the per-session quota, keep a per-IP limit, so opening new sessions repeatedly doesn't add real-AI quota.
- Footer note about sleeping. Quota display in the header.
- Deploy to Render Free + Neon Free.

**Depends on:** P6.
**Done when:**
- [ ] T-DEMO-01 to 03 and T-DB-06 pass.
- [ ] A test shows that a faked `X-Forwarded-For` header can't get around the login or demo-creation rate limits, and that new sessions from one IP don't get extra real-AI quota.
- [ ] On the deployed URL, in a private browser window: Try demo → full flow in fake mode, then in real mode within quota.
- [ ] Restarting the service mid-run gives no duplicate refund, and the run resumes.
- [ ] With nobody using it, Neon suspends and the Render service sleeps (checked in both dashboards).

═══ **MILESTONE A** ═══

---

## Phase 8: recovery hardening (E)

- Crash-injection hook at each §10.7 point. Backoff timing, approval and cancel races.
- **Fault injection panel** in the demo console (cut list #4) and `fault_injections` with its trigger.

**Depends on:** P7.
**Done when:**
- [ ] T-RUN-04, 05, 07 and T-DB-07 pass.
- [ ] Stress test in fake mode: 3 workers, 50 runs, random crashes → expected refund count, every run terminal.
- [ ] By hand on the demo: "fail `create_refund` twice" shows two retries and one refund in the live trace.

---

## Phase 9: evaluation (E)

- Eval tables, case format, **sandbox per repeat with a version copy**, **tick state machine** (§13.4), scripted approver, checks, scoring with repeats (§13.5), report, sandbox cleanup.
- The 16 support cases (§13.7) with fake scripts. UI screen 8 with request estimates.
- **Multi-day real evals:** if the free limits are low, a real-AI eval may take several days. An eval stopped by the daily quota (`stopped_quota`) **resumes from where it stopped** after the reset: finished results are kept, and it continues with the same model, agent version, fixtures and suite revision. It never restarts or changes any of these.

**Depends on:** P8.
**Done when:**
- [ ] T-EVAL-01, 02, 06, 07 pass.
- [ ] The full support suite passes in fake mode in CI.
- [ ] One real-mode run of the suite (with your OK; about 65 requests). It is exported with `npm run eval:export` as a historical record.

---

## Phase 10: versions — compare, gate, rollback (E)

- Compare API (UI on cut list #5), the gate with holdout safety veto and baseline reuse (§14.2), promote and rollback.

**Depends on:** P9.
**Done when:**
- [ ] T-EVAL-04 and T-VER-01 pass.
- [ ] By hand: a deliberately worse v2 is refused with readable reasons, and a rollback is audited.

---

## Phase 11: improvement loop and historical records (E; cut list #7)

- Improver (§15), no-loosening check, `improvement_attempts`, quota estimate before start.
- Historical record import into the demo seed (§13.8).

**Depends on:** P10.
**Done when:**
- [ ] T-EVAL-03, 05, 08 pass.
- [ ] Fake-mode: a scripted fix gives an accepted candidate (test-only flag), and a scripted loosening gives `invalid`.
- [ ] You run one real-mode attempt (with your OK). It is exported as a historical record, shows in the demo on the matching version only, and is ignored by the gate.

---

## Phase 12: inventory domain (E; cut list #2 and #3)

- Inventory tables and tools, manual trigger, UI screen 11, cases I01–I05.

**Depends on:** P11 (technically only P9).
**Done when:**
- [ ] **Generality check:** the diff touches only `src/core/tools/inventory`, the registry index, migrations, seed, eval cases and inventory UI.
- [ ] A draft PO always needs approval, even with a spec trying otherwise.
- [ ] T-DB-05 passes. The inventory suite passes in fake mode.

---

## Phase 13: admin polish and final deploy (E; viewer on cut list #6)

- Admin UI: members and roles, audit log viewer.
- T-AUTH-01 over **every** route. SPEC §19 checklist with a pointer to each test or code location.
- A reviewer walkthrough in the README.

**Depends on:** P12.
**Done when:**
- [ ] Every route has a role test, and §19 is fully checked off.
- [ ] The deployed demo works through the walkthrough, including the historical REAL records.

═══ **MILESTONE B** ═══

---

## Optional (parked)

O1 Row-Level Security · O2 workspace policy overrides · O3 SSE live traces · O4 LLM-judged checks · O5 scheduled inventory runs · O6 daily refund cap per workspace · O7 retention job and PII redaction · O8 Playwright · O9 usage dashboard · O10 public customer chat API · O11 `LISTEN/NOTIFY` · O12 parallel tool calls.
