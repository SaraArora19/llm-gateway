import asyncio
import time
import uuid
from contextlib import asynccontextmanager

import httpx
from fastapi import Body, Depends, FastAPI, HTTPException, Query
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel, Field

from app import admin_api, auth, budget, config, db, providers, ui

http: httpx.AsyncClient | None = None


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global http
    await db.connect()
    http = httpx.AsyncClient()
    yield
    await http.aclose()
    await db.close()


app = FastAPI(title="llm-gateway", lifespan=lifespan)
app.include_router(admin_api.router)  # read-only GET /admin/keys, /admin/logs, /admin/stats
app.mount("/ui", ui.static_app, name="ui")  # admin dashboard (static, CSP headers)


@app.get("/", include_in_schema=False)
async def root():
    return RedirectResponse("/ui/")


@app.exception_handler(HTTPException)
async def _http_error(_req, exc: HTTPException):
    # OpenAI-style error envelope: {"error": {"type": ..., "message": ...}}
    detail = exc.detail if isinstance(exc.detail, dict) else {"type": "error", "message": str(exc.detail)}
    return JSONResponse(status_code=exc.status_code, content={"error": detail}, headers=exc.headers)


@app.get("/health")
async def health():
    """Liveness + DB reachability (Render's health check). 503 if Postgres is unreachable."""
    try:
        await asyncio.wait_for(db.pool().fetchval("SELECT 1"), timeout=2)
    except Exception:
        return JSONResponse({"status": "degraded", "db": "unreachable"}, status_code=503)
    return {"status": "ok", "db": "ok"}


