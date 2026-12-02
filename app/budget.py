"""Token estimation (for the pre-call reservation) and INR cost estimation."""
import json
import math

from app import config


def estimate_prompt_tokens(messages: list[dict]) -> int:
    """Deliberately rough, no tokenizer: ~4 chars/token + per-message framing
    + a fixed per-request overhead for the model's chat template (gpt-oss adds
    ~70 tokens even for a one-line prompt). Under-estimates are corrected at
    reconcile time; the cost of being wrong is a small, documented overshoot.
    """
    chars = 0
    for m in messages:
        content = m.get("content")
        chars += len(content) if isinstance(content, str) else len(json.dumps(content))
    return math.ceil(chars / 4) + 4 * len(messages) + config.PROMPT_OVERHEAD_TOKENS


def cost_inr(model: str, tokens_in: int, tokens_out: int) -> float:
    """Estimated cost in INR. Unknown models are priced at the most expensive
    entry in the table, so an unlisted model never looks free."""
    table = config.PRICE_USD_PER_M
    price_in, price_out = table.get(model) or max(table.values(), key=lambda p: p[0] + p[1])
    usd = (tokens_in * price_in + tokens_out * price_out) / 1_000_000
    return round(usd * config.USD_TO_INR, 6)
