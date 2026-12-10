# Blue SMS — site map & bot architecture

## Panel surfaces

- **SPA:** `https://blue-sms.net` (Vite/React shell)
- **Web API:** `https://api.blue-sms.net` — OpenAPI at `/openapi.json`, prefix `/api/v1`
- **Agent API:** `https://agent-api.blue-sms.net` — OpenAPI at `/openapi.json`, prefix `/v1`

## Auth

- `POST /api/v1/auth/login` `{ identifier, password }` → JWT + `user.role`
- `GET /api/v1/auth/me` — wait for settled role (`client` for link verify)
- Agent API: `Authorization: Bearer <TEMP_NUMBERS_API_TOKEN>`

## Agent API used by the bot

| Method | Path | Use |
|---|---|---|
| GET | `/v1/ranges` | Range list + free counts |
| GET | `/v1/numbers` | Available / assigned inventory |
| GET | `/v1/clients` | Client directory for linking |
| POST | `/v1/allocations` | Allocate selected `number_ids` |
| GET | `/v1/cdr` | SMS poll fallback (tries `/v1/messages` if 404) |
| PUT | `/v1/webhook` | Configure `sms.accepted` delivery |

Allocate success payloads are normalised from `created_count` / `assigned` / `updated` / `assignment_ids`.

## Bot processes

1. **Main bot (number-adder)** — grammY + Fastify (`/health`, optional `/hooks/sms/:secret`). Stock/allocate prefer Agent API Bearer; fall back to web JWT (`/my/sms/...`) when `TEMP_NUMBERS_API_TOKEN` is unset. OTP poller only when `OTP_BOT_TOKEN` + `OTP_POLL_ENABLED=true`.
2. **OTP bot (optional / deferred)** — registers groups via `/otphere`; receives posts from main webhook/poller (Mediatel-style forward, not re-add gate)
