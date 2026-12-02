-- Applied on startup; idempotent.
CREATE TABLE IF NOT EXISTS keys (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name        text NOT NULL,
    key_hash    char(64) NOT NULL UNIQUE,         -- sha256 hex of the raw gw_ key
    key_prefix  text NOT NULL,                    -- first chars, for humans only
    token_cap   bigint NOT NULL CHECK (token_cap >= 0),
    tokens_used bigint NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS usage_logs (
    id          bigserial PRIMARY KEY,
    key_id      uuid NOT NULL REFERENCES keys(id),
    model       text,
    tokens_in   int NOT NULL DEFAULT 0,
    tokens_out  int NOT NULL DEFAULT 0,
    cost_inr    numeric(12, 6) NOT NULL DEFAULT 0,
    status      text NOT NULL,                    -- ok | mock_fallback | rejected_budget | provider_error
    http_status int NOT NULL,
    latency_ms  int NOT NULL DEFAULT 0,
    provider    text,                             -- groq | mock | null (never reached a provider)
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS usage_logs_key_id_idx ON usage_logs (key_id);
