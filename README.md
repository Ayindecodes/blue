# Blue SMS Telegram Bot

Telegram user + admin interface for the **Blue SMS** panel ([blue-sms.net](https://blue-sms.net/)).
Same product shape as the tempnumbers bots: group `/add`, account linking, admin DM panel, and a
**Mediatel-style OTP/SMS forwarder** (separate bot) that posts inbound SMS into chat/thread.

The panel is the authority. This bot stores Telegram-side state only (links, settings, OTP channels,
audit) and talks to Blue SMS over REST:

| Surface | Base URL | Auth |
|---|---|---|
| Site / SPA | `https://blue-sms.net` | — |
| Web API | `https://api.blue-sms.net/api/v1` | JWT (`/auth/login`, `/auth/me`) |
| Agent Developer API | `https://agent-api.blue-sms.net/v1` | Bearer API key (`TEMP_NUMBERS_API_TOKEN`) |

```
Telegram (group + DM)        Admin (DM)              OTP bot (Mediatel-style)
        │                         │                           │
        └──────────── grammY ─────┴───────────────────────────┘
                          │
              Domain (link, allocate, audit, OTP gate optional)
             │                     │                 │
       PostgreSQL            Redis              Blue SMS
   (links, settings,      (locks, rate         ├─ Agent API  /v1/*  (ranges, numbers, allocate, cdr)
    OTP channels,          limits)             ├─ Web API    /api/v1/auth/*  (link verify via /auth/me)
    audit)                                     └─ Webhook → /hooks/sms/<secret>  (or CDR poll fallback)
```

## UX rules baked in

- Real failure reasons: **empty stock**, **panel busy (HTTP 429 / CDR_BUSY)**, **auth/backend down**,
  **per-user cooldown with seconds**.
- Panel 429 is **never** mapped to a fake “try again in 1 minute” user cooldown.
- Per-Telegram-user `/add` rate limit uses Redis/memory TTL (`USER_ADD_RATE_LIMIT` / `USER_ADD_RATE_WINDOW_MS`).
- Account link waits for a real `/api/v1/auth/me` **client** role (no captcha/session race).
- Allocate responses accept `created_count`, `assigned`, `updated`, and `assignment_ids`.

## Setup

1. `cp .env.example .env` and fill it in. Keep `ALLOCATION_MODE=dry_run` until smoke is green.
2. `docker compose up -d postgres redis`
3. `npm ci && npm run migrate && npm run typecheck && npm test`
4. `npm run dev` (main bot) and optionally `npm run dev:otp` (OTP forwarder).

See [`docs/DEPLOY.md`](docs/DEPLOY.md) for the env checklist and go-live steps.

### Panel

1. Prefer an **Agent Developer API** key (`TEMP_NUMBERS_API_TOKEN`). If unset, the number-adder uses web API allocate with the agent username/password.
2. OTP path (deferred): set SMS webhook to `https://<host>/hooks/sms/<SMS_WEBHOOK_SECRET>` for `sms.accepted`, or set `OTP_POLL_ENABLED=true` with `OTP_BOT_TOKEN` to poll CDR.

### Telegram

1. Create a **dedicated** main bot (`TELEGRAM_BOT_TOKEN` / `BOT_TOKEN`) — do not reuse another site’s token. OTP bot is optional later.
2. Set `OWNER_TELEGRAM_ID` and optionally `TELEGRAM_GROUP_ID` (positive ids become `-100…`).
3. Add the main bot to the group; `/approvegroup` if env seed did not match, then `/linkmessage`.
4. OTP later: add OTP bot to the delivery group and `/otphere`.

## Commands

| User | Admin | OTP bot |
|---|---|---|
| `/link` (DM), `/add` (group), `/account`, `/mynumbers`, `/unlink` | `/admin`, `/approvegroup`, `/linkmessage` | `/otphere`, `/otpstop`, `/otpstatus` |

## Tests & smoke

```bash
npm test
PANEL_USER=... PANEL_PASS=... TEMP_NUMBERS_API_TOKEN=... npm run panel:smoke
```

`panel:smoke` is read-only (login + list ranges/clients). It does not allocate.
