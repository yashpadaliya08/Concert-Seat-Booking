/**
 * Canonical domain and transport error codes emitted by the booking service.
 */
export const ERROR_CODES = Object.freeze({
  INVALID_USER: 'INVALID_USER',
  INVALID_SEATS: 'INVALID_SEATS',
  TOO_MANY_SEATS: 'TOO_MANY_SEATS',
  INVALID_HOLD: 'INVALID_HOLD',
  INVALID_STATUS: 'INVALID_STATUS',
  INVALID_JSON: 'INVALID_JSON',
  FORBIDDEN: 'FORBIDDEN',
  SEAT_NOT_FOUND: 'SEAT_NOT_FOUND',
  HOLD_NOT_FOUND: 'HOLD_NOT_FOUND',
  NOT_FOUND: 'NOT_FOUND',
  SEATS_UNAVAILABLE: 'SEATS_UNAVAILABLE',
  HOLD_ALREADY_PAID: 'HOLD_ALREADY_PAID',
  HOLD_RELEASED: 'HOLD_RELEASED',
  PAYMENT_IN_PROGRESS: 'PAYMENT_IN_PROGRESS',
  HOLD_INVALIDATED: 'HOLD_INVALIDATED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  HOLD_EXPIRED: 'HOLD_EXPIRED',
  HOLD_EXPIRED_REFUNDED: 'HOLD_EXPIRED_REFUNDED',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  RATE_LIMITED: 'RATE_LIMITED',
  PAYMENT_FAILED: 'PAYMENT_FAILED',
  PAYMENT_TIMEOUT: 'PAYMENT_TIMEOUT',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
});

/**
 * Structured domain error carrying HTTP status, machine-readable code, and optional details.
 */
export class BookingError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'BookingError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
