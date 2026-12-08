-- migration 108: persistent OAuth token storage for external integrations
-- Survives Render deploys (unlike file-based storage)

CREATE TABLE IF NOT EXISTS apex_integration_tokens (
    integration   TEXT        PRIMARY KEY,
    client_id     TEXT,
    access_enc    JSONB       NOT NULL,
    refresh_enc   JSONB,
    expires_at    BIGINT      NOT NULL DEFAULT 0,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE apex_integration_tokens IS
    'Encrypted OAuth tokens for external integrations (Funding Time CRM, etc.)';