class CreateKey(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    token_cap: int = Field(ge=0)


@app.post("/admin/keys", status_code=201, dependencies=[Depends(auth.require_admin)])
async def create_key(body: CreateKey):
    raw = auth.generate_key()
    row = await db.insert_key(body.name, auth.hash_key(raw), raw[:8], body.token_cap)
    return {
        "id": str(row["id"]),
        "name": row["name"],
        "key": raw,  # shown once; only the hash is stored
        "token_cap": row["token_cap"],
        "tokens_used": row["tokens_used"],
        "created_at": row["created_at"].isoformat(),
    }


def _bad_request(msg: str) -> HTTPException:
    return HTTPException(400, detail={"type": "invalid_request", "message": msg})


def normalize_request(body: dict) -> dict:
    """Validate the OpenAI-style body and make max_tokens a hard output bound.

    The budget reservation (prompt estimate + max_tokens) is only an upper bound
    if every request carries a capped max_tokens and asks for one completion.
    """
    messages = body.get("messages")
    if not isinstance(messages, list) or not messages:
        raise _bad_request("'messages' must be a non-empty list")
    for m in messages:
        if not isinstance(m, dict) or "role" not in m or "content" not in m:
            raise _bad_request("each message needs 'role' and 'content'")
    if body.get("stream"):
        raise _bad_request("streaming is not supported by this gateway; send stream=false")
    if body.get("n", 1) != 1:
        raise _bad_request("only n=1 is supported")

    payload = dict(body)
    payload["model"] = body.get("model") or config.DEFAULT_MODEL
    payload["stream"] = False
    requested = payload.pop("max_completion_tokens", None) or payload.get("max_tokens")
    if requested is not None and (not isinstance(requested, int) or requested < 1):
        raise _bad_request("'max_tokens' must be a positive integer")
    payload["max_tokens"] = min(requested or config.DEFAULT_MAX_TOKENS, config.DEFAULT_MAX_TOKENS)
    return payload


def _log(model, tokens_in, tokens_out, status, http_status, started, provider) -> dict:
    return {
        "model": model,
        "tokens_in": tokens_in,
        "tokens_out": tokens_out,
        "cost_inr": budget.cost_inr(model, tokens_in, tokens_out) if provider == "groq" else 0,
        "status": status,
        "http_status": http_status,
        "latency_ms": int((time.monotonic() - started) * 1000),
        "provider": provider,
    }


@app.post("/v1/chat/completions")
async def chat_completions(body: dict = Body(...), key=Depends(auth.require_virtual_key)):
    payload = normalize_request(body)
    model = payload["model"]
    prompt_estimate = budget.estimate_prompt_tokens(payload["messages"])
    reserved = prompt_estimate + payload["max_tokens"]
    started = time.monotonic()

    # 1. Atomic reserve. Fails -> 429, nothing to release.
    if await db.reserve(key["id"], reserved) is None:
        current = await db.get_key(key["id"])
        await db.log_only(key["id"], _log(model, 0, 0, "rejected_budget", 429, started, None))
        raise HTTPException(429, detail={
            "type": "budget_exceeded",
            "message": f"request needs up to {reserved} tokens but key has "
                       f"{max(current['token_cap'] - current['tokens_used'], 0)} of {current['token_cap']} left",
            "token_cap": current["token_cap"],
            "tokens_used": current["tokens_used"],
            "tokens_requested": reserved,
        })

    # 2. From here the reservation must be settled exactly once, on every path.
    # Defaults describe "nothing billable happened": release everything.
    charged, tokens_in, tokens_out = 0, 0, 0
    status, http_status, provider = "error", 500, None
    try:
        data, provider = await providers.complete(http, payload)
        if provider == "mock":
            # Mock answers are free: leave charged/tokens at 0 so the whole reservation is released.
            status, http_status = "mock_fallback", 200
            return JSONResponse(data, headers={"X-Provider": "mock"})
        usage = data.get("usage") or {}
        tokens_in, tokens_out = usage.get("prompt_tokens"), usage.get("completion_tokens")
        if tokens_in is None or tokens_out is None:
            # Provider didn't report usage: charge the whole reservation (fail closed).
            tokens_in, tokens_out = prompt_estimate, payload["max_tokens"]
        charged = tokens_in + tokens_out
        status, http_status = "ok", 200
        return JSONResponse(data, headers={"X-Provider": provider})
    except providers.ProviderError as e:
        status, http_status = "provider_error", 502
        raise HTTPException(502, detail={"type": "provider_error", "message": str(e)})
    except asyncio.CancelledError:
        status, http_status = "cancelled", 499
        raise
    finally:
        # shield: a client disconnect must not abort the DB write that settles the budget.
        await asyncio.shield(db.settle(
            key["id"], charged - reserved,
            _log(model, tokens_in, tokens_out, status, http_status, started, provider),
        ))


@app.get("/v1/usage")
async def own_usage(key=Depends(auth.require_virtual_key)):
    """A caller's own budget and spend, authenticated with its gw_ key.

    There is deliberately no parameter to name a key: the only key this can
    describe is the one in the Authorization header, so key A can't read key B.
    """
    s = await db.usage_summary(key["id"])
    return {
        "id": str(key["id"]),
        "name": key["name"],
        "token_cap": key["token_cap"],
        "tokens_used": key["tokens_used"],  # includes in-flight reservations
        "tokens_remaining": max(key["token_cap"] - key["tokens_used"], 0),
        "total_cost_inr": float(s["cost_inr"]),
        "request_count": s["request_count"],
    }


@app.get("/usage", dependencies=[Depends(auth.require_admin)])
async def usage(key: str = Query(..., description="key id (uuid) returned by POST /admin/keys")):
    try:
        key_id = uuid.UUID(key)
    except ValueError:
        raise HTTPException(400, detail={"type": "invalid_request", "message": "key must be the key id (uuid)"})
    row = await db.get_key(key_id)
    if row is None:
        raise HTTPException(404, detail={"type": "not_found", "message": "no such key"})
    s = await db.usage_summary(key_id)
    return {
        "key_id": str(key_id),
        "name": row["name"],
        "token_cap": row["token_cap"],
        "tokens_used": row["tokens_used"],  # includes in-flight reservations
        "tokens_remaining": max(row["token_cap"] - row["tokens_used"], 0),
        "total_tokens_in": s["tokens_in"],
        "total_tokens_out": s["tokens_out"],
        "total_cost_inr": float(s["cost_inr"]),
        "request_count": s["request_count"],
        "requests_by_status": await db.usage_by_status(key_id),
    }
