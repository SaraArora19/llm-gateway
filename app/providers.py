"""Upstream LLM providers. Groq is OpenAI-compatible, so the body passes through as-is.

Fallback policy (complete()):
  * timeout / transport error / 5xx / 429 -> transient: wait RETRY_BACKOFF_S, retry once,
    then answer from the mock provider (clearly labelled, never billed).
  * other 4xx -> the request itself is bad (or our key is): retrying can't help and the
    mock would hide the bug, so fail fast; the caller turns it into a 502.
Worst-case latency before the mock answers: 2 x 10s + 0.5s.
"""
import asyncio
import time
import uuid

import httpx

from app import config

PROVIDER_TIMEOUT_S = 10.0
RETRY_BACKOFF_S = 0.5


class ProviderError(Exception):
    """Upstream call failed. `retryable` = timeout / 5xx / 429 (transient)."""

    def __init__(self, message: str, status: int | None, retryable: bool):
        super().__init__(message)
        self.status = status
        self.retryable = retryable


async def groq_chat(client: httpx.AsyncClient, payload: dict) -> dict:
    if not config.GROQ_API_KEY:
        raise ProviderError("GROQ_API_KEY not configured", None, retryable=False)
    try:
        resp = await client.post(
            f"{config.GROQ_BASE_URL}/chat/completions",
            json=payload,
            headers={"Authorization": f"Bearer {config.GROQ_API_KEY}"},
            timeout=PROVIDER_TIMEOUT_S,
        )
    except httpx.TimeoutException as e:
        raise ProviderError(f"groq timeout after {PROVIDER_TIMEOUT_S}s", None, retryable=True) from e
    except httpx.TransportError as e:
        # connection refused / reset / DNS: treat like a 5xx (provider unreachable)
        raise ProviderError(f"groq transport error: {type(e).__name__}", None, retryable=True) from e

    if resp.status_code >= 500 or resp.status_code == 429:
        raise ProviderError(f"groq returned {resp.status_code}", resp.status_code, retryable=True)
    if resp.status_code >= 400:
        raise ProviderError(_upstream_message(resp), resp.status_code, retryable=False)
    try:
        return resp.json()
    except ValueError as e:
        # 200 with a non-JSON body (e.g. an intermediary's HTML page): treat as transient.
        raise ProviderError("groq returned a non-JSON body", resp.status_code, retryable=True) from e


def mock_chat(payload: dict, reason: str) -> dict:
    """OpenAI-shaped reply that cannot be mistaken for a real one."""
    return {
        "id": f"mock-{uuid.uuid4().hex[:12]}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": f"mock/{payload['model']}",
        "mock": True,
        "choices": [{
            "index": 0,
            "message": {
                "role": "assistant",
                "content": "[MOCK RESPONSE] The primary LLM provider is unavailable "
                           f"({reason}). This is a placeholder, not model output.",
            },
            "finish_reason": "stop",
        }],
        "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
    }


async def complete(client: httpx.AsyncClient, payload: dict) -> tuple[dict, str]:
    """Returns (response, provider_name). Raises ProviderError only for non-retryable failures."""
    try:
        return await groq_chat(client, payload), "groq"
    except ProviderError as first:
        if not first.retryable:
            raise
        await asyncio.sleep(RETRY_BACKOFF_S)
    try:
        return await groq_chat(client, payload), "groq"
    except ProviderError as second:
        if not second.retryable:
            raise
        return mock_chat(payload, reason=str(second)), "mock"


def _upstream_message(resp: httpx.Response) -> str:
    try:
        return f"groq returned {resp.status_code}: {resp.json()['error']['message']}"
    except Exception:
        return f"groq returned {resp.status_code}"
