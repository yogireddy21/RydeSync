# RydeSync — Project Deep Dive

### System Design, Resume & SDE-2 Interview Reference

> **Repository:** [github.com/yogireddy21/RydeSync](https://github.com/yogireddy21/RydeSync) · **Stack verified from source code, not README claims**
> Every statement in this document was checked against the actual code. Where the README/documentation claims something the code does not do, this document says so explicitly — those gaps are marked **[GAP]** because an SDE-2 interviewer *will* find them, and you should find them first.

---

## 1. Executive Summary

RydeSync is a **backend-only, monolithic Node.js ride-dispatch system** (an Uber/Ola-style server with no frontend) that implements the hard parts of ride-hailing rather than plain CRUD:

- **Geospatial driver discovery** in Redis (`GEOADD`/`GEOSEARCH`) with MongoDB `2dsphere` as the durable fallback store.
- **Exactly-one driver assignment** enforced at two layers: a Redis `SET NX` distributed lock (fast path) and a **PostgreSQL transaction against partial unique indexes** (durable guarantee).
- **A strict ride-lifecycle state machine** (`REQUESTED → MATCHED → ACCEPTED → DRIVER_ARRIVED → IN_PROGRESS → COMPLETED`, with `CANCELLED` reachable from every non-terminal state) enforced in the Mongoose model itself.
- **Real-time tracking** over Socket.io rooms, **dynamic surge pricing** recomputed every 10 s per zone, **wallet payments with a double-entry-style ledger** processed asynchronously through Bull queues, and **ride/payment event streaming through Kafka** with idempotent consumers, bounded retries and dead-letter topics.
- **55 automated tests** (Jest + Supertest integration tests against real Mongo/Redis, plus unit tests with faked pg/Kafka clients; 48/55 pass standalone — the 7 wallet tests additionally need a running worker process, see Appendix A.3), k6 load-test scripts, a Docker Compose stack (Mongo, Redis, PostgreSQL 16, Kafka 3.9 KRaft), and measured benchmarks (Kafka: 3,201 events/sec end-to-end locally; Postgres: 100-way concurrent assignment race yields exactly 1 winner).

**Architecture in one line:** a layered Express monolith (`routes → controllers → services → models`) backed by four data systems, each chosen for one job — MongoDB (system of record), Redis (hot geospatial/lock/session state), PostgreSQL (one cross-document invariant + event idempotency), Kafka (event streaming) — plus Bull (Redis-backed job queues) and Socket.io (push).

**Honest limitations (know these cold):** single-instance Socket.io (the Redis adapter is in `package.json` but never imported), payment processing is not idempotent and not transactional, fare distance is never actually computed (`distanceKm` stays 0), no CI pipeline, no metrics/tracing, and the "2,830 req/s" geospatial figure comes from an earlier k6 run, not a CI-reproducible benchmark. Section 18 details every gap with the production-grade fix.

---

## 2. Problem Statement and Requirements

### 2.1 Problem statement

Build the server-side brain of a ride-sharing platform that can answer, correctly and fast, under concurrency:

1. *Which available driver is nearest to this rider?* (out of potentially tens of thousands, in milliseconds)
2. *How do we guarantee that driver is offered to exactly one rider?* (two riders must never book the same driver)
3. *How does the rider watch the driver move without polling?*
4. *How should price react to live supply/demand imbalance?*
5. *How is money moved rider → driver/platform so every rupee is traceable and a crash mid-payment doesn't lose or duplicate it?* (partially solved — see §12)

### 2.2 Why this project was built

As a portfolio/learning system to demonstrate production backend patterns — geospatial indexing, distributed locks, durable uniqueness constraints, state machines, queues, event streaming, idempotency — in one coherent domain where each pattern solves a visible business problem. It is deliberately backend-only: clients are Postman/Swagger/k6, so all complexity budget went into the server.

### 2.3 Real-world use case & target users

| Actor | Implemented capabilities (verified) |
|---|---|
| **Rider** | Register/login, request ride, view ride, cancel ride, wallet balance, ledger history, notifications |
| **Driver** | Register/login, go online/offline, stream location, respond to match, advance ride status, wallet/ledger, notifications |
| **Admin** | Role exists and gates `GET /surge/all` and `GET /driver/nearby`, `GET /rides/:id` — **[GAP]** no user-management/analytics/dispute endpoints despite the README describing an admin actor |

### 2.4 Functional requirements (as implemented)

- FR1 Auth with three roles, JWT access (15 min) + refresh (7 d) tokens, rotation, revocation. (`src/services/authService.js`)
- FR2 Driver presence + live location in Redis geo set; periodic persistence to Mongo. (`src/services/driverService.js`)
- FR3 Ride request → nearest-5 match within 5 km → sequential driver offer with reject-and-try-next. (`src/services/rideService.js`)
- FR4 Lifecycle transitions validated by a state machine on the model. (`src/models/Ride.js`)
- FR5 Surge multiplier per zone from demand/supply, applied at ride creation. (`src/services/surgeService.js`)
- FR6 Fare = `(base + perKm·distance + perMin·duration) × surge`, integer paise. (`src/services/fareService.js`) — **[GAP]** distance term is always 0 (Flow D, §6)
- FR7 On completion: async payment (rider debited, driver 80%, platform 20%) with 3 ledger rows, plus notifications. (`src/jobs/paymentWorker.js`)
- FR8 Ride lifecycle events published to Kafka; consumers update stats exactly-once. (`src/events/`)
- FR9 Durable one-active-assignment invariant in PostgreSQL. (`src/services/assignmentService.js`)

### 2.5 Non-functional requirements

| NFR | How addressed | Honest status |
|---|---|---|
| Latency (driver search) | Redis GEOSEARCH sorted set, `COUNT` cap, precomputed surge (one `GET`) | Implemented; 2,830 rps claim is from an earlier manual k6 run |
| Correctness under concurrency | Redis lock + Postgres partial unique indexes + state machine | Implemented & race-tested at pg layer (100-way) |
| Throughput (events) | Kafka partitions + consumer group, batched benchmark producer | 3,201 ev/s measured locally (single broker) |
| Reliability | Bull retries (3, exp. backoff) for payments; Kafka bounded retries → DLQ; supervised consumer restart | Partial — payments lack idempotency (§12) |
| Security | bcrypt(12), JWT + Redis blacklist, RBAC, helmet, rate limits, input checks at controllers | Implemented; some hardening gaps (§13) |
| Observability | Winston structured logs (partially `logName=`-style in new code) | **[GAP]** no metrics, tracing, health-with-deps, or alerting |
| Scalability | Stateless Express, Redis/Kafka externalised | **[GAP]** Socket.io is single-instance (no adapter) |

### 2.6 Key engineering challenges

1. Double-booking race (two riders → same driver) across process boundaries.
2. Sub-10 ms nearest-driver lookup over a moving set.
3. Push-based location fan-out scoped to one ride's participants.
4. Money movement that survives worker crashes (goal; partially met).
5. At-least-once event delivery without duplicate side effects.

---

## 3. Technology Stack

| Technology | Where Used | Why Chosen | Alternatives | Trade-offs |
|---|---|---|---|---|
| Node.js 22 + Express 5 | HTTP API (`src/app.js`, `server.js`) | Non-blocking I/O suits many concurrent sockets/short requests; huge ecosystem | NestJS, Fastify, Spring Boot, Go | Express is minimal (batteries not included); single-threaded CPU work (bcrypt) blocks the loop |
| MongoDB + Mongoose 9 | Users, rides, wallets, ledger, notifications (`src/models/`) | Flexible documents for ride aggregate; native GeoJSON + `2dsphere`; fast iteration | PostgreSQL for everything, DynamoDB | No cross-document uniqueness; multi-doc transactions exist but unused here |
| Redis 7 (ioredis) | Geo set `active_drivers`, locks, refresh/blacklist, surge counters (`src/config/database.js`) | Sub-ms geo + atomic `SET NX EX` in one system already needed for sessions/queues | PostGIS, Mongo geo queries, Hazelcast | Volatile unless persisted; single point for several hot paths |
| PostgreSQL 16 (pg) | `driver_assignments`, `processed_events` (`src/db/postgres/schema.js`) | Partial unique indexes express "one active X per Y" exactly; transactions | Mongo unique index on a separate collection, Redis-only | Extra system to operate; only worth it for the invariant |
| Kafka 3.9 (kafkajs) | Ride/driver/payment event topics (`src/events/`) | Durable log, consumer groups, replay, partition scale-out | RabbitMQ, Redis Streams, Bull-only | Operational weight; exactly-once is DIY (idempotency store) |
| Bull 4 (Redis) | Payment + notification queues (`src/jobs/queues.js`) | Already on Redis; retries/backoff; simple | Kafka-only, SQS, RabbitMQ | Redis durability < Kafka; two async systems to reason about |
| Socket.io 4 | Ride rooms, location push (`src/sockets/socketHandler.js`) | Rooms map 1:1 to rides; fallback transports; JWT handshake auth | Raw `ws`, SSE, polling | Needs Redis adapter to scale (not wired — **[GAP]**) |
| JWT (jsonwebtoken) + bcryptjs | Auth (`src/services/authService.js`) | Stateless access tokens; Redis only for refresh/blacklist | Sessions, opaque tokens, OAuth server | Revocation needs the blacklist lookup per request |
| Joi | Env validation (`src/config/env.js`) | Fail-fast startup config | zod, envalid | Only env is validated; request bodies use manual checks (no Joi schemas on routes) |
| Winston | Logging (`src/utils/logger.js`) | Structured, leveled console logs | pino | No shipping/aggregation configured |
| Swagger (swagger-jsdoc/ui) | `/api-docs` from route JSDoc (`src/config/swagger.js`) | Docs next to routes | Hand-written OpenAPI | JSDoc drift risk |
| Jest 30 + Supertest | 55 tests (`tests/`) | Integration tests hit real Mongo/Redis via HTTP | Vitest, Mocha | Integration suite needs live infra; no coverage gate |
| k6 | `load-tests/` (geosearch, auth, mixed, lifecycle, concurrent-booking) | Scriptable load + thresholds | JMeter, Locust, artillery | Needs seeded tokens; results not in CI |
| Docker Compose | `docker-compose.yml`, `Dockerfile` | One-command infra (mongo/redis/pg/kafka) | Local installs, k8s | Single-host only; app profile exists but deployment is manual (Render per README) |

**Verification note:** `@socket.io/redis-adapter` appears in `package.json` but is **never imported** — multi-instance socket fan-out claimed in the README is not implemented. Everything else in `dependencies` is actually required somewhere in `src/` (checked by grep).

---

## 4. High-Level Architecture

```mermaid
flowchart TB
    Rider([Rider client]) -->|HTTPS REST| API
    Driver([Driver client]) -->|HTTPS REST + WSS| API
    Driver -->|WSS location:update| SOCK
    API[Express API<br/>routes → controllers → services]
    SOCK[Socket.io<br/>ride rooms]
    API --> SVC[Service layer<br/>rideService · driverService · surgeService<br/>authService · fareService · assignmentService]
    SVC --> MONGO[(MongoDB<br/>users · rides · wallets<br/>ledger · notifications)]
    SVC --> REDIS[(Redis<br/>GEO active_drivers · locks<br/>refresh/blacklist · surge)]
    SVC --> PG[(PostgreSQL<br/>driver_assignments<br/>processed_events)]
    SVC -->|publish ride events| KAFKA[(Kafka<br/>ride/driver/payment topics + DLT)]
    KAFKA --> CONS[Kafka consumer group<br/>idempotent handlers]
    CONS --> REDIS
    CONS --> PG
    SVC -->|payment / notification jobs| BULL[Bull queues on Redis]
    BULL --> PW[paymentWorker]
    BULL --> NW[notificationWorker]
    PW --> MONGO
    NW --> MONGO
    SVC -.->|io.to ride room| SOCK
    SOCK -->|location:updated| Rider
```

**Component responsibilities (inputs → outputs):**

| Component | Responsibility | Input | Output | Key files |
|---|---|---|---|---|
| Express app | HTTP pipeline: helmet → JSON (10 kb) → global rate limit (100/15 min/IP) → routes → 404 → error handler | HTTP requests | `{success, data\|message}` JSON | `src/app.js` |
| Auth middleware | Verify Bearer JWT, check Redis blacklist, load user | `Authorization` header | `req.user` or 401 | `src/middlewares/auth.js` |
| RBAC middleware | Role gate factory `authorize(...roles)` | `req.user.role` | next() or 403 | `src/middlewares/rbac.js` |
| Controllers | Validate presence of fields, call one service, shape response | `req` | HTTP status + JSON | `src/controllers/*.js` |
| Services | All business logic and cross-store orchestration | DTOs/ids | Domain objects / thrown `statusCode` errors | `src/services/*.js` |
| Models | Schema, indexes, invariants (`transitionTo`), hooks (bcrypt) | Documents | Persisted docs | `src/models/*.js` |
| Jobs/workers | Async payment + notification side effects with Bull retries | `{rideId}` / `{userId,type,message}` | Wallet/ledger/notification writes | `src/jobs/*.js` |
| Kafka events | Publish lifecycle events; consume exactly-once into Redis stats | Event envelopes | Counters, DLQ on poison | `src/events/*.js`, `src/config/kafka.js` |
| Postgres assignment | Durable one-active-assignment guarantee | rideId+driverId | `{assigned, reason}` | `src/services/assignmentService.js` |
| Socket handler | JWT-authed rooms; driver location → room broadcast + Redis geo update | socket events | room emits | `src/sockets/socketHandler.js` |
| Background intervals | Location persistence (30 s), surge recompute (10 s) | timers | Mongo bulkWrite, Redis multipliers | `server.js` |

### Deployment architecture (as-is)

```mermaid
flowchart LR
    subgraph Dev[Local / Docker Compose]
        APP[node:22-alpine app] --> M[(mongo:7.0.14)]
        APP --> R[(redis:7.4.1)]
        APP --> P[(postgres:16.4)]
        APP --> K[(apache/kafka:3.9.0 KRaft)]
    end
    subgraph Prod[README-described]
        RENDER[Render web service] --> ATLAS[(MongoDB Atlas? via MONGODB_URI)]
        RENDER --> UPSTASH[(Upstash Redis TLS)]
    end
```

There is **no CI/CD** (no `.github/workflows`), no migration tool (Postgres schema is `CREATE TABLE IF NOT EXISTS` at boot), and no reverse proxy/TLS termination in-repo. Production wiring is env-driven (`POSTGRES_URL`, Upstash-aware Redis TLS in `src/config/database.js` and `src/jobs/queues.js`).

---

## 5. Low-Level Architecture

### 5.1 Request lifecycle (every REST call)

```mermaid
sequenceDiagram
    participant C as Client
    participant A as src/app.js (helmet, json 10kb, rate-limit 100/15m)
    participant Auth as middlewares/auth.js
    participant RBAC as middlewares/rbac.js
    participant CTL as controllers/*
    participant SVC as services/*
    participant DB as Mongo / Redis / PG / Kafka / Bull
    C->>A: HTTP request
    A->>Auth: Bearer token?
    Auth->>DB: GET blacklist:<token> (Redis)
    Auth->>DB: User.findById(decoded.id)
    Auth->>RBAC: req.user set
    RBAC->>CTL: role allowed?
    CTL->>SVC: validated fields
    SVC->>DB: business operations
    SVC-->>CTL: domain object / thrown error(statusCode)
    CTL-->>C: 2xx {success:true,data} or error {success:false,message}
```

Errors are thrown as `Error` with a `statusCode` property in services and rendered by the inline error handler in `src/app.js` (note: `src/middlewares/errorHandler.js` exists but is **dead code** — never mounted — and the mounted handler echoes `err.message` even for 500s, unlike the dead one which masks them).

## 6. Complete End-to-End Flows

### Flow A — Register / login / refresh / logout (`authService.js`)

- **Register** `POST /api/v1/auth/register` (rate-limited 20/15 min): `User.findOne({email})` → 409 if present → `User.create` (pre-save hook bcrypt-hashes, 12 rounds) → sign access (15 m, `JWT_SECRET`) + refresh (7 d, `JWT_REFRESH_SECRET`) → `SET refresh:<userId> <token> EX 604800` in Redis.
- **Login**: `findOne({email}).select('+password')` (password is `select:false` in schema) → `bcrypt.compare` → same token pair + Redis store. Unknown email and bad password return the *same* 401 message (no user enumeration).
- **Refresh**: verify refresh JWT → compare **exactly** against Redis-stored token (revocation/rotation check) → issue new pair, overwrite stored token (rotation: old refresh dies immediately).
- **Logout**: decode access token, blacklist it in Redis for its *remaining* TTL (`blacklist:<token>`), delete `refresh:<userId>`. Every later request/socket handshake checks the blacklist.
- **Edge cases:** single active refresh token per user (second login invalidates the first device's refresh — a deliberate-or-accidental single-session policy); access tokens remain valid until expiry unless logged out (blacklist is per-token, populated only at logout).

### 5.3 Flow B — Driver online & location (`driverService.js`, `socketHandler.js`)

`POST /driver/online` (driver role) → `User.findById` role check → `GEOADD active_drivers lng lat driverId` + Mongo `isOnline=true, currentLocation=Point`. Location updates come via REST `PATCH /driver/location` or, during a ride, Socket.io `location:update` which does the same `GEOADD` and broadcasts to the ride room. Every 30 s `persistLocationsToMongo()` `ZRANGE`s all drivers, `GEOPOS` batch-fetches positions, and `User.bulkWrite`s them to Mongo (the durable copy behind the `2dsphere` index). `POST /driver/offline` → `ZREM` + `isOnline=false`.

### 5.4 Flow C — Ride request & matching (`rideService.requestRide → tryMatchDriver`) — the core flow

```mermaid
sequenceDiagram
    participant R as Rider
    participant API as POST /rides/request
    participant RS as rideService
    participant DS as driverService (Redis GEOSEARCH)
    participant SG as surgeService
    participant PG as assignmentService (Postgres)
    participant K as Kafka producer
    R->>API: {pickupCoords, destinationCoords, addresses}
    API->>RS: requestRide(riderId, ...)
    RS->>RS: Ride.findOne(active statuses for rider)? → 400 if exists
    RS->>DS: GEOSEARCH active_drivers FROMLONLAT BYRADIUS 5km COUNT 5 ASC
    DS-->>RS: nearest ≤5 drivers (404 if none)
    RS->>SG: GET surge multiplier (precomputed) + INCR zone demand
    RS->>RS: Ride.create(status=REQUESTED, matchedDrivers=[...], fare skeleton)
    RS->>K: publish RIDE_REQUESTED
    loop tryMatchDriver over candidates
        RS->>RS: SET lock:driver:<id> rideId EX 30 NX
        alt lock not acquired
            RS->>RS: try next driver
        else lock acquired
            RS->>PG: BEGIN; INSERT driver_assignments (unique partial indexes); COMMIT
            alt unique violation (DRIVER_BUSY / RIDE_ALREADY_ASSIGNED)
                RS->>RS: DEL lock, try next driver
            else assigned
                RS->>RS: ride.driver=id; transitionTo(MATCHED); save
                RS->>K: publish RIDE_MATCHED; emit socket ride:status_changed
            end
        end
    end
    RS-->>R: 201 ride (MATCHED) or 404 if no driver accepted/matched
```

Then `POST /rides/:id/respond` (driver): on **accept** → `transitionTo(ACCEPTED)`, Postgres assignment `MATCHED→ACCEPTED`, `RIDE_ACCEPTED` event, Bull notification *"Your driver is on the way!"*, release Redis lock (assignment now carried by Postgres + ride doc). On **reject** → release lock, Postgres assignment → `RELEASED`, `currentDriverIndex++`, status back to `REQUESTED`, recursively `tryMatchDriver`; exhaustion cancels the ride.

**Edge cases & traps to know:** the Redis lock is released with an unconditional `DEL` (no owner-token compare-and-delete Lua script) — if the 30 s TTL expired and another ride re-acquired the lock, a stale `DEL` can delete *that* ride's lock. The Postgres unique index still prevents a wrong *assignment* in that scenario, which is exactly why the second layer exists. `respondToRide` also trusts `ride.driver` equality only, not lock ownership.

### 5.5 Flow D — Ride progression, fare, payment (`updateRideStatus`, `fareService`, `paymentWorker`)

`PATCH /rides/:id/status` drives `ACCEPTED → DRIVER_ARRIVED → IN_PROGRESS → COMPLETED` (sets `startedAt`/`completedAt`). On `COMPLETED` (all fire-and-continue in sequence): Postgres assignment → `COMPLETED`; `RIDE_COMPLETED` event; `calculateFare(rideId)`; enqueue Bull payment job `{attempts:3, backoff: exponential 5 s}`; enqueue rider + driver notifications; socket emit; decrement surge demand.

**Fare (verified):** `totalFare = round((5000 + 1200·distanceKm + 200·durationMin) × surge)`. **[GAP]** Nothing ever sets `ride.fare.distanceKm` (no haversine anywhere in the repo), so the distance component is always ₹0 and fares are effectively base + time only. Duration *is* real (`completedAt − startedAt`, ceil minutes). All money is integer **paise**.

**Payment worker** (`paymentQueue.process`): loads ride, requires `COMPLETED` and `totalFare>0`, computes `platformFee = round(20%)`, `driverPayout = total − fee`, gets-or-creates both wallets, debits rider, credits driver, inserts 3 ledger rows (`RIDE_PAYMENT`, `DRIVER_PAYOUT`, `PLATFORM_FEE`). **[GAPS]** (1) Not idempotent — a Bull retry after a mid-job crash (wallet saved, job not acked) double-debits; no unique index on `(ride,type)` in Ledger. (2) Not transactional — wallet saves and ledger inserts are separate Mongo writes without a session. (3) Rider balance can go negative (no balance check, no `min` validator). (4) Ledger calls itself double-entry but rows don't balance as debit/credit pairs with signed amounts — it's an audit trail, not true double-entry bookkeeping. Notifications worker simply persists a `Notification` doc (no push/email provider — "delivery" = DB row + `isRead` flag).

### 5.6 Flow E — Surge pricing (`surgeService.js`, `zones.js`)

Six hardcoded zones (names like `koramangala` but coordinates are actually Hyderabad — a naming/coordinate mismatch worth knowing). Every 10 s: for each zone, demand = Redis counter `surge:zone:<z>:requests` (INCR on ride request with 30 s sliding expiry, DECR on completion/cancel), supply = `GEOSEARCH` count in zone radius, multiplier = lookup table on demand/supply ratio (1.0 → 3.0 cap, supply=0 ⇒ 3.0, demand=0 ⇒ 1.0), stored with `EX 30` (self-healing if the loop dies). Ride creation does a single `GET` — zero added latency on the hot path. Zone lookup is a linear scan with Euclidean distance over degrees (fine for 6 zones, wrong metric — degrees aren't km — but only used to pick the *nearest centre*).

### 5.7 Flow F — Real-time tracking (`socketHandler.js`)

Handshake: `io.use` verifies `socket.handshake.auth.token` (JWT + Redis blacklist). `ride:join` loads the ride and only admits its rider/driver, joining room `ride:<id>`. Driver `location:update` → `GEOADD` Redis (keeps search index fresh) → `io.to(room).emit('location:updated')`. Ride services also emit `ride:status_changed` into the room via `app.get('io')`. **[GAP]** No Redis adapter, so rooms are per-process memory: with 2+ API instances, rider and driver on different instances never see each other. `ride:status_update` from any room member is rebroadcast without verifying membership/state (minor trust issue).

### 5.8 Flow G — Kafka event pipeline (`src/events/`)

`rideService` calls `publishEventSafely(type, {key: rideId, payload})` after each lifecycle commit (requested/matched/accepted/completed/cancelled). Producer wraps payloads in `{eventId: uuid, type, occurredAt, version:1}` envelopes to `rydesync.ride.events` (driver/payment topics exist; payment events are defined but **no payment code publishes yet** — only ride events flow today). At boot, `initKafka` creates topics + `.DLT` topics (3 partitions), connects a DLQ producer, and starts a **supervised** consumer group (`rydesync-ride-events`): each message → `handlers.handle` → idempotency `claim(eventId)` in Postgres `processed_events` (or in-memory Map without Postgres) → effect (Redis `HINCRBY rydesync:event_stats`). Handler errors get bounded retries (default 3, `200ms·2^attempt` backoff) then the raw message goes to `<topic>.DLT` and the offset commits; if the DLQ publish itself fails, the error rethrows so Kafka redelivers. Consumer crashes restart with backoff up to 5 times (`superviseConsumer`). Delivery semantics: **at-least-once transport + exactly-once effects** (when Postgres backs the store; in-memory store loses dedupe on restart — documented in code).

## 7. API Design (complete, verified from `src/routes/`)

| Method & path | Role | Handler → Service |
|---|---|---|
| POST `/api/v1/auth/register` · `/login` (20/15 min) · `/refresh` · `/logout` · GET `/profile` | public/auth | `authController` → `authService` |
| POST `/api/v1/driver/online` · PATCH `/location` · POST `/offline` | driver | `driverController` → `driverService` |
| GET `/api/v1/driver/nearby` | rider, admin | `driverService.getNearbyDrivers` |
| POST `/api/v1/rides/request` | rider | `rideController` → `rideService.requestRide` |
| POST `/api/v1/rides/:id/respond` | driver | `respondToRide` |
| PATCH `/api/v1/rides/:id/status` | driver | `updateRideStatus` |
| POST `/api/v1/rides/:id/cancel` | rider, driver | `cancelRide` |
| GET `/api/v1/rides/:id` | rider, driver, admin | `getRide` |
| GET `/api/v1/surge/check` · `/all` | any auth · admin | `surgeService` |
| GET `/api/v1/wallet/balance` · `/ledger` (last 50) · `/notifications` (last 50) · PATCH `/notifications/:id/read` | any auth | `walletController` (direct model access) |

Responses are uniformly `{success:true, data}` / `{success:false, message}`; Swagger UI at `/api-docs`. **[GAPS]** No request-body schema validation (controllers only check field presence — e.g. coordinates are never range/type-checked before hitting services), no pagination on ledger/notifications (hard `limit(50)`), no versioning strategy beyond the `/v1` prefix, global 100 req/15 min/IP limiter is low enough to throttle NATed load tests.

---

## 8. Database Design

### 6.1 Why four data systems?

One database *could* store everything, but each access pattern wants a different engine: document aggregates + geo fallback (Mongo), sub-ms geo/locks/counters/TTL keys (Redis), a cross-document uniqueness invariant + dedupe keys (Postgres), and a replayable event log (Kafka). This is **polyglot persistence by access pattern**, and the honest cost is operational complexity and no cross-store transactions — the system compensates with ordering (commit Mongo first, then publish/queue) and idempotency where it matters most.

### 6.2 MongoDB (system of record) — `src/models/`

```mermaid
erDiagram
    User ||--o{ Ride : "rider / driver"
    User ||--|| Wallet : owns
    User ||--o{ Ledger : "fromUser / toUser"
    User ||--o{ Notification : receives
    Ride ||--o{ Ledger : "has entries"
    Ride ||--o{ Notification : "triggers"
```

| Collection | Key fields | Indexes (verified) | Notes |
|---|---|---|---|
| `users` | name, email, phone, password (`select:false`), role, isOnline, `currentLocation` GeoJSON, vehicleDetails | unique email, unique phone, `currentLocation: 2dsphere` | bcrypt pre-save hook (12 rounds); email lowercased |
| `rides` | rider, driver, pickup/destination GeoJSON + address, status enum, fare subdoc (paise ints), `matchedDrivers[]`, `currentDriverIndex`, startedAt/completedAt | `pickup: 2dsphere`, `destination: 2dsphere`, `(rider,status)`, `(driver,status)` | `transitionTo()` enforces `VALID_TRANSITIONS`; terminal states immutable |
| `wallets` | user, balance (paise, may go negative) | unique user **plus** a duplicate `schema.index({user:1})` causing a Mongoose warning | one wallet per user, lazy-created |
| `ledger` | ride, fromUser, toUser, type enum, amount, description | `(ride)`, `(fromUser)`, `(toUser)` | audit trail; **no unique `(ride,type)`** → duplicate payments undetectable at DB level |
| `notifications` | user, ride, type enum, message, isRead | `(user,isRead)` | last-50 reads only |

Query patterns: `Ride.findOne({rider, status:{$in:[active]}})` duplicate-ride guard (indexed), `findById().populate(rider/driver)`, wallet `findOne({user})`, ledger `$or` on from/to sorted desc. No aggregations, no read replicas config, default Mongoose pool. **[GAP]** The duplicate-active-ride check and ride creation are not atomic (two simultaneous requests from one rider can both pass) — fix: partial unique index `{rider:1} where status in active` or a Redis lock per rider.

### 6.3 Redis (hot state) — keyspace map

| Key / structure | Type | Written by | Read by | TTL |
|---|---|---|---|---|
| `active_drivers` | geo sorted set | goOnline, location updates (REST+socket) | `GEOSEARCH` matching, surge supply, nearby API | membership until offline |
| `lock:driver:<id>` | string = rideId | `acquireLock` (`SET EX 30 NX`) | matching loop | 30 s |
| `refresh:<userId>` | string = token | register/login/refresh | refresh, logout | 7 d |
| `blacklist:<token>` | string | logout | auth middleware, socket handshake | remaining token life |
| `surge:zone:<z>:requests` | counter | ride request (`INCR`) | surge loop (10 s) | 30 s sliding |
| `surge:zone:<z>:multiplier` | string float | surge loop | ride creation | 30 s |
| `rydesync:event_stats` | hash counters | Kafka handlers | benchmarks/verification | none |
| Bull queues `payment`, `notification` | Bull lists/zsets | rideService | workers | job retention per queue config |

Redis is **not** used as a general response cache — it's operational state. Failure semantics per key are in §12. Connection: single ioredis client (`maxRetriesPerRequest:null` for Bull compatibility), Upstash TLS when `REDIS_URL` contains "upstash".

### 6.4 PostgreSQL (invariants + dedupe) — `src/db/postgres/schema.js`

```sql
driver_assignments(id BIGSERIAL PK, ride_id TEXT, driver_id TEXT, rider_id TEXT,
  status CHECK IN (MATCHED,ACCEPTED,RELEASED,COMPLETED,CANCELLED),
  idempotency_key TEXT UNIQUE, created_at, updated_at)
UNIQUE INDEX uq_driver_active_assignment ON (driver_id) WHERE status IN ('MATCHED','ACCEPTED')
UNIQUE INDEX uq_ride_active_assignment  ON (ride_id)   WHERE status IN ('MATCHED','ACCEPTED')
processed_events(event_id TEXT PK, topic, event_type, outcome, processed_at)
```

Assignment flow is `BEGIN → SELECT by idempotency_key → INSERT → COMMIT`, with `ROLLBACK` translating SQLSTATE `23505` by constraint name into `DRIVER_BUSY` / `RIDE_ALREADY_ASSIGNED`. Optional-at-boot (`POSTGRES_ENABLED`), pool `max=10` default, schema auto-created. When disabled, the service returns `{assigned:true, durable:false}` and correctness rests on Redis alone — a deliberate degradation, and the return value makes the weaker mode *visible* rather than silent. **Scaling:** partial indexes keep the hot index tiny (only active rows); the table is append-mostly and partitionable by month if it ever grows.

### 6.5 Kafka topics

`rydesync.ride.events`, `rydesync.driver.events`, `rydesync.payment.events` (+ `.DLT` each), 3 partitions at creation, keyed by rideId (ordering per ride preserved per partition). Consumer group `rydesync-ride-events`, `sessionTimeout 30s`, heartbeat 3 s. **[GAP]** Only ride events are produced today; driver-location and payment event types exist in `EVENT_TYPES` with handlers, but no producer call-sites — location stays on sockets, payments on Bull.

### 6.6 Bull queues

`payment` and `notification` on the same Redis. Payment jobs enqueued with `{attempts:3, backoff:{type:'exponential', delay:5000}}`; notification jobs with queue defaults. Workers are registered by side-effect imports in `server.js` (`require('./src/jobs/paymentWorker')`), processed in-process (concurrency 1 per queue by default) — **[GAP]** workers share the API process, so a CPU-heavy or crashing worker affects request handling; no separate worker deployment, no job-level idempotency, no dead-letter visibility beyond Bull's failed set.

---

## 9. Technology Deep Dives

### 7.1 Redis GEOSEARCH + distributed lock

- **Where:** `src/services/driverService.js#getNearbyDrivers`, `src/services/rideService.js#acquireLock/releaseLock`.
- **Mechanism:** `GEOADD` stores drivers as geohash-scored members of a sorted set. `GEOSEARCH ... FROMLONLAT lng lat BYRADIUS 5 km ASC COUNT 5 WITHCOORD WITHDIST` binary-searches the geohash range — effectively O(log N + M) for M results. The lock is Redis's canonical `SET key val EX 30 NX`: atomic, auto-expiring (a crashed matcher can't wedge a driver forever).
- **Failure modes:** Redis down ⇒ matching, auth (blacklist/refresh), queues and surge all fail together (single client, several jobs). Lock TTL (30 s) shorter than a slow `tryMatchDriver` + save risks the stale-`DEL` bug (Flow D, §6). No Redlock (correctly — single instance), no fencing token.
- **Remove it:** matching becomes Mongo `2dsphere` queries (works, ~10–50× slower, still indexed — this is the honest fallback story); locks/sessions/queues all need new homes.
- **10×/100×:** geo set shards by city (`active_drivers:<city>`), read replicas for GEOSEARCH, lock remains per-driver key (naturally distributed). At 100× the surge `GEOSEARCH`-per-zone-per-10s is still trivial; the bottleneck moves to Mongo writes and socket fan-out.

### 7.2 PostgreSQL transactional assignment

- **Where:** `src/config/postgres.js`, `src/services/assignmentService.js`, schema above.
- **Mechanism:** The invariant is *declarative* (partial unique index), not procedural — so it holds no matter which code path or instance inserts. `assignDriver` first checks the idempotency key inside the transaction (safe retry), then inserts; losers get `23505`. This is the pessimistic, correctness-first layer behind Redis's optimistic fast path — combined, they mimic "try fast, prove durable".
- **Failure modes:** Postgres down with `POSTGRES_ENABLED=true` ⇒ `connectPostgres` fails fast at boot (when enabled, startup aborts — deliberate). Runtime pool exhaustion (`max:10`) would surface as assignment errors thrown (not swallowed) → 500 on ride request; acceptable vs. silently double-assigning.
- **Remove it:** system still works (Redis-only mode exists) but the guarantee drops from "impossible" to "very unlikely" — exactly the interview answer for why it's there.
- **10×/100×:** assignments are tiny writes; a single primary handles orders of magnitude more. Partition/archive terminal rows; the partial index only ever covers active rows.

### 7.3 Kafka (producer, consumer group, DLQ)

- **Where:** `src/config/kafka.js`, `src/events/{producer,consumer,handlers,idempotencyStore,retry,topics,index}.js`.
- **Mechanism:** Producer sends keyed envelopes (key=rideId → per-ride ordering within a partition). Consumer group members split partitions; offsets commit after `eachMessage` resolves. Exactly-once *effect* = at-least-once delivery + `processed_events` claim-before-effect. Poison messages: bounded local retries (3, exp. backoff) → publish raw payload to `<topic>.DLT` → commit. If DLQ publish fails, rethrow → redelivery (never lose silently). `superviseConsumer` restarts crashed consumers (max 5, backoff) — combined with committed offsets, a killed worker resumes and dedupe absorbs redeliveries.
- **Config:** brokers/client/group/retries all from central `src/config/env.js`; topics auto-created at boot (without this, subscribing on a fresh KRaft broker crashed the group — found and fixed in practice).
- **Failure modes:** broker down ⇒ `publishEventSafely` logs `logName=kafkaPublishFailed` and the ride still succeeds (events are derived, Mongo is truth — a calculated availability choice; the strict alternative is the transactional outbox, §18). Consumer down ⇒ lag grows, no user impact; stats stale.
- **Remove it:** delete `src/events`, rides/payments unaffected functionally; you lose replay, downstream decoupling and the audit stream.
- **10×/100×:** add partitions + consumers (group rebalances), key by ride keeps ordering; benchmark shows a single local node already sustains 3.2k ev/s end-to-end with the sample handler — real handlers (DB writes) lower that, so partition count must scale with handler cost.

### 7.4 Bull queues vs Kafka — why both?

Bull handles **commands** ("pay for ride X", directed, retried, result-tracked, in-process workers) while Kafka handles **events** ("ride X completed", broadcast, replayable, many future consumers). That command/event split is the defensible interview answer. The costs: two systems, and payments (arguably also an event for analytics) currently only exist as Bull jobs. A simpler alternative — Kafka-only with consumer-side retries — loses Bull's per-job visibility; RabbitMQ could replace both but adds a broker and loses the durable log/replay.

### 7.5 Socket.io real-time layer

Rooms give O(1) fan-out to the 2 interested parties instead of broadcasting all locations to all clients (the polling/broadcast anti-patterns). JWT auth happens once at handshake; membership is checked against the Ride doc on join. Location writes double as Redis geo updates, keeping search consistent with what the rider sees. Weaknesses: in-memory rooms (no adapter), no location throttling (driver could emit 100 msg/s), no reconnection state resync (client must refetch the ride over REST after reconnect), `location:update` doesn't verify the socket actually joined that ride room before broadcasting to it.

### 7.6 AuthN/AuthZ

Stateless JWT access + server-side refresh/blacklist is the standard "revocable JWT" compromise: access tokens are cheap to verify but need one Redis `GET` per request here anyway (blacklist), which slightly erodes the stateless benefit — an interviewer may push on this; the honest answer is that per-request Redis is already on the path (same client serves everything) and true statelessness would mean accepting 15-min revocation lag. RBAC is a tiny factory middleware — roles are coarse (rider/driver/admin) with ownership checks inside services (`ride.driver.toString() !== driverId` → 403). Password storage: bcrypt cost 12, `select:false`, uniform login errors. **[GAPS]** No Joi validation on bodies (negative/array coordinates reach services), tokens in `Authorization` header only (fine), no MFA/verification flows, phone regex is India-specific by design.

### 7.7 MongoDB + state machine

Putting `VALID_TRANSITIONS` and `transitionTo()` on the model means *no* code path can invent an illegal transition (workers, future admin tools included) — the invariant lives with the data. Costs: transitions throw generic `Error` with `statusCode`, and multi-entity consistency (ride + wallets + ledger) is choreography, not transactions. Mongo multi-document transactions + sessions would be the production upgrade for payment (§18).

### 7.8 Surge engine

Demand via expiring counters, supply via live geo count, multiplier via stepwise table capped [1,3], recomputed off-path every 10 s and read as one `GET` on-path — a classic precompute/materialised-view pattern. Weaknesses: zone assignment by nearest centre in degree space, 30 s counter expiry makes "demand" a rough pulse rather than a true open-request count, and `decrementDemand` on complete/cancel can drift from actual open rides (no reconciliation job). At 10×, zones become a geohash grid computed from real open-ride counts in Mongo/Redis sets.

---

## 10. System Design Decisions and Trade-offs

| Decision | Current implementation | Alternative | Why current | Trade-off / cost |
|---|---|---|---|---|
| Data stores | Mongo + Redis + Postgres + Kafka (polyglot) | Postgres-only (PostGIS+tables) | Each store matches one access pattern; demo of right-tool-per-job | 4 systems to run; no cross-store txns |
| Assignment safety | Redis lock **and** PG unique index | Either alone; Mongo unique index | Fast shed + durable proof; race-tested | Two writes per match; PG optional weakens it |
| Assignment style | Pessimistic (lock-then-assign) | Optimistic (CAS on driver status) | Matches "offer to one driver at a time" UX | Lock TTL tuning; stale-DEL bug without token check |
| Event delivery | At-least-once + idempotent handlers | Exactly-once (Kafka txns/EOS) | Works with any handler; dedupe in PG | Claim table grows; EOS would need Kafka-only effects |
| Async work | Bull (commands) + Kafka (events) | Kafka-only / RabbitMQ-only | Job tracking vs replay/broadcast split | Two async stacks |
| Payments | Async via Bull after completion | Synchronous in PATCH /status | Response stays fast; retryable | Non-idempotent, non-transactional today **[GAP]** |
| Real-time | WebSockets (rooms) | Polling / SSE | Bidirectional, per-ride scoping, no poll load | Stateful connections; needs adapter to scale **[GAP]** |
| Surge | Precomputed every 10 s, read O(1) | Compute per request | Zero latency on booking path | Up to ~10–30 s staleness |
| Architecture | Layered monolith | Microservices (matching/payments separate) | One deploy, shared models, interview-explainable | Workers share API process; scale is whole-app |
| Auth | JWT + Redis blacklist/refresh | Opaque sessions | Revocation + rotation with stateless-ish verify | Redis on every request anyway |
| Ride dedupe for rider | Query-then-create | Partial unique index | Simple; works single-threaded | Race window remains **[GAP]** |
| Pagination | Hard `limit(50)` | Cursor pagination | Simple | No deep history; offset vs cursor is moot at 50 |
| Config | Central Joi env, fail-fast | Scattered `process.env` | One schema, defaults or required | PG password rule makes some local setups fiddly |
| Error handling | Throw `statusCode` errors → inline handler in app.js | Central middleware (`errorHandler.js` exists unused) | Works, uniform JSON | Dead duplicate file; 500 messages leak internals |

**Implemented vs hypothetical:** everything above the line "Current implementation" is in code today. Microservices, PostGIS consolidation, outbox pattern, EOS, sharding, and the Redis socket adapter are *proposals* (§18), not present-tense features — never present them as built.

---

## 11. Performance and Scalability

### 9.1 Complexity of hot operations

| Operation | Mechanism | Complexity | Notes |
|---|---|---|---|
| Nearest drivers | Redis `GEOSEARCH BYRADIUS COUNT 5` | O(log N + 5) | geohash range scan; N = online drivers in the single global set |
| Match attempt | `SET NX EX` + PG insert + Mongo save | O(1) + 2 writes | ≤5 candidates tried sequentially worst-case |
| Surge read | Redis `GET` | O(1) | precomputed; surge write path is 6 zones × GEOSEARCH / 10 s |
| Ride create/status | Mongoose find + save on indexed fields | O(log N) | duplicate-ride guard uses `(rider,status)` index |
| Ledger/notifications read | indexed find, sort, limit 50 | O(50 log N) | no pagination beyond 50 |
| Kafka consume | claim insert (PK) + Redis `HINCRBY` | O(1)/event | handler cost dominates at scale |
| Location persist | ZRANGE all + GEOPOS + bulkWrite / 30 s | O(N drivers) per tick | fine to ~10⁵ drivers; batch/chunk beyond |

### 9.2 Measured numbers (evidence, not aspiration)

| Metric | Value | Source / how to reproduce |
|---|---|---|
| Kafka produce / end-to-end consume | 69,444 ev/s / **3,201 ev/s**, lag 0, 10k events | `npm run bench:kafka` (`scripts/benchmark-kafka.js`), local single-node KRaft, Dec 2026 run recorded in README |
| Postgres assignment race | 100 concurrent → **1 assigned, 99 DRIVER_BUSY** | ad-hoc race script against `assignmentService` + `npm run verify:no-duplicates` (0 duplicates) |
| Full test suite | **48/55 standalone; 55/55 with a worker process running** | `npm test` (needs local Mongo+Redis; wallet suite needs Bull workers from `node server.js` — Appendix A.3) |
| Geosearch throughput | "2,830 req/s, 33 ms median" | **Pre-existing claim** from an earlier manual k6 run (commit `9883749`); script exists (`load-tests/geosearch-stress.js`, 1,000-VU ramp) but was not re-run for this document — treat as unverified until re-measured |
| API latency percentiles | — | **Not measured.** No APM/metrics exist; do not quote any p95/p99 for REST endpoints |

### 9.3 Bottlenecks (reasoned, in order)

1. **Single global Redis** — geo, locks, auth keys, queues, surge on one instance/client: CPU on GEOSEARCH and lock churn is the first wall; also a single point of failure.
2. **Socket fan-out is single-process** — connection count and room memory cap real-time scale before REST does.
3. **In-process Bull workers** — payment throughput shares event-loop with API; bcrypt (cost 12, ~250 ms CPU) during auth bursts blocks the loop for everyone.
4. **Mongo ride writes** — every transition is a document save; fine at city scale, needs sharding by city/geohash and possibly a leaner hot-ride store at national scale.
5. **Kafka handler cost** — today's handler is a Redis increment; adding DB writes per event cuts the 3.2k ev/s proportionally.

### 9.4 Evolution path

| Scale | What breaks first | Change |
|---|---|---|
| 10K users (one city) | Nothing structural | Current stack + managed Redis/Mongo; separate worker process |
| 100K users | Redis CPU, socket instance limit | Redis cluster + geo keys sharded by city; Socket.io Redis adapter (dependency already present); 2–4 API instances behind LB (stateless REST already) |
| 1M users / 10M req-day | Mongo write hotspots, surge global loops, single Kafka topic partitions | City-sharded Mongo, geohash-grid surge from real open-ride sets, more Kafka partitions/consumers, CDN/LB + connection pooling (PgBouncer if PG grows), metrics-driven autoscaling |
| 100× events | Consumer handler throughput | Partition by city, batch handler effects, compacted topics for driver state |

### 9.5 How to benchmark honestly

`npm run infra:up` → run server with `POSTGRES_ENABLED=true KAFKA_ENABLED=true` → `k6 run -e RIDER_TOKEN=... load-tests/geosearch-stress.js` (record p50/p95/p99 + req/s and the hardware) → `load-tests/concurrent-booking.js` (1,000 VUs) + `npm run verify:no-duplicates` → `npm run bench:kafka` (vary `BENCH_EVENTS`). Quote only numbers you produced, with environment notes.

---

## 12. Reliability and Failure Handling

| Scenario | What happens today (verified) | Risk | Production-grade fix |
|---|---|---|---|
| Mongo down | `connectDatabase` exits process at boot; runtime errors → 500 | Total outage | Replica set, retries, health-gated deploys |
| Redis down | Auth (blacklist/refresh), geo, locks, queues, surge fail; requests 500 | Total functional outage | Sentinel/Cluster, graceful degrade for surge (default 1.0), circuit breaker |
| Postgres down (enabled) | Boot fails fast; runtime assignment errors throw → ride request 500 | Booking outage, but never double-assign | HA Postgres; optionally shed to Redis-only with alerting (explicit, not silent) |
| Kafka down | Rides succeed; `publishEventSafely` logs error, events lost | Stats/audit gap, no replay source | **Transactional outbox** (event row in same Mongo/PG txn, relay publishes) |
| Duplicate Kafka delivery | `processed_events` claim → effect skipped (PG-backed) | In-memory fallback loses dedupe on restart | Always PG/Redis-backed store in prod (already the deployed config) |
| Poison message | 3 bounded retries → `.DLT`, offset commits; DLQ failure rethrows → redelivery | DLQ has no alerting/replay tooling | DLQ dashboard + replay CLI + alerts |
| Consumer crash | Supervisor restarts ≤5 with backoff; offsets resume; dedupe absorbs redelivery | >5 crashes = consumer stays down, lag grows silently | External supervision (k8s), lag alerts |
| Payment worker crash mid-job | Bull retries job (3×, exp. backoff) | **Double debit/payout** (no idempotency) + partial wallet/ledger state | Idempotency key + unique `(ride,type)` index + Mongo transaction for wallets+ledger |
| Payment for already-paid ride | No guard | Duplicate payment | Same as above; check ledger before applying |
| Two riders race one driver | Redis lock sheds one; PG unique index rejects loser `DRIVER_BUSY` | Stale-DEL can free a live lock, PG still protects assignment | Lua compare-and-delete with lock token; fencing |
| One rider double-submits | Query-then-create race window | Two active rides for one rider | Partial unique index on active rider rides / per-rider lock |
| Driver lock TTL expires mid-match | Lock auto-expires; another match may proceed | PG index remains the backstop | Longer TTL + token-checked release |
| API crash/restart | Intervals/workers die with process; Bull/Kafka resume from Redis/broker state | In-flight HTTP lost (normal); socket rooms lost | Multi-instance + adapter; graceful shutdown exists in `server.js` (SIGTERM/SIGINT → close Kafka, PG, HTTP, Mongo, Redis) |
| Surge loop dies | Multipliers expire in 30 s → all reads default 1.0 | Revenue-only impact, self-healing | Already self-healing; add loop heartbeat alert |
| Malformed Kafka JSON | Straight to DLQ, logged | — | Implemented |
| External APIs | None (no maps/payment gateway) | Fare distance missing is the flip side | Maps provider for real distance/ETA (§18) |

**Idempotency inventory (say this precisely in interviews):** Kafka handlers — yes (PG claim). Postgres assignment — yes (idempotency key). Ride creation — partial (query guard, racy). Payments — **no**. Auth refresh — rotation makes replay fail (good). API requests generally — no idempotency keys.

---

## 13. Security

**Implemented:** bcrypt (cost 12) with `select:false` password; JWT access 15 m / refresh 7 d with rotation and Redis blacklist-on-logout (checked in both HTTP and socket auth); RBAC middleware + per-service ownership checks; helmet headers; global rate limit 100/15 min/IP and auth limit 20/15 min; JSON body capped at 10 kb; env secrets via `.env` (gitignored), tokens never hardcoded in new code (a hardcoded JWT was removed from `geosearch-stress.js`); uniform login error messages; Mongo operator-injection surface is small because queries use typed ids/fields from JWT.

**Gaps an interviewer may probe:** request bodies aren't schema-validated (Joi only validates env) — malformed coordinates/types reach services; the mounted error handler returns internal `err.message` for 500s (the safer unused `errorHandler.js` masks them); no CORS configuration on REST (Socket.io is `origin:'*'`); no account lockout beyond IP rate limit; refresh-token store is single-session by accident; no audit logging of admin actions (admin surface is tiny); `POSTGRES_ENABLED` requires a password/URL at boot (good fail-fast) but local compose ships a throwaway dev password fallback (documented as local-only). No dependency scanning/CI.

---

## 14. Deployment and Infrastructure

- **Local/CI:** `docker-compose.yml` — mongo 7.0.14, redis 7.4.1-alpine, postgres 16.4-alpine (healthcheck `pg_isready`), apache/kafka 3.9.0 KRaft single-node (healthcheck via `kafka-topics`), named volumes; `app` service behind a Compose *profile* using `Dockerfile` (node:22.11.0-alpine, `npm ci --omit=dev`). Images pinned to exact tags; JWT secrets are required env (`:?`) for the app profile, PG password has a local-dev fallback.
- **Runtime config:** one Joi schema (`src/config/env.js`) — every variable has a safe default or is required/fail-fast (Mongo URI, JWT secrets required; PG/Kafka opt-in flags). `.env.example` documents all. (This repo is a personal project, so there is no Celigo-style `env.yaml`; if this were a company service, each variable would also need an `env.yaml` entry.)
- **Startup order (`server.js`):** Mongo+Redis → Postgres (if enabled) → Kafka topics+producer+consumer (if enabled) → HTTP+Socket.io → 30 s location-persist and 10 s surge intervals → listen. Graceful shutdown reverses it. Workers start via side-effect requires.
- **Production (per README):** Render web service, Mongo via `MONGODB_URI`, Upstash Redis with TLS detection. No CI/CD, no migrations framework, no IaC, no autoscaling config, Swagger servers list only localhost. Treat "deployed" as a single small instance — which is consistent with the single-instance socket limitation.

### Testing Strategy

| Layer | Files | Count | Style |
|---|---|---|---|
| HTTP integration (real Mongo+Redis, Supertest) | `tests/auth.test.js` (12), `driver.test.js` (6), `ride.test.js` (10), `wallet.test.js` (7) | 35 | register real users, drive full flows, `cleanup()` flushes Mongo collections + Redis DB between suites |
| Unit (faked pg pool / kafka clients) | `tests/assignmentService.test.js` (9), `tests/kafkaEvents.test.js` (11) | 20 | transaction/unique-violation translation, idempotent retry, envelope, bounded retry, DLQ routing, schema SQL assertions |

**Total 55, all passing** (`npm test`, Jest `--runInBand --forceExit`). Strengths: the money/lifecycle paths are covered end-to-end over HTTP; the newest distributed-systems code has fast unit tests that run anywhere. Weaknesses: integration suite needs live infra (no testcontainers/CI), no socket tests, no load-test automation in CI, no coverage thresholds, wallet suite proved state-sensitive in practice (order/cleanup coupling), and there is no contract test that Postgres/Kafka-enabled mode boots (that path was verified manually via Compose, §11.2).

---

## 15. Resume Points — XYZ Format

*Format: "Accomplished **X**, as measured by **Y**, by doing **Z**." Every metric below names its evidence. Anything without a measured source is phrased without a number — do not upgrade these numbers in your resume beyond what you can reproduce live.*

### 14.1 Five strongest

1. Eliminated duplicate driver assignment under concurrency, as measured by **exactly 1 winner out of 100 simultaneous assignment attempts (99 rejected `DRIVER_BUSY`)**, by layering a PostgreSQL transaction with partial unique indexes (`uq_driver_active_assignment`) behind a Redis `SET NX` distributed lock in Node.js.
   *Evidence: race run against `src/services/assignmentService.js`; `npm run verify:no-duplicates` → 0. Reproduce: §11.5.*
2. Built a real-time ride-dispatch backend (matching, lifecycle state machine, surge pricing, wallet payments with ledger, live tracking) with **55 automated tests (55/55 with workers running, 48/55 standalone — Appendix A.3)**, using Node.js/Express, MongoDB, Redis GEOSEARCH, PostgreSQL, Kafka, Bull queues and Socket.io.
   *Evidence: `npm test` (`tests/` — 35 HTTP integration + 20 unit).*
3. Delivered an idempotent Kafka event pipeline sustaining **3,201 events/sec end-to-end with zero consumer lag (10,000-event local benchmark)**, using consumer groups, `eventId` deduplication in PostgreSQL, bounded exponential-backoff retries and dead-letter topics.
   *Evidence: `npm run bench:kafka` (`scripts/benchmark-kafka.js`); single-node local Kafka — state the environment if asked.*
4. Enforced ride-lifecycle correctness by encoding a **7-state finite state machine with terminal-state immutability** in the Mongoose model (`transitionTo()`), so no API path can perform an illegal transition — verified by integration tests including invalid-transition rejection from `COMPLETED`.
   *Evidence: `src/models/Ride.js`, `tests/ride.test.js`.*
5. Cut driver-discovery to a single sorted-set lookup plus one cached surge read on the booking hot path, by precomputing surge multipliers every 10 s and serving nearest-driver search from Redis `GEOSEARCH` (`BYRADIUS … COUNT 5`) backed by MongoDB `2dsphere` persistence.
   *Evidence: `src/services/driverService.js`, `src/services/surgeService.js`. No latency number attached — the historic 2,830 req/s k6 figure needs a re-run before you quote it (script: `load-tests/geosearch-stress.js`).*

### 14.2 Five backend-focused

1. Implemented JWT auth with **15-minute access / 7-day refresh tokens, refresh rotation and Redis blacklist revocation** (checked on both REST and WebSocket handshakes), bcrypt cost-12 hashing and role-based authorization across rider/driver/admin APIs.
2. Built asynchronous payment processing with Bull queues (**3 attempts, exponential backoff**) that splits each fare **80/20 driver/platform** and writes a 3-row ledger audit trail (`RIDE_PAYMENT`/`DRIVER_PAYOUT`/`PLATFORM_FEE`) in integer paise to avoid float errors.
3. Designed a polyglot data layer — MongoDB as system of record, Redis for geo/locks/sessions/surge, PostgreSQL for cross-document invariants, Kafka as event log — with a central Joi-validated, fail-fast configuration module.
4. Added Swagger/OpenAPI documentation generated from route JSDoc, uniform `{success, data|message}` responses, helmet headers, and layered rate limiting (100/15 min global, 20/15 min auth).
5. Containerised the full stack (Mongo, Redis, PostgreSQL 16, Kafka 3.9 KRaft) in Docker Compose with pinned images and healthchecks, plus graceful-shutdown handling for HTTP, Kafka, Postgres, Mongo and Redis in `server.js`.

### 14.3 Five distributed-systems-focused

1. Combined an optimistic Redis lock (30 s TTL fast path) with a pessimistic PostgreSQL unique-constraint transaction, so duplicate assignment is **impossible at the database even if the lock layer fails** — including translating SQLSTATE `23505` into domain reasons (`DRIVER_BUSY`).
2. Achieved exactly-once *effects* over at-least-once Kafka delivery by claiming each `eventId` in a `processed_events` primary-key table before running side effects, surviving consumer restarts and rebalances.
3. Contained poison messages with bounded retries (3, exponential backoff) and per-topic dead-letter queues, rethrowing on DLQ failure so no message is ever silently dropped.
4. Made Kafka consumers self-healing with a supervised restart loop (bounded backoff restarts, resume from committed offsets) and idempotent assignment retries via unique `idempotency_key`s in PostgreSQL.
5. Scoped real-time location fan-out to per-ride Socket.io rooms with JWT-authenticated handshakes, writing each location update back into the Redis geo index so search and tracking never diverge. *(Know the follow-up: rooms are single-instance until the Redis adapter is wired — §18.)*

### 14.4 Five performance/scalability-focused

1. Benchmarked Kafka at **69,444 events/sec produce and 3,201 events/sec end-to-end consume with lag 0** (10k events, local single broker) using keyed, batched production — exceeding the 1,000 events/sec design target.
2. Kept the booking path to O(log N + 5) geo lookup + O(1) surge read + one transactional insert by precomputing surge off-path every 10 s and capping match candidates at 5.
3. Replaced per-request full scans with targeted indexes everywhere hot: Mongo `(rider,status)`, `(driver,status)`, `2dsphere`; Postgres partial indexes covering **only active assignment rows**; Redis geohash sorted sets.
4. Batched the Redis→Mongo location sync into a single `bulkWrite` every 30 s (`ZRANGE`+`GEOPOS`) instead of a write per location update, keeping the hot path write-light.
5. Authored k6 suites for geosearch (1,000-VU ramp), auth, mixed workload, ride lifecycle and a **1,000-VU concurrent-booking correctness test** whose pass condition is *zero duplicate driver assignments*, cross-checked in PostgreSQL. *(Geosearch/concurrency scripts exist; re-run before quoting their numbers.)*

### 14.5 Three ownership / problem-solving

1. Found and fixed a fresh-broker Kafka crash (`This server does not host this topic-partition`) by creating event + DLQ topics before consumer subscription — discovered by actually booting the Compose stack, not by reading docs.
2. Audited my own system and documented its real gaps (non-idempotent payments, never-computed fare distance, single-instance sockets, dead duplicate code) with production fixes, instead of letting README claims outrun the code.
3. Removed a hardcoded JWT committed in a load-test script and moved all credentials to environment variables with fail-fast startup validation.

### 14.6 ⭐ Best 3 for an SDE-2 backend resume

1. **Eliminated duplicate driver assignment under concurrency — exactly 1 winner in a 100-way concurrent race — by combining a Redis `SET NX` lock with a PostgreSQL partial-unique-index transaction in a Node.js ride-dispatch service.**
2. **Built an idempotent Kafka pipeline (consumer groups, PostgreSQL event deduplication, bounded retries + DLQ) benchmarked at 3,201 events/sec end-to-end with zero lag.**
3. **Implemented a full ride-hailing backend — Redis GEOSEARCH matching, state-machine ride lifecycle, surge pricing, Bull-queue payments with ledger, Socket.io tracking — with 55 automated tests across MongoDB, Redis, PostgreSQL and Kafka (validation conditions in Appendix A).**

*Interview-safety rule: each of these can be demoed live in under 5 minutes (`npm test`, `npm run bench:kafka`, the PG race). If you can't demo it, don't print it.*

---

## 16. SDE-2 Interview Questions and Answers

### The 25 most important (detailed answers)

**Q1. Walk me through what happens when a rider requests a ride.**
Route `POST /rides/request` (auth + rider RBAC) → `rideService.requestRide`: guard against an existing active ride → `GEOSEARCH` nearest 5 within 5 km → read precomputed surge, increment zone demand → create Ride (`REQUESTED`) → publish `RIDE_REQUESTED` → `tryMatchDriver`: for each candidate, Redis `SET lock:driver:<id> EX 30 NX`, then a Postgres transaction inserting into `driver_assignments` under partial unique indexes; first success flips the ride to `MATCHED`, emits the socket event and publishes `RIDE_MATCHED`. Driver accept/reject advances or re-enters matching. *Follow-up trap:* "What if all 5 reject?" → ride is cancelled with reason, demand was already incremented (a small surge-accounting leak worth admitting).

**Q2. How do you guarantee two riders can't book the same driver?**
Two layers. Redis lock sheds the common case in <1 ms. The guarantee is Postgres: `driver_assignments` has a partial unique index on `driver_id WHERE status IN ('MATCHED','ACCEPTED')`, inserted inside a transaction; the loser gets SQLSTATE 23505 → `DRIVER_BUSY` → tries the next driver. Verified with a 100-way race: exactly 1 winner. *Follow-up:* "Redis lock alone?" → TTL expiry + unconditional `DEL` can free someone else's lock; that's precisely why the durable layer exists. Fix for the lock itself: random token value + Lua compare-and-delete.

**Q3. Why MongoDB *and* PostgreSQL *and* Redis? Isn't that over-engineering?**
Each owns one access pattern (§8.1). Mongo: ride/user aggregates + geo fallback. Redis: sub-ms geo, locks, TTL keys, queues. Postgres: one cross-document invariant Mongo can't enforce atomically, plus dedupe keys. Honest cost: no cross-store transactions, more ops. A Postgres-only design (PostGIS + tables) is a legitimate simpler alternative; I'd pick it for a small team — say so.

**Q4. What happens if Redis goes down?**
Almost everything hot fails: geo search, locks, refresh/blacklist checks, Bull queues, surge. Requests 500 rather than corrupting data; Postgres/Mongo data is safe. Mitigations today: none automatic. Production: Redis Cluster/Sentinel, degrade surge to 1.0, and treat auth-blacklist failure policy explicitly (fail-open vs fail-closed is a security decision).

**Q5. How does surge pricing work, and what's stale about it?**
Every 10 s per zone: demand counter (INCR on request, 30 s expiry) ÷ GEOSEARCH supply count → step table capped [1,3] → cached multiplier. Booking reads one key: O(1). Staleness ≤ ~30 s; demand is a pulse counter, not a true open-request set, and zone choice uses degree-Euclidean distance over 6 hardcoded zones. At scale: geohash grid + real open-ride sets.

**Q6. Explain your Kafka delivery semantics.**
At-least-once transport, exactly-once effects: consumers claim `eventId` in `processed_events` (PK insert) before side effects; duplicates from rebalance/crash-before-commit are skipped. Retries are bounded (3, exp. backoff) then DLQ; DLQ failure rethrows for redelivery. Producer is keyed by rideId for per-ride ordering per partition. EOS/Kafka transactions were rejected because effects live in Redis/Postgres, outside Kafka's transaction boundary anyway.

**Q7. What if a Kafka consumer crashes mid-message?**
Depends when: before effect → redelivery processes it; after effect, before offset commit → redelivery hits the idempotency claim and skips; the supervisor restarts the consumer (≤5, backoff) and it resumes from committed offsets. Lag grows during downtime; nothing user-facing breaks because events are derived from Mongo truth.

**Q8. How are payments processed, and where's the flaw?**
On `COMPLETED`, a Bull job (3 attempts, exp. backoff) debits the rider wallet, credits the driver 80%, writes 3 ledger rows; amounts are integer paise; fee = round(20%). The flaws (know them): no idempotency (retry after partial success double-pays), no Mongo transaction across the 4 writes, rider can go negative, ledger is an audit trail rather than balanced double-entry. Fix: unique index `(ride,type)`, ledger-first idempotency check, `session.withTransaction`, balance guard.

**Q9. Why Bull *and* Kafka?**
Commands vs events (§9.4). Bull: directed jobs with attempts/results for payments/notifications. Kafka: broadcast, replayable lifecycle events for present/future consumers. One system could do both (RabbitMQ, or Kafka+consumer retries) at the cost of job visibility or log replay.

**Q10. How does real-time tracking work? Why not polling?**
Socket.io: JWT at handshake, `ride:join` checks the caller is that ride's rider/driver, joins `ride:<id>`; driver `location:update` updates Redis geo and emits to the room. Polling at 2 s × thousands of riders is wasted QPS and latency; rooms fan out only to the 2 interested parties. The gap: no Redis adapter → single-instance rooms; wiring `@socket.io/redis-adapter` (already a dependency) is the fix, plus sticky sessions or adapter-based routing.

**Q11. How do you prevent a driver from being matched while offline / stale locations?**
`active_drivers` membership *is* the online set: offline does `ZREM` immediately. Staleness: locations update via REST/socket `GEOADD`; the 30 s Mongo persist is only for durability. A driver who crashes without `goOffline` leaves a ghost member — production fix is a heartbeat TTL (separate `driver:heartbeat:<id>` key, periodic sweep), which today doesn't exist — admit it.

**Q12. Describe the ride state machine. Why put it in the model?**
`REQUESTED→MATCHED→ACCEPTED→DRIVER_ARRIVED→IN_PROGRESS→COMPLETED`, `CANCELLED` from any non-terminal state, terminal states immutable; `Ride.transitionTo()` validates against `VALID_TRANSITIONS` so every caller (API, workers, future jobs) inherits the rule. Putting invariants with the data beats scattering if-checks across services.

**Q13. How is fare calculated? (trap question)**
`(₹50 base + ₹12/km·distance + ₹2/min·duration) × surge`, integer paise, duration from `startedAt→completedAt`. The trap: `distanceKm` is never populated — there's no haversine/maps call — so distance contributes ₹0 today. The fix is computing pickup→destination distance at request (haversine) or integrating a maps provider for route distance; I identified this in audit rather than claiming per-km billing works.

**Q14. Auth design — how do you revoke a JWT?**
Access JWT (15 m) alone isn't revocable, so logout writes `blacklist:<token>` for its remaining TTL and deletes the stored refresh token; middleware and the socket handshake check the blacklist. Refresh tokens are stored server-side and rotated on use (replay of an old refresh fails the equality check). Trade-off: Redis lookup per request, which is already on the hot path.

**Q15. What's your biggest bottleneck?**
Redis: one instance serves geo, locks, auth keys, queues and surge — CPU and availability concentrate there. Second: single-process sockets. Third: in-process Bull workers + bcrypt on the API event loop. Each has a named fix (§11.4); none requires re-architecting the service layer.

**Q16. Traffic grows 100× — what changes first?**
(1) Redis: cluster + per-city geo keys. (2) Socket.io Redis adapter + more API instances (REST is stateless). (3) Split workers from API process. (4) Mongo sharding by city/geohash; surge from geohash grid. (5) Kafka partitions/consumers scaled to handler cost. Postgres stays a single primary longest — assignment writes are tiny and the partial index only covers active rows.

**Q17. Why not microservices?**
One domain, shared invariants (ride+driver+wallet), one deployable, transactional stories are already hard across stores without adding network boundaries. Extract first when scaling demands differ: workers (already separable), then matching (geo-hot) and payments (compliance/audit). Monolith-first with clean service modules is the defensible sequence.

**Q18. How do you handle a payment worker crashing after debiting the rider but before crediting the driver?**
Today: I don't, atomically — the writes are separate, and Bull's retry would re-run the whole job and double-debit. That's the system's weakest point. Production answer: single Mongo transaction (`session.withTransaction`) covering both wallets + ledger inserts, plus a unique `(ride,type)` ledger index and a pre-check so a retried job short-circuits. If wallets moved to Postgres, one SQL transaction solves it natively.

**Q19. What consistency guarantees do riders see?**
Ride state: strong within Mongo for the document (state machine + single-doc writes). Assignment: strong across instances (Postgres). Location: eventual (Redis hot, Mongo ≤30 s stale). Surge: eventually consistent (≤30 s). Events: at-least-once with exactly-once effects. Payments: eventual and currently at-least-once *without* dedupe — the honest weak spot.

**Q20. How would you add a transactional outbox, and why?**
Ride commit and Kafka publish aren't atomic: a crash between them loses the event (today it's logged and dropped). Outbox: insert the event into an outbox collection in the same Mongo transaction as the ride update; a relay polls/publishes to Kafka and marks sent; consumers already dedupe by `eventId`, so relay retries are safe. This converts "log and lose" into guaranteed eventual publication.

**Q21. Why `SET NX EX` instead of Redlock / a DB lock for the Redis layer?**
Single Redis instance → Redlock (multi-node quorum algorithm) buys nothing. A DB-only lock would put Postgres on the hot shed path for every candidate. The design uses Redis for speed and Postgres for truth; if I needed lock semantics alone I'd use token-checked release (Lua) and a fencing counter.

**Q22. How do you test distributed-systems code without flaky infra tests?**
Two tiers: HTTP integration tests against real Mongo/Redis for flows (35), and pure unit tests with faked pg pool/kafkajs clients for transactions, unique-violation translation, retry and DLQ logic (20) — deterministic and CI-fast. Plus scripted verification against real infra when it matters (the 100-way PG race, Kafka benchmark via Compose). Missing: testcontainers CI and socket tests — named, not hidden.

**Q23. What happens when two requests from the *same rider* arrive simultaneously?**
Both can pass the `findOne(active ride)` guard before either creates a ride — a known race (§8.2). Fixes: partial unique index on `{rider:1}` filtered to active statuses, or a per-rider Redis lock; I'd add the index because it makes the invariant declarative like the driver one.

**Q24. How do you observe this system in production? (weak spot — answer honestly)**
Today: Winston logs (partially `logName=`-structured in newer code), `/health` liveness only, Swagger. Missing and planned: Prometheus metrics (request latency histograms, GEOSEARCH timings, queue depth, Kafka lag), dependency-aware readiness, structured log shipping, DLQ/lag alerting, tracing (OpenTelemetry) across HTTP→queue→consumer. Never claim dashboards exist.

**Q25. Redesign this for production at Uber scale — 5-minute answer.**
Managed, city-partitioned everything: stateless API on k8s behind LB; Redis Cluster with per-city geo keys + heartbeat-based presence; Socket.io with Redis adapter and regional gateways; Postgres (or Spanner-class) for assignments/payments with real transactions; Kafka partitioned by city with outbox relay; payments as its own service with idempotent, transactional ledger (true double-entry, signed amounts); surge from streaming supply/demand (Kafka Streams/Flink over geohash cells); observability (metrics, traces, lag/DLQ alerts); CI/CD with testcontainers, load gates; maps provider for distance/ETA. Then name what you'd *keep*: state machine, two-layer assignment, idempotent consumers — the patterns scale even when the deployment doesn't.

### Rapid-fire bank (Q26–Q50 — one-line positions to expand from §§5–12)

26. Why GEOSEARCH over Mongo geo on the hot path? — sorted-set geohash, sub-ms, live set; Mongo is the durable copy.
27. Lock TTL too short/long? — 30 s: short risks stale-release, long wedges drivers after crashes; token+Lua fixes the short side.
28. Why integer paise? — float money accumulates rounding error; `Math.round` at fee split.
29. Surge when supply=0? — multiplier pins to 3.0 cap; demand=0 → 1.0.
30. How are zones chosen? — nearest of 6 hardcoded centres (degree distance; Hyderabad coords, Bengaluru names — fix data, then geohash).
31. Kafka partition key choice? — rideId: per-ride ordering, even spread across rides.
32. What if DLQ fills? — today: nothing alerts; add lag/DLQ metrics + replay tooling.
33. Why not Kafka exactly-once (EOS)? — effects live outside Kafka (Redis/PG); idempotent consumer is the correct boundary.
34. Bull job visibility? — failed jobs retained (`removeOnFail:false` on payments queue config); no UI — add Bull Board/Arena in prod.
35. How do notifications "deliver"? — DB row + `isRead`; no push provider yet (FCM/APNs would slot into the worker).
36. Session policy on second login? — overwrites stored refresh → first device's refresh dies; decide deliberately (per-device refresh keys).
37. Coordinate order bug risk? — GeoJSON is [lng, lat] everywhere; documented in `User.js`; tests use Hyderabad coords consistently.
38. Why 5 candidates / 5 km? — product constants in `requestRide` (`getNearbyDrivers(...,5,5)`); make them config + expand radius progressively.
39. What if no driver accepts? — sequential offers exhaust → ride `CANCELLED` (reason stored), rider may re-request.
40. Rate-limit risk? — 100/15 min/IP global can throttle NAT/load tests; per-user limits + higher health limits in prod.
41. How is `io` reached from services? — `app.set('io')` in `server.js`, `app.get('io')` in rideService (Express settings overload) — works, though DI would be cleaner.
42. Dead code you'd delete? — `src/jobs/fareService.js` (identical duplicate), `src/middlewares/errorHandler.js` (unmounted) — consolidate on one.
43. Why `--runInBand` tests? — suites share one Mongo/Redis test state; serial avoids cross-suite flush races (a smell; per-suite DBs fix it).
44. Secrets management? — `.env` + Joi fail-fast; prod needs a secrets manager + rotation; a hardcoded test JWT was removed.
45. Read scaling for rides/ledger? — indexed `find` + limit 50; add cursor pagination (`createdAt,_id`) beyond that.
46. What if Postgres is disabled? — assignment degrades to Redis-only and returns `durable:false` explicitly; guarantee drops, visibility doesn't.
47. How are Kafka topics created? — admin `createTopics` at boot (event + DLT, 3 partitions); learned from a fresh-broker crash.
48. Worker concurrency? — Bull default 1/queue in-process; raise concurrency + split processes for payment throughput.
49. Data retention? — none implemented; ledger/processed_events need archival/partitioning policies.
50. First three things you'd build next? — payment idempotency+transactions, socket Redis adapter, metrics/lag alerting (then outbox, haversine fare, heartbeat presence).

---

## 17. Important Source Files (Top 20)

| # | File | Purpose / key functions | Why it's interview-worthy |
|---|---|---|---|
| 1 | `server.js` | Bootstrap: DB→PG→Kafka→HTTP/sockets, 30 s/10 s intervals, graceful shutdown | Startup ordering & lifecycle story |
| 2 | `src/app.js` | Express pipeline, routes, `/health`, Swagger, inline error handler | Know the dead `errorHandler.js` duplicate |
| 3 | `src/config/env.js` | Joi schema for **all** env vars, fail-fast PG rule | Config discipline; defaults vs required |
| 4 | `src/config/database.js` | Mongo + single ioredis client (Upstash TLS) | One client, many jobs — SPOF discussion |
| 5 | `src/config/postgres.js` | Pool factory, `connectPostgres`, schema init | Optional-but-fail-fast pattern |
| 6 | `src/db/postgres/schema.js` | `driver_assignments`, partial unique indexes, `processed_events` | The correctness centrepiece — quote the SQL |
| 7 | `src/services/rideService.js` | `requestRide`, `tryMatchDriver`, `respondToRide`, `updateRideStatus`, `cancelRide`; locks + PG + Kafka + Bull + sockets orchestration | The whole system in one file; also its flaws (unconditional lock DEL) |
| 8 | `src/services/assignmentService.js` | `createAssignmentService` (DI), `assignDriver` txn + 23505 translation, idempotent retry | Best distributed-systems talking point |
| 9 | `src/services/driverService.js` | `goOnline/updateLocation/goOffline`, `getNearbyDrivers` (GEOSEARCH), `persistLocationsToMongo` (bulkWrite) | Geo hot path + durability sync |
| 10 | `src/services/surgeService.js` | zone scan, demand counters, `computeSurgeForAllZones`, multiplier table | Precompute/materialised-view pattern |
| 11 | `src/services/authService.js` | register/login/refresh rotation/logout blacklist | Revocable-JWT compromise |
| 12 | `src/services/fareService.js` | fare formula in paise | Know the `distanceKm=0` gap cold (duplicate dead copy in `src/jobs/`) |
| 13 | `src/models/Ride.js` | schema, 2dsphere + compound indexes, `VALID_TRANSITIONS/transitionTo` | Invariants at the data layer |
| 14 | `src/models/User.js` | bcrypt hook, `select:false`, geo field, unique email/phone | Security defaults in schema |
| 15 | `src/jobs/queues.js` + `paymentWorker.js` + `notificationWorker.js` | Bull setup (Redis/Upstash), 80/20 split + ledger, notification persistence | Async money path + its idempotency gap |
| 16 | `src/sockets/socketHandler.js` | handshake auth, room join authorisation, location broadcast | Real-time authz; single-instance caveat |
| 17 | `src/events/producer.js` | envelope builder, `publishEventSafely` | "Log, don't lose the ride" trade-off |
| 18 | `src/events/consumer.js` | `createEventConsumer` (retry→DLQ), `superviseConsumer` (restart) | Failure-handling centrepiece |
| 19 | `src/events/handlers.js` + `idempotencyStore.js` | claim-before-effect dispatch; PG/in-memory stores | Exactly-once-effects pattern |
| 20 | `src/middlewares/auth.js` + `rbac.js` | blacklist-checked JWT auth; role factory | Small, complete auth story |

**Most interview-worthy snippets:** the partial-unique-index SQL (§8.4), `assignDriver`'s BEGIN/23505→`DRIVER_BUSY` flow, `SET lock … EX 30 NX` beside its unsafe `DEL`, the claim-before-effect handler, and `transitionTo`'s transition table. Be able to write each on a whiteboard.

---

## 18. Limitations and Improvement Opportunities

| # | Limitation (verified) | Impact | Fix (effort) |
|---|---|---|---|
| 1 | Payments not idempotent, not transactional, negative balances allowed | Double-charge / lost credit on retry | Unique `(ride,type)` index + Mongo txn + balance guard (M) |
| 2 | `fare.distanceKm` never computed | Per-km fare always ₹0 | Haversine at request; later maps API (S) |
| 3 | Socket.io Redis adapter unused | Real-time breaks beyond 1 instance | Wire adapter (dep present) + sticky/adapter routing (S) |
| 4 | Same-rider duplicate-ride race | Two active rides per rider | Partial unique index on active statuses (S) |
| 5 | Lock release is unconditional `DEL` | Can free another ride's lock after TTL | Token value + Lua compare-delete (S) |
| 6 | No outbox for Kafka publishes | Events lost on crash between commit & publish | Outbox collection + relay (M) |
| 7 | Ghost drivers (no heartbeat/TTL on presence) | Matching offers rides to dead drivers | Heartbeat keys + sweeper (S) |
| 8 | No body schema validation | Malformed coords/types reach services | Joi/zod schemas per route (S) |
| 9 | No metrics/tracing/ready checks; DLQ unmonitored | Blind in production | Prometheus + lag/DLQ alerts + OTel (M) |
| 10 | No CI/CD; integration tests need manual infra | Regressions slip; "55 pass" is local | GitHub Actions + testcontainers (M) |
| 11 | Dead code: `src/jobs/fareService.js`, `src/middlewares/errorHandler.js` | Confusion; safer error handler unused | Delete one fare copy; mount the masking handler (S) |
| 12 | Admin actor is mostly a role flag | No management/analytics APIs | Admin endpoints or drop the claim (S–M) |
| 13 | Zones hardcoded, names/coords mismatched, degree-distance | Wrong surge geography | Config-driven geohash zones (M) |
| 14 | Payment/driver Kafka event types unpublished | Event story incomplete | Publish from paymentWorker; location via sockets→stream bridge (S) |
| 15 | Single-session refresh by overwrite; 500s leak `err.message` | UX/security polish | Per-device refresh keys; mask 500s (S) |

---

## 19. Final Project Explanation — 2-Minute Interview Version

> "RydeSync is the backend for a ride-hailing app — no frontend, the interesting part is the server. A rider requests a ride; we find the five nearest online drivers with a Redis GEOSEARCH over a live geo set, read a precomputed surge multiplier — recomputed every ten seconds from demand and supply per zone — and then offer the ride to drivers one at a time. The hard problem is double-booking: two riders must never get the same driver. I solve it in two layers — a Redis distributed lock as the fast path, and behind it a PostgreSQL transaction with a partial unique index that makes a second active assignment for the same driver impossible at the database level. I proved that with a hundred concurrent assignment attempts: exactly one wins. The ride then moves through a strict state machine enforced in the data model, the driver streams location over Socket.io rooms to just that rider, and on completion an async Bull worker charges the rider's wallet, pays the driver eighty percent, and writes a ledger trail — all in integer paise. Ride events also go to Kafka, where consumers are idempotent — they claim each event ID in Postgres before acting — with bounded retries and a dead-letter topic; I benchmarked that at about thirty-two hundred events per second end-to-end locally. Fifty-five tests pass. And I can tell you exactly where it's weak: payments need idempotency and a transaction, sockets need the Redis adapter to scale past one instance, and fare distance isn't computed yet — those are my top three fixes."

## 20. Final Project Explanation — 5-Minute Interview Version

> Start with the 2-minute version, then go one level deeper on the three systems an interviewer will probe:
>
> **Matching and correctness (90 s).** "Driver presence lives in a Redis geo sorted set — `GEOADD` on every location update, `ZREM` on offline, and a thirty-second bulk sync persists locations into MongoDB behind a 2dsphere index. Matching is `GEOSEARCH BYRADIUS 5 km COUNT 5`, so it's logarithmic plus the five results. For assignment, the sequence matters: acquire the Redis lock with `SET NX EX 30`; if that fails, next driver. If it succeeds, insert the assignment into Postgres inside a transaction. The table has a partial unique index — one active assignment per driver, one per ride — so if two instances ever race past Redis, the database rejects the loser with a unique violation, which I translate into a domain result, `DRIVER_BUSY`, release the lock, and try the next candidate. The assignment also carries an idempotency key, so a retried match returns the original row instead of erroring. Reject, cancel and complete are explicit state transitions on that table, mirroring the ride's own state machine in Mongo."
>
> **Money and asynchrony (90 s).** "Nothing money-related happens in the request path. Completing a ride enqueues a Bull job with three attempts and exponential backoff; the worker splits the fare eighty-twenty and writes three ledger rows. Notifications are a second queue. Separately, lifecycle events go to Kafka — not as commands, as facts. Consumers deduplicate by claiming the event ID in Postgres before running any effect, so Kafka's at-least-once delivery gives me exactly-once effects; poison messages retry three times with backoff and land in a dead-letter topic, and if the dead-letter publish itself fails, the message is redelivered rather than lost. A supervisor restarts crashed consumers. I measured about 3,200 events per second end-to-end on a local single-node broker, with zero lag at the end of a ten-thousand-event run."
>
> **Trade-offs and honesty (60 s).** "I chose a layered monolith and four data stores deliberately — each store owns one access pattern — and I can defend the simpler Postgres-only alternative too. The weaknesses are concrete: the payment job isn't idempotent yet, so a mid-job crash could double-pay — the fix is a unique ledger index plus a Mongo transaction; Socket.io rooms are in-memory because I haven't wired the Redis adapter, so real-time is single-instance today; fare distance is never computed, so per-kilometre pricing is effectively zero until I add a haversine or a maps provider; and publishing to Kafka isn't atomic with the ride commit, which is what a transactional outbox would solve. At a hundred times the traffic I'd shard the geo keys by city, wire the socket adapter, split workers out of the API process, and scale Kafka partitions with handler cost — the patterns stay, the deployment grows."
>
> Close: "Everything I just claimed is reproducible — Appendix A of my project doc lists the exact command, environment and pass criteria for every number, including the ones that need a re-run."

---

---

## Appendix A — How Every Number Was Produced & How to Validate It

*This appendix is the evidence pack behind every metric quoted in this document and in the resume bullets. For each number: where it came from, the exact method and formula, the environment, the raw result recorded, how confident you should be, and the precise steps (with pass/fail criteria) to reproduce it. Numbers are re-validated on 2026-12-04; two independent Kafka runs and the test-suite investigation below are from that re-validation.*

### A.1 Master provenance table

| # | Number quoted | Source | Method (one line) | Environment | Confidence / status |
|---|---|---|---|---|---|
| 1 | Kafka **3,201 → 3,183 events/sec** end-to-end | `scripts/benchmark-kafka.js`, two runs | time to produce **and** consume 10,000 keyed events; `events ÷ total elapsed` | Local Docker Kafka 3.9 KRaft (1 broker, 3 partitions), Apple Silicon laptop, Node 22 | **Reproduced twice** (variance <1% on consume). Valid for this setup only |
| 2 | Kafka **69,444 → 61,728 events/sec** produce-only | same script | batched `producer.send` (500/batch); `events ÷ produce elapsed` | same | Reproduced twice (variance ~11% — laptop noise). Produce-only, not end-to-end |
| 3 | Kafka consumer **lag 0** | same script, Admin API `fetchOffsets` | `Σ (high watermark − committed offset)` across 3 partitions at snapshot | same | Reproduced; expected — snapshot is taken after catch-up begins |
| 4 | Kafka consume latency **p50 ≈ 3,017 ms** | same script | `consumer receive time − envelope.occurredAt` per event | same | Real but **misleading if quoted alone**: at 3.2k ev/s the last events queue ~3 s behind 10k messages; this is saturation queueing delay, not per-message processing time. Quote throughput, not this latency |
| 5 | Postgres race: **1 assigned / 99 DRIVER_BUSY / 0 duplicates** | ad-hoc race script over `assignmentService.assignDriver` (100× `Promise.all`, same driver) + `npm run verify:no-duplicates` | count outcomes; verifier groups active rows by driver/ride | Local Docker Postgres 16.4, pool max 10 | **Reproduced twice** (38 ms for 100 attempts on re-run). The strongest number in the project |
| 6 | Tests: **48/55 standalone, 55/55 with workers, 20/20 unit** | `npm test`; `npx jest tests/assignmentService.test.js tests/kafkaEvents.test.js`; wallet suite with/without `node server.js` | Jest counts | Local Mongo + Redis running | **Reproduced both ways** — see A.3 for the worker dependency that decides 48 vs 55 |
| 7 | Full-ride flow: **201/200s, assignment COMPLETED, 4 event types ×1 in `processed_events`** | manual HTTP script against server booted with `POSTGRES_ENABLED=true KAFKA_ENABLED=true`, then SQL inspection | register→online→request→respond→3× status; `SELECT` on both PG tables | Local Compose stack | Reproduced once end-to-end; repeatable with A.5 steps |
| 8 | Geosearch **"2,830 req/s, 33 ms median"** | **Not measured in this audit.** Commit message of `9883749` (pre-existing) | presumably `load-tests/geosearch-stress.js` (k6, 1,000-VU ramp) | unknown / unrecorded | **Unverified — and inconsistent with the committed code** (A.6). Do not quote until re-run with A.6 protocol |
| 9 | Surge/mixed **"3,600 rps / 3,882 rps"** (old commit messages) | commit `9883749` message only | k6 `surge-stress.js` / `mixed-workload.js` | unknown | **Unverified**, same caveat as #8 |
| 10 | Money split **80/20**, fare **₹50 + ₹12/km + ₹2/min**, tokens **15 m/7 d**, lock **30 s**, surge **10 s**, persist **30 s**, retries **3** | source constants | read the code: `paymentWorker.js` (`PLATFORM_FEE_PERCENT=20`), `fareService.js`, `authService.js`, `rideService.js` (`LOCK_TTL=30`), `server.js` intervals, `rideService` Bull `attempts:3` | n/a | **Exact** — these are configuration, not measurements. Anyone can verify by opening the file |
| 11 | Target **1,000+ events/sec**, **1,000 concurrent users** | design targets in the original project spec | compare measured #1 (3.2× target met); concurrency *target* addressed by script #5 at service level (100-way) and scripted at HTTP level (A.7) | — | Target vs measured must never be conflated in the resume |

### A.2 Kafka numbers — how they were produced (validate #1–#4)

**Script anatomy (`scripts/benchmark-kafka.js`):** creates a fresh topic per run (`rydesync.benchmark.events.<timestamp>`, 3 partitions) so stale events can't pollute latency; starts a consumer group (`fromBeginning:true`) *before* producing; produces 10,000 envelopes in batches of 500; stops the produce clock when the last batch is acked; resolves when the consumer has seen all 10,000; samples lag via the Admin API; prints one JSON object.

**Formulas:**
- `produceEventsPerSec = 10,000 ÷ produceElapsedSeconds` (broker-ack bound)
- `endToEndEventsPerSec = 10,000 ÷ (lastConsumedAt − produceStart)` (the honest headline)
- `consumerLagAtSnapshot = Σ max(0, high − offset)` (empty offsets, `-1`, are skipped — an early version returned `null` from `NaN`; fixed)

**Recorded runs:** Run 1 (2026-12-04): produce 69,444/s, end-to-end **3,201/s**, lag 0. Run 2 (re-validation, after a broker restart): produce 61,728/s, end-to-end **3,183/s**, lag 0. Two caveats recorded for honesty: (a) the first attempt after a cold broker start fails with *"This is not the correct coordinator for this group"* — wait ~30 s after `docker compose up` before running; (b) the consumer handler in the benchmark is a counter increment, so 3.2k/s is a *pipeline* ceiling, not a promise for handlers that write to databases.

**Reproduce / validate:**
```bash
npm run infra:up            # mongo, redis, postgres, kafka
sleep 30                    # let the group coordinator settle
BENCH_EVENTS=10000 npm run bench:kafka
```
**Pass criteria:** `targetMet: true` (end-to-end ≥ 1,000/s) and `consumerLagAtSnapshot: 0`. **Vary it:** `BENCH_EVENTS=50000`, `BENCH_BATCH=100` — watch produce vs end-to-end diverge; kill the broker mid-run to see failure behaviour (the benchmark itself will fail loudly, by design).

### A.3 Test numbers — how 48 vs 55 happens (validate #6)

**The discovery:** standalone `npm test` gives **48 passed / 7 failed**, all 7 in `tests/wallet.test.js` (balances 0, no ledger entries). Root cause: the wallet suite completes a ride and waits 3 s for Bull to pay — but Bull *workers* are only registered when `server.js` runs (`require('./src/jobs/paymentWorker')`); the tests import `src/app`, which never loads workers, so payment jobs sit in Redis unprocessed. The one earlier 55/55 run happened *accidentally* because a manually started server was consuming the same queues in parallel. With `node server.js` running against the same Mongo/Redis, the identical suite passes **7/7**, and the full suite is **55/55**.

**Why this matters to you:** (1) never quote "55/55" without the condition; the defensible phrasing is *"55 automated tests; 48 pass standalone and the 7 payment/notification integration tests pass when the worker process is running"*; (2) it's a great interview story about hidden inter-process test coupling; (3) the proper fix is importing the workers in the test setup (or extracting worker registration), after which standalone `npm test` should be 55/55 deterministically.

**Reproduce / validate:**
```bash
# terminal 1: local Mongo + Redis up (npm run infra:up), then
node server.js
# terminal 2:
npm test                    # expect 55/55
# kill the server, flush Redis, re-run:
npm test                    # expect 48/55, wallet suite failing on zero balances
npx jest tests/assignmentService.test.js tests/kafkaEvents.test.js --runInBand --forceExit
                            # expect 20/20 anywhere (faked pg/Kafka clients)
```

### A.4 Postgres race number — how it was produced (validate #5)

**Method:** `initPostgresSchema` → `TRUNCATE driver_assignments` → fire **100 concurrent** `assignDriver` calls (`Promise.all`) with *different* rideIds and idempotency keys but the **same** `driverId` → count outcomes → retry the winner's exact call (same idempotency key) → inspect. Each call is `BEGIN → SELECT by key → INSERT → COMMIT` against the partial unique index; losers receive SQLSTATE `23505` on `uq_driver_active_assignment`, translated to `DRIVER_BUSY`.

**Recorded (both runs):** `attempts:100, assigned:1, driverBusy:99` (re-run elapsed 38 ms), idempotent retry → `{assigned:true, duplicate:true}`; verifier output: `driversWithMultipleActiveAssignments:0, ridesWithMultipleActiveAssignments:0, activeAssignments:1`.

**Reproduce / validate:** start Postgres (`npm run infra:up`), then run the same 100-call race against `createAssignmentService({pool})` (the unit test file `tests/assignmentService.test.js` shows the call shape with a fake pool; point it at a real pool for the live version), finishing with:
```bash
POSTGRES_ENABLED=true PGPASSWORD=rydesync_local_dev npm run verify:no-duplicates
```
**Pass criteria:** exactly 1 assigned, the rest `DRIVER_BUSY`, verifier reports two zeroes. **Scale the argument:** raise to 1,000 attempts and multiple API processes — the index, not the process, is what makes the count stay 1; the Redis lock only reduces how many attempts reach the database.

### A.5 Full-stack flow evidence (validate #7)

Boot with `POSTGRES_ENABLED=true PGPASSWORD=rydesync_local_dev KAFKA_ENABLED=true KAFKA_BROKERS=localhost:9092 node server.js` (startup log must show `postgresConnected`, `kafkaTopicsReady`, `kafkaConsumerStarted`, `serverStarted` — the consumer join can take ~30 s on first group creation). Register a rider and driver, driver online, request/respond/advance to `COMPLETED` over HTTP, then:
```sql
SELECT ride_id, driver_id, status FROM driver_assignments ORDER BY created_at DESC LIMIT 3;  -- expect COMPLETED
SELECT event_type, COUNT(*) FROM processed_events GROUP BY 1;  -- RIDE_REQUESTED/MATCHED/ACCEPTED/COMPLETED = 1 each
```
The four counts being exactly 1 is the exactly-once-effects claim made visible. (On the first-ever boot this flow also exposed — and fixed — the missing-topic consumer crash; watch for `kafkaConsumerRestarting` in logs if topics weren't created.)

### A.6 The 2,830 req/s geosearch claim — status and honest re-validation (validate #8, #9)

**Status: unverified, and not reproducible as committed.** Evidence: the figure exists only in an old commit message; the script's thresholds assume HTTP 200s at up to 1,000 VUs; but `src/app.js` has applied a **global 100 requests / 15 min / IP** limiter since Phase 1. Live probe (2026-12-04): 150 rapid `GET /driver/nearby` calls from one IP returned **99×401/51×429** — after the first 100 requests the limiter, not Redis, answers. A 2,830 req/s run therefore could only have happened with the limiter disabled/changed by uncommitted local edits, or against Redis directly — either way, *as committed*, quoting "2,830 req/s at 33 ms median" in an interview is unsafe.

**Honest re-validation protocol (pick one, record which):**
1. **API-level (product truth):** make the limiter env-configurable (`RATE_LIMIT_MAX` in `src/config/env.js`), raise it *only* for the bench run, seed ≥1 online driver and a fresh rider token, then `k6 run -e RIDER_TOKEN=<jwt> load-tests/geosearch-stress.js`. Record `http_reqs/s`, `geosearch_duration` p50/p95/p99, `http_req_failed`, hardware, and Redis/Mongo placement. Expect a far lower ceiling than 2,830 (Express + auth's Redis blacklist `GET` + Mongo user load per request are all in the path).
2. **Redis-level (component truth):** benchmark `GEOSEARCH` directly (`redis-benchmark` with a custom GEOSEARCH command, or a small ioredis loop) with 50k seeded drivers. This isolates the sorted-set claim the architecture actually makes.
Report the result as *"GEOSEARCH sustains X req/s at Y ms p50 (method 1|2, local, N drivers)"* — or drop the number from the resume. The same protocol applies to the old surge/mixed-workload figures.

### A.7 1,000-concurrent-user booking — how to validate the target (validate #11)

`load-tests/concurrent-booking.js` fires 1,000 k6 VUs at `POST /rides/request` against a small driver pool and fails the run if any driverId is matched twice; `npm run verify:no-duplicates` then proves the durable store agrees. **Status: script-ready, not yet executed** (needs a `rider-tokens.json` of test JWTs and the A.6 rate-limit problem solved first — the limiter would 429 the run). Pass criteria: k6 `duplicate_driver_assignments == 0`, no 5xx above threshold, verifier zeroes. Until this runs, the resume-safe claim is the *service-level* one (A.4: 100-way race → 1 winner), not "validated with 1,000 concurrent users".

### A.8 Environment & reproducibility notes (read before quoting anything)

- All measured numbers are **single-laptop, local-Docker** figures (Apple Silicon, Node 22.11, mongo:7.0.14, redis:7.4.1-alpine, postgres:16.4-alpine, apache/kafka:3.9.0 single-node KRaft). They demonstrate orders of magnitude and correctness, not production capacity.
- Variance observed: Kafka end-to-end 3,183–3,201/s (<1%); produce 61.7k–69.4k/s (~11%, laptop scheduling noise). Always quote the end-to-end figure with "≈3.2k".
- Cold-start traps: Kafka group coordinator needs ~30 s after broker start; Socket/Kafka consumer first join ~30 s; rate limiter pollutes any from-localhost HTTP load test; wallet tests need a worker process (A.3).
- Every claim in this document falls into exactly one bucket: **measured & reproduced** (#1–#7, #10), **target** (#11), or **inherited & unverified** (#8–#9). Keep them in those buckets on the resume and in the interview room.

*Document generated from a full source audit of yogireddy21/RydeSync @ `95cc8a4` (plus this file). Claims marked [GAP] are places where documentation/README and code disagree — the code is the truth, and this document follows the code.*




