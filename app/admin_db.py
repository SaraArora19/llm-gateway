"""Read-only queries for the admin UI. Every user-supplied value is a $n parameter."""
from datetime import date, datetime, time, timezone

from app.db import pool

# Optional filters are expressed in SQL as ($n IS NULL OR col = $n), so the
# query text never changes with user input.
_KEY_FILTER = "($1::uuid IS NULL OR l.key_id = $1::uuid)"

# Breakdown columns come from this fixed map, never from the request.
_BREAKDOWNS = {
    "by_model": "coalesce(l.model, 'unknown')",
    "by_provider": "coalesce(l.provider, 'none')",
    "by_status": "l.status",
}


async def list_keys():
    return await pool().fetch(
        """SELECT id, name, key_prefix, token_cap, tokens_used, created_at
           FROM keys ORDER BY created_at DESC"""
    )


async def recent_logs(key_id, status: str | None, limit: int):
    return await pool().fetch(
        f"""SELECT l.id, l.created_at, l.key_id, k.name AS key_name, k.key_prefix,
                   l.model, l.provider, l.status, l.http_status, l.latency_ms,
                   l.tokens_in, l.tokens_out, l.cost_inr
            FROM usage_logs l JOIN keys k ON k.id = l.key_id
            WHERE {_KEY_FILTER} AND ($2::text IS NULL OR l.status = $2::text)
            ORDER BY l.created_at DESC, l.id DESC
            LIMIT $3""",
        key_id, status, limit,
    )


async def stats(key_id, start_day: date, end_day: date) -> dict:
    """Totals, a zero-filled daily series and breakdowns for [start_day, end_day] (UTC days)."""
    since = datetime.combine(start_day, time.min, tzinfo=timezone.utc)
    where = f"{_KEY_FILTER} AND l.created_at >= $2"
    async with pool().acquire() as conn:
        totals = await conn.fetchrow(
            f"""SELECT count(*) AS requests,
                       coalesce(sum(l.tokens_in), 0)  AS tokens_in,
                       coalesce(sum(l.tokens_out), 0) AS tokens_out,
                       coalesce(sum(l.cost_inr), 0)   AS cost_inr,
                       count(*) FILTER (WHERE l.status = 'mock_fallback') AS mock_fallbacks
                FROM usage_logs l WHERE {where}""",
            key_id, since,
        )
        daily = await conn.fetch(
            f"""SELECT d.day::date AS day,
                       count(l.id) AS requests,
                       coalesce(sum(l.tokens_in + l.tokens_out), 0) AS tokens,
                       coalesce(sum(l.cost_inr), 0) AS cost_inr
                FROM generate_series($3::date, $4::date, interval '1 day') AS d(day)
                LEFT JOIN usage_logs l
                       ON (l.created_at AT TIME ZONE 'UTC')::date = d.day::date
                      AND {where}
                GROUP BY d.day ORDER BY d.day""",
            key_id, since, start_day, end_day,
        )
        breakdowns = {}
        for name, column in _BREAKDOWNS.items():
            breakdowns[name] = await conn.fetch(
                f"""SELECT {column} AS name, count(*) AS requests,
                           coalesce(sum(l.tokens_in + l.tokens_out), 0) AS tokens,
                           coalesce(sum(l.cost_inr), 0) AS cost_inr
                    FROM usage_logs l WHERE {where}
                    GROUP BY 1 ORDER BY cost_inr DESC, requests DESC""",
                key_id, since,
            )
    return {"totals": totals, "daily": daily, **breakdowns}
