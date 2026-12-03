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
       "max_tokens": 200}'
# HTTP/1.1 200 OK
# x-provider: groq
# {"id": "...", "object": "chat.completion", "model": "openai/gpt-oss-20b",
#  "choices": [{"message": {"role": "assistant", "content": "Hello there buddy."}, ...}],
#  "usage": {"prompt_tokens": 78, "completion_tokens": 137, "total_tokens": 215}, ...}
```

`gw_YOUR_VIRTUAL_KEY` is a placeholder: keys are issued by `POST /admin/keys`
(admin token required, see below). The free plan sleeps when idle, so the first
request after a quiet spell can take ~30–60s.

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/v1/chat/completions` | `Bearer gw_…` (virtual key) | OpenAI-style chat completion, proxied to Groq |
| POST | `/admin/keys` | `Bearer $ADMIN_TOKEN` | Issue a key `{name, token_cap}`; raw key shown **once** |
| GET | `/usage?key=<key id>` | `Bearer $ADMIN_TOKEN` | Spend for a key: tokens, ₹ cost, request counts |
| GET | `/health` | none | Liveness + DB reachability (503 if Postgres is down) |

Responses carry `X-Provider: groq` or `X-Provider: mock`. Mock replies also have
`"mock": true` in the body and are never billed.

| Status | Meaning |
|---|---|
| 401 | missing/invalid virtual key or admin token |
| 400 | malformed body, `stream: true`, or `n != 1` |
| 429 | `budget_exceeded`: the request's reservation doesn't fit the key's remaining tokens |
| 502 | Groq rejected the request with a 4xx (no retry, no fallback) |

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
       "max_tokens": 200}'

# 3. How much has this key spent?
curl -s "$GW/usage?key=$KEY_ID" -H "Authorization: Bearer $ADMIN_TOKEN"

# 4. Over budget -> 429 budget_exceeded
curl -s -X POST "$GW/admin/keys" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" -d '{"name": "broke", "token_cap": 10}'
# ...then call /v1/chat/completions with that key
```

On Windows PowerShell, call `curl.exe` (not the `curl` alias) and put the JSON
body in a file: `-d "@body.json"`.

## Prove the budget is race-free

```bash
python scripts/race_test.py --base-url "$GW" --rounds 5
```

The script sets each key's cap so that two requests fit when run one after the
other but not when both are in flight. It runs a sequential control (expects
`[200, 200]`), then fires two parallel requests per round (expects exactly
`[200, 429]`). It needs `ADMIN_TOKEN` in the environment or `.env`, and it
creates real keys and spends a few hundred real Groq tokens.
