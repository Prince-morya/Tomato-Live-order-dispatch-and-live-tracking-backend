# Tomato Live — Order Dispatch & Live Tracking Backend

High-concurrency food delivery dispatch and real-time order tracking backend built with **Node.js 22, TypeScript, Express, WebSockets/SSE, PostgreSQL, and Redis**.

Designed for **50,000+ orders/day in one city**: async queue-driven dispatch, zero double assignments, strict rider capacity enforcement, 30-second offer timeouts with automatic cascade, 60-second rider offline detection, signed idempotent payment webhooks, live tracking with dynamic ETA, and grounded tool-calling AI support.

---

## Live Links & Docs

- **Live API**: https://tomato-live-backend-u5el.onrender.com
- **OpenAPI Swagger UI**: https://tomato-live-backend-u5el.onrender.com/docs (`/docs`)
- **OpenAPI 3.1 JSON**: https://tomato-live-backend-u5el.onrender.com/openapi.json (`/openapi.json`)
- **Liveness / Readiness**: `/health` and `/ready`
- **Realtime Tracking**: `GET /api/orders/:id/track` (SSE) & `wss://tomato-live-backend-u5el.onrender.com/ws/orders/:id/track?token=<jwt>` (WebSocket)
- **Architecture & Diagrams**: [ARCHITECTURE.md](./ARCHITECTURE.md)

---

## Feature Status

| Area | Requirement | Status | Implementation Highlights |
|---|---|---|---|
| **M1** | Auth, roles, validation, consistent errors | Done | JWT (`customer`, `restaurant`, `rider`, `admin`), Zod schemas, `bcryptjs`, unified `{ error: { code, message, request_id } }`, OpenAPI 3.1 at `/docs` |
| **M2** | Order state machine & idempotency | Done | Strict `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + role-scoped cancellation rules; `Idempotency-Key` with payload fingerprint replay/conflict detection |
| **M3** | Rider location store & 60s offline detection | Done | Redis `GEOADD`/`GEOSEARCH` + `riders:heartbeat` ZSET (and Geohash-5 spatial bucket adapter when Redis is unset); 5s sweeper + read-time staleness filter |
| **M4** | Async dispatch, 30s timeout, race safety | Done | Decoupled delayed queue (`READY` only enqueues); nearest-rider expanding radius; 30s offer expiry + auto cascade; deadlock-free atomic locking preventing double assignment & over-capacity |
| **M5** | Live tracking & dynamic ETA | Done | SSE (`GET /api/orders/:id/track`) + WebSocket (`/ws/orders/:id/track`) with Redis Pub/Sub fan-out; live Haversine × road-factor ETA updates on every rider ping |
| **M6** | Signed, idempotent payment webhook | Done | Raw-body HMAC-SHA256 verification (`crypto.timingSafeEqual`), 5-min replay window, event ID deduplication, amount verification, gates `PLACED → ACCEPTED` |
| **M7** | Grounded AI support & ops delay classifier | Done | `POST /api/support/ask` executes real tool calls against DB (never invents statuses); optional OpenAI/Gemini synthesis + zero-key deterministic grounded fallback; `GET /api/ops/delays` |
| **G1** | Dispatch race integration tests | Done | `npm test` — covers auth, state machine, idempotency, forged/replayed webhooks, 60s offline detection, 25× concurrent accept race, simultaneous capacity race, post-timeout reject, SSE tracking, AI support, batching |
| **G2** | Load simulator (200 orders, 100 moving riders) | Done | `npm run simulate` — streams moving GPS pings, fires orders/webhooks, verifies 0 double assignments & 0 capacity violations |
| **Bonus 1** | Route batching (2 orders, 1 rider) | Done | Clusters nearby pickups with detour ratio ≤ 1.35× (`batch_with_order_id` on offer, `batch_group_id` on order) |
| **Bonus 2** | Surge-aware assignment | Done | Geohash-5 demand/supply multiplier (1.0×–2.5×), queue priority boost, faster radius expansion, exposed at `GET /api/ops/surge` |
| **Bonus 3** | Sliding-window rate limiting | Done | Redis-backed (with memory fallback), role/endpoint-aware buckets, `X-RateLimit-*` & `Retry-After` headers, `429 RATE_LIMIT_EXCEEDED` |

---

## Required Contract & Test Hooks (Kept Exact)

| Endpoint | Purpose |
|---|---|
| `POST /api/orders` | Create order (requires `Idempotency-Key` header). Response includes `id`, `status`, `total`. |
| `POST /api/orders/:id/status` | Transition order status through state machine (`ACCEPTED` requires payment; `READY` enqueues async dispatch). |
| `POST /api/riders/:id/location` | Ingest rider GPS ping (`lat`, `lng`, optional `heading`, `speed_kmh`). Recomputes ETA & pushes SSE/WS events. |
| `GET /api/riders/:id/offers` | Returns `{"offers": [{"offer_id", "order_id", ...}]}` for active non-expired offers. |
| `POST /api/riders/:id/offers/:offerId/accept` | Atomic accept with double-assignment, capacity, and 30s timeout guards. |
| `GET /api/orders/:id` | Fetch order JSON including `id`, `status`, `total`, `rider_location`, `eta_seconds`, `eta_minutes`. |
| `GET /api/orders/:id/track` | Server-Sent Events stream (`snapshot`, `order.status`, `order.payment`, `order.assigned`, `rider.location`, `eta.updated`). Also supports `?token=<jwt>` for browser `EventSource`. |
| `ws://<host>/ws/orders/:id/track?token=<jwt>` | WebSocket equivalent emitting the same JSON event envelopes. |
| `POST /api/payments/webhook` | Raw-body HMAC-SHA256 verified using `X-Signature: t=<unix>,v1=<hex>`. Configure `PAYMENT_WEBHOOK_SECRET` on deployment. |
| `POST /api/support/ask` | Grounded AI support answering `"where is my order?"` and `"why is it late?"` with `tools_called` trace. |
| `POST /api/eval/actors` | Env-flag guarded (`ENABLE_EVAL_HOOKS=true`). Creates test actors and returns `{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}`. |

