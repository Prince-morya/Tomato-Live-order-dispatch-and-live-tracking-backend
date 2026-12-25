# Tomato Live — Architecture & Design

> **Live Deployment (Render)**: https://tomato-live-backend-u5el.onrender.com · **OpenAPI Docs**: https://tomato-live-backend-u5el.onrender.com/docs

This document details the system architecture, data model, concurrency guarantees, and key trade-offs behind **Tomato Live**, designed to handle **50,000+ orders/day in one city** with sub-second dispatch, zero double assignments, strict rider capacity limits, and live customer tracking with dynamic ETA.

---

## 1. High-Level Architecture

```mermaid
flowchart TB
    subgraph Clients["Clients & External Providers"]
        CUST["Customer App"]
        REST["Restaurant POS"]
        RIDER["Rider App (5s GPS pings)"]
        PAY["Payment Provider (HMAC webhook)"]
        OPS["Ops / Support"]
    end

    subgraph API["Tomato Live Deployable (Node.js 22 + TypeScript)"]
        RL["Sliding-Window Rate Limiter"]
        AUTH["JWT Auth & RBAC Middleware"]
        ORD["Orders API + State Machine"]
        LOCAPI["Rider Location Ingestion"]
        PAYAPI["Payment Webhook Verifier"]
        SUPAPI["Grounded AI Support & Delay Classifier"]
        RT["Realtime Gateway (SSE + WebSocket)"]
        EVAL["Eval Actor Hook (env-gated)"]
        WORKER["Async Dispatch Worker\n(Queue + 30s Timeout + 60s Offline Sweeper)"]
    end

    subgraph Infra["Infrastructure Adapters (Plug-and-Play)"]
        PG[("PostgreSQL 16\nACID + Row Locks + Partial Unique Index\n(or MemoryDataStore + KeyedMutex)")]
        RGEO[("Redis GEO + Sorted Set\nriders:geo & riders:heartbeat\n(or Geohash-5 Memory Index)")]
        RQ[("Redis Delayed ZSET Queue\ntomato:dispatch:queue\n(or MemoryDispatchQueue)")]
        RPUB[("Redis Pub/Sub\ntomato:order-events\n(or EventEmitter)")]
    end

    CUST -->|REST + Idempotency-Key| RL
    REST -->|REST| RL
    RIDER -->|POST /location every 5s| RL
    OPS -->|REST /api/ops/*| RL
    PAY -->|X-Signature HMAC-SHA256| PAYAPI

    RL --> AUTH
    AUTH --> ORD
    AUTH --> LOCAPI
    AUTH --> SUPAPI
    AUTH --> RT

    ORD --> PG
    ORD -->|enqueue on READY| RQ
    ORD --> RPUB

    LOCAPI --> RGEO
    LOCAPI --> PG
    LOCAPI -->|location + ETA| RPUB

    PAYAPI --> PG
    PAYAPI --> RPUB

    WORKER -->|Lua ZRANGEBYSCORE dequeue| RQ
    WORKER -->|GEOSEARCH nearby| RGEO
    WORKER -->|atomic accept / expire| PG
    WORKER --> RPUB

    RPUB --> RT
    RT -->|SSE / WS| CUST
    SUPAPI -->|Tool calls| PG
```

### Dual-Mode Adapter Design
Every storage and messaging concern sits behind a clean TypeScript interface (`DataStore`, `LocationStore`, `DispatchQueue`, `RealtimeGateway`, `RateLimiter`):
- **Production multi-node mode** (`DATABASE_URL` + `REDIS_URL` set): PostgreSQL 16, Redis GEO + Heartbeat Sorted Set, Redis Delayed ZSET Queue (with atomic Lua dequeue), Redis Pub/Sub fan-out, and Redis sliding-window rate limiting.
- **Zero-dependency single-process mode** (env vars omitted): Atomic in-memory store with deterministic keyed mutexes, Geohash-5 spatial bucket index, priority delayed queue, local EventEmitter fan-out, and in-memory sliding-window rate limiting.

This ensures the exact same concurrency and state-machine invariants hold both in full Docker Compose clusters and on single free-tier cloud deployments.

---

## 2. Order State Machine

