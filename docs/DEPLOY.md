# Blue SMS bot — deploy notes & env checklist

Priority for this Project: **number-adder first**; OTP forwarder is optional and deferred until its bot token + SSH/webhook are ready.

## Number-adder (minimum to run)

| Variable | Purpose | Notes |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` (or `BOT_TOKEN`) | Main group bot | Site-dedicated token only |
| `OWNER_TELEGRAM_ID` | Bot owner | Or `OWNER_CLAIM_CODE` |
| `TELEGRAM_GROUP_ID` | Seed approved group | Positive ids → `-100…` supergroup form |
| `TEMP_NUMBERS_AGENT_USERNAME` / `_PASSWORD` | Agent login | Web API stock/allocate fallback |
| `TEMP_NUMBERS_API_TOKEN` | Agent API Bearer | **Preferred**; optional if web fallback is acceptable |
| `DATABASE_URL` | Postgres | Required on host |
| `REDIS_URL` | Locks / rate limits | Recommended |
| `ALLOCATION_MODE` | `dry_run` then `live` | Keep dry_run until smoke is green |

## OTP forwarder (deferred / optional)

| Variable | Purpose | Notes |
|---|---|---|
| `OTP_BOT_TOKEN` | Separate OTP bot | Not required for number-adder |
| `SMS_WEBHOOK_SECRET` | `/hooks/sms/<secret>` | Generate at deploy when enabling OTP |
| `OTP_POLL_ENABLED` | CDR poll fallback | Default `false`; set `true` only with OTP bot |
| VPS public HTTPS URL | Webhook reachability | Needed for panel webhook delivery |

## Recommended defaults

| Variable | Default / notes |
|---|---|
| `TEMP_NUMBERS_BASE_URL` | `https://blue-sms.net` |
| `BLUE_SMS_API_BASE_URL` | `https://api.blue-sms.net` |
| `BLUE_SMS_AGENT_API_BASE_URL` | `https://agent-api.blue-sms.net` |
| `TEMP_NUMBERS_PAYTERM` | `7/1` |
| `DEFAULT_OTP_GATE` | `0` |
| `OTP_POLL_ENABLED` | `false` until OTP is enabled |
| `BRAND_NAME` | `Blue SMS` |
| `USER_ADD_RATE_LIMIT` / `USER_ADD_RATE_WINDOW_MS` | `5` / `60000` |

## VPS deploy checklist (number-adder)

1. Provision Postgres + Redis (or `docker compose up -d postgres redis`).
2. On the host only: copy `.env.example` → `.env`; fill secrets from the private site-inputs store (never commit).
3. Set at least: bot token, owner id, group id, agent username/password, `DATABASE_URL`, `ALLOCATION_MODE=dry_run`.
4. Prefer `TEMP_NUMBERS_API_TOKEN` (Agent Developer API key). Without it the bot uses web JWT allocate.
5. Leave `OTP_BOT_TOKEN` / `OTP_POLL_ENABLED` unset/false until OTP is in scope.
6. `npm ci && npm run build && npm run migrate`
7. Run main bot only: `node dist/main.js` or `docker compose --profile bot up -d --build`
8. Add the bot to the Telegram group; confirm `/approvegroup` if env seed did not match the live chat id.
9. Health: `GET /health`
10. Smoke: link in DM → `/add` in approved group (dry_run) → flip `ALLOCATION_MODE=live` after verification.

Skip OTP bot process, webhook registration, and CDR poll until SSH + OTP token are available.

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
