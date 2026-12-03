# llm-gateway

A minimal LLM gateway: virtual API keys, per-key token budgets enforced atomically
in Postgres, usage/spend logging, and retry → mock fallback in front of Groq's
OpenAI-compatible chat completions API (non-streaming). Design rationale lives in
`DECISIONS.md`.

## Live deployment

**https://llm-gateway-ms3r.onrender.com** (Render, Ohio; same region as the Neon DB)

```bash
curl -s https://llm-gateway-ms3r.onrender.com/health
# {"status":"ok","db":"ok"}

curl -s -i https://llm-gateway-ms3r.onrender.com/v1/chat/completions \
  -H "Authorization: Bearer gw_YOUR_VIRTUAL_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "openai/gpt-oss-20b",
       "messages": [{"role": "user", "content": "Say hi in 3 words."}],
       "max_tokens": 512,
       "reasoning_effort": "low"}'
# HTTP/1.1 200 OK
# x-provider: groq
# {"id": "...", "object": "chat.completion", "model": "openai/gpt-oss-20b",
#  "choices": [{"message": {"role": "assistant", "content": "Hello, nice to meet you!"}, ...}],
#  "usage": {"prompt_tokens": 78, "completion_tokens": 23, "total_tokens": 101}, ...}
```

`gw_YOUR_VIRTUAL_KEY` is a placeholder: keys are issued by `POST /admin/keys`
(admin token required, see below). The free plan sleeps when idle, so the first
request after a quiet spell can take ~30–60s.

Note: gpt-oss bills hidden reasoning tokens against `max_tokens` (and the budget): with a small `max_tokens` and default effort it can spend them all on reasoning and return empty content, so the examples use `max_tokens: 512` with `"reasoning_effort": "low"`.

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/v1/chat/completions` | `Bearer gw_…` (virtual key) | OpenAI-style chat completion, proxied to Groq |
| GET | `/v1/usage` | `Bearer gw_…` (virtual key) | The caller's **own** key only: id, name, token_cap, tokens_used, tokens_remaining, total_cost_inr, request_count |
| POST | `/admin/keys` | `Bearer $ADMIN_TOKEN` | Issue a key `{name, token_cap}`; raw key shown **once** |
| GET | `/usage?key=<key id>` | `Bearer $ADMIN_TOKEN` | Spend for a key: tokens, ₹ cost, request counts |
| GET | `/admin/keys` | `Bearer $ADMIN_TOKEN` | All keys: id, name, prefix, token_cap, tokens_used, created_at |
| GET | `/admin/logs?key_id=&status=&limit=` | `Bearer $ADMIN_TOKEN` | Recent usage_logs rows (newest first, limit 1–500, default 50) |
| GET | `/admin/stats?key_id=&days=` | `Bearer $ADMIN_TOKEN` | Totals, zero-filled daily series (UTC), breakdowns by model/provider/status (days 1–90, default 30) |
| GET | `/health` | none | Liveness + DB reachability (503 if Postgres is down) |
| GET | `/ui/` (and `/` → `/ui/`) | admin token, entered in the page | Admin dashboard (see below) |

Responses carry `X-Provider: groq` or `X-Provider: mock`. Mock replies also have
`"mock": true` in the body and are never billed.

| Status | Meaning |
|---|---|
| 401 | missing/invalid virtual key or admin token |
| 400 | malformed body, `stream: true`, or `n != 1` |
| 429 | `budget_exceeded`: the request's reservation doesn't fit the key's remaining tokens |
| 502 | Groq rejected the request with a 4xx (no retry, no fallback) |

## Admin UI

Open **https://llm-gateway-ms3r.onrender.com/ui/** (or `http://127.0.0.1:8000/ui/`) and
paste the `ADMIN_TOKEN`. Plain HTML/CSS/JS in `app/static/`: no build step, no
framework, no CDN, and no request ever leaves the gateway's own origin.

| Tab | What it shows |
|---|---|
| Keys & budgets | Every key with a used/cap bar (accent, then amber from 70%, red from 90%), name search, sortable columns. **Create key** shows the raw `gw_` key once, in a copyable box. |
| Usage & spend | Spend (₹), requests, tokens and mock-fallback counts with a 7/30/90-day switcher, a daily spend chart and breakdowns by model and provider (hover for exact values); filter by key. |
| Request log | The latest 100 requests: time, key, model, provider (groq/mock), status, latency, tokens, cost; filter by key and status with a live row count, sortable columns. Prompts and replies are never stored. |
| Playground | Send a prompt with a virtual key and see the reply, the `X-Provider` header, tokens and remaining budget. As you type, it shows the estimated reservation (prompt estimate + `max_tokens`) against the key's remaining budget and warns when the request would be rejected. A 429 is shown clearly: to demo the block, create a key with a cap of ~700, then send twice. |

Keys, Usage and Log auto-refresh every 10 s, but only while the browser tab is visible. Pause or resume from the top bar, which also shows when the data was last updated. Successes and errors appear as toasts.

The Playground's estimate mirrors the server's default `PROMPT_OVERHEAD_TOKENS=100` and `DEFAULT_MAX_TOKENS=512`. If you change those env vars, the estimate drifts. `admin_api_check.py` checks that the two agree.

