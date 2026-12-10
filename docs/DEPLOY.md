# Blue SMS bot — deploy notes & env checklist

## Required before smoke / go-live

| Variable | Purpose | Status for this Project |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | Main group bot | **MISSING** — create a new @BotFather bot for blue-sms only |
| `OTP_BOT_TOKEN` | Mediatel-style OTP forwarder | **MISSING** — separate bot token |
| `TEMP_NUMBERS_API_TOKEN` | Agent Developer API Bearer key | **MISSING** — create under panel Developer API |
| `SMS_WEBHOOK_SECRET` | Path secret for `/hooks/sms/<secret>` | **MISSING** — long random string |
| `TEMP_NUMBERS_AGENT_USERNAME` / `_PASSWORD` | Agent login (link heartbeat + web CDR) | Provided out-of-band (keep in env only) |
| `OWNER_TELEGRAM_ID` or `OWNER_CLAIM_CODE` | Bot owner | **MISSING** |
| `DATABASE_URL` | Postgres | Set on host |
| `REDIS_URL` | Locks / rate limits | Set on host (recommended) |
| VPS / SSH / public HTTPS URL | Webhook reachability | **MISSING** |
| Admin Telegram IDs / Group ID | Ops | **MISSING** |

## Recommended

| Variable | Default / notes |
|---|---|
| `TEMP_NUMBERS_BASE_URL` | `https://blue-sms.net` |
| `BLUE_SMS_API_BASE_URL` | `https://api.blue-sms.net` |
| `BLUE_SMS_AGENT_API_BASE_URL` | `https://agent-api.blue-sms.net` |
| `TEMP_NUMBERS_PAYTERM` | `7/1` |
| `ALLOCATION_MODE` | `dry_run` until verified |
| `DEFAULT_OTP_GATE` | `0` (forwarder is independent) |
| `OTP_POLL_ENABLED` | `true` (fallback when webhook blocked) |
| `BRAND_NAME` | `Blue SMS` |
| `USER_ADD_RATE_LIMIT` / `USER_ADD_RATE_WINDOW_MS` | `5` / `60000` |

## Deploy sketch

1. Provision Postgres + Redis (or `docker compose up -d postgres redis`).
2. Copy `.env.example` → `.env` on the host; fill secrets (never commit).
3. `npm ci && npm run build && npm run migrate`
4. Run main bot: `node dist/main.js` or `docker compose --profile bot up -d --build`
5. Run OTP bot: `node dist/otp/main.js` or compose profile `otp`
6. Point Agent API webhook at `https://<public-host>/hooks/sms/<SMS_WEBHOOK_SECRET>` (`sms.accepted`)
7. Health: `GET /health` (main) and `GET :8081/health` (otp)
8. Smoke: link account in DM → `/add` with stock → `/add` empty range message → send test SMS → OTP group post

## Migrations

SQL migrations under `src/store/pg/migrations/`:

- `001_init.sql` — accounts, settings, allocations, audit, admins, groups
- `002_range_config_names.sql` — range name cleanup
- `003_otp_forwarding.sql` — OTP channels + message dedupe keys

Apply with `npm run migrate` (also runs on process start).

## Security

- Do not put panel passwords, bot tokens, or API keys in git, PR text, or chat logs.
- Never reuse Telegram bot tokens across sites (Telegram 409 conflict).
- Do not merge until explicit approval.
