from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from app import auth, db


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await db.connect()
    yield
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


@app.post("/v1/chat/completions")
async def chat_completions(key=Depends(auth.require_virtual_key)):
    # Step 1: auth only. Provider call arrives in step 2.
    raise HTTPException(501, detail={"type": "not_implemented", "message": f"authenticated as key {key['id']}"})
