# Concert Seat Booking

A zero-dependency Node.js (`>= 18`, SQLite persistence on Node `>= 22.5` via built-in `node:sqlite`) concert seat booking service that lets users view available seats, hold seats with automatic expiration, and pay safely under high concurrency—ensuring every seat is sold to **at most one person** and **nobody pays for a seat they do not get**.

---

## Design Note: 50,000 Seats & 500,000 Users in 10 Minutes

* **Edge Virtual Waiting Room:** Absorb the opening traffic spike at the CDN/edge using a token-bucket waiting room (e.g., Redis sorted-set queue) to admit buyers at a steady rate and protect core services.
* **Cached Seat Map & Live Updates:** Serve the 50,000-seat availability map from Redis/CDN caches refreshed every ~500ms–1s (plus SSE/WebSockets for live deltas), handling heavy read traffic in memory without hitting the primary database.
* **Atomic Multi-Seat Holds in Redis:** Use a single-round-trip Redis Lua script (sharded by `showId`, with sorted seat IDs) to acquire all-or-nothing holds with native millisecond TTLs and zero deadlocks.
* **PostgreSQL Source of Truth:** Persist confirmed bookings in PostgreSQL with a `UNIQUE (show_id, seat_id)` constraint and conditional state updates (`WHERE status = 'held' AND hold_id = $2`), making double-selling impossible across replicas.
* **Idempotent, Timeout-Safe Payments:** Lock holds into `paying` before calling the payment gateway with an `Idempotency-Key`, verify hold ownership before finalizing, and auto-refund (or queue for reconciliation) if a slow gateway settles after hold expiry.
* **O(Active Holds) Expiry Sweeper:** Release abandoned holds via lazy checks on reads/writes plus background delay-queue/keyspace sweepers so cleanup scales with active holds rather than total venue size.

---

## How It Works

* **Seat States:** `available` → `held` → `sold` (expired or released holds return to `available`).
* **Hold States:** `active` → `paying` → `completed` | `expired` | `released` (default hold TTL: 10 minutes, configurable via `HOLD_TTL_MS`).
* **Key Guarantees:**
  * **All-or-nothing multi-seat holds:** Partial conflicts fail with `409 SEATS_UNAVAILABLE` and leave zero seats held.
  * **Automatic expiration:** Checked lazily on every read/write and cleaned up in O(active holds) by a background sweeper.
  * **Payment safety:** Synchronous `active → paying` lock prevents double charges; `Idempotency-Key` prevents duplicate charges on retries; bounded gateway timeouts (`504`) and late settlements trigger automatic refunds (with failed refunds tracked for reconciliation).
  * **SQLite persistence:** Seats, holds, payments, idempotency keys, and pending refund reconciliations are durably saved in `data/booking.db` (configurable via `DB_PATH`) using Node's built-in `node:sqlite` in WAL mode.

---

## Quick Start

```bash
# Run all 17 unit, concurrency, and 50,000-seat scale tests
node --test test/*.test.js

# Start the server (default: http://localhost:3000)
node src/index.js
```

Open **http://localhost:3000** for the interactive seat map UI and built-in 100-user race simulator.

### Configuration (Environment Variables)

## API Endpoints

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/health` | Health status and service metrics |
| `GET` | `/api/seats` | List seats (optional `?status=available\|held\|sold`, `section`, `limit`, `offset`) |
| `GET` | `/api/events` | Server-Sent Events (SSE) stream for live seat updates |
| `POST` | `/api/holds` | Atomically hold seats: `{ "userId": "alice", "seatIds": ["A1", "A2"] }` |
| `GET` | `/api/holds/:id` | Check hold status and expiration time |
| `DELETE` | `/api/holds/:id` | Release an active hold early (`{ "userId": "alice" }`) |
| `POST` | `/api/payments` | Pay for a hold (`{ "holdId": "...", "userId": "alice" }`, optional `Idempotency-Key` header) |
| `GET` | `/api/reconciliations` | List any failed auto-refunds pending reconciliation |

---

## Project Structure

```text
src/
├── config.js                   # Venue layout (96 default / 50k scale) & env config
├── index.js                    # Server entrypoint & graceful shutdown
├── server.js                   # HTTP server & SSE connection management
├── domain/
│   ├── errors.js               # Canonical error codes & BookingError
│   └── seatStore.js            # Seat inventory, atomic holds, O(active) expiry
├── services/
│   ├── paymentService.js       # Idempotency, timeouts, auto-refunds & reconciliation
│   └── bookingService.js       # Unified service facade & metrics
├── persistence/
│   └── sqliteStore.js          # Built-in node:sqlite WAL persistence across restarts
└── http/
    ├── middleware.js           # Request ID, JSON parsing, rate limiting, logging
    └── router.js               # REST routes & SSE /api/events
public/index.html               # Interactive Red/White/Black seat-map UI
test/                           # holds, payments, and concurrency/scale test suites
```
