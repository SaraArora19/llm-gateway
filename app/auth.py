"""Virtual-key generation/verification and admin-token check."""
import hashlib
import hmac
import secrets

from fastapi import Header, HTTPException

from app import config, db


def generate_key() -> str:
    return config.KEY_PREFIX + secrets.token_urlsafe(32)  # 32 random bytes


def hash_key(raw: str) -> str:
    return hashlib.sha256(raw.encode()).hexdigest()


def _bearer(authorization: str | None) -> str:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, detail={"type": "unauthorized", "message": "missing Bearer token"})
    return authorization[len("Bearer "):].strip()


async def require_virtual_key(authorization: str | None = Header(default=None)):
    """Dependency: resolves `Authorization: Bearer gw_...` to a keys row, or 401."""
    raw = _bearer(authorization)
    if not raw.startswith(config.KEY_PREFIX):
        raise HTTPException(401, detail={"type": "unauthorized", "message": "invalid key"})
    row = await db.find_key_by_hash(hash_key(raw))
    if row is None:
        raise HTTPException(401, detail={"type": "unauthorized", "message": "invalid key"})
    return row


async def require_admin(authorization: str | None = Header(default=None)) -> None:
    token = _bearer(authorization)
    if not hmac.compare_digest(token.encode(), config.ADMIN_TOKEN.encode()):
        raise HTTPException(401, detail={"type": "unauthorized", "message": "invalid admin token"})
