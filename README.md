# Concert Seat Booking

A zero-dependency Node.js (`>= 22.5`) concert seat booking service with built-in SQLite persistence, automatic hold expiration, and concurrency-safe payments—ensuring every seat is sold to **at most one person** and **nobody pays for a seat they do not get**.

---

## How to Run

**Prerequisites:** Node.js `>= 22.5` (no `npm install` or external database required).

```bash
# 1. Run all 19 unit, concurrency, persistence, and 50k-seat scale tests
node --test test/*.test.js

# 2. Start the server (http://localhost:3000)
node src/index.js
```

Open **http://localhost:3000** for the interactive seat-map UI, live SSE updates, and built-in **100-User Race Simulator**.

### Configuration (Optional Environment Variables)

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP server port |
| `DB_PATH` | `data/booking.db` | SQLite file path (`:memory:` to disable disk persistence) |
| `HOLD_TTL_MS` | `600000` | Hold expiration duration (10 minutes) |
| `CANCEL_GRACE_MS` | `15000` | Grace hold after cancelling before seats return to sale (15 seconds) |
| `PAYMENT_TIMEOUT_MS` | `15000` | Max in-flight payment gateway timeout (15 seconds) |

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

* **Seat States:** `available` → `held` → `sold`
* **Hold States:** `active` (10 min TTL) → `paying` → `completed` | `expired` | `releasing` (15s cancel grace) → `released`
* **Key Guarantees:**
  * **All-or-nothing multi-seat holds:** Partial conflicts fail with `409 SEATS_UNAVAILABLE` and leave zero seats held.
  * **Automatic expiration:** Checked lazily on every read/write and cleaned up in O(active holds) by a 1-second background sweeper.
  * **Payment safety:** Synchronous `active → paying` lock prevents double charges; `Idempotency-Key` prevents duplicate charges on retries; bounded gateway timeouts (`504`) and late settlements trigger automatic refunds (with failed refunds tracked for reconciliation).
  * **SQLite persistence:** Seats, holds, payments, idempotency keys, and pending reconciliations are durably saved in `data/booking.db` using Node's built-in `node:sqlite` in WAL mode.

---

## API Endpoints

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/health` | Health status and service metrics |
| `GET` | `/api/seats` | List seats (`?status=available\|held\|sold`, `section`, `limit`, `offset`) |
| `GET` | `/api/events` | Server-Sent Events (SSE) stream for live seat updates |
| `POST` | `/api/holds` | Atomically hold seats: `{ "userId": "alice", "seatIds": ["A1", "A2"] }` |
| `GET` | `/api/holds/:id` | Check hold status and expiration time |
| `DELETE` | `/api/holds/:id` | Cancel an active hold (`{ "userId": "alice" }`, 15s grace hold) |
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
test/                           # holds, payments, persistence & concurrency/scale tests
```
