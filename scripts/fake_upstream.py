"""Fake OpenAI-compatible upstream for scripts/fallback_test.py.

Behaviour is chosen by the request's model name:
  fine      200 with usage (10 in + 5 out)
  flaky     odd calls 503, even calls 200
  fail-500  always 500        fail-429  always 429        fail-400  always 400
  slow*     sleeps 15s (longer than the gateway's 10s timeout), then 200
  no-usage  200 without a usage block
GET /calls returns how many times each model was called.
"""
import asyncio
from collections import Counter

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

app = FastAPI()
calls: Counter = Counter()


def _ok(model: str) -> dict:
    return {
        "id": "fake-1", "object": "chat.completion", "model": model,
        "choices": [{"index": 0, "message": {"role": "assistant", "content": "fake upstream reply"},
                     "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
    }


@app.post("/chat/completions")
async def chat(req: Request):
    model = (await req.json())["model"]
    calls[model] += 1
    n = calls[model]
    if model == "fail-500":
        return JSONResponse({"error": {"message": "boom"}}, status_code=500)
    if model == "fail-429":
        return JSONResponse({"error": {"message": "rate limited"}}, status_code=429)
    if model == "fail-400":
        return JSONResponse({"error": {"message": "bad request"}}, status_code=400)
    if model.startswith("slow"):
        await asyncio.sleep(15)
    if model == "flaky" and n % 2 == 1:
        return JSONResponse({"error": {"message": "flaky"}}, status_code=503)
    if model == "no-usage":
        body = _ok(model)
        del body["usage"]
        return body
    return _ok(model)


@app.get("/calls")
async def get_calls():
    return dict(calls)
