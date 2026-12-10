# Operations

- **Health:** main `GET /health`, OTP `GET /health` on `OTP_HTTP_PORT` (default 8081).
- **Panel heartbeat:** every ~10 minutes the main bot logs into the web API as the agent. HTTP 429 / login throttle is logged as busy, not treated as a password failure.
- **Rate limits:** Redis keys `bluebot:rl:add:<telegramUserId>` (per-user). Panel 429 is a separate `PANEL_BUSY` domain error.
- **OTP:** prefer Agent API webhook → `/hooks/sms/<secret>`; if unreachable, CDR poller keeps forwarding with dedupe keys in Postgres.
- **Conflicts:** if Telegram returns 409 on getUpdates, another process holds the bot token — stop it before restarting.
- **Dry run:** `ALLOCATION_MODE=dry_run` exercises link + menus without calling `POST /v1/allocations`.
