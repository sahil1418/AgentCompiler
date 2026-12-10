# AI provider (phase 3)

**Chosen: Groq**, model `openai/gpt-oss-120b`, called with plain `fetch` (no SDK). Gemini is on the cut list (SPEC D1, D32).

## Measured on 10 Dec 2026 (smoke test, `npm run llm:smoke -- groq`)

Read from Groq's rate-limit response headers, not from memory:

| Header | Meaning (per Groq) | Value |
|---|---|---|
| `x-ratelimit-limit-requests` | requests per day | 1000 |
| `x-ratelimit-limit-tokens` | tokens per minute | 8000 |

Not sent in headers, so not measured: requests per minute and tokens per day. The day is bounded by requests in our quota.

Smoke test, 7/7 passed (6 chat requests):
- the model is listed for this key;
- structured output against the compiler's extract schema validates with Zod;
- tool calling: a `get_order` call proposed, the result sent back, a final answer;
- replay: a three-turn exchange rebuilt from the stored raw responses is accepted;
- one tool per step: with `parallel_tool_calls: false` the model made 1 call; answering the first call and sending `SKIPPED` for the rest round-trips without a provider error.

Not tested live: telling a per-minute 429 from a per-day 429. That is tested against Groq's documented error format (`tests/fixtures/groq/documented.json`).

## End-to-end check, local (10 Dec 2026, with the user's OK)

The full app (API + worker) on a fresh local test database, real mode on, 7 real requests:
- refund for the broken mugs (ORD-1001): 4 model steps and 3 tool calls, one refund of ₹1,798, run succeeded;
- a follow-up question about ORD-1002 in the same conversation: one lookup, run succeeded;
- a real compile of a short description: a structured extract mapping requests to tools, with the
  unsupported parts (a ₹2,000 approval threshold, a conversation rule) listed with reasons;
- the workspace quota went from 32 to 25 requests left, one per model call.

## Planned figure and our quotas

SPEC §12.2 reports Groq cutting free models to **100 requests per day from 14 December 2026**, which is not on Groq's page yet. Our default therefore plans for 100 (`GROQ_REQUESTS_PER_DAY=100`); set it to the measured 1000 in the Render dashboard to use the current limit. Our quotas are about 80% of the setting (`src/core/llm/limits-config.ts`):

| Scope | At 100/day | At 1000/day |
|---|---|---|
| App, per day | 80 requests | 800 |
| Owner reserve (demos can't use it) | 20 | 200 |
| One workspace, per day | 32 | 320 |
| One demo visitor, per day | 24 | 240 |
| App, per minute | 4 requests (80% of 8000 tokens at ~1600 per step) | 4 |

A real agent reply uses several requests (one per model step), a real compile two or more.

## Training policy

Not checked in Groq's console during this session. To confirm before the README states it.

## Running the smoke test

It uses real free quota: ask first. On a machine whose outbound traffic goes through an HTTP proxy, Node's `fetch` needs `NODE_USE_ENV_PROXY=1`.
