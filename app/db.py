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
