-- OTP forwarder: Telegram groups that receive SMS posts, and a dedupe log of messages already seen.
-- Message bodies are never stored (only enough to dedupe and report).

CREATE TABLE otp_channels (
  chat_id     BIGINT PRIMARY KEY,
  title       TEXT,
  added_by    BIGINT       NOT NULL,
  is_active   BOOLEAN      NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE TABLE otp_messages (
  msg_key      TEXT PRIMARY KEY,
  number       TEXT        NOT NULL,
  sender       TEXT        NOT NULL,
  client_id    INTEGER,
  received_at  TIMESTAMPTZ NOT NULL,
  posted       BOOLEAN     NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX otp_messages_created_at ON otp_messages (created_at);
