/**
 * Default runtime configuration derived from environment variables.
 */
export const DEFAULT_CONFIG = {
  port: Number(process.env.PORT || 3000),
  dbPath: process.env.DB_PATH || 'data/booking.db',
  holdTtlMs: Number(process.env.HOLD_TTL_MS || 600_000),
  cancelGraceMs: Number(process.env.CANCEL_GRACE_MS ?? 15_000),
  sweepIntervalMs: Number(process.env.SWEEP_INTERVAL_MS || 1_000),
  maxSeatsPerHold: Number(process.env.MAX_SEATS_PER_HOLD || 8),
  paymentProcessingTimeoutMs: Number(process.env.PAYMENT_TIMEOUT_MS || 15_000),
  idempotencyTtlMs: Number(process.env.IDEMPOTENCY_TTL_MS || 86_400_000),
  requestBodyLimitBytes: Number(process.env.REQUEST_BODY_LIMIT_BYTES || 65_536),
  rateLimitWindowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 60_000),
  rateLimitMaxRequests: Number(process.env.RATE_LIMIT_MAX_REQUESTS || 5_000),
};

/**
 * Generates the default 96-seat venue layout across three pricing tiers:
 * - VIP: rows A, B (cols 1..12) @ 25000 cents
 * - Floor: rows C, D, E (cols 1..12) @ 15000 cents
 * - Balcony: rows F, G, H (cols 1..12) @ 8500 cents
 *
 * @returns {Array<{ id: string, section: string, row: string, number: number, priceCents: number }>}
 */
export function createDefaultSeats() {
  const sections = [
    { name: 'VIP', rows: ['A', 'B'], cols: 12, priceCents: 25000 },
    { name: 'Floor', rows: ['C', 'D', 'E'], cols: 12, priceCents: 15000 },
    { name: 'Balcony', rows: ['F', 'G', 'H'], cols: 12, priceCents: 8500 },
  ];

  const seats = [];
  for (const section of sections) {
    for (const row of section.rows) {
      for (let col = 1; col <= section.cols; col += 1) {
        seats.push({
          id: `${row}${col}`,
          section: section.name,
          row,
          number: col,
          priceCents: section.priceCents,
        });
      }
    }
  }
  return seats;
}

/**
 * Efficiently generates a deterministic scaled seat inventory across VIP, Floor,
 * and Balcony sections for high-scale load and performance testing.
 *
 * @param {number} [totalSeats=50000]
 * @returns {Array<{ id: string, section: string, row: string, number: number, priceCents: number }>}
 */
export function createScaledSeats(totalSeats = 50_000) {
  const count = Math.max(0, Math.floor(Number(totalSeats) || 0));
  if (count === 0) {
    return [];
  }

  const colsPerRow = 50;
  const vipCutoff = Math.floor(count * 0.2);
  const floorCutoff = Math.floor(count * 0.6);
  const seats = new Array(count);

  for (let i = 0; i < count; i += 1) {
    const rowIndex = Math.floor(i / colsPerRow) + 1;
    const col = (i % colsPerRow) + 1;
    const row = `R${String(rowIndex).padStart(4, '0')}`;

    let section;
    let priceCents;
    if (i < vipCutoff) {
      section = 'VIP';
      priceCents = 25000;
    } else if (i < floorCutoff) {
      section = 'Floor';
      priceCents = 15000;
    } else {
      section = 'Balcony';
      priceCents = 8500;
    }

    seats[i] = {
      id: `${row}-${col}`,
      section,
      row,
      number: col,
      priceCents,
    };
  }

  return seats;
}