```mermaid
stateDiagram-v2
    [*] --> PLACED: POST /api/orders (Idempotency-Key)
    PLACED --> ACCEPTED: Restaurant / Admin (requires payment_status = SUCCEEDED)
    PLACED --> CANCELLED: Customer / Restaurant / Admin
    ACCEPTED --> READY: Restaurant / Admin (enqueues async dispatch job)
    ACCEPTED --> CANCELLED: Customer / Restaurant / Admin (refund marked)
    READY --> PICKED_UP: Assigned Rider / Admin
    READY --> CANCELLED: Restaurant / Admin (cancels pending offers, releases rider)
    PICKED_UP --> DELIVERED: Assigned Rider / Admin (decrements rider load)
    PICKED_UP --> CANCELLED: Admin only (releases rider)
    DELIVERED --> [*]
    CANCELLED --> [*]
```

- **Illegal transitions** (e.g., `PLACED -> DELIVERED`, transitioning out of `DELIVERED`/`CANCELLED`) return `409 Conflict` with error code `INVALID_STATE_TRANSITION`.
- **Payment gating**: `PLACED -> ACCEPTED` is rejected with `409 PAYMENT_REQUIRED` until a valid signed `payment.succeeded` webhook has been processed.

---

## 3. Async Dispatch & Race-Free Assignment Sequence

```mermaid
sequenceDiagram
    participant R as Restaurant
    participant API as Order API
    participant Q as Dispatch Queue
    participant W as Dispatch Worker
    participant G as Location Store (GEO)
    participant DB as DataStore (ACID / Mutex)
    participant R1 as Rider 1 (Nearest)
    participant R2 as Rider 2 (Next)
    participant RT as Realtime Gateway (SSE/WS)

    R->>API: POST /api/orders/:id/status {READY}
    API->>DB: Transition ACCEPTED -> READY
    API->>Q: Enqueue DispatchJob(order_id, radius=3km)
    API-->>R: 200 OK (never blocks on dispatch!)

    W->>Q: Dequeue ready job
    W->>G: Find ONLINE riders within radius (heartbeat <= 60s)
    W->>DB: Create DispatchOffer(R1, expires_at = +30s)
    W->>RT: Publish dispatch.offer_created

    alt Rider 1 times out (>30s)
        W->>DB: Mark offer EXPIRED
        W->>Q: Re-enqueue with R1 excluded, expanded radius
        W->>DB: Create DispatchOffer(R2, expires_at = +30s)
        R1->>API: POST /offers/:oldId/accept (late!)
        API-->>R1: 410 Gone (OFFER_EXPIRED)
    end

    par Concurrent accept race (50 parallel requests)
        R2->>API: POST /offers/:id/accept
        R2->>API: POST /offers/:id/accept
    end

    API->>DB: Lock (order, rider) deterministically\nCheck PENDING, not expired, rider_id IS NULL, load < capacity\nCommit offer=ACCEPTED, order.rider_id=R2, load+=1\nCancel all sibling PENDING offers
    API-->>R2: 200 OK (strictly 1 winner)
    API-->>R2: 409 Conflict (all other 49 requests)
    API->>RT: Publish order.assigned + eta.updated
```

---

## 4. Data Model

```mermaid
erDiagram
    USERS ||--o{ RESTAURANTS : owns
    USERS ||--o| RIDERS : operates
    USERS ||--o{ ORDERS : places
    RESTAURANTS ||--o{ ORDERS : fulfills
    RIDERS ||--o{ ORDERS : delivers
    ORDERS ||--o{ DISPATCH_OFFERS : generates
    RIDERS ||--o{ DISPATCH_OFFERS : receives
    ORDERS ||--o{ PAYMENT_EVENTS : settles

    USERS {
        text id PK
        text email UK
        text password_hash
        text name
        text role
        timestamptz created_at
    }
    RESTAURANTS {
        text id PK
        text owner_user_id FK
        text name
        double location_lat
        double location_lng
        int prep_time_minutes
    }
    RIDERS {
        text id PK
        text user_id FK
        text status
        int capacity "CHECK >= 1"
        int active_orders_count "CHECK 0..capacity"
        double location_lat
        double location_lng
        double speed_kmh
        timestamptz last_ping_at
    }
    ORDERS {
        text id PK
        text customer_id FK
        text restaurant_id FK
        text rider_id FK
        text status
        text payment_status
        double total
        double surge_multiplier
        text idempotency_key "UNIQUE(customer_id, idempotency_key)"
        text idempotency_fingerprint
        text batch_group_id
        int eta_seconds
        text delay_reason
        jsonb status_history
        int version
    }
    DISPATCH_OFFERS {
        text id PK
        text order_id FK "Partial UK WHERE status='ACCEPTED'"
        text rider_id FK
        text status
        int attempt
        double distance_km
        double score
        text batch_with_order_id
        timestamptz expires_at
    }
    PAYMENT_EVENTS {
        text id PK
        text type
        text order_id
        double amount
        text raw_body_hash
        timestamptz processed_at
    }
```

