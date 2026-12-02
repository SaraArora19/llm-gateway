"""Connection pool and every SQL statement the gateway runs."""
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import asyncpg

from app import config

_pool: asyncpg.Pool | None = None


def _clean_dsn(dsn: str) -> str:
    # Neon connection strings include channel_binding=require, which asyncpg
    # does not understand (it would be sent to the server as a setting and fail).
    parts = urlsplit(dsn)
    query = [(k, v) for k, v in parse_qsl(parts.query) if k != "channel_binding"]
    return urlunsplit(parts._replace(query=urlencode(query)))


async def connect() -> None:
    global _pool
    # statement_cache_size=0: Neon's pooled endpoint runs PgBouncer in transaction
    # mode, which breaks asyncpg's prepared-statement cache.
    _pool = await asyncpg.create_pool(
        _clean_dsn(config.DATABASE_URL), min_size=1, max_size=10, statement_cache_size=0
    )
    schema = (Path(__file__).parent / "schema.sql").read_text()
    async with _pool.acquire() as conn:
        await conn.execute(schema)


async def close() -> None:
    if _pool is not None:
        await _pool.close()


def pool() -> asyncpg.Pool:
    assert _pool is not None, "db not connected"
    return _pool


# --- keys -------------------------------------------------------------------

async def insert_key(name: str, key_hash: str, key_prefix: str, token_cap: int) -> asyncpg.Record:
    return await pool().fetchrow(
        """INSERT INTO keys (name, key_hash, key_prefix, token_cap)
           VALUES ($1, $2, $3, $4)
           RETURNING id, name, key_prefix, token_cap, tokens_used, created_at""",
        name, key_hash, key_prefix, token_cap,
    )


async def find_key_by_hash(key_hash: str) -> asyncpg.Record | None:
    return await pool().fetchrow(
        "SELECT id, name, token_cap, tokens_used FROM keys WHERE key_hash = $1", key_hash
    )


async def get_key(key_id) -> asyncpg.Record | None:
    return await pool().fetchrow(
        "SELECT id, name, token_cap, tokens_used FROM keys WHERE id = $1", key_id
    )


# --- budget -----------------------------------------------------------------

async def reserve(key_id, n: int) -> int | None:
    """Atomically reserve n tokens. Returns new tokens_used, or None if it would
    exceed the cap. Check and increment are one statement: Postgres row-locks
    the key, so two concurrent reserves serialize and the second one re-evaluates
    the WHERE clause against the first one's committed value. No read-then-write race.
    """
    return await pool().fetchval(
        """UPDATE keys SET tokens_used = tokens_used + $2
           WHERE id = $1 AND tokens_used + $2 <= token_cap
           RETURNING tokens_used""",
        key_id, n,
    )


async def settle(key_id, delta: int, log: dict) -> None:
    """Reconcile the reservation by `delta` (actual - reserved; negative releases)
    and write the usage log row, in one transaction so they can't disagree.
    A positive delta may push tokens_used slightly past token_cap (accepted,
    documented overshoot); the next reserve then fails cleanly.
    """
    async with pool().acquire() as conn, conn.transaction():
        if delta:
            await conn.execute(
                "UPDATE keys SET tokens_used = GREATEST(tokens_used + $2, 0) WHERE id = $1",
                key_id, delta,
            )
        await _insert_log(conn, key_id, log)


async def log_only(key_id, log: dict) -> None:
    async with pool().acquire() as conn:
        await _insert_log(conn, key_id, log)


async def _insert_log(conn, key_id, log: dict) -> None:
    await conn.execute(
        """INSERT INTO usage_logs
             (key_id, model, tokens_in, tokens_out, cost_inr, status, http_status, latency_ms, provider)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)""",
        key_id, log["model"], log["tokens_in"], log["tokens_out"], log["cost_inr"],
        log["status"], log["http_status"], log["latency_ms"], log["provider"],
    )


# --- usage ------------------------------------------------------------------

async def usage_summary(key_id) -> asyncpg.Record:
    return await pool().fetchrow(
        """SELECT count(*)                         AS request_count,
                  coalesce(sum(tokens_in), 0)      AS tokens_in,
                  coalesce(sum(tokens_out), 0)     AS tokens_out,
                  coalesce(sum(cost_inr), 0)       AS cost_inr
           FROM usage_logs WHERE key_id = $1""",
        key_id,
    )


async def usage_by_status(key_id) -> dict[str, int]:
    rows = await pool().fetch(
        "SELECT status, count(*) AS n FROM usage_logs WHERE key_id = $1 GROUP BY status", key_id
    )
    return {r["status"]: r["n"] for r in rows}
