# CEX-v2 — Centralized Exchange Backend

An event-driven exchange backend built from scratch using **Bun, TypeScript, Express, PostgreSQL, Redis and BullMQ**. It implements limit order matching, price-time priority, wallet balances, fund reservation, trade settlement and asynchronous cancellation.

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white) ![Bun](https://img.shields.io/badge/Runtime-Bun-black?logo=bun) ![Tests](https://img.shields.io/badge/Integration_tests-36_passed-brightgreen)

> Educational and portfolio project. Deposits are simulated; this is not a production financial exchange.

## Features

- JWT authentication with Argon2 password hashing and HttpOnly cookies.
- Asynchronous limit BUY and SELL orders using BullMQ.
- Redis-backed order books and available/locked balances.
- Atomic fund reservation using Lua and order processing markers.
- Price-time priority (FIFO), full and partial fills, and multi-price-level matching.
- Settlement at the resting order price, including price improvement refunds.
- Queue-driven cancellation and refund of remaining locked assets.
- PostgreSQL transactions for fill creation and order updates.
- 36 passing integration tests with 189 assertions across two suites.

## Architecture

```mermaid
flowchart LR
    Client --> API[Express API]
    API --> DB[(PostgreSQL)]
    API --> Redis[(Redis)]
    API --> Queue[BullMQ order-queue]
    Queue --> Engine[Matching Engine]
    Engine --> DB
    Engine --> Redis
```

The API validates requests, persists orders and queues work. A separate matching engine processes placement and cancellation jobs sequentially. PostgreSQL stores users, stocks, orders and fills; Redis stores balances, active order books and processing markers. BullMQ uses Redis for its queue storage.

```mermaid
sequenceDiagram
    actor Client
    participant API as Express API
    participant DB as PostgreSQL
    participant Q as BullMQ
    participant E as Engine
    participant R as Redis
    Client->>API: POST /order
    API->>R: Preliminary balance check
    API->>DB: Create PENDING order
    API->>Q: Enqueue process-order
    API-->>Client: 202 Accepted
    Q->>E: Consume job
    E->>DB: Verify persisted order
    E->>R: Atomic fund reservation
    alt Insufficient funds
        E->>DB: Mark REJECTED
        E->>R: Set DONE marker
    else Funds reserved
        E->>DB: Mark OPEN
        loop While crossing orders exist
            E->>R: Find best resting order (FIFO)
            E->>DB: Transaction: fills and order updates
            E->>R: Settle balances and update resting order
        end
        E->>R: Park unmatched quantity, if any
        E->>R: Set DONE marker
    end
```

## Engineering Evolution

| CEX-v1 | CEX-v2 |
| --- | --- |
| In-process order book | Redis sorted sets |
| Synchronous matching | Separate BullMQ worker |
| Multiple independent database writes | Transactional fill and order updates |
| Order book lost on process restart | Order book survives engine restart while Redis state remains intact |
| Basic matching and locking | Atomic reservation, FIFO, price improvement and serialized cancellation |

## Core Mechanics

### 1. Atomic fund reservation

The engine verifies the queue payload against the persisted PENDING order. A Lua script checks available funds, moves the required amount into the locked balance and creates a PROCESSING marker in one Redis operation. Insufficient funds cause the order to be rejected. BUY orders reserve INR; SELL orders reserve shares.

### 2. Price-time priority

Redis sorted sets store orders by price. The best bid is the highest price and the best ask is the lowest price. Members use a zero-padded sequence followed by the order ID, so the oldest resting order at a given price is selected first on either side.

### 3. Matching and settlement

The engine repeatedly matches against the best opposing order while prices cross and quantity remains. Each trade creates two fill records and updates both orders inside a PostgreSQL transaction. Redis settlement updates balances and the resting order. Unmatched incoming quantity is added to the order book only after matching.

**Example: BUY 10 AXS at 105 against a resting SELL 10 AXS at 100.**

| Operation | Amount |
| --- | ---: |
| Buyer reserves INR | 1,050 |
| Trade value | 1,000 |
| Buyer receives price improvement refund | 50 |
| Buyer receives shares | 10 |
| Seller receives INR | 1,000 |

Prices, quantities and wallet amounts are represented as integers in this implementation.

### 4. Processing markers and failure handling

`engine:order:<orderId>` transitions from `PROCESSING` to `DONE`. A completed job is skipped on redelivery; an existing PROCESSING marker requires reconciliation. The worker pauses on caught failures in critical processing sections rather than blindly retrying partially executed financial operations. This is not an exactly-once or cross-database atomicity guarantee.

### 5. Cancellation

The API checks ownership and order status, then queues a `cancel-order` job. The same worker rechecks eligibility and remaining quantity, refunds locked assets, removes the resting order and updates PostgreSQL to CANCELLED. Placement and cancellation are serialized when one worker instance is running.

## Technology Stack

| Layer | Technology |
| --- | --- |
| Runtime | Bun |
| API | Express, TypeScript |
| Database | PostgreSQL (Neon), Prisma ORM |
| In-memory store | Redis, ioredis |
| Background jobs | BullMQ |
| Authentication | Argon2, JWT (HS256), HttpOnly cookies |
| Validation | Zod |
| Testing | Bun test runner |

## Project Structure

```text
cex-v2/
├── backend/
│   ├── api.ts
│   ├── auth.routes.ts
│   ├── exchange.routes.ts
│   ├── db.ts
│   ├── middleware.ts
│   ├── schema.ts
│   ├── seed.ts
│   ├── auth.test.ts
│   └── engine.test.ts
├── engine/
│   └── index.ts
├── packages/
│   ├── prisma/
│   │   ├── schema.prisma
│   │   └── migrations/
│   └── generated/prisma/
├── prisma7.config.ts
├── package.json
└── README.md
```

## Database and Redis Models

| PostgreSQL model | Purpose |
| --- | --- |
| User | Credentials and ownership |
| Stock | Unique tradable symbols |
| Order | Limit price, quantity, filled quantity and status |
| Fill | Executed trade records for each order side |

Order statuses: `PENDING`, `OPEN`, `PARTIALLY_FILLED`, `FILLED`, `CANCELLED`, `REJECTED`.

| Redis key | Purpose |
| --- | --- |
| `balance:<userId>` | Available and locked asset balances |
| `orderBook:<symbol>:bids` | BUY sorted set |
| `orderBook:<symbol>:asks` | SELL sorted set |
| `order:<orderId>` | Resting order hash |
| `engine:order:<orderId>` | Processing marker |
| `engine:order-sequence` | FIFO sequence counter |

## API Reference

Base URL: `http://localhost:3001`

All exchange endpoints require the JWT cookie issued by `/signin`.

| Method | Endpoint | Purpose | Success |
| --- | --- | --- | --- |
| POST | `/signup` | Register user | 200 |
| POST | `/signin` | Authenticate and issue cookie | 200 |
| POST | `/onramp` | Simulate INR or USD deposit | 200 |
| POST | `/order` | Submit limit order | 202 |
| DELETE | `/order/:orderId` | Request cancellation | 202 (200 if already cancelled) |
| GET | `/depth/:symbol` | Top five orders on each side | 200 |
| GET | `/orders` | User's orders | 200 |
| GET | `/fills` | User's fills | 200 |
| GET | `/balance` | Available and locked balances | 200 |

A 202 response confirms submission, not completed matching or cancellation. Check `/orders` for the resulting status. A 503 submission response may require reconciliation before retrying.

## Local Setup

### Prerequisites

- Bun (tested with v1.4.4)
- PostgreSQL (local or Neon)
- Redis

Install dependencies from the project root:

```bash
bun install
```

Create a root `.env` file with your own values:

```dotenv
DATABASE_URL="postgresql://USER:PASSWORD@HOST/DB?sslmode=verify-full"
DIRECT_URL="postgresql://USER:PASSWORD@HOST/DB?sslmode=verify-full"
REDIS_URL="redis://localhost:6379"
JWT_SECRET="replace-with-a-long-random-secret"
NODE_ENV="development"
```

The PostgreSQL URLs above are examples for a TLS-enabled database such as Neon. Use the appropriate connection settings for your database. Never commit real credentials.

Apply migrations and generate the Prisma client:

```bash
bunx prisma migrate dev --config prisma7.config.ts
bunx prisma generate --config prisma7.config.ts
bunx tsc --noEmit
```

Start Redis if it is not already running (Ubuntu example):

```bash
sudo service redis-server start
redis-cli ping
```

Run the API and engine in separate terminals from the root:

```bash
# Terminal 1 — API (port 3001)
bun run backend/api.ts
```

```bash
# Terminal 2 — Matching engine (one instance only)
bun run engine/index.ts
```

The API seeds AXS, GGL and AMZ stocks on startup. Use a fresh development Redis instance for this version; legacy order book entries are not compatible with the sequence-based format.

## Example API Workflow

Use Postman or another HTTP client with cookie support.

1. `POST /signup` and `POST /signin` with the same credentials:

   ```json
   { "username": "alice", "password": "password123" }
   ```

2. Retain the signin cookie and call `POST /onramp`:

   ```json
   { "amount": 10000, "currency": "INR" }
   ```

3. Submit `POST /order`:

   ```json
   {
     "stockSymbol": "AXS",
     "side": "BUY",
     "type": "limit",
     "price": 100,
     "quantity": 10
   }
   ```

4. On an empty opposing book, wait for OPEN status using `/orders`. `/balance` should show 9,000 available INR and 1,000 locked INR; `/depth/AXS` should show the bid.
5. Cancel the open order using `DELETE /order/:orderId`. Wait for CANCELLED and verify the refund.

For matching demonstrations, use the integration suite below. It credits isolated test sellers with shares directly in Redis because there is no share deposit endpoint.

## Integration Testing

Run against a dedicated development/test PostgreSQL database and Redis instance with the API and one engine worker running.

```bash
bun test backend/auth.test.ts --timeout 30000
bun test backend/engine.test.ts --timeout 30000
```

### Recorded results

| Suite | Passed | Failed | Assertions | Duration |
| --- | ---: | ---: | ---: | ---: |
| Authentication | 14 | 0 | 25 | 8.69 s |
| Exchange engine | 22 | 0 | 164 | 89.38 s |
| **Total** | **36** | **0** | **189** | **98.07 s** |

The suites verify authentication, validation, insufficient balances, fund locking, full and partial matching, multi-level matching, SELL-side FIFO, highest bid priority, price improvement, cancellation, duplicate cancellation, user data isolation, order book depth and final locked balance checks.

Tests are sequential, use unique test users and a unique stock, and retain test records for inspection. The results above are from the successful local runs, not a live CI status.

## Limitations and Future Improvements

- Limit orders only; no market orders or real payment integration.
- One engine worker instance; horizontal scaling is not implemented.
- Redis and PostgreSQL do not share an atomic transaction. Partial failures and uncertain queue submissions may require manual reconciliation.
- No automatic cold-start order book rebuild or complete balance recovery after Redis data loss.
- Duplicate job delivery, concurrent request stress tests and crash recovery have not been tested.
- Integer validation exists, but cumulative balance overflow needs additional protection.
- Depth returns individual orders rather than aggregated price levels; equal-price bid display order may differ from matching FIFO.
- Frontend, metrics and monitoring are future enhancements.
