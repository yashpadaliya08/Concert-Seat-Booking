import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { createScaledSeats } from '../src/config.js';
import { BookingService } from '../src/services/bookingService.js';
import { createDefaultPaymentGateway } from '../src/services/paymentService.js';
import { createApp } from '../src/server.js';
import { ERROR_CODES } from '../src/domain/errors.js';

async function startTestServer(service, options = {}) {
  const server = createApp(service, { logger: false, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    server,
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function httpRequest({ port, agent, method = 'GET', path, body, rawBody, headers = {} }) {
  return new Promise((resolve, reject) => {
    const payload =
      rawBody !== undefined
        ? rawBody
        : body !== undefined
          ? JSON.stringify(body)
          : undefined;

    const reqHeaders = {
      ...(payload !== undefined
        ? {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          }
        : {}),
      ...headers,
    };

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        agent,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            data = text;
          }
          resolve({ status: res.statusCode, headers: res.headers, data });
        });
      }
    );

    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

describe('Concurrency, scale & HTTP production standards', () => {
  it('handles 1,000 concurrent HTTP users racing for the same seat with exactly 1 winner and 1 charge', async () => {
    const defaultGateway = createDefaultPaymentGateway();
    let totalCharges = 0;

    const service = new BookingService({
      holdTtlMs: 60_000,
      paymentGateway: {
        async charge(payload) {
          totalCharges += 1;
          return defaultGateway.charge(payload);
        },
        async refund(payload) {
          return defaultGateway.refund(payload);
        },
      },
    });

    const app = await startTestServer(service);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 100 });

    try {
      const requests = Array.from({ length: 1_000 }, (_, i) =>
        httpRequest({
          port: app.port,
          agent,
          method: 'POST',
          path: '/api/holds',
          body: { userId: `racer-${i}`, seatIds: ['A1'] },
        })
      );

      const responses = await Promise.all(requests);
      const winners = responses.filter((r) => r.status === 201);
      const conflicts = responses.filter((r) => r.status === 409);

      assert.equal(winners.length, 1);
      assert.equal(conflicts.length, 999);
      for (const c of conflicts) {
        assert.equal(c.data.error.code, ERROR_CODES.SEATS_UNAVAILABLE);
      }

      const winningHold = winners[0].data.hold;
      const payRes = await httpRequest({
        port: app.port,
        agent,
        method: 'POST',
        path: '/api/payments',
        headers: { 'Idempotency-Key': `pay-${winningHold.id}` },
        body: { holdId: winningHold.id, userId: winningHold.userId },
      });

      assert.equal(payRes.status, 201);
      assert.equal(payRes.data.payment.status, 'succeeded');
      assert.equal(totalCharges, 1);

      const seatsRes = await httpRequest({
        port: app.port,
        agent,
        method: 'GET',
        path: '/api/seats',
      });
      assert.equal(seatsRes.status, 200);
      assert.deepEqual(seatsRes.data.summary, {
        total: 96,
        available: 95,
        held: 0,
        sold: 1,
      });

      const a1 = seatsRes.data.seats.find((s) => s.id === 'A1');
      assert.equal(a1.status, 'sold');
      const remainingAvailable = seatsRes.data.seats.filter(
        (s) => s.id !== 'A1' && s.status === 'available'
      );
      assert.equal(remainingAvailable.length, 95);
    } finally {
      agent.destroy();
      await app.close();
    }
  });

  it('prevents deadlocks and partial holds across 200 overlapping multi-seat concurrent requests', async () => {
    const service = new BookingService({ holdTtlMs: 60_000 });
    const app = await startTestServer(service);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 100 });

    const combinations = [
      ['A1', 'A2'],
      ['A2', 'A1'],
      ['A2', 'A3'],
      ['A3', 'A1'],
    ];

    try {
      const responses = await Promise.all(
        Array.from({ length: 200 }, (_, i) =>
          httpRequest({
            port: app.port,
            agent,
            method: 'POST',
            path: '/api/holds',
            body: {
              userId: `overlap-user-${i}`,
              seatIds: combinations[i % combinations.length],
            },
          })
        )
      );

      const winners = responses.filter((r) => r.status === 201);
      const conflicts = responses.filter((r) => r.status === 409);
      assert.equal(winners.length + conflicts.length, 200);
      assert.ok(winners.length >= 1);

      // Every held seat belongs to at most 1 winning hold and zero partial holds exist
      const claimedSeats = new Set();
      let expectedHeldCount = 0;
      for (const win of winners) {
        const hold = win.data.hold;
        assert.equal(hold.seatIds.length, 2);
        expectedHeldCount += hold.seatIds.length;
        for (const seatId of hold.seatIds) {
          assert.equal(claimedSeats.has(seatId), false, `Seat ${seatId} held twice`);
          claimedSeats.add(seatId);
          assert.equal(service.seats.get(seatId).holdId, hold.id);
        }
      }

      assert.equal(service.getSummary().held, expectedHeldCount);

      // Pay every winning hold and confirm clean completion
      for (const win of winners) {
        const hold = win.data.hold;
        const pay = await httpRequest({
          port: app.port,
          agent,
          method: 'POST',
          path: '/api/payments',
          body: { holdId: hold.id, userId: hold.userId },
        });
        assert.equal(pay.status, 201);
      }

      assert.deepEqual(service.getSummary(), {
        total: 96,
        available: 96 - expectedHeldCount,
        held: 0,
        sold: expectedHeldCount,
      });
    } finally {
      agent.destroy();
      await app.close();
    }
  });

  it('maintains sub-250ms latency at 50,000-seat scale with 1,000 active holds', () => {
    let now = 1_000_000;
    const seats = createScaledSeats(50_000);
    const service = new BookingService({
      seats,
      holdTtlMs: 10_000,
      clock: () => now,
    });

    for (let i = 0; i < 1_000; i += 1) {
      service.createHold({
        userId: `scale-user-${i}`,
        seatIds: [seats[i].id],
      });
    }
    assert.equal(service.getMetrics().activeHoldsCount, 1_000);

    const listStart = performance.now();
    const listed = service.listSeats({ status: 'available', section: 'Floor', limit: 100, offset: 0 });
    const listElapsedMs = performance.now() - listStart;
    assert.equal(listed.seats.length, 100);
    assert.equal(listed.summary.total, 50_000);
    assert.equal(listed.summary.held, 1_000);
    assert.ok(listElapsedMs < 250, `listSeats took ${listElapsedMs.toFixed(2)}ms`);

    const holdStart = performance.now();
    const extraHold = service.createHold({
      userId: 'scale-extra',
      seatIds: [seats[25_000].id, seats[25_001].id],
    });
    const holdElapsedMs = performance.now() - holdStart;
    assert.equal(extraHold.seatIds.length, 2);
    assert.ok(holdElapsedMs < 250, `createHold took ${holdElapsedMs.toFixed(2)}ms`);

    now += 10_000;
    const sweepStart = performance.now();
    const expired = service.expireStaleHolds();
    const sweepElapsedMs = performance.now() - sweepStart;

    assert.equal(expired, 1_001);
    assert.equal(service.getMetrics().activeHoldsCount, 0);
    assert.equal(service.getSummary().available, 50_000);
    assert.ok(sweepElapsedMs < 250, `expireStaleHolds took ${sweepElapsedMs.toFixed(2)}ms`);
  });

  it('supports X-Request-Id, SSE live updates & clean close, 413, 400 invalid JSON, 429 rate limit, /health & /metrics', async () => {
    const service = new BookingService({ holdTtlMs: 60_000 });
    const app = await startTestServer(service, {
      rateLimit: { windowMs: 60_000, maxRequests: 3 },
    });

    try {
      // 1. X-Request-Id propagation and auto-generation on success & error responses
      const propagated = await httpRequest({
        port: app.port,
        method: 'GET',
        path: '/health',
        headers: { 'X-Request-Id': 'trace-custom-42' },
      });
      assert.equal(propagated.status, 200);
      assert.equal(propagated.headers['x-request-id'], 'trace-custom-42');
      assert.equal(propagated.data.ok, true);
      assert.equal(propagated.data.metrics.summary.total, 96);

      const generated = await httpRequest({
        port: app.port,
        method: 'GET',
        path: '/does-not-exist',
      });
      assert.equal(generated.status, 404);
      assert.ok(generated.headers['x-request-id']);
      assert.equal(generated.data.error.requestId, generated.headers['x-request-id']);

      const propagatedErr = await httpRequest({
        port: app.port,
        method: 'GET',
        path: '/does-not-exist',
        headers: { 'X-Request-Id': 'err-trace-99' },
      });
      assert.equal(propagatedErr.status, 404);
      assert.equal(propagatedErr.headers['x-request-id'], 'err-trace-99');
      assert.equal(propagatedErr.data.error.requestId, 'err-trace-99');

      // 2. SSE /api/events receives initial snapshot and live seats:updated on hold creation
      const sseEvents = [];
      let sseBuffer = '';
      let sseRes;
      const sseConnected = new Promise((resolve, reject) => {
        const req = http.get(
          {
            hostname: '127.0.0.1',
            port: app.port,
            path: '/api/events',
            headers: { 'X-Request-Id': 'sse-trace-1' },
          },
          (res) => {
            sseRes = res;
            assert.equal(res.statusCode, 200);
            assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8');
            assert.equal(res.headers['x-request-id'], 'sse-trace-1');
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              sseBuffer += chunk;
              const frames = sseBuffer.split('\n\n');
              sseBuffer = frames.pop() ?? '';
              for (const frame of frames) {
                if (!frame.trim() || frame.startsWith(':')) continue;
                const lines = frame.split('\n');
                const eventLine = lines.find((l) => l.startsWith('event: '));
                const dataLine = lines.find((l) => l.startsWith('data: '));
                if (eventLine && dataLine) {
                  sseEvents.push({
                    event: eventLine.slice(7),
                    data: JSON.parse(dataLine.slice(6)),
                  });
                }
              }
              if (sseEvents.length >= 1) {
                resolve();
              }
            });
          }
        );
        req.on('error', (err) => {
          // Ignore ECONNRESET when server closes SSE client during shutdown
          if (err.code !== 'ECONNRESET') {
            reject(err);
          }
        });
      });

      await sseConnected;
      assert.equal(sseEvents[0].event, 'snapshot');
      assert.equal(sseEvents[0].data.summary.total, 96);

      // /metrics reflects active sseClients === 1
      const metricsRes = await httpRequest({
        port: app.port,
        method: 'GET',
        path: '/metrics',
      });
      assert.equal(metricsRes.status, 200);
      assert.equal(metricsRes.data.sseClients, 1);

      // 3. Rate limiting on /api/ routes (maxRequests: 3)
      // Request 1: POST /api/holds -> 201 (also triggers live SSE seats:updated)
      const r1 = await httpRequest({
        port: app.port,
        method: 'POST',
        path: '/api/holds',
        body: { userId: 'sse-buyer', seatIds: ['A1'] },
      });
      assert.equal(r1.status, 201);
      assert.equal(r1.headers['x-ratelimit-limit'], '3');
      assert.equal(r1.headers['x-ratelimit-remaining'], '2');

      // Wait briefly for SSE seats:updated event delivery
      await new Promise((resolve) => setTimeout(resolve, 25));
      const updateEvt = sseEvents.find((e) => e.event === 'seats:updated');
      assert.ok(updateEvt, 'Expected live seats:updated SSE event');
      assert.equal(updateEvt.data.reason, 'hold:created');
      assert.deepEqual(updateEvt.data.seatIds, ['A1']);

      // Request 2: Invalid JSON -> 400 INVALID_JSON
      const r2 = await httpRequest({
        port: app.port,
        method: 'POST',
        path: '/api/holds',
        rawBody: '{not valid json',
      });
      assert.equal(r2.status, 400);
      assert.equal(r2.data.error.code, ERROR_CODES.INVALID_JSON);

      // Request 3: JSON array [] -> 400 INVALID_JSON
      const r3 = await httpRequest({
        port: app.port,
        method: 'POST',
        path: '/api/holds',
        rawBody: '[]',
      });
      assert.equal(r3.status, 400);
      assert.equal(r3.data.error.code, ERROR_CODES.INVALID_JSON);

      // Request 4: Exceeds maxRequests=3 -> 429 RATE_LIMITED
      const r4 = await httpRequest({
        port: app.port,
        method: 'GET',
        path: '/api/seats',
      });
      assert.equal(r4.status, 429);
      assert.equal(r4.data.error.code, ERROR_CODES.RATE_LIMITED);
      assert.ok(Number(r4.headers['retry-after']) >= 1);

      // /health remains accessible even when /api/ is rate limited
      const healthWhileLimited = await httpRequest({
        port: app.port,
        method: 'GET',
        path: '/health',
      });
      assert.equal(healthWhileLimited.status, 200);

      // 4. 413 PAYLOAD_TOO_LARGE on oversized body (> 65,536 bytes)
      // Use a separate server with rateLimit: false so 413 reaches readJsonBody
      const bodyApp = await startTestServer(service, { rateLimit: false });
      try {
        const oversizedPayload = JSON.stringify({
          userId: 'alice',
          seatIds: ['A2'],
          padding: 'x'.repeat(70_000),
        });
        const r413 = await httpRequest({
          port: bodyApp.port,
          method: 'POST',
          path: '/api/holds',
          rawBody: oversizedPayload,
          headers: { Connection: 'close' },
        });
        assert.equal(r413.status, 413);
        assert.equal(r413.data.error.code, ERROR_CODES.PAYLOAD_TOO_LARGE);
      } finally {
        await bodyApp.close();
      }

      // 5. Verify server.close() shuts down cleanly even with open SSE stream
      sseRes?.on('error', () => {});
      await Promise.race([
        app.close(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('server.close() hung with active SSE client')), 1000)
        ),
      ]);
    } finally {
      await app.close().catch(() => {});
    }
  });
});