Security:
- **Token storage:** the admin token is held in a JS variable only. It is never written to localStorage, cookies or the URL, and reloading the page signs you out.
- **Rendering:** every value from the API (key names are user-supplied) goes into the page via `textContent` / `createElementNS`, never `innerHTML`.
- **`/ui` headers:** `/ui` responses carry `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, plus `nosniff`, `no-referrer`, `no-store` and `X-Frame-Options: DENY`.
- **Scope:** the headers are added by the static-files handler, so the API routes aren't wrapped by any middleware.

Checks (they create `check-*` keys and spend a few hundred real tokens; delete those keys afterwards):

```bash
python scripts/admin_api_check.py --base-url "$GW"   # endpoints, validation, CSP, static-source rules
python scripts/ui_static_check.py                     # ids used in JS exist in HTML, node --check, chart test
```

## Configuration (env vars only)

| Var | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | Neon **pooled** connection string (`…-pooler…`, `sslmode=require`) |
| `GROQ_API_KEY` | yes | never sent to clients, never committed |
| `ADMIN_TOKEN` | yes | long random string for the admin endpoints |
| `DEFAULT_MODEL` | no | default `openai/gpt-oss-20b` |
| `DEFAULT_MAX_TOKENS` | no | default and ceiling for `max_tokens`, default `512` |
| `USD_TO_INR` | no | used for the ₹ cost estimate, default `88.0` |

Copy `.env.example` to `.env` for local dev. `.env` is git- and docker-ignored.

## Run locally

```bash
python -m venv .venv
.venv/bin/pip install -r requirements.txt        # Windows: .venv\Scripts\pip
.venv/bin/uvicorn app.main:app --port 8000
```

The schema (`app/schema.sql`) is applied automatically on startup.

If outbound HTTPS is intercepted by antivirus or a corporate proxy
(`CERTIFICATE_VERIFY_FAILED`), point `SSL_CERT_FILE` at a CA bundle that includes
the interceptor's root. Don't disable verification.

## Deploy to Render

1. Push this repo to GitHub (see below).
2. Render dashboard → **New → Blueprint** → select the repo. Render reads
   `render.yaml`: a Docker web service in **Ohio** (same AWS region as the Neon
   DB, `us-east-2`), health-checked on `/health`.
3. Render prompts for the three `sync: false` secrets: `DATABASE_URL`,
   `GROQ_API_KEY`, `ADMIN_TOKEN`. Paste them there. They are never in the repo.
4. Wait for the deploy. `/health` must return `{"status":"ok","db":"ok"}`.

The free plan sleeps when idle, so the first request after a while takes ~30–60s.

## Example requests

```bash
export GW=https://llm-gateway-ms3r.onrender.com   # or http://127.0.0.1:8000
export ADMIN_TOKEN=...                             # same value as on the server

# 1. Issue a key (save "key" and "id": the raw key is shown only once)
curl -s -X POST "$GW/admin/keys" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "demo", "token_cap": 5000}'

export KEY=gw_...      # "key" from the response
export KEY_ID=...      # "id" from the response

# 2. Chat completion (OpenAI request/response shape)
curl -s -i -X POST "$GW/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"model": "openai/gpt-oss-20b",
       "messages": [{"role": "user", "content": "Say hi in 3 words."}],
       "max_tokens": 512,
       "reasoning_effort": "low"}'

# 3a. A caller can check its own budget with its own key (no admin token)
curl -s "$GW/v1/usage" -H "Authorization: Bearer $KEY"
# {"id": "...", "name": "demo", "token_cap": 5000, "tokens_used": 101, "tokens_remaining": 4899,
#  "total_cost_inr": 0.001122, "request_count": 1}   (78 in + 23 out at the default price table)

# 3b. How much has this key spent? (admin view)
curl -s "$GW/usage?key=$KEY_ID" -H "Authorization: Bearer $ADMIN_TOKEN"

# 4. Over budget -> 429 budget_exceeded
curl -s -X POST "$GW/admin/keys" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "broke", "token_cap": 10}'
# ...then call /v1/chat/completions with that key
```

On Windows PowerShell, call `curl.exe` (not the `curl` alias) and put the JSON
body in a file: `-d "@body.json"`.

## Test the fallback policy

```bash
python scripts/fallback_test.py      # ~1 min; add --keep to keep its keys
```

This starts a fake upstream (`scripts/fake_upstream.py`) and a separate gateway pointed at it (dummy provider key), then checks 8 cases: 500, 429, 400, a 15s hang, a flaky 503 followed by an OK, a 200 with no `usage`, a normal success, and a client that disconnects mid-request. For each it asserts:
- the status and `X-Provider` header, and the labelled mock body where the mock answered,
- how many times the upstream was called (retry once on 5xx/429/timeout, never on other 4xx),
- that the budget was settled or released, plus that a reservation is held while a request is in flight.

It needs `DATABASE_URL` and `ADMIN_TOKEN` (from `.env`), and deletes the `fallback-*` keys it created.

## Prove the budget is race-free

```bash
python scripts/race_test.py --base-url "$GW" --rounds 5
```

The script sets each key's cap so that two requests fit when run one after the
other but not when both are in flight. It runs a sequential control (expects
`[200, 200]`), then fires two parallel requests per round (expects exactly
`[200, 429]`). It needs `ADMIN_TOKEN` in the environment or `.env`, and it
creates real keys and spends a few hundred real Groq tokens.
