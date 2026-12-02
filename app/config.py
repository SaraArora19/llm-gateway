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
DEFAULT_MODEL = os.environ.get("DEFAULT_MODEL", "llama-3.1-8b-instant")
DEFAULT_MAX_TOKENS = int(os.environ.get("DEFAULT_MAX_TOKENS", "512"))

KEY_PREFIX = "gw_"
