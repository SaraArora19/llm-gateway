"""Read-only admin endpoints backing the /ui dashboard. All require Bearer ADMIN_TOKEN."""
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException

from app import admin_db, auth

router = APIRouter(prefix="/admin", dependencies=[Depends(auth.require_admin)])

KNOWN_STATUSES = {"ok", "mock_fallback", "rejected_budget", "provider_error", "error", "cancelled"}


def _bad(msg: str) -> HTTPException:
    return HTTPException(400, detail={"type": "invalid_request", "message": msg})


def _uuid_or_none(value: str | None):
    if value in (None, ""):
        return None
    try:
        return uuid.UUID(value)
    except ValueError:
        raise _bad("key_id must be a key id (uuid)")


def _int_in(value: str | None, default: int, lo: int, hi: int, name: str) -> int:
    if value in (None, ""):
        return default
    try:
        n = int(value)
    except ValueError:
        raise _bad(f"{name} must be an integer")
    if not lo <= n <= hi:
        raise _bad(f"{name} must be between {lo} and {hi}")
    return n


def _num(rows, *fields):
    """asyncpg Records -> JSON-safe dicts (numeric -> float, uuid/date -> str)."""
    out = []
    for r in rows:
        d = dict(r)
        for k, v in d.items():
            if k in fields:
                d[k] = float(v)
            elif isinstance(v, (uuid.UUID,)):
                d[k] = str(v)
            elif hasattr(v, "isoformat"):
                d[k] = v.isoformat()
        out.append(d)
    return out


@router.get("/keys")
async def list_keys():
    rows = await admin_db.list_keys()
    return {"keys": [
        {
            "id": str(r["id"]),
            "name": r["name"],
            "prefix": r["key_prefix"],
            "token_cap": r["token_cap"],
            "tokens_used": r["tokens_used"],
            "created_at": r["created_at"].isoformat(),
        }
        for r in rows
    ]}


@router.get("/logs")
async def logs(key_id: str | None = None, status: str | None = None, limit: str | None = None):
    kid = _uuid_or_none(key_id)
    if status in ("", None):
        status = None
    elif status not in KNOWN_STATUSES:
        raise _bad(f"status must be one of {sorted(KNOWN_STATUSES)}")
    n = _int_in(limit, 50, 1, 500, "limit")
    rows = await admin_db.recent_logs(kid, status, n)
    return {"logs": _num(rows, "cost_inr")}


@router.get("/stats")
async def stats(key_id: str | None = None, days: str | None = None):
    kid = _uuid_or_none(key_id)
    n = _int_in(days, 30, 1, 90, "days")
    end_day = datetime.now(timezone.utc).date()
    start_day = end_day - timedelta(days=n - 1)
    s = await admin_db.stats(kid, start_day, end_day)
    t = s["totals"]
    return {
        "key_id": str(kid) if kid else None,
        "days": n,
        "from": start_day.isoformat(),
        "to": end_day.isoformat(),
        "totals": {
            "requests": t["requests"],
            "tokens_in": t["tokens_in"],
            "tokens_out": t["tokens_out"],
            "cost_inr": float(t["cost_inr"]),
            "mock_fallbacks": t["mock_fallbacks"],
        },
        "daily": _num(s["daily"], "cost_inr"),
        "by_model": _num(s["by_model"], "cost_inr"),
        "by_provider": _num(s["by_provider"], "cost_inr"),
        "by_status": _num(s["by_status"], "cost_inr"),
    }
