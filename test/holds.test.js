import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BookingService } from '../src/services/bookingService.js';
import { createApp } from '../src/server.js';
import { ERROR_CODES } from '../src/domain/errors.js';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function startTestServer(service, options = {}) {
  const server = createApp(service, { logger: false, rateLimit: false, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function jsonRequest(baseUrl, path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, headers: res.headers, data };
}

describe('Holds: atomicity, validation, expiration, ownership & filtering', () => {
  it('enforces multi-seat hold atomicity and returns conflict details on partial conflict', async () => {
    const service = new BookingService({ holdTtlMs: 60_000 });
    const app = await startTestServer(service);

    try {
      const holdA = await jsonRequest(app.baseUrl, '/api/holds', {
        method: 'POST',
        body: { userId: 'alice', seatIds: ['A2'] },
      });
      assert.equal(holdA.status, 201);
      assert.deepEqual(holdA.data.hold.seatIds, ['A2']);

      const conflictRes = await jsonRequest(app.baseUrl, '/api/holds', {
        method: 'POST',
        body: { userId: 'bob', seatIds: ['A1', 'A2', 'A3'] },
      });
      assert.equal(conflictRes.status, 409);
      assert.equal(conflictRes.data.error.code, ERROR_CODES.SEATS_UNAVAILABLE);
      assert.deepEqual(conflictRes.data.error.details.conflicts, [
        { seatId: 'A2', status: 'held' },
      ]);

      // Zero partial holds: A1 and A3 must remain available
      const seatsRes = await jsonRequest(app.baseUrl, '/api/seats?section=VIP');
      assert.equal(seatsRes.status, 200);
      const byId = new Map(seatsRes.data.seats.map((s) => [s.id, s]));
      assert.equal(byId.get('A1').status, 'available');
      assert.equal(byId.get('A2').status, 'held');
      assert.equal(byId.get('A3').status, 'available');
      assert.deepEqual(seatsRes.data.summary, {
        total: 96,
        available: 95,
        held: 1,
        sold: 0,
      });
      assert.equal(service.getMetrics().activeHoldsCount, 1);
    } finally {
      await app.close();
    }
  });

  it('validates userId, seatIds, maxSeatsPerHold, missing seats, and deduplicates seat IDs', async () => {
    const service = new BookingService({ maxSeatsPerHold: 3 });
    const app = await startTestServer(service);

    try {
      // Missing / empty userId -> 400 INVALID_USER
      for (const badUser of [undefined, null, '', '   ', 123]) {
        const res = await jsonRequest(app.baseUrl, '/api/holds', {
          method: 'POST',
          body: { userId: badUser, seatIds: ['A1'] },
        });
        assert.equal(res.status, 400);
        assert.equal(res.data.error.code, ERROR_CODES.INVALID_USER);
      }

      // Empty / non-array / blank-item seatIds -> 400 INVALID_SEATS
      for (const badSeats of [undefined, null, 'A1', [], ['A1', ''], ['   ']]) {
        const res = await jsonRequest(app.baseUrl, '/api/holds', {
          method: 'POST',
          body: { userId: 'alice', seatIds: badSeats },
        });
        assert.equal(res.status, 400);
        assert.equal(res.data.error.code, ERROR_CODES.INVALID_SEATS);
      }

      // Exceeding maxSeatsPerHold -> 400 TOO_MANY_SEATS
      const tooMany = await jsonRequest(app.baseUrl, '/api/holds', {
        method: 'POST',
        body: { userId: 'alice', seatIds: ['A1', 'A2', 'A3', 'A4'] },
      });
      assert.equal(tooMany.status, 400);
      assert.equal(tooMany.data.error.code, ERROR_CODES.TOO_MANY_SEATS);

      // Nonexistent seat -> 404 SEAT_NOT_FOUND (with no partial hold on A1)
      const notFound = await jsonRequest(app.baseUrl, '/api/holds', {
        method: 'POST',
        body: { userId: 'alice', seatIds: ['A1', 'Z99'] },
      });
      assert.equal(notFound.status, 404);
      assert.equal(notFound.data.error.code, ERROR_CODES.SEAT_NOT_FOUND);
      assert.equal(service.getSummary().held, 0);

      // Duplicate seat IDs in same request are deduplicated before maxSeatsPerHold & pricing
      const deduped = await jsonRequest(app.baseUrl, '/api/holds', {
        method: 'POST',
        body: { userId: 'alice', seatIds: ['B2', ' A1 ', 'B2', 'A1'] },
      });
      assert.equal(deduped.status, 201);
      assert.deepEqual(deduped.data.hold.seatIds, ['A1', 'B2']);
      assert.equal(deduped.data.hold.totalCents, 50_000);
    } finally {
      await app.close();
    }
  });

  it('expires holds lazily on reads/writes and via O(active holds) sweeper without leaking activeHoldsCount', async () => {
    let now = 1_000_000;
    const service = new BookingService({
      holdTtlMs: 5_000,
      cancelGraceMs: 0,
      clock: () => now,
    });

    // 1. Lazy expiry on read: listSeats()
    const hold1 = service.createHold({ userId: 'u1', seatIds: ['A1'] });
    assert.equal(service.getMetrics().activeHoldsCount, 1);
    now += 5_000;
    const listed = service.listSeats({ section: 'VIP' });
    assert.equal(listed.seats.find((s) => s.id === 'A1').status, 'available');
    assert.equal(listed.summary.held, 0);
    assert.equal(service.getMetrics().activeHoldsCount, 0);
    assert.equal(service.getHold(hold1.id).status, 'expired');

    // 2. Lazy expiry on read: getHold()
    const hold2 = service.createHold({ userId: 'u2', seatIds: ['A2'] });
    assert.equal(service.getMetrics().activeHoldsCount, 1);
    now += 5_000;
    const fetchedHold2 = service.getHold(hold2.id);
    assert.equal(fetchedHold2.status, 'expired');
    assert.equal(service.getMetrics().activeHoldsCount, 0);
    assert.equal(service.getSummary().available, 96);

    // 3. Lazy expiry on write: createHold() reclaims expired seat
    service.createHold({ userId: 'u3', seatIds: ['A3'] });
    now += 5_000;
    const hold3b = service.createHold({ userId: 'u4', seatIds: ['A3'] });
    assert.equal(hold3b.status, 'active');
    assert.equal(hold3b.userId, 'u4');

    // 4. Lazy expiry on write: payHold() rejects expired hold
    now += 5_000;
    await assert.rejects(
      () => service.payHold({ holdId: hold3b.id, userId: 'u4' }),
      (err) => err.status === 410 && err.code === ERROR_CODES.HOLD_EXPIRED
    );
    assert.equal(service.getMetrics().activeHoldsCount, 0);

    // 5. O(active holds) background sweeper expireStaleHolds()
    const updatedEvents = [];
    service.on('seats:updated', (evt) => updatedEvents.push(evt));

    service.createHold({ userId: 'u5', seatIds: ['B1'] });
    service.createHold({ userId: 'u6', seatIds: ['B2', 'B3'] });
    assert.equal(service.getMetrics().activeHoldsCount, 2);

    now += 5_000;
    const swept = service.expireStaleHolds();
    assert.equal(swept, 2);
    assert.equal(service.getMetrics().activeHoldsCount, 0);
    assert.equal(service.getSummary().held, 0);
    assert.equal(service.getSummary().available, 96);
    const expiryEvent = updatedEvents.find((e) => e.reason === 'hold:expired');
    assert.ok(expiryEvent);
    assert.deepEqual(expiryEvent.seatIds.sort(), ['B1', 'B2', 'B3']);

    // 6. activeHoldsCount drops to 0 after release & completion too, while totalHoldsCount accumulates
    const toRelease = service.createHold({ userId: 'u7', seatIds: ['C1'] });
    const toComplete = service.createHold({ userId: 'u8', seatIds: ['C2'] });
    assert.equal(service.getMetrics().activeHoldsCount, 2);

    service.releaseHold({ holdId: toRelease.id, userId: 'u7' });
    await service.payHold({ holdId: toComplete.id, userId: 'u8', idempotencyKey: 'k-c2' });

    const metrics = service.getMetrics();
    assert.equal(metrics.activeHoldsCount, 0);
    assert.equal(metrics.totalHoldsCount, 8);
    assert.equal(metrics.summary.sold, 1);
  });

  it('runs background interval sweeper cleanly and releases expired holds', async () => {
    const service = new BookingService({ holdTtlMs: 30, sweepIntervalMs: 15 });
    service.startSweeper(15);

    try {
      const hold = service.createHold({ userId: 'alice', seatIds: ['D1'] });
      assert.equal(service.getSummary().held, 1);

      await new Promise((resolve) => setTimeout(resolve, 90));
      assert.equal(service.getMetrics().activeHoldsCount, 0);
      assert.equal(service.getSummary().held, 0);
      assert.equal(service.getHold(hold.id).status, 'expired');
    } finally {
      service.stopSweeper();
    }
  });

  it('enforces hold release ownership and forbids releasing paying or completed holds', async () => {
    const chargeGate = createDeferred();
    const service = new BookingService({
      holdTtlMs: 60_000,
      cancelGraceMs: 0,
      paymentGateway: {
        async charge({ holdId, userId, amountCents }) {
          await chargeGate.promise;
          return { transactionId: 'tx_1', holdId, userId, amountCents };
        },
        async refund({ transactionId, amountCents, reason }) {
          return { refundId: 'rf_1', transactionId, amountCents, reason };
        },
      },
    });
    const app = await startTestServer(service);

    try {
      const holdRes = await jsonRequest(app.baseUrl, '/api/holds', {
        method: 'POST',
        body: { userId: 'alice', seatIds: ['A1', 'A2'] },
      });
      const holdId = holdRes.data.hold.id;

      // Non-owner rejected -> 403 FORBIDDEN
      const nonOwner = await jsonRequest(app.baseUrl, `/api/holds/${holdId}`, {
        method: 'DELETE',
        body: { userId: 'bob' },
      });
      assert.equal(nonOwner.status, 403);
      assert.equal(nonOwner.data.error.code, ERROR_CODES.FORBIDDEN);

      // Missing userId rejected -> 403 FORBIDDEN
      const missingUser = await jsonRequest(app.baseUrl, `/api/holds/${holdId}`, {
        method: 'DELETE',
      });
      assert.equal(missingUser.status, 403);
      assert.equal(missingUser.data.error.code, ERROR_CODES.FORBIDDEN);

      // Owner can release -> 200
      const released = await jsonRequest(app.baseUrl, `/api/holds/${holdId}`, {
        method: 'DELETE',
        body: { userId: 'alice' },
      });
      assert.equal(released.status, 200);
      assert.equal(released.data.hold.status, 'released');
      assert.equal(service.getSummary().available, 96);

      // Create another hold and start payment so it enters 'paying'
      const hold2Res = await jsonRequest(app.baseUrl, '/api/holds', {
        method: 'POST',
        body: { userId: 'alice', seatIds: ['A3'] },
      });
      const hold2Id = hold2Res.data.hold.id;

      const payPromise = jsonRequest(app.baseUrl, '/api/payments', {
        method: 'POST',
        body: { holdId: hold2Id, userId: 'alice' },
      });

      // Wait a tick for payHold to reach gateway await
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Cannot release paying hold -> 409 PAYMENT_IN_PROGRESS
      const releasePaying = await jsonRequest(app.baseUrl, `/api/holds/${hold2Id}`, {
        method: 'DELETE',
        headers: { 'X-User-Id': 'alice' },
      });
      assert.equal(releasePaying.status, 409);
      assert.equal(releasePaying.data.error.code, ERROR_CODES.PAYMENT_IN_PROGRESS);

      // Complete payment
      chargeGate.resolve();
      const paid = await payPromise;
      assert.equal(paid.status, 201);

      // Cannot release completed hold -> 409 HOLD_ALREADY_PAID
      const releaseCompleted = await jsonRequest(app.baseUrl, `/api/holds/${hold2Id}?userId=alice`, {
        method: 'DELETE',
      });
      assert.equal(releaseCompleted.status, 409);
      assert.equal(releaseCompleted.data.error.code, ERROR_CODES.HOLD_ALREADY_PAID);
    } finally {
      chargeGate.resolve();
      await app.close();
    }
  });

  it('supports seat filtering by status & section and offset/limit pagination', async () => {
    const service = new BookingService({ holdTtlMs: 60_000 });
    const app = await startTestServer(service);

    try {
      service.createHold({ userId: 'u1', seatIds: ['A1', 'A2'] });
      const holdC = service.createHold({ userId: 'u2', seatIds: ['C1'] });
      await service.payHold({ holdId: holdC.id, userId: 'u2' });

      // Filter by status=held
      const heldRes = await jsonRequest(app.baseUrl, '/api/seats?status=held');
      assert.equal(heldRes.status, 200);
      assert.deepEqual(
        heldRes.data.seats.map((s) => s.id),
        ['A1', 'A2']
      );

      // Filter by status=sold
      const soldRes = await jsonRequest(app.baseUrl, '/api/seats?status=sold');
      assert.equal(soldRes.status, 200);
      assert.deepEqual(
        soldRes.data.seats.map((s) => s.id),
        ['C1']
      );

      // Filter by section=VIP & status=available + pagination
      const page1 = await jsonRequest(
        app.baseUrl,
        '/api/seats?section=VIP&status=available&limit=5&offset=0'
      );
      const page2 = await jsonRequest(
        app.baseUrl,
        '/api/seats?section=VIP&status=available&limit=5&offset=5'
      );
      assert.equal(page1.status, 200);
      assert.equal(page2.status, 200);
      assert.equal(page1.data.seats.length, 5);
      assert.equal(page2.data.seats.length, 5);
      assert.deepEqual(
        page1.data.seats.map((s) => s.id),
        ['A3', 'A4', 'A5', 'A6', 'A7']
      );
      assert.deepEqual(
        page2.data.seats.map((s) => s.id),
        ['A8', 'A9', 'A10', 'A11', 'A12']
      );
      assert.deepEqual(page1.data.summary, {
        total: 96,
        available: 93,
        held: 2,
        sold: 1,
      });

      // Invalid status / query params
      const badStatus = await jsonRequest(app.baseUrl, '/api/seats?status=bogus');
      assert.equal(badStatus.status, 400);
      assert.equal(badStatus.data.error.code, ERROR_CODES.INVALID_STATUS);

      const badLimit = await jsonRequest(app.baseUrl, '/api/seats?limit=0');
      assert.equal(badLimit.status, 400);
      assert.equal(badLimit.data.error.code, 'INVALID_QUERY_PARAM');

      const badOffset = await jsonRequest(app.baseUrl, '/api/seats?offset=-1');
      assert.equal(badOffset.status, 400);
      assert.equal(badOffset.data.error.code, 'INVALID_QUERY_PARAM');
    } finally {
      await app.close();
    }
  });

  it('keeps cancelled hold seats held for 15-second grace period before returning to available', async () => {
    let now = 1_000_000;
    const service = new BookingService({
      holdTtlMs: 600_000,
      clock: () => now,
    });

    const hold = service.createHold({ userId: 'alice', seatIds: ['A1', 'A2'] });
    const cancelled = service.releaseHold({ holdId: hold.id, userId: 'alice' });

    assert.equal(cancelled.status, 'releasing');
    assert.equal(cancelled.expiresAt, now + 15_000);
    assert.equal(service.getSummary().held, 2);

    // Original owner cannot pay after cancelling
    await assert.rejects(
      () => service.payHold({ holdId: hold.id, userId: 'alice' }),
      (err) => err.status === 409 && err.code === ERROR_CODES.HOLD_RELEASED
    );

    // Another user cannot grab the seat during the 15s grace window
    now += 14_999;
    assert.throws(
      () => service.createHold({ userId: 'bob', seatIds: ['A1'] }),
      (err) => err.status === 409 && err.code === ERROR_CODES.SEATS_UNAVAILABLE
    );

    // At 15.000s, seats become available again and hold transitions to 'released'
    now += 1;
    const bobHold = service.createHold({ userId: 'bob', seatIds: ['A1'] });
    assert.equal(bobHold.userId, 'bob');
    assert.equal(service.getHold(hold.id).status, 'released');
    assert.equal(service.listSeats().seats.find((s) => s.id === 'A2').status, 'available');
  });
});
