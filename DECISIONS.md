# DECISIONS

Live: https://llm-gateway-ms3r.onrender.com · Repo: https://github.com/SaraArora19/llm-gateway

## What I built

A small LLM gateway in Python (FastAPI + asyncpg + Postgres on Neon, deployed on Render). Callers use gateway-issued virtual keys (`gw_...`); the Groq key lives only in server env vars. Each key has a token budget that is enforced atomically in Postgres before the provider is called. Every request is logged (key, model, tokens in/out, estimated cost in INR, status, provider, latency), and `GET /usage?key=<id>` (admin) answers "how much has key X spent?". `GET /v1/usage` lets a caller see only its own key's budget and spend, and a small admin UI (static HTML/JS served by the same service, behind the admin token) covers keys, usage, the request log and a playground. If Groq fails, the gateway retries once, then answers from a clearly labelled mock. No boilerplate was used; I built it from the brief with Claude Code (see AI-LOG.md).

## Stack choices

- **Provider: Groq.** I compared it with Gemini and picked Groq because its API is OpenAI-compatible, so requests and responses pass through the gateway almost unchanged, it gave me a free key quickly, and its inference is fast. (Not to be confused with xAI's Grok; this is Groq, the inference provider.) The provider is isolated in `app/providers.py`, so swapping it means changing one file.
- **Datastore: Postgres on Neon.** I wanted real Postgres, because the budget check relies on an atomic conditional `UPDATE`, and Neon is free serverless Postgres that provides a pooled connection string, which suits a service that opens many short connections. The tradeoff is that the pooler (PgBouncer in transaction mode) forces `statement_cache_size=0` in asyncpg, which costs some speed.
- **Language and framework: Python with FastAPI, httpx and asyncpg.** A gateway mostly waits on the network, so an async stack fits, and the code stays small enough to read in one sitting.
- **Host: Render (Docker, free plan, Ohio).** It deploys from GitHub with secrets set in the dashboard. I chose the Ohio region so the service sits next to Neon (us-east-2), which cut the gateway overhead from 3-4 s to about 0.3 s per request. The tradeoff is that the free plan sleeps when idle.

## Moving parts and request lifecycle

```
client
  | POST /v1/chat/completions   Authorization: Bearer gw_...
  v
gateway (FastAPI, Render Ohio)
  1. auth        sha256(key) -> keys row            -> 401 if unknown
  2. validate    messages ok, stream=false, n=1     -> 400 otherwise
                 max_tokens = min(requested or 512, 512)
  3. estimate    reserved = prompt_estimate + max_tokens
  4. reserve     UPDATE keys SET tokens_used = tokens_used + reserved
                 WHERE id = $key AND tokens_used + reserved <= token_cap
                 0 rows -> log "rejected_budget", return 429
  5. provider    Groq (10 s timeout) -> on timeout / 5xx / 429: wait 0.5 s,
                 retry once -> still failing: mock reply (never billed)
                 other 4xx -> 502 immediately
  6. settle      (in `finally`, shielded from cancellation, one DB transaction)
                 tokens_used += actual - reserved   (negative = release)
                 INSERT usage_logs row
  v
response  (headers: X-Provider: groq | mock; mock bodies also carry "mock": true)

Postgres (Neon, pooled): keys, usage_logs
```

Each request costs three kinds of database work: a key lookup, the reserve UPDATE, and the settle transaction (budget adjustment plus log row). Measured: about 0.3 s total gateway overhead per request on Render, versus 3-4 s when I ran the same code from my laptop. The difference is network distance to Neon, which is why Render is in the same region (Ohio / us-east-2).

## The decisions that mattered most

### 1. Budget enforcement: one conditional UPDATE in Postgres
- **Options:** (a) read the balance, check in code, then write; (b) advisory locks or `SELECT ... FOR UPDATE` in a transaction; (c) an in-memory or Redis counter; (d) a single `UPDATE ... WHERE tokens_used + n <= token_cap`.
- **Picked:** (d). Check and increment are one statement, so Postgres row-locks the key and a concurrent request re-evaluates the WHERE clause against the first request's committed value. There is no gap between check and write for a race to fit into.
- **Tradeoff accepted:** requests on the same key serialize on one row. That is fine at this scale; a very hot key would contend. Option (a) would be simpler to write but is exactly the race the brief asks about.

### 2. Reserve before the call, reconcile after
- **Options:** charge after the response only; or reserve an upper bound first and fix it up afterwards.
- **Picked:** reserve `prompt_estimate + max_tokens`, then settle to the provider's real usage. Charging after the fact cannot block anything: ten parallel requests would all pass the check before any of them was billed. Reserving makes the cap hold while requests are in flight.
- **Supporting choices:** `max_tokens` is clamped to 512 (the reservation is only an upper bound if the output is bounded); the prompt estimate is `chars/4 + 4 per message + 100` overhead, because gpt-oss added about 70 tokens of template framing to a one-line prompt (my first estimate was about 10 tokens for a prompt Groq billed as 78).
- **Tradeoff accepted:** the estimate is rough (no tokenizer; non-English text will be under-estimated), and a request briefly holds more budget than it uses. If the real usage is higher than the reservation, settle can push `tokens_used` slightly past the cap. I accepted that: the next request is blocked cleanly, and in practice the overshoot is bounded by the prompt-estimate error, since the completion is capped by `max_tokens`.

### 3. Budget unit: tokens for the cap, INR only as a logged estimate
- **Options:** cap requests, tokens, or INR.
- **Picked:** tokens for the cap; cost in INR is computed from a small price table and stored per request.
- **Why:** tokens are measured exactly by the provider on every response, while my INR numbers depend on two things I could not verify: Groq's published prices (its own docs disagreed with each other on 2 Dec 2026) and a fixed USD to INR rate of 88 that I assumed. Enforcing on numbers I do not trust would make the limit itself unreliable. Unknown models are priced at the most expensive entry so they never look free.
- **Tradeoff accepted:** a token cap does not weight an expensive model more than a cheap one. Spend is still reported in INR, just not enforced.

### 4. Non-streaming
- **Picked:** non-streaming only; `stream: true` returns a 400 saying so.
- **Why:** the provider returns exact token usage in the same response, so settlement is trivial and always correct. With streaming I would have to read usage from the final chunk, handle clients that disconnect mid-stream (what do you bill?), and keep the reservation open for the whole stream.
- **Tradeoff accepted:** callers wait for the full answer, and chat-style UIs lose the token-by-token feel. For a first version of a gateway that has to be correct about money, I took correctness.

### 5. Fallback: retry once, then a labelled mock; fail fast on other 4xx
- **Policy:** timeout, connection error, 5xx, 429 or a non-JSON 200 count as transient: wait 0.5 s, retry once, then answer from the mock. Any other 4xx (bad model name, bad request, bad provider key) returns 502 immediately with no retry and no mock.
- **Why:** a transient failure is likely to pass, so one retry is cheap; if it does not, the caller gets an answer instead of an error. A hard 4xx will fail the same way again, and a mock would hide a real bug behind a fake success. Groq's free tier rate-limits often, so a 429 is treated as a provider outage, not a caller mistake. A mock reply is free: its reservation is fully released and nothing is billed.
- **Tradeoff accepted:** worst-case latency before the mock answers is about 20.5 s (2 x 10 s timeout + 0.5 s). See "least confident" below for the bigger question.
- **Sync logging:** the usage row is written synchronously, in the same transaction as the budget adjustment, so the balance and the log can never disagree. The cost is a few milliseconds on the request path. Async logging would be faster but could lose rows on a crash, and I want "how much has key X spent?" to be exactly right.

## First principles: why enforce budgets at the gateway?

A caller can only be trusted to limit itself if it is correct and honest. A bug, a retry loop or a leaked key will spend without limit, and the person who pays is not the one who made the mistake. The gateway is the one place that every request must pass through and the one place that holds the real provider credential, so it is the only place where a limit actually holds. A limit in the client is advice; a limit at the gateway is a rule. It also means the real provider key never reaches a caller, so revoking or capping a caller never requires rotating the provider key.

## Concurrency: two requests on the same nearly exhausted key

**Handled.** The reserve step is a single `UPDATE ... WHERE tokens_used + n <= token_cap`. Postgres locks the row, so the two requests run one after the other; the second sees the first's reservation and is rejected with a 429 if it no longer fits.

**Evidence:** `scripts/race_test.py` sets a cap that fits two requests run one after the other but not two reservations in flight at once. A sequential control round must return `[200, 200]`; parallel rounds must return exactly `[200, 429]`. It passes 10 of 10 rounds against the live service. Two honest caveats about the test itself: my first version proved nothing (its cap was low enough that the second request would have failed even without a race), and its first live run flaked because the requests did not actually overlap. I fixed both without relaxing the pass rule (details in AI-LOG.md).

**Not handled:** if the process is killed between reserve and settle, those tokens stay reserved and nothing releases them. See "where it breaks".

## Fallback policy

See decision 5. In short: retry once on transient errors, then a labelled mock (`X-Provider: mock`, `"mock": true`, never billed); fail fast on non-retryable 4xx. `scripts/fallback_test.py` tests all of these against a local fake provider (500, 429, 400, a 15 s hang, a flaky 503, and a 200 without usage), checking the upstream call counts and that the budget was released or settled correctly (33 checks).

## What I deliberately did not build, and why

- **Streaming:** see decision 4.
- **Caching (including semantic caching):** a wrong cache hit would bill or return the wrong thing, and I could not measure a hit rate honestly in the time.
- **Key revocation, rotation, expiry:** keys can only be created; there is a single shared admin token. Fine for a demo, not for production.
- **Per-key rate limits:** the budget limits total spend, not bursts.
- **A second real provider:** the mock is the second provider. A real one adds a request-format translation layer and a second price table.
- **Router, stretch goals:** the brief says at most one, and only if the core is solid. I chose none.
- **Migrations tool:** the schema is idempotent SQL applied on startup.
- **A conventional unit-test suite and CI:** instead I have three runnable check scripts in the repo (`race_test.py`, `fallback_test.py`, `admin_api_check.py`), but nothing runs them automatically. This is a deliberate cut.
- **Multi-tenant auth and a rich UI:** the brief says neither is required. Clients use simple virtual keys; the UI is a thin static layer for the operator, with no build step.

## The decision I am least confident about: the mock returning HTTP 200

**For:** the gateway's job is to keep callers working. When Groq is down, a caller that gets a clean 200 keeps functioning, and a labelled reply (`X-Provider: mock`, `"mock": true`, a `[MOCK RESPONSE]` message body) is not billed. It is also what the brief lists as a valid option ("fall back to a local/mock model").

**Against:** a 200 with a fake answer is a silent failure for any caller that does not check the header or the field. A downstream system could store or act on placeholder text as if the model wrote it. Failing fast with a 503 and a clear error is more honest, and callers already need to handle errors. The mock only helps people who are watching it.

**Where I landed:** I kept the 200 and labelled it as loudly as I could, but I would change it to an opt-in (a request header like `X-Allow-Mock: true`) with a 503 by default if this had real users.

## Where it breaks, and what I would do with one more week

**Where it breaks**
- **Leaked reservations:** a hard process kill between reserve and settle strands the reserved tokens, with no reaper to release them.
- **Cost accuracy:** prices are unverified and the USD to INR rate (88) is an assumption, so the INR figures are estimates only (the token counts are exact).
- **Estimate quality:** the prompt estimate is `chars/4`; non-English or code-heavy prompts can be under-estimated, which means a larger overshoot.
- **Reasoning tokens:** gpt-oss spends hidden reasoning tokens out of `max_tokens`; a small `max_tokens` can return an empty answer (and still bills the tokens). In 72 real calls, 2 of 18 replies were empty at `max_tokens` 200 with default effort, and 0 of 36 with `"reasoning_effort": "low"`, so the README examples use 512 plus low.
- **Database TLS:** Neon with `sslmode=require` encrypts the connection but does not verify the server certificate.
- **Latency per request:** several database round trips per request (about 3-4 s from far away), and no prepared statements, because Neon's PgBouncer needs `statement_cache_size=0`.
- **Free hosting:** the Render free plan sleeps when idle, so the first request after a quiet spell takes 30-60 s.
- **Unbounded logs:** `usage_logs` grows forever.
- **Single admin secret:** one shared `ADMIN_TOKEN`, no per-user admin identity or audit trail.

**With one more week**
1. Replace the bare counter with a reservations table that has expiry and a reaper, so crashed requests release their tokens.
2. Verify provider pricing from the real billing data and make the price table and exchange rate configurable and dated.
3. Add key revocation and rotation, and per-key rate limits.
4. Cache key lookups with a short TTL and fold settle and the log insert into fewer statements to cut latency.
5. Make the mock opt-in (see above) and add a real second provider.
6. Run the existing checks (race, fallback, admin API) in CI on every push, and add streaming with usage read from the final chunk.
7. Use `sslmode=verify-full` for Neon.