### Defense-in-Depth Concurrency Guarantees
1. **No double assignment**:
   - In PostgreSQL: `SELECT ... FOR UPDATE` on `(offer, order, rider)` + conditional `UPDATE orders SET rider_id=$2 WHERE id=$1 AND status='READY' AND rider_id IS NULL` + partial unique index `ux_offers_one_accepted_per_order ON dispatch_offers(order_id) WHERE status = 'ACCEPTED'`.
   - In Memory mode: deadlock-free deterministic sorted multi-key mutex (`order:<id>`, `rider:<id>`).
2. **No capacity overflow**:
   - PostgreSQL `CHECK (active_orders_count >= 0 AND active_orders_count <= capacity)` + conditional `UPDATE ... WHERE active_orders_count < capacity`.
   - Memory mode checks and increments inside the same rider mutex lock.
3. **Post-timeout acceptance safety**:
   - `acceptOffer()` checks `offer.status === 'PENDING' && Date.parse(offer.expires_at) > nowMs` **inside the lock**, so even if a rider accepts at millisecond `30,001` before the background sweeper fires, acceptance is immediately rejected with `410 OFFER_EXPIRED` and the offer is transitioned to `EXPIRED`.
4. **Idempotency everywhere**:
   - Orders: `UNIQUE(customer_id, idempotency_key)` + canonical payload SHA-256 fingerprint (same key + same payload replays the original order; same key + different payload returns `409`).
   - Webhooks: `payment_events.id` primary key prevents double-processing even under simultaneous duplicate webhook deliveries.

---

## 5. Key Engineering Trade-Offs

| Decision | Chosen Approach | Trade-Off & Rationale |
|---|---|---|
| **Dispatch Trigger** | Async delayed queue (`READY` only enqueues) | Keeps HTTP p99 latency flat even during 50k/day dinner spikes; worker scales horizontally and retries cleanly on timeout or empty radius. |
| **Location Storage** | Redis GEO + Heartbeat ZSET (fallback: Geohash-5 buckets) | Avoids hammering Postgres with 5-second writes (e.g. 1,000 riders = 200 writes/s). GEO gives `O(log N)` radius search and ZSET gives `O(log N + M)` offline detection. Only active orders trigger ETA fan-out. |
| **Offline Detection** | Active sweeper (5s) **plus** read-time freshness check | Even if the sweeper is delayed by a GC pause, stale riders (`last_ping > 60s`) are filtered out inside `findNearby()`, so offline riders are never offered orders. |
| **Realtime Transport** | SSE primary + WebSocket secondary | SSE works seamlessly through HTTP/2 proxies, CDNs, and incognito browsers; WebSocket provides bidirectional support where preferred. Both share the same `RealtimeGateway` and Redis Pub/Sub backbone. |
| **ETA Calculation** | Haversine × 1.35 road factor ÷ smoothed rider speed + handover buffers | Zero external maps API cost or rate-limit risk during evaluation bursts, while updating sensibly as riders move and change speed. Easily swapped for OSRM/Google Routes later. |
| **AI Support Grounding** | Mandatory tool-call pipeline before synthesis | Tool calls always execute first (`get_order_status`, `get_order_timeline`, `get_rider_live_location`, `get_dispatch_attempts`, `classify_delay_reason`). Deterministic responder works with zero external keys; optional OpenAI/Gemini layer formats the same evidence with `temperature: 0`. |
| **Route Batching (Bonus)** | Single-pickup cluster + detour ratio ≤ 1.35× | Caps batching at 2 orders per rider for food freshness while lifting courier utilization during peaks. |
