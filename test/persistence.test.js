import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BookingService } from '../src/services/bookingService.js';

describe('SQLite persistence across restarts', () => {
  it('persists seats, active holds, sold bookings, and idempotency keys across BookingService restarts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'concert-booking-db-'));
    const dbPath = path.join(tmpDir, 'booking.db');
    let now = 1_000_000;
    let chargeCalls = 0;

    const gateway = {
      async charge() {
        chargeCalls += 1;
        return { transactionId: `tx_${chargeCalls}` };
      },
      async refund() {
        return { refundId: 'rf_1' };
      },
    };

    try {
      // Session 1: Hold and pay A1, hold A2 without paying yet
      const s1 = new BookingService({
        dbPath,
        holdTtlMs: 600_000,
        clock: () => now,
        paymentGateway: gateway,
      });

      const paidHold = s1.createHold({ userId: 'alice', seatIds: ['A1'] });
      const { payment } = await s1.payHold({
        holdId: paidHold.id,
        userId: 'alice',
        idempotencyKey: 'alice-order-1',
      });
      assert.equal(payment.status, 'succeeded');

      const pendingHold = s1.createHold({ userId: 'bob', seatIds: ['A2'] });
      s1.close();

      // Session 2: Restart BookingService pointing to the same SQLite file
      const s2 = new BookingService({
        dbPath,
        holdTtlMs: 600_000,
        clock: () => now,
        paymentGateway: gateway,
      });

      const summary = s2.getSummary();
      assert.deepEqual(summary, { total: 96, available: 94, held: 1, sold: 1 });

      const seats = s2.listSeats().seats;
      assert.equal(seats.find((s) => s.id === 'A1').status, 'sold');
      assert.equal(seats.find((s) => s.id === 'A2').status, 'held');

      // Idempotency key survives restart without charging gateway again
      const replay = await s2.payHold({
        holdId: paidHold.id,
        userId: 'alice',
        idempotencyKey: 'alice-order-1',
      });
      assert.equal(replay.replayed, true);
      assert.equal(replay.payment.id, payment.id);
      assert.equal(chargeCalls, 1);

      // Persisted active hold still expires on time after restart
      now += 600_000;
      const expiredCount = s2.expireStaleHolds();
      assert.equal(expiredCount, 1);
      assert.equal(s2.getHold(pendingHold.id).status, 'expired');
      assert.equal(s2.getSummary().available, 95);
      s2.close();

      // Session 3: Verify expired release persisted to SQLite
      const s3 = new BookingService({
        dbPath,
        holdTtlMs: 600_000,
        clock: () => now,
        paymentGateway: gateway,
      });
      assert.deepEqual(s3.getSummary(), { total: 96, available: 95, held: 0, sold: 1 });
      s3.close();
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  });
});
