import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Lightweight SQLite persistence layer built on Node.js's built-in `node:sqlite`.
 * Keeps SeatStore & PaymentService in-memory for fast reads/concurrency while
 * durably persisting seats, holds, payments, idempotency keys, and pending
 * refund reconciliations across server restarts.
 */
export class SqlitePersistence {
  constructor(dbPath) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS seats (
        id TEXT PRIMARY KEY,
        section TEXT NOT NULL,
        row TEXT NOT NULL,
        number INTEGER NOT NULL,
        price_cents INTEGER NOT NULL,
        status TEXT NOT NULL,
        hold_id TEXT,
        owner_user_id TEXT,
        hold_expires_at INTEGER,
        sold_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS holds (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        seat_ids TEXT NOT NULL,
        total_cents INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        paying_started_at INTEGER,
        payment_id TEXT
      );

      CREATE TABLE IF NOT EXISTS payments (
        id TEXT PRIMARY KEY,
        transaction_id TEXT,
        hold_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        seat_ids TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        status TEXT NOT NULL,
        paid_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        cache_key TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        payment_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_reconciliations (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);

    this._stmts = {
      countSeats: this.db.prepare('SELECT COUNT(*) AS count FROM seats'),
      selectSeats: this.db.prepare('SELECT * FROM seats ORDER BY rowid ASC'),
      selectHolds: this.db.prepare('SELECT * FROM holds'),
      selectPayments: this.db.prepare('SELECT * FROM payments'),
      selectIdempotency: this.db.prepare('SELECT * FROM idempotency_keys'),
      selectReconciliations: this.db.prepare('SELECT * FROM pending_reconciliations'),
      upsertSeat: this.db.prepare(`
        INSERT INTO seats (id, section, row, number, price_cents, status, hold_id, owner_user_id, hold_expires_at, sold_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          hold_id = excluded.hold_id,
          owner_user_id = excluded.owner_user_id,
          hold_expires_at = excluded.hold_expires_at,
          sold_at = excluded.sold_at
      `),
      upsertHold: this.db.prepare(`
        INSERT INTO holds (id, user_id, seat_ids, total_cents, status, created_at, expires_at, paying_started_at, payment_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          expires_at = excluded.expires_at,
          paying_started_at = excluded.paying_started_at,
          payment_id = excluded.payment_id
      `),
      insertPayment: this.db.prepare(`
        INSERT OR REPLACE INTO payments (id, transaction_id, hold_id, user_id, seat_ids, amount_cents, status, paid_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `),
      upsertIdempotency: this.db.prepare(`
        INSERT OR REPLACE INTO idempotency_keys (cache_key, fingerprint, payment_id, expires_at)
        VALUES (?, ?, ?, ?)
      `),
      insertReconciliation: this.db.prepare(`
        INSERT OR REPLACE INTO pending_reconciliations (id, payload, created_at)
        VALUES (?, ?, ?)
      `),
      deleteReconciliation: this.db.prepare('DELETE FROM pending_reconciliations WHERE id = ?'),
    };
  }

  _inTransaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Hydrates in-memory stores from SQLite if data exists, or seeds initial seats.
   */
  loadInto(seatStore, paymentService) {
    const { count } = this._stmts.countSeats.get();
    if (count === 0) {
      this._inTransaction(() => {
        for (const seat of seatStore.seats.values()) {
          this._stmts.upsertSeat.run(
            seat.id,
            seat.section,
            seat.row,
            seat.number,
            seat.priceCents,
            seat.status,
            seat.holdId,
            seat.ownerUserId,
            seat.holdExpiresAt,
            seat.soldAt
          );
        }
      });
      return;
    }

    // Hydrate seats
    seatStore.seats.clear();
    seatStore.summary = { total: 0, available: 0, held: 0, sold: 0 };
    for (const row of this._stmts.selectSeats.all()) {
      const seat = {
        id: row.id,
        section: row.section,
        row: row.row,
        number: row.number,
        priceCents: row.price_cents,
        status: row.status,
        holdId: row.hold_id,
        ownerUserId: row.owner_user_id,
        holdExpiresAt: row.hold_expires_at,
        soldAt: row.sold_at,
      };
      seatStore.seats.set(seat.id, seat);
      seatStore.summary.total += 1;
      seatStore.summary[seat.status] += 1;
    }

    // Hydrate holds and activeHolds index
    seatStore.holds.clear();
    seatStore.activeHolds.clear();
    for (const row of this._stmts.selectHolds.all()) {
      const hold = {
        id: row.id,
        userId: row.user_id,
        seatIds: JSON.parse(row.seat_ids),
        totalCents: row.total_cents,
        status: row.status,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        payingStartedAt: row.paying_started_at,
        paymentId: row.payment_id,
      };
      seatStore.holds.set(hold.id, hold);
      if (hold.status === 'active' || hold.status === 'paying' || hold.status === 'releasing') {
        seatStore.activeHolds.set(hold.id, hold);
      }
    }

    // Hydrate payments
    paymentService.payments.clear();
    for (const row of this._stmts.selectPayments.all()) {
      paymentService.payments.set(row.id, {
        id: row.id,
        transactionId: row.transaction_id,
        holdId: row.hold_id,
        userId: row.user_id,
        seatIds: JSON.parse(row.seat_ids),
        amountCents: row.amount_cents,
        status: row.status,
        paidAt: row.paid_at,
      });
    }

    // Hydrate idempotency cache
    paymentService.idempotencyCache.clear();
    const now = paymentService.clock();
    for (const row of this._stmts.selectIdempotency.all()) {
      if (row.expires_at <= now) continue;
      const payment = paymentService.payments.get(row.payment_id);
      if (payment) {
        paymentService.idempotencyCache.set(row.cache_key, {
          payment,
          fingerprint: row.fingerprint,
          expiresAt: row.expires_at,
        });
      }
    }

    // Hydrate pending refund reconciliations
    paymentService.pendingReconciliations.clear();
    for (const row of this._stmts.selectReconciliations.all()) {
      paymentService.pendingReconciliations.set(row.id, JSON.parse(row.payload));
    }
  }

  _upsertHoldRow(hold) {
    if (!hold) return;
    this._stmts.upsertHold.run(
      hold.id,
      hold.userId,
      JSON.stringify(hold.seatIds),
      hold.totalCents,
      hold.status,
      hold.createdAt,
      hold.expiresAt,
      hold.payingStartedAt ?? null,
      hold.paymentId ?? null
    );
  }

  /**
   * Subscribes to SeatStore and PaymentService domain events to persist every mutation.
   */
  attach(seatStore, paymentService) {
    const syncHold = ({ hold }) => {
      if (hold) {
        this._upsertHoldRow(seatStore.holds.get(hold.id) ?? hold);
      }
    };

    seatStore.on('hold:created', syncHold);
    seatStore.on('hold:released', syncHold);
    seatStore.on('hold:expired', syncHold);
    seatStore.on('hold:completed', syncHold);

    seatStore.on('seats:updated', ({ seatIds }) => {
      this._inTransaction(() => {
        for (const seatId of seatIds || []) {
          const seat = seatStore.seats.get(seatId);
          if (seat) {
            this._stmts.upsertSeat.run(
              seat.id,
              seat.section,
              seat.row,
              seat.number,
              seat.priceCents,
              seat.status,
              seat.holdId,
              seat.ownerUserId,
              seat.holdExpiresAt,
              seat.soldAt
            );
            if (seat.holdId) {
              this._upsertHoldRow(seatStore.holds.get(seat.holdId));
            }
          }
        }
      });
    });

    paymentService.on('payment:succeeded', ({ payment, idempotency }) => {
      this._inTransaction(() => {
        this._stmts.insertPayment.run(
          payment.id,
          payment.transactionId,
          payment.holdId,
          payment.userId,
          JSON.stringify(payment.seatIds),
          payment.amountCents,
          payment.status,
          payment.paidAt
        );
        if (idempotency) {
          this._stmts.upsertIdempotency.run(
            idempotency.cacheKey,
            idempotency.fingerprint,
            payment.id,
            idempotency.expiresAt
          );
        }
      });
    });

    paymentService.on('refund:reconciliation_queued', ({ reconciliation }) => {
      this._stmts.insertReconciliation.run(
        reconciliation.id,
        JSON.stringify(reconciliation),
        reconciliation.createdAt
      );
    });

    paymentService.on('refund:reconciled', ({ reconciliation }) => {
      this._stmts.deleteReconciliation.run(reconciliation.id);
    });
  }

  close() {
    if (this.db) {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {}
      this.db.close();
      this.db = null;
    }
  }
}
