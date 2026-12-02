"""Upstream LLM providers. Groq is OpenAI-compatible, so the body passes through as-is."""
import httpx

from app import config

PROVIDER_TIMEOUT_S = 10.0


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


def _upstream_message(resp: httpx.Response) -> str:
    try:
        return f"groq returned {resp.status_code}: {resp.json()['error']['message']}"
    except Exception:
        return f"groq returned {resp.status_code}"
