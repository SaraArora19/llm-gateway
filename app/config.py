"""All configuration comes from environment variables. Secrets are never hard-coded."""
import os

from dotenv import load_dotenv

load_dotenv()  # local dev only; on Render the vars are set in the dashboard


def _required(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise RuntimeError(f"missing required env var {name}")
    return value


DATABASE_URL = _required("DATABASE_URL")
ADMIN_TOKEN = _required("ADMIN_TOKEN")
GROQ_API_KEY = os.environ.get("GROQ_API_KEY", "")  # checked when used (step 2)

GROQ_BASE_URL = os.environ.get("GROQ_BASE_URL", "https://api.groq.com/openai/v1")
DEFAULT_MODEL = os.environ.get("DEFAULT_MODEL", "openai/gpt-oss-20b")
DEFAULT_MAX_TOKENS = int(os.environ.get("DEFAULT_MAX_TOKENS", "512"))

KEY_PREFIX = "gw_"

# Added to every prompt estimate to cover the model's chat-template framing.
PROMPT_OVERHEAD_TOKENS = int(os.environ.get("PROMPT_OVERHEAD_TOKENS", "100"))

# Estimated prices, USD per 1M tokens (input, output). UNVERIFIED snapshot:
# Groq's docs disagreed with each other on 2026-12-02; check
# https://console.groq.com/docs/models before trusting the INR numbers.
PRICE_USD_PER_M: dict[str, tuple[float, float]] = {
    "openai/gpt-oss-20b": (0.075, 0.30),
    "openai/gpt-oss-120b": (0.15, 0.60),
}
USD_TO_INR = float(os.environ.get("USD_TO_INR", "88.0"))  # assumption, override via env
