from contextlib import asynccontextmanager

import httpx
from fastapi import Body, Depends, FastAPI, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from app import auth, config, db, providers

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


@app.exception_handler(HTTPException)
async def _http_error(_req, exc: HTTPException):
    # OpenAI-style error envelope: {"error": {"type": ..., "message": ...}}
    detail = exc.detail if isinstance(exc.detail, dict) else {"type": "error", "message": str(exc.detail)}
    return JSONResponse(status_code=exc.status_code, content={"error": detail}, headers=exc.headers)


@app.get("/healthz")
async def healthz():
    return {"ok": True}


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


@app.post("/v1/chat/completions")
async def chat_completions(body: dict = Body(...), key=Depends(auth.require_virtual_key)):
    payload = normalize_request(body)
    try:
        data = await providers.groq_chat(http, payload)
    except providers.ProviderError as e:
        raise HTTPException(502, detail={"type": "provider_error", "message": str(e)})
    return JSONResponse(data, headers={"X-Provider": "groq"})
