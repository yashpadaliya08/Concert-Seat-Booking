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

describe('Payments: expiration safety, timeouts, auto-refunds, reconciliations & idempotency', () => {
  it('rejects expired hold with 410 HOLD_EXPIRED and never calls paymentGateway.charge', async () => {
    let now = 10_000;
    let chargeCalls = 0;

    const service = new BookingService({
      holdTtlMs: 5_000,
      clock: () => now,
      paymentGateway: {
        async charge() {
          chargeCalls += 1;
          return { transactionId: 'tx_should_not_run' };
        },
        async refund() {
          return { refundId: 'rf_unused' };
        },
      },
    });
    const app = await startTestServer(service);

    try {
      const hold = service.createHold({ userId: 'alice', seatIds: ['A1'] });
      now += 5_000;

      const payRes = await jsonRequest(app.baseUrl, '/api/payments', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'exp-1' },
        body: { holdId: hold.id, userId: 'alice' },
      });

      assert.equal(payRes.status, 410);
      assert.equal(payRes.data.error.code, ERROR_CODES.HOLD_EXPIRED);
      assert.equal(chargeCalls, 0);
      assert.equal(service.getHold(hold.id).status, 'expired');
      assert.equal(service.getSummary().available, 96);
    } finally {
      await app.close();
    }
  });

  it('reverts paying -> active on 402 PAYMENT_FAILED when TTL remains, and expires hold if TTL elapsed', async () => {
    let now = 100_000;
    let shouldDecline = true;
    let advanceDuringChargeMs = 0;
    let chargeCalls = 0;

    const service = new BookingService({
      holdTtlMs: 5_000,
      clock: () => now,
      paymentGateway: {
        async charge({ holdId, userId, amountCents }) {
          chargeCalls += 1;
          if (advanceDuringChargeMs > 0) {
            now += advanceDuringChargeMs;
          }
          if (shouldDecline) {
            throw new Error('Card declined');
          }
          return { transactionId: `tx_${chargeCalls}`, holdId, userId, amountCents };
        },
        async refund() {
          return { refundId: 'rf_unused' };
        },
      },
    });
    const app = await startTestServer(service);

    try {
      // Case A: TTL remains -> reverts to active and retry with same idempotency key succeeds
      const hold1 = service.createHold({ userId: 'alice', seatIds: ['A1'] });
      const declinedRes = await jsonRequest(app.baseUrl, '/api/payments', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'retry-key-1' },
        body: { holdId: hold1.id, userId: 'alice' },
      });
      assert.equal(declinedRes.status, 402);
      assert.equal(declinedRes.data.error.code, ERROR_CODES.PAYMENT_FAILED);
      assert.equal(service.getHold(hold1.id).status, 'active');

      shouldDecline = false;
      const retryRes = await jsonRequest(app.baseUrl, '/api/payments', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'retry-key-1' },
        body: { holdId: hold1.id, userId: 'alice' },
      });
      assert.equal(retryRes.status, 201);
      assert.equal(retryRes.data.replayed, false);
      assert.equal(retryRes.data.payment.status, 'succeeded');
      assert.equal(service.getSummary().sold, 1);

      // Case B: TTL elapses during gateway failure -> hold expires and retry gets 410
      shouldDecline = true;
      advanceDuringChargeMs = 6_000;
      const hold2 = service.createHold({ userId: 'bob', seatIds: ['A2'] });

      const declined2 = await jsonRequest(app.baseUrl, '/api/payments', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'retry-key-2' },
        body: { holdId: hold2.id, userId: 'bob' },
      });
      assert.equal(declined2.status, 402);
      assert.equal(service.getHold(hold2.id).status, 'expired');
      assert.equal(service.getSummary().held, 0);

      shouldDecline = false;
      advanceDuringChargeMs = 0;
      const retryExpired = await jsonRequest(app.baseUrl, '/api/payments', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'retry-key-2' },
        body: { holdId: hold2.id, userId: 'bob' },
      });
      assert.equal(retryExpired.status, 410);
      assert.equal(retryExpired.data.error.code, ERROR_CODES.HOLD_EXPIRED);
    } finally {
      await app.close();
    }
  });

  it('auto-refunds with 410 HOLD_EXPIRED_REFUNDED when stalled paying hold is reclaimed by sweeper', async () => {
    let now = 50_000;
    const chargeGate = createDeferred();
    const refundCalls = [];

    const service = new BookingService({
      holdTtlMs: 30_000,
      paymentProcessingTimeoutMs: 5_000,
      clock: () => now,
      paymentGateway: {
        async charge({ holdId, userId, amountCents }) {
          if (userId === 'alice') {
            await chargeGate.promise;
          }
          return { transactionId: `tx_${userId}`, holdId, userId, amountCents };
        },
        async refund(payload) {
          refundCalls.push(payload);
          return { refundId: 'rf_stalled_1', ...payload };
        },
      },
    });

    const holdAlice = service.createHold({ userId: 'alice', seatIds: ['A1'] });
    const alicePayPromise = service.payHold({
      holdId: holdAlice.id,
      userId: 'alice',
      idempotencyKey: 'alice-k1',
    });

    // Wait a microtask so payHold enters paymentGateway.charge
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(service.getHold(holdAlice.id).status, 'paying');

    // Advance clock past paymentProcessingTimeoutMs and run sweeper
    now += 6_000;
    const expiredCount = service.expireStaleHolds();
    assert.equal(expiredCount, 1);
    assert.equal(service.getHold(holdAlice.id).status, 'expired');

    // Seat A1 is reclaimed and Bob can immediately hold & buy it
    const holdBob = service.createHold({ userId: 'bob', seatIds: ['A1'] });
    const bobPay = await service.payHold({ holdId: holdBob.id, userId: 'bob' });
    assert.equal(bobPay.payment.status, 'succeeded');

    // Now Alice's stalled gateway charge finally settles -> must auto-refund & reject 410
    chargeGate.resolve();
    await assert.rejects(
      () => alicePayPromise,
      (err) =>
        err.status === 410 &&
        err.code === ERROR_CODES.HOLD_EXPIRED_REFUNDED &&
        err.details?.refunded === true &&
        err.details?.transactionId === 'tx_alice'
    );

    assert.equal(refundCalls.length, 1);
    assert.equal(refundCalls[0].transactionId, 'tx_alice');
    assert.equal(refundCalls[0].reason, 'hold_expired_during_payment');
    assert.equal(service.refunds.size, 1);
    assert.equal(service.payments.size, 1);
    assert.equal(service.seats.get('A1').ownerUserId, 'bob');
  });

  it('rejects with 504 PAYMENT_TIMEOUT on slow gateway and auto-refunds late charge when it settles', async () => {
    const refundCalls = [];
    const refundEventDeferred = createDeferred();

    const service = new BookingService({
      holdTtlMs: 60_000,
      paymentProcessingTimeoutMs: 40,
      paymentGateway: {
        async charge({ holdId, userId, amountCents }) {
          await new Promise((resolve) => setTimeout(resolve, 120));
          return { transactionId: 'tx_late_120', holdId, userId, amountCents };
        },
        async refund(payload) {
          refundCalls.push(payload);
          return { refundId: 'rf_late_120', ...payload };
        },
      },
    });
    service.on('payment:refunded', (evt) => refundEventDeferred.resolve(evt));

    const app = await startTestServer(service);

    try {
      const hold = service.createHold({ userId: 'alice', seatIds: ['A1', 'A2'] });
      const res = await jsonRequest(app.baseUrl, '/api/payments', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'slow-1' },
        body: { holdId: hold.id, userId: 'alice' },
      });

      assert.equal(res.status, 504);
      assert.equal(res.data.error.code, ERROR_CODES.PAYMENT_TIMEOUT);
      assert.equal(service.getSummary().sold, 0);
      assert.equal(service.getHold(hold.id).status, 'active');

      // Wait for the dangling 120ms charge to finish and trigger automatic refund
      const refundEvt = await Promise.race([
        refundEventDeferred.promise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Expected late refund event')), 500)
        ),
      ]);

      assert.equal(refundCalls.length, 1);
      assert.equal(refundCalls[0].transactionId, 'tx_late_120');
      assert.equal(refundCalls[0].amountCents, 50_000);
      assert.equal(refundCalls[0].reason, 'late_charge_after_timeout');
      assert.equal(refundEvt.refund.transactionId, 'tx_late_120');
      assert.equal(service.refunds.size, 1);
    } finally {
      await app.close();
    }
  });

  it('tracks failed refunds in pendingReconciliations and resolves them via reconcilePendingRefunds()', async () => {
    let now = 10_000;
    const chargeGate = createDeferred();
    let refundShouldFail = true;
    let refundAttempts = 0;

    const service = new BookingService({
      holdTtlMs: 30_000,
      paymentProcessingTimeoutMs: 5_000,
      clock: () => now,
      paymentGateway: {
        async charge({ holdId, userId, amountCents }) {
          await chargeGate.promise;
          return { transactionId: 'tx_rec_1', holdId, userId, amountCents };
        },
        async refund({ transactionId, amountCents, reason }) {
          refundAttempts += 1;
          if (refundShouldFail) {
            throw new Error('Gateway refund endpoint unavailable');
          }
          return { refundId: 'rf_rec_1', transactionId, amountCents, reason };
        },
      },
    });
    const app = await startTestServer(service);

    try {
      const hold = service.createHold({ userId: 'alice', seatIds: ['B1'] });
      const payPromise = service.payHold({ holdId: hold.id, userId: 'alice' });

      await new Promise((resolve) => setTimeout(resolve, 10));
      now += 6_000;
      service.expireStaleHolds();

      chargeGate.resolve();
      await assert.rejects(
        () => payPromise,
        (err) =>
          err.status === 410 &&
          err.code === ERROR_CODES.HOLD_EXPIRED_REFUNDED &&
          err.details?.refunded === false &&
          err.details?.reconciliationRequired === true
      );

      // Verify pending reconciliation is recorded and exposed via GET /api/reconciliations
      const pending = service.getPendingReconciliations();
      assert.equal(pending.length, 1);
      assert.equal(pending[0].transactionId, 'tx_rec_1');
      assert.equal(pending[0].attempts, 1);
      assert.equal(pending[0].status, 'pending_refund_reconciliation');

      const httpRecBefore = await jsonRequest(app.baseUrl, '/api/reconciliations');
      assert.equal(httpRecBefore.status, 200);
      assert.equal(httpRecBefore.data.pending.length, 1);
      assert.equal(httpRecBefore.data.pending[0].transactionId, 'tx_rec_1');

      // Retry while still failing -> attempts increments and remains pending
      const firstRetry = await service.reconcilePendingRefunds();
      assert.deepEqual(firstRetry, { attempted: 1, succeeded: 0, remaining: 1 });
      assert.equal(service.getPendingReconciliations()[0].attempts, 2);

      // Gateway recovers -> reconciliation resolves cleanly
      refundShouldFail = false;
      const secondRetry = await service.reconcilePendingRefunds();
      assert.deepEqual(secondRetry, { attempted: 1, succeeded: 1, remaining: 0 });
      assert.equal(refundAttempts, 3);
      assert.equal(service.getPendingReconciliations().length, 0);
      assert.equal(service.refunds.size, 1);

      const httpRecAfter = await jsonRequest(app.baseUrl, '/api/reconciliations');
      assert.equal(httpRecAfter.status, 200);
      assert.deepEqual(httpRecAfter.data.pending, []);
    } finally {
      chargeGate.resolve();
      await app.close();
    }
  });

  it('enforces idempotency replay (200 vs 201), payload fingerprint conflict (422), and TTL expiration', async () => {
    let now = 1_000_000;
    let chargeCalls = 0;
    const inFlightGate = createDeferred();
    let useGate = false;

    const service = new BookingService({
      holdTtlMs: 60_000,
      idempotencyTtlMs: 1_000,
      clock: () => now,
      paymentGateway: {
        async charge({ holdId, userId, amountCents }) {
          chargeCalls += 1;
          if (useGate) {
            await inFlightGate.promise;
          }
          return { transactionId: `tx_${chargeCalls}`, holdId, userId, amountCents };
        },
        async refund() {
          return { refundId: 'rf_unused' };
        },
      },
    });
    const app = await startTestServer(service);

    try {
      const hold1 = service.createHold({ userId: 'alice', seatIds: ['A1'] });
      const hold2 = service.createHold({ userId: 'alice', seatIds: ['A2'] });
      const hold3 = service.createHold({ userId: 'alice', seatIds: ['A3'] });

      // 1. In-flight idempotency conflict (422) when same key is reused with different holdId while 1st is in-flight
      useGate = true;
      const firstInFlight = jsonRequest(app.baseUrl, '/api/payments', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'key-alpha' },
        body: { holdId: hold1.id, userId: 'alice' },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));

      const inFlightConflict = await jsonRequest(app.baseUrl, '/api/payments', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'key-alpha' },
        body: { holdId: hold2.id, userId: 'alice' },
      });
      assert.equal(inFlightConflict.status, 422);
      assert.equal(inFlightConflict.data.error.code, ERROR_CODES.IDEMPOTENCY_CONFLICT);

      inFlightGate.resolve();
      const firstDone = await firstInFlight;
      assert.equal(firstDone.status, 201);
      assert.equal(firstDone.data.replayed, false);
      assert.equal(chargeCalls, 1);

      // 2. Replay after completion returns 200 { replayed: true, payment } with zero extra gateway calls
      const replay = await jsonRequest(app.baseUrl, '/api/payments', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'key-alpha' },
        body: { holdId: hold1.id, userId: 'alice' },
      });
      assert.equal(replay.status, 200);
      assert.equal(replay.data.replayed, true);
      assert.deepEqual(replay.data.payment, firstDone.data.payment);
      assert.equal(chargeCalls, 1);

      // 3. Cached payload fingerprint mismatch (same key + same userId, different holdId) -> 422
      const cachedConflict = await jsonRequest(app.baseUrl, '/api/payments', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'key-alpha' },
        body: { holdId: hold2.id, userId: 'alice' },
      });
      assert.equal(cachedConflict.status, 422);
      assert.equal(cachedConflict.data.error.code, ERROR_CODES.IDEMPOTENCY_CONFLICT);
      assert.equal(chargeCalls, 1);

      // 4. Idempotency TTL expiration allows key reuse after idempotencyTtlMs
      useGate = false;
      now += 1_000;
      const reusedAfterTtl = await jsonRequest(app.baseUrl, '/api/payments', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'key-alpha' },
        body: { holdId: hold3.id, userId: 'alice' },
      });
      assert.equal(reusedAfterTtl.status, 201);
      assert.equal(reusedAfterTtl.data.replayed, false);
      assert.equal(reusedAfterTtl.data.payment.holdId, hold3.id);
      assert.equal(chargeCalls, 2);
    } finally {
      inFlightGate.resolve();
      await app.close();
    }
  });

  it('allows only 1 gateway charge across 20 concurrent double-pay requests on the same hold', async () => {
    let chargeCalls = 0;

    const service = new BookingService({
      holdTtlMs: 60_000,
      paymentGateway: {
        async charge({ holdId, userId, amountCents }) {
          chargeCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { transactionId: `tx_${chargeCalls}`, holdId, userId, amountCents };
        },
        async refund() {
          return { refundId: 'rf_unused' };
        },
      },
    });
    const app = await startTestServer(service);

    try {
      const hold = service.createHold({ userId: 'alice', seatIds: ['A1'] });

      // 20 concurrent double-pay requests with distinct idempotency keys
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          jsonRequest(app.baseUrl, '/api/payments', {
            method: 'POST',
            headers: { 'Idempotency-Key': `double-pay-${i}` },
            body: { holdId: hold.id, userId: 'alice' },
          })
        )
      );

      const succeeded = results.filter((r) => r.status === 201);
      const rejected = results.filter((r) => r.status === 409);

      assert.equal(succeeded.length, 1);
      assert.equal(rejected.length, 19);
      for (const rej of rejected) {
        assert.ok(
          rej.data.error.code === ERROR_CODES.PAYMENT_IN_PROGRESS ||
            rej.data.error.code === ERROR_CODES.HOLD_ALREADY_PAID
        );
      }
      assert.equal(chargeCalls, 1);
      assert.equal(service.getSummary().sold, 1);

      // Also verify 10 concurrent requests sharing the exact same Idempotency-Key on a new hold
      const hold2 = service.createHold({ userId: 'bob', seatIds: ['A2'] });
      const sameKeyResults = await Promise.all(
        Array.from({ length: 10 }, () =>
          jsonRequest(app.baseUrl, '/api/payments', {
            method: 'POST',
            headers: { 'Idempotency-Key': 'shared-key-bob' },
            body: { holdId: hold2.id, userId: 'bob' },
          })
        )
      );

      assert.equal(sameKeyResults.filter((r) => r.status === 201).length, 1);
      assert.equal(
        sameKeyResults.filter(
          (r) => r.status === 409 && r.data.error.code === ERROR_CODES.PAYMENT_IN_PROGRESS
        ).length,
        9
      );
      assert.equal(chargeCalls, 2);
    } finally {
      await app.close();
    }
  });
});
