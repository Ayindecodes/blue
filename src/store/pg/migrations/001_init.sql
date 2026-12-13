-- Telegram-side state for the TempNumbers bot. The panel remains the source of truth for
-- clients, ranges, numbers and allocations; these tables only describe the Telegram mapping.

CREATE TABLE telegram_accounts (
  telegram_user_id   BIGINT PRIMARY KEY,
  telegram_username  TEXT,
  client_id          INTEGER     NOT NULL,
  client_username    TEXT        NOT NULL,
  status             TEXT        NOT NULL CHECK (status IN ('active', 'unlinked', 'suspended')),
  linked_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One active Telegram user per panel client.
CREATE UNIQUE INDEX telegram_accounts_active_client ON telegram_accounts (client_id) WHERE status = 'active';
CREATE INDEX telegram_accounts_client_id ON telegram_accounts (client_id);
CREATE INDEX telegram_accounts_client_username ON telegram_accounts (lower(client_username));
CREATE INDEX telegram_accounts_telegram_username ON telegram_accounts (lower(telegram_username));

CREATE TABLE client_overrides (
  client_id     INTEGER PRIMARY KEY,
  number_limit  INTEGER CHECK (number_limit IS NULL OR number_limit BETWEEN 1 AND 500),
  otp_override  TEXT        NOT NULL DEFAULT 'none' CHECK (otp_override IN ('none', 'once', 'always')),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by    BIGINT
);

CREATE TABLE settings (
  key         TEXT PRIMARY KEY,
  value       JSONB       NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE range_configs (
  range_name  TEXT PRIMARY KEY,
  enabled     BOOLEAN       NOT NULL DEFAULT true,
  payout      NUMERIC(10,4) CHECK (payout IS NULL OR payout > 0),
  updated_at  TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE TABLE telegram_groups (
  chat_id     BIGINT PRIMARY KEY,
  title       TEXT        NOT NULL,
  enabled     BOOLEAN     NOT NULL DEFAULT true,
  added_by    BIGINT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE telegram_admins (
  telegram_user_id  BIGINT PRIMARY KEY,
  username          TEXT,
  role              TEXT        NOT NULL CHECK (role IN ('owner', 'admin')),
  added_by          BIGINT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE allocations (
  id                 UUID PRIMARY KEY,
  request_key        TEXT        NOT NULL UNIQUE,
  telegram_user_id   BIGINT,
  client_id          INTEGER     NOT NULL,
  client_username    TEXT        NOT NULL,
  range_name         TEXT,
  range_id           INTEGER,
  requested          INTEGER     NOT NULL,
  allocated          INTEGER     NOT NULL DEFAULT 0,
  payout             NUMERIC(10,4),
  numbers            TEXT[]      NOT NULL DEFAULT '{}',
  status             TEXT        NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
  source             TEXT        NOT NULL CHECK (source IN ('bot', 'dry_run', 'panel_import')),
  error              TEXT,
  otp_override_used  BOOLEAN     NOT NULL DEFAULT false,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at       TIMESTAMPTZ
);
CREATE INDEX allocations_client_latest ON allocations (client_id, completed_at DESC) WHERE status = 'succeeded';
CREATE INDEX allocations_tg_latest ON allocations (telegram_user_id, completed_at DESC) WHERE status = 'succeeded';
CREATE INDEX allocations_pending ON allocations (created_at) WHERE status = 'pending';

-- SMS seen on client numbers (from the panel webhook or CDR reconciliation). The SMS text is
-- deliberately not stored: it contains other people's one-time codes.
CREATE TABLE sms_events (
  dedupe_key   TEXT PRIMARY KEY,
  client_id    INTEGER     NOT NULL,
  number       TEXT        NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX sms_events_client_number ON sms_events (client_id, number, received_at);

CREATE TABLE audit_logs (
  id                 BIGSERIAL PRIMARY KEY,
  actor_telegram_id  BIGINT,
  actor_name         TEXT,
  action             TEXT        NOT NULL,
  target             TEXT,
  before             JSONB,
  after              JSONB,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_created ON audit_logs (created_at DESC);