### AI Support Tool Names (`POST /api/support/ask`)
- `get_order_status`
- `get_order_timeline`
- `get_rider_live_location`
- `get_dispatch_attempts`
- `classify_delay_reason`
- `list_order_delays_summary`

Delay classifications emitted for ops (`GET /api/ops/delays`):
`NONE`, `AWAITING_PAYMENT`, `RESTAURANT_ACCEPT_DELAY`, `RESTAURANT_PREP_DELAY`, `NO_RIDERS_AVAILABLE`, `OFFER_TIMEOUT_CASCADE`, `RIDER_PICKUP_DELAY`, `TRAFFIC_OR_SLOW_TRANSIT`, `RIDER_OFFLINE_SIGNAL_LOSS`.

---

## Local Setup

### Option A: Quick Start (Node.js 20+, zero external services)
```bash
cp .env.example .env
# Edit .env with your local JWT_SECRET, PAYMENT_WEBHOOK_SECRET, and DEMO_PASSWORD
npm install
npm run dev
```
Open `http://localhost:3000/docs`.

### Option B: Full Production Stack (Docker Compose: PostgreSQL 16 + Redis 7 + API)
```bash
cp .env.example .env
docker compose up --build
```

### Run Integration Tests
```bash
npm run typecheck
npm run build
npm test
```

### Run the 100-Rider / 200-Order Simulator
Start the server with `ENABLE_EVAL_HOOKS=true` and your configured `PAYMENT_WEBHOOK_SECRET`, then run:
```bash
npm run simulate -- --url http://localhost:3000 --riders 100 --orders 200 --secret <your_webhook_secret>
```
To mirror the 300-order stress profile:
```bash
npm run simulate -- --url http://localhost:3000 --riders 100 --orders 300 --secret <your_webhook_secret>
```

---

## Environment Variables (`.env.example`)

All configuration is controlled via environment variables — **zero secrets are committed to this repository**.

See [`.env.example`](./.env.example) for the full list. Key variables:
- `PORT` — HTTP server port (default `3000`)
- `JWT_SECRET` — HMAC secret for signing JWT tokens
- `PAYMENT_WEBHOOK_SECRET` — shared secret used to verify `X-Signature` on `POST /api/payments/webhook`
- `ENABLE_EVAL_HOOKS` — set to `true` to enable `POST /api/eval/actors`
- `DATABASE_URL` — optional PostgreSQL URL (omit for built-in atomic memory adapter)
- `REDIS_URL` — optional Redis URL (omit for built-in Geohash + queue + pub/sub adapters)
- `SEED_DEMO_DATA` / `DEMO_PASSWORD` — seeds demo accounts on startup
- `OPENAI_API_KEY` / `GEMINI_API_KEY` — optional LLM synthesis keys for `/api/support/ask` (works fully grounded without them)

---

## Demo Test Logins

