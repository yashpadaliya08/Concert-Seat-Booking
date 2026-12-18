import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../config.js';
import { BookingError } from '../domain/errors.js';
import {
  assignRequestId,
  createRateLimiter,
  logRequest,
  readJsonBody,
  sendJson,
} from './middleware.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../../public');

const VALID_SEAT_STATUSES = new Set(['available', 'held', 'sold']);
const SSE_KEEP_ALIVE_MS = 15_000;

function parseOptionalInt(raw, name, { min }) {
  if (raw === null || raw === '') return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min) {
    throw new BookingError(
      400,
      'INVALID_QUERY_PARAM',
      `${name} must be an integer >= ${min}`
    );
  }
  return num;
}

function extractHoldId(pathname) {
  const raw = pathname.slice('/api/holds/'.length);
  let holdId;
  try {
    holdId = decodeURIComponent(raw);
  } catch {
    throw new BookingError(400, 'INVALID_HOLD_ID', 'Malformed hold id');
  }
  if (!holdId || holdId.includes('/')) {
    throw new BookingError(404, 'NOT_FOUND', 'Route not found');
  }
  return holdId;
}

function handleSseConnection(req, res, bookingService, sseClients, requestId) {
  req.socket?.setTimeout?.(0);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Content-Type-Options': 'nosniff',
    'X-Request-Id': requestId,
  });

  const safeWrite = (chunk) => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(chunk);
    } catch {
      cleanup();
    }
  };

  const snapshot = {
    summary: bookingService.getSummary(),
    serverTime: bookingService.clock(),
  };
  safeWrite(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);

  const onUpdate = (payload) => {
    safeWrite(`event: seats:updated\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  bookingService.on('seats:updated', onUpdate);
  sseClients.add(res);

  const keepAliveTimer = setInterval(() => {
    safeWrite(': keep-alive\n\n');
  }, SSE_KEEP_ALIVE_MS);
  keepAliveTimer.unref();

  let cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    clearInterval(keepAliveTimer);
    bookingService.off('seats:updated', onUpdate);
    sseClients.delete(res);
  }

  req.on('close', cleanup);
  res.on('close', cleanup);
}

/**
 * Builds the HTTP request handler for the Concert Seat Booking service.
 */
export function createRouter(bookingService, options = {}) {
  const sseClients = options.sseClients ?? new Set();
  const logger = options.logger ?? (process.env.NODE_ENV !== 'test');
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_CONFIG.requestBodyLimitBytes;

  const rateLimiter =
    options.rateLimit === false
      ? null
      : createRateLimiter(
          typeof options.rateLimit === 'object' && options.rateLimit !== null
            ? { clock: () => bookingService.clock(), ...options.rateLimit }
            : { clock: () => bookingService.clock() }
        );

  return async (req, res) => {
    const startNs = process.hrtime.bigint();
    const requestId = assignRequestId(req, res);
    const method = req.method || 'GET';

    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      url = new URL('/', 'http://localhost');
    }
    const pathname = url.pathname;

    if (logger) {
      res.on('finish', () => {
        const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
        logRequest({
          logger,
          requestId,
          method,
          pathname,
          status: res.statusCode,
          durationMs,
        });
      });
    }

    try {
      // Health check
      if (method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, {
          ok: true,
          time: bookingService.clock(),
          metrics: bookingService.getMetrics(),
        });
      }

      // Operational metrics
      if (method === 'GET' && pathname === '/metrics') {
        return sendJson(res, 200, {
          ...bookingService.getMetrics(),
          sseClients: sseClients.size,
        });
      }

      // Serve interactive seat map UI
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = await fs.readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(html),
          'X-Content-Type-Options': 'nosniff',
        });
        return res.end(html);
      }

      // Real-time Server-Sent Events stream (excluded from rate limiting)
      if (method === 'GET' && pathname === '/api/events') {
        return handleSseConnection(req, res, bookingService, sseClients, requestId);
      }

      // Apply per-IP fixed-window rate limiter on API read/write routes
      if (rateLimiter && pathname.startsWith('/api/')) {
        rateLimiter.check(req, res);
      }

      // GET /api/seats?status=available|held|sold&section=...&limit=...&offset=...
      if (method === 'GET' && pathname === '/api/seats') {
        const statusParam = url.searchParams.get('status');
        const status = statusParam !== null && statusParam !== '' ? statusParam : undefined;
        if (status !== undefined && !VALID_SEAT_STATUSES.has(status)) {
          throw new BookingError(
            400,
            'INVALID_STATUS',
            'status must be available, held, or sold'
          );
        }

        const sectionParam = url.searchParams.get('section');
        const section = sectionParam !== null && sectionParam !== '' ? sectionParam : undefined;
        const limit = parseOptionalInt(url.searchParams.get('limit'), 'limit', { min: 1 });
        const offset = parseOptionalInt(url.searchParams.get('offset'), 'offset', { min: 0 });

        return sendJson(
          res,
          200,
          bookingService.listSeats({ status, section, limit, offset })
        );
      }

      // POST /api/holds  { userId, seatIds }
      if (method === 'POST' && pathname === '/api/holds') {
        const body = await readJsonBody(req, maxBodyBytes);
        const hold = bookingService.createHold({
          userId: body.userId,
          seatIds: body.seatIds,
        });
        return sendJson(res, 201, { hold });
      }

      // GET /api/holds/:id
      if (method === 'GET' && pathname.startsWith('/api/holds/')) {
        const holdId = extractHoldId(pathname);
        const hold = bookingService.getHold(holdId);
        return sendJson(res, 200, { hold });
      }

      // DELETE /api/holds/:id
      if (method === 'DELETE' && pathname.startsWith('/api/holds/')) {
        const holdId = extractHoldId(pathname);
        const body = await readJsonBody(req, maxBodyBytes);
        const queryUserId = url.searchParams.get('userId') || undefined;
        const headerUserId =
          typeof req.headers['x-user-id'] === 'string'
            ? req.headers['x-user-id']
            : undefined;
        const userId = body.userId ?? queryUserId ?? headerUserId;
        const hold = bookingService.releaseHold({ holdId, userId });
        return sendJson(res, 200, { hold });
      }

      // POST /api/payments  { holdId, userId, idempotencyKey? }
      if (method === 'POST' && pathname === '/api/payments') {
        const body = await readJsonBody(req, maxBodyBytes);
        const headerKey = req.headers['idempotency-key'];
        const trimmedHeaderKey = typeof headerKey === 'string' ? headerKey.trim() : '';
        const idempotencyKey = trimmedHeaderKey || body.idempotencyKey;

        const result = await bookingService.payHold({
          holdId: body.holdId,
          userId: body.userId,
          idempotencyKey,
        });
        return sendJson(res, result.replayed ? 200 : 201, result);
      }

      // GET /api/reconciliations
      if (method === 'GET' && pathname === '/api/reconciliations') {
        return sendJson(res, 200, {
          pending: bookingService.getPendingReconciliations(),
        });
      }

      return sendJson(res, 404, {
        error: {
          code: 'NOT_FOUND',
          message: `No route matches ${method} ${pathname}`,
          requestId,
        },
      });
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) {
          try {
            res.end();
          } catch {}
        }
        return;
      }

      if (err instanceof BookingError) {
        return sendJson(res, err.status, {
          error: {
            code: err.code,
            message: err.message,
            requestId,
            ...(err.details ? { details: err.details } : {}),
          },
        });
      }

      console.error('Unhandled request error:', { requestId, err });
      return sendJson(res, 500, {
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Internal server error',
          requestId,
        },
      });
    }
  };
}
