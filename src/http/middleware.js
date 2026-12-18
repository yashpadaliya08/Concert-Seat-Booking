import { randomUUID } from 'node:crypto';
import { DEFAULT_CONFIG } from '../config.js';
import { BookingError } from '../domain/errors.js';

const DEFAULT_BODY_LIMIT = DEFAULT_CONFIG.requestBodyLimitBytes ?? 64 * 1024;
const DEFAULT_RATE_WINDOW_MS = DEFAULT_CONFIG.rateLimitWindowMs ?? 60_000;
const DEFAULT_RATE_MAX_REQUESTS = DEFAULT_CONFIG.rateLimitMaxRequests ?? 5000;

/**
 * Assigns or propagates a safe X-Request-Id header for correlation.
 */
export function assignRequestId(req, res) {
  const header = req.headers['x-request-id'];
  let requestId;

  if (
    typeof header === 'string' &&
    header.trim().length > 0 &&
    header.length <= 128 &&
    !/[\r\n\x00-\x1f\x7f]/.test(header)
  ) {
    requestId = header.trim();
  } else {
    requestId = randomUUID();
  }

  res.setHeader('X-Request-Id', requestId);
  return requestId;
}

/**
 * Writes a JSON response with standard security and caching headers.
 */
export function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

/**
 * Reads and parses a JSON object request body up to maxBytes.
 */
export async function readJsonBody(req, maxBytes = DEFAULT_BODY_LIMIT) {
  const contentLength = Number(req.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new BookingError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} byte limit`);
  }

  const chunks = [];
  let total = 0;

  for await (const chunk of req) {
    const size = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
    total += size;
    if (total > maxBytes) {
      throw new BookingError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} byte limit`);
    }
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  if (chunks.length === 0) {
    return {};
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BookingError(400, 'INVALID_JSON', 'Request body must be valid JSON');
  }

  if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new BookingError(400, 'INVALID_JSON', 'Request body must be a JSON object');
  }

  return parsed;
}

/**
 * Creates a fixed-window per-client-IP rate limiter.
 */
export function createRateLimiter({
  windowMs = DEFAULT_RATE_WINDOW_MS,
  maxRequests = DEFAULT_RATE_MAX_REQUESTS,
  clock = () => Date.now(),
  enabled = true,
} = {}) {
  const buckets = new Map();

  function pruneExpired(currentWindowStart) {
    if (buckets.size <= 10_000) return;
    for (const [ip, entry] of buckets.entries()) {
      if (entry.windowStart < currentWindowStart) {
        buckets.delete(ip);
      }
    }
  }

  function check(req, res) {
    if (enabled === false) return;

    const xff = req.headers['x-forwarded-for'];
    const clientIp =
      (typeof xff === 'string' ? xff.split(',')[0]?.trim() : '') ||
      req.socket?.remoteAddress ||
      'unknown';

    const now = clock();
    const windowStart = Math.floor(now / windowMs) * windowMs;
    const resetAtMs = windowStart + windowMs;
    const resetEpochSec = Math.ceil(resetAtMs / 1000);

    let entry = buckets.get(clientIp);
    if (!entry || entry.windowStart !== windowStart) {
      pruneExpired(windowStart);
      entry = { windowStart, count: 0 };
      buckets.set(clientIp, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, maxRequests - entry.count);

    res.setHeader('X-RateLimit-Limit', String(maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(resetEpochSec));

    if (entry.count > maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((resetAtMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      throw new BookingError(429, 'RATE_LIMITED', 'Too many requests; please retry shortly');
    }
  }

  return { check };
}

/**
 * Emits a structured single-line JSON request log when logger is enabled.
 */
export function logRequest({ logger, requestId, method, pathname, status, durationMs }) {
  if (!logger) return;

  const line = JSON.stringify({
    ts: new Date().toISOString(),
    requestId,
    method,
    pathname,
    status,
    durationMs: Number(durationMs.toFixed(2)),
  });

  if (typeof logger === 'function') {
    logger(line);
  } else if (typeof logger === 'object' && typeof logger.info === 'function') {
    logger.info(line);
  } else if (logger === true) {
    console.log(line);
  }
}