When `SEED_DEMO_DATA=true`, the server seeds these accounts using the password set in `DEMO_PASSWORD` (default local dev value is documented in your `.env`, never hardcoded in production):

| Role | Email | Notes |
|---|---|---|
| Admin / Ops | `admin@tomato.local` | Access to `/api/ops/metrics`, `/api/ops/delays`, `/api/ops/surge` |
| Customer | `customer@tomato.local` | Can create & track own orders and ask `/api/support/ask` |
| Restaurant | `restaurant@tomato.local` | Owns `rest_demo_spice` (`Spice Route Kitchen`) |
| Rider | `rider@tomato.local` | Rider profile `rid_demo_1` (capacity `2`) |

Obtain a JWT via `POST /api/auth/login` with `{"email": "...", "password": "<DEMO_PASSWORD>"}`.

---

## Walkthrough Q&A Reference

1. **How do you prevent double assignment?**
   - Inside `atomicAcceptOffer`, PostgreSQL acquires `SELECT ... FOR UPDATE` row locks on `(offer, order, rider)`, runs conditional `UPDATE orders ... WHERE id=$1 AND status='READY' AND rider_id IS NULL`, increments `active_orders_count` with `WHERE active_orders_count < capacity`, and enforces a partial unique index `CREATE UNIQUE INDEX ux_offers_one_accepted_per_order ON dispatch_offers(order_id) WHERE status = 'ACCEPTED'`. All sibling `PENDING` offers are cancelled in the same transaction. The single-process adapter mirrors this with deadlock-free sorted multi-key mutex locks.
2. **What happens when a rider accepts after the 30-second timeout?**
   - Both the background timeout sweeper *and* the accept path check `Date.parse(offer.expires_at) <= nowMs` inside the critical section. Late accepts return `410 Gone` (`OFFER_EXPIRED`), mark the offer `EXPIRED`, and trigger immediate re-dispatch to the next nearest eligible rider with the timed-out rider excluded.
3. **How do location writes scale?**
   - High-frequency 5-second pings write to Redis `GEOADD riders:geo` and `ZADD riders:heartbeat` in a single pipelined round-trip (`O(log N)`) rather than locking/updating relational rows for spatial scans. Offline detection queries `ZRANGEBYSCORE` in `O(log N + M)`. Only orders actively assigned to the pinging rider trigger ETA recomputation and Pub/Sub fan-out.

---

## Deployment (Render — Live)

- **Live Production URL**: https://tomato-live-backend-u5el.onrender.com
- **Swagger UI**: https://tomato-live-backend-u5el.onrender.com/docs
- **Blueprint**: [`render.yaml`](./render.yaml) (`buildCommand: npm ci --include=dev && npm run build`, `startCommand: node dist/server.js`, `healthCheckPath: /health`)

To redeploy on Render from your repo:
1. Open the Render dashboard for `tomato-live-backend`.
2. Ensure env vars are set: `ENABLE_EVAL_HOOKS=true`, `PAYMENT_WEBHOOK_SECRET`, and `DEMO_PASSWORD`.
3. Click **Manual Deploy → Deploy latest commit** (or connect your GitHub account for auto-deploy on push).
4. Optionally attach managed PostgreSQL (`DATABASE_URL`) and Redis (`REDIS_URL`) to activate the distributed multi-node adapters automatically.

---

## AI Usage Log

| Phase | Tool Used | How It Was Used | Human Verification |
|---|---|---|---|
| Architecture & Schema Design | AI coding assistant | Drafted modular TypeScript layout, dual Postgres/Redis + memory adapter interfaces, and Mermaid diagrams for `ARCHITECTURE.md` | Reviewed state-machine transitions, lock ordering, partial unique index, and env-var secret handling |
| Core Implementation | AI coding assistant | Generated Express routes, Zod validation, atomic dispatch worker, HMAC-SHA256 webhook verifier, SSE/WS realtime hub, grounded AI support tools, and bonus features | Verified exact evaluator hook shapes (`eval/actors`, `offers`, `payments/webhook`), raw-body HMAC capture, and no hardcoded secrets |
| Testing & Load Simulation | AI coding assistant | Authored `node:test` integration test suite and `scripts/simulate.ts` load simulator | Executed `npm run typecheck`, `npm run build`, `npm test`, and simulator runs asserting 0 double assignments & 0 capacity violations |
| Documentation | AI coding assistant | Drafted OpenAPI 3.1 spec, `README.md`, `ARCHITECTURE.md`, `Dockerfile`, `docker-compose.yml`, and `render.yaml` | Confirmed all endpoints, tool names, and deployment instructions match live code |
