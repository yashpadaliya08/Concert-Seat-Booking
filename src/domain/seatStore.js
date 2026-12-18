import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createDefaultSeats, DEFAULT_CONFIG } from '../config.js';
import { BookingError, ERROR_CODES } from './errors.js';

/**
 * In-memory seat inventory and hold state machine.
 *
 * Performance & correctness invariants:
 * - `activeHolds` tracks only `'active'` and `'paying'` holds so background sweeps
 *   and lazy expiration checks are strictly O(active holds).
 * - `summary` (`{ total, available, held, sold }`) is updated incrementally on every
 *   seat status transition, keeping `getSummary()` and paginated `listSeats()` O(active holds).
 * - Multi-seat holds validate seats in canonical sorted ID order before mutating state.
 */
export class SeatStore extends EventEmitter {
  /**
   * @param {object} [options]
   * @param {number} [options.holdTtlMs]
   * @param {number} [options.maxSeatsPerHold]
   * @param {number} [options.paymentProcessingTimeoutMs]
   * @param {() => number} [options.clock]
   * @param {Array<{ id: string, section: string, row: string, number: number, priceCents: number }>} [options.seats]
   */
  constructor(options = {}) {
    super();
    this.holdTtlMs = options.holdTtlMs ?? DEFAULT_CONFIG.holdTtlMs;
    this.cancelGraceMs = Math.max(0, options.cancelGraceMs ?? DEFAULT_CONFIG.cancelGraceMs);
    this.maxSeatsPerHold = options.maxSeatsPerHold ?? DEFAULT_CONFIG.maxSeatsPerHold;
    this.paymentProcessingTimeoutMs =
      options.paymentProcessingTimeoutMs ?? DEFAULT_CONFIG.paymentProcessingTimeoutMs;
    this.clock = options.clock ?? (() => Date.now());

    const initialSeats = options.seats ?? createDefaultSeats();
    this.seats = new Map();
    for (const s of initialSeats) {
      this.seats.set(s.id, {
        ...s,
        status: 'available',
        holdId: null,
        ownerUserId: null,
        holdExpiresAt: null,
        soldAt: null,
      });
    }

    this.holds = new Map();
    this.activeHolds = new Map();
    this.sweeperTimer = null;
    this.summary = {
      total: this.seats.size,
      available: this.seats.size,
      held: 0,
      sold: 0,
    };
  }

  /**
   * Starts the background sweeper interval to expire stale active and stalled paying holds.
   *
   * @param {number} [intervalMs=DEFAULT_CONFIG.sweepIntervalMs]
   */
  startSweeper(intervalMs = DEFAULT_CONFIG.sweepIntervalMs) {
    if (this.sweeperTimer) {
      return;
    }
    this.sweeperTimer = setInterval(() => {
      this.expireStaleHolds();
    }, intervalMs);
    if (typeof this.sweeperTimer.unref === 'function') {
      this.sweeperTimer.unref();
    }
  }

  /**
   * Stops the background sweeper if running.
   */
  stopSweeper() {
    if (this.sweeperTimer) {
      clearInterval(this.sweeperTimer);
      this.sweeperTimer = null;
    }
  }

  /**
   * Sweeps all active holds that passed TTL and all paying holds that exceeded
   * `paymentProcessingTimeoutMs`. Runs in O(active holds).
   *
   * @returns {number} Number of holds expired during this sweep.
   */
  expireStaleHolds() {
    const now = this.clock();
    let expiredCount = 0;
    const expiredSeatIds = [];

    for (const hold of this.activeHolds.values()) {
      const isExpiredActive = hold.status === 'active' && now >= hold.expiresAt;
      const isStalledPayment =
        hold.status === 'paying' &&
        now >= hold.payingStartedAt + this.paymentProcessingTimeoutMs;

      if (isExpiredActive || isStalledPayment) {
        const released = this._expireHold(hold, now);
        if (released.length > 0) {
          expiredSeatIds.push(...released);
        }
        expiredCount += 1;
      }
    }

    if (expiredCount > 0) {
      this.emit('seats:updated', {
        reason: 'hold:expired',
        seatIds: expiredSeatIds,
        summary: { ...this.summary },
        serverTime: now,
      });
    }

    return expiredCount;
  }

  /**
   * Lists seats with optional status/section filtering and offset/limit pagination.
   * Lazily expires due active holds before reading.
   *
   * @param {object} [filters]
   * @param {string} [filters.status]
   * @param {string} [filters.section]
   * @param {number} [filters.limit]
   * @param {number} [filters.offset]
   * @returns {{ seats: Array<object>, summary: { total: number, available: number, held: number, sold: number }, serverTime: number }}
   */
  listSeats({ status, section, limit, offset } = {}) {
    const now = this.clock();
    this._expireDueActiveHolds(now);

    const startOffset =
      offset !== undefined && offset !== null && Number.isFinite(Number(offset)) && Number(offset) > 0
        ? Math.floor(Number(offset))
        : 0;
    const maxLimit =
      limit !== undefined && limit !== null && Number.isFinite(Number(limit)) && Number(limit) >= 0
        ? Math.floor(Number(limit))
        : Infinity;

    const result = [];
    let matched = 0;

    if (maxLimit > 0) {
      for (const seat of this.seats.values()) {
        if (status && seat.status !== status) {
          continue;
        }
        if (section && seat.section !== section) {
          continue;
        }
        if (matched < startOffset) {
          matched += 1;
          continue;
        }
        matched += 1;
        result.push(this._serializeSeat(seat));
        if (result.length >= maxLimit) {
          break;
        }
      }
    }

    return {
      seats: result,
      summary: { ...this.summary },
      serverTime: now,
    };
  }

  /**
   * Lazily expires due active holds and returns the current inventory summary.
   *
   * @returns {{ total: number, available: number, held: number, sold: number }}
   */
  getSummary() {
    this._expireDueActiveHolds(this.clock());
    return { ...this.summary };
  }

  /**
   * Atomically creates a hold over one or more seats after validating availability
   * in canonical sorted seat ID order.
   *
   * @param {{ userId: string, seatIds: Array<string> }} input
   * @returns {object} Serialized hold.
   */
  createHold({ userId, seatIds }) {
    const normalizedUserId = this._requireValidUserId(userId);
    if (!Array.isArray(seatIds) || seatIds.length === 0) {
      throw new BookingError(400, ERROR_CODES.INVALID_SEATS, 'seatIds must be a non-empty array');
    }

    const uniqueSeatIds = [
      ...new Set(
        seatIds.map((id) => (id === null || id === undefined ? '' : String(id).trim()))
      ),
    ];
    if (uniqueSeatIds.some((id) => !id)) {
      throw new BookingError(
        400,
        ERROR_CODES.INVALID_SEATS,
        'seatIds must not contain empty values'
      );
    }
    if (uniqueSeatIds.length > this.maxSeatsPerHold) {
      throw new BookingError(
        400,
        ERROR_CODES.TOO_MANY_SEATS,
        `Cannot hold more than ${this.maxSeatsPerHold} seats in one request`
      );
    }

    const sortedSeatIds = [...uniqueSeatIds].sort();
    const now = this.clock();
    const targetSeats = [];
    const conflicts = [];

    // Phase 1: Validate every seat in canonical sorted order and lazily refresh stale holds
    for (const seatId of sortedSeatIds) {
      const seat = this.seats.get(seatId);
      if (!seat) {
        throw new BookingError(404, ERROR_CODES.SEAT_NOT_FOUND, `Seat ${seatId} does not exist`);
      }

      this._refreshSeat(seat, now);

      if (seat.status !== 'available') {
        conflicts.push({ seatId: seat.id, status: seat.status });
      } else {
        targetSeats.push(seat);
      }
    }

    if (conflicts.length > 0) {
      throw new BookingError(
        409,
        ERROR_CODES.SEATS_UNAVAILABLE,
        `Requested seat(s) unavailable: ${conflicts.map((c) => c.seatId).join(', ')}`,
        { conflicts }
      );
    }

    // Phase 2: All seats are available — atomically transition them to `held`
    const holdId = `hold_${randomUUID()}`;
    const expiresAt = now + this.holdTtlMs;
    const totalCents = targetSeats.reduce((sum, s) => sum + s.priceCents, 0);

    const hold = {
      id: holdId,
      userId: normalizedUserId,
      seatIds: sortedSeatIds,
      totalCents,
      status: 'active',
      createdAt: now,
      expiresAt,
      payingStartedAt: null,
      paymentId: null,
    };

    this.holds.set(holdId, hold);
    this.activeHolds.set(holdId, hold);
    for (const seat of targetSeats) {
      this._setSeatStatus(seat, 'held');
      seat.holdId = holdId;
      seat.ownerUserId = normalizedUserId;
      seat.holdExpiresAt = expiresAt;
    }

    const serializedHold = this._serializeHold(hold);
    this.emit('hold:created', {
      hold: serializedHold,
      seatIds: [...hold.seatIds],
      timestamp: now,
    });
    this.emit('seats:updated', {
      reason: 'hold:created',
      seatIds: [...hold.seatIds],
      summary: { ...this.summary },
      serverTime: now,
    });

    return serializedHold;
  }

  /**
   * Fetches a hold by ID, lazily expiring it if past TTL.
   *
   * @param {string} holdId
   * @returns {object} Serialized hold.
   */
  getHold(holdId) {
    const hold = this._requireHold(holdId);
    const now = this.clock();
    if ((hold.status === 'active' || hold.status === 'releasing') && now >= hold.expiresAt) {
      this._expireSingleHold(hold, now);
    }
    return this._serializeHold(hold);
  }

  /**
   * Releases an active hold owned by `userId`, returning its seats to `'available'`.
   *
   * @param {{ holdId: string, userId: string }} input
   * @returns {object} Serialized hold.
   */
  releaseHold({ holdId, userId }) {
    const hold = this._requireHold(holdId);
    if (!userId || typeof userId !== 'string' || hold.userId !== userId.trim()) {
      throw new BookingError(
        403,
        ERROR_CODES.FORBIDDEN,
        'Only the hold owner can release this hold'
      );
    }
    if (hold.status === 'completed') {
      throw new BookingError(
        409,
        ERROR_CODES.HOLD_ALREADY_PAID,
        'Cannot release a completed booking'
      );
    }
    if (hold.status === 'paying') {
      throw new BookingError(
        409,
        ERROR_CODES.PAYMENT_IN_PROGRESS,
        'Cannot release a hold while payment is in progress'
      );
    }

    const now = this.clock();
    if ((hold.status === 'active' || hold.status === 'releasing') && now >= hold.expiresAt) {
      this._expireSingleHold(hold, now);
      return this._serializeHold(hold);
    }

    if (hold.status === 'active') {
      if (this.cancelGraceMs > 0) {
        hold.status = 'releasing';
        hold.expiresAt = Math.min(hold.expiresAt, now + this.cancelGraceMs);
        const heldSeatIds = [];
        for (const seatId of hold.seatIds) {
          const seat = this.seats.get(seatId);
          if (seat && seat.status === 'held' && seat.holdId === hold.id) {
            seat.holdExpiresAt = hold.expiresAt;
            heldSeatIds.push(seatId);
          }
        }
        const serializedHold = this._serializeHold(hold);
        this.emit('hold:released', {
          hold: serializedHold,
          seatIds: heldSeatIds,
          timestamp: now,
        });
        if (heldSeatIds.length > 0) {
          this.emit('seats:updated', {
            reason: 'hold:releasing',
            seatIds: heldSeatIds,
            summary: { ...this.summary },
            serverTime: now,
          });
        }
        return serializedHold;
      }

      hold.status = 'released';
      this.activeHolds.delete(hold.id);
      const releasedSeatIds = this._releaseSeatsForHold(hold);
      const serializedHold = this._serializeHold(hold);

      this.emit('hold:released', {
        hold: serializedHold,
        seatIds: releasedSeatIds,
        timestamp: now,
      });
      if (releasedSeatIds.length > 0) {
        this.emit('seats:updated', {
          reason: 'hold:released',
          seatIds: releasedSeatIds,
          summary: { ...this.summary },
          serverTime: now,
        });
      }

      return serializedHold;
    }

    return this._serializeHold(hold);
  }

  /**
   * Synchronously locks an active hold into `'paying'` before any async payment gateway I/O.
   *
   * @param {{ holdId: string, userId: string }} input
   * @returns {object} Serialized hold including `payingStartedAt`.
   */
  beginPayment({ holdId, userId }) {
    const normalizedUserId = this._requireValidUserId(userId);
    const hold = this._requireHold(holdId);

    if (hold.userId !== normalizedUserId) {
      throw new BookingError(403, ERROR_CODES.FORBIDDEN, 'Hold belongs to a different user');
    }

    const now = this.clock();
    if ((hold.status === 'active' || hold.status === 'releasing') && now >= hold.expiresAt) {
      this._expireSingleHold(hold, now);
    }

    if (hold.status === 'completed') {
      throw new BookingError(409, ERROR_CODES.HOLD_ALREADY_PAID, 'Hold has already been paid');
    }
    if (hold.status === 'released' || hold.status === 'releasing') {
      throw new BookingError(409, ERROR_CODES.HOLD_RELEASED, 'Hold was already released');
    }
    if (hold.status === 'expired') {
      throw new BookingError(
        410,
        ERROR_CODES.HOLD_EXPIRED,
        'Hold expired before payment; seats were released'
      );
    }
    if (hold.status === 'paying') {
      throw new BookingError(
        409,
        ERROR_CODES.PAYMENT_IN_PROGRESS,
        'Payment is already being processed for this hold'
      );
    }

    if (!this._holdOwnsAllSeats(hold)) {
      this._expireSingleHold(hold, now);
      throw new BookingError(
        409,
        ERROR_CODES.HOLD_INVALIDATED,
        'Hold no longer owns all requested seats'
      );
    }

    hold.status = 'paying';
    hold.payingStartedAt = now;

    return this._serializeHold(hold, { includePayingStartedAt: true });
  }

  /**
   * Reverts a failed payment attempt back to `'active'` if within TTL, or expires the hold.
   *
   * @param {{ holdId: string }} input
   * @returns {object} Serialized hold.
   */
  abortPayment({ holdId }) {
    const hold = this._requireHold(holdId);
    if (hold.status !== 'paying') {
      return this._serializeHold(hold);
    }

    const now = this.clock();
    if (now < hold.expiresAt) {
      hold.status = 'active';
      hold.payingStartedAt = null;
    } else {
      this._expireSingleHold(hold, now);
    }

    return this._serializeHold(hold);
  }

  /**
   * Atomically finalizes a payment by transitioning all held seats to `'sold'` if the hold
   * is still `'paying'` and owns all seats.
   *
   * @param {{ holdId: string, paymentId: string }} input
   * @returns {{ committed: true, hold: object, soldAt: number } | { committed: false, reason: 'HOLD_EXPIRED_DURING_PAYMENT' }}
   */
  completePayment({ holdId, paymentId }) {
    const hold = this.holds.get(holdId);
    const now = this.clock();

    if (!hold || hold.status !== 'paying' || !this._holdOwnsAllSeats(hold)) {
      return { committed: false, reason: 'HOLD_EXPIRED_DURING_PAYMENT' };
    }

    hold.status = 'completed';
    hold.paymentId = paymentId;
    this.activeHolds.delete(hold.id);

    for (const seatId of hold.seatIds) {
      const seat = this.seats.get(seatId);
      this._setSeatStatus(seat, 'sold');
      seat.ownerUserId = hold.userId;
      seat.holdExpiresAt = null;
      seat.soldAt = now;
    }

    const serializedHold = this._serializeHold(hold);
    this.emit('hold:completed', {
      hold: serializedHold,
      seatIds: [...hold.seatIds],
      paymentId,
      timestamp: now,
    });
    this.emit('seats:updated', {
      reason: 'hold:completed',
      seatIds: [...hold.seatIds],
      summary: { ...this.summary },
      serverTime: now,
    });

    return { committed: true, hold: serializedHold, soldAt: now };
  }

  /**
   * Returns current store metrics and inventory summary.
   *
   * @returns {{ summary: { total: number, available: number, held: number, sold: number }, activeHoldsCount: number, totalHoldsCount: number }}
   */
  getStats() {
    return {
      summary: { ...this.summary },
      activeHoldsCount: this.activeHolds.size,
      totalHoldsCount: this.holds.size,
    };
  }

  _requireValidUserId(userId) {
    if (!userId || typeof userId !== 'string' || !userId.trim()) {
      throw new BookingError(400, ERROR_CODES.INVALID_USER, 'userId must be a non-empty string');
    }
    return userId.trim();
  }

  _requireHold(holdId) {
    const hold = this.holds.get(holdId);
    if (!hold) {
      throw new BookingError(404, ERROR_CODES.HOLD_NOT_FOUND, `Hold ${holdId} does not exist`);
    }
    return hold;
  }

  _setSeatStatus(seat, nextStatus) {
    if (seat.status !== nextStatus) {
      this.summary[seat.status] -= 1;
      seat.status = nextStatus;
      this.summary[nextStatus] += 1;
    }
  }

  _holdOwnsAllSeats(hold) {
    for (const seatId of hold.seatIds) {
      const seat = this.seats.get(seatId);
      if (!seat || seat.status !== 'held' || seat.holdId !== hold.id) {
        return false;
      }
    }
    return true;
  }

  _releaseSeatsForHold(hold) {
    const releasedSeatIds = [];
    for (const seatId of hold.seatIds) {
      const seat = this.seats.get(seatId);
      if (seat && seat.status === 'held' && seat.holdId === hold.id) {
        this._setSeatStatus(seat, 'available');
        seat.holdId = null;
        seat.ownerUserId = null;
        seat.holdExpiresAt = null;
        releasedSeatIds.push(seatId);
      }
    }
    return releasedSeatIds;
  }

  _expireDueActiveHolds(now) {
    let expiredCount = 0;
    const expiredSeatIds = [];

    for (const hold of this.activeHolds.values()) {
      if ((hold.status === 'active' || hold.status === 'releasing') && now >= hold.expiresAt) {
        const released = this._expireHold(hold, now);
        if (released.length > 0) {
          expiredSeatIds.push(...released);
        }
        expiredCount += 1;
      }
    }

    if (expiredCount > 0) {
      this.emit('seats:updated', {
        reason: 'hold:expired',
        seatIds: expiredSeatIds,
        summary: { ...this.summary },
        serverTime: now,
      });
    }

    return expiredCount;
  }

  _expireSingleHold(hold, now) {
    const releasedSeatIds = this._expireHold(hold, now);
    if (releasedSeatIds.length > 0) {
      this.emit('seats:updated', {
        reason: 'hold:expired',
        seatIds: releasedSeatIds,
        summary: { ...this.summary },
        serverTime: now,
      });
    }
    return releasedSeatIds;
  }

  _expireHold(hold, now) {
    if (hold.status === 'expired' || hold.status === 'completed' || hold.status === 'released') {
      this.activeHolds.delete(hold.id);
      return [];
    }

    const wasReleasing = hold.status === 'releasing';
    hold.status = wasReleasing ? 'released' : 'expired';
    this.activeHolds.delete(hold.id);
    const releasedSeatIds = this._releaseSeatsForHold(hold);

    this.emit(wasReleasing ? 'hold:released' : 'hold:expired', {
      hold: this._serializeHold(hold),
      seatIds: releasedSeatIds,
      timestamp: now,
    });

    return releasedSeatIds;
  }

  _refreshSeat(seat, now) {
    if (seat.status === 'held' && seat.holdId) {
      const hold = this.holds.get(seat.holdId);
      if (hold && (hold.status === 'active' || hold.status === 'releasing') && now >= hold.expiresAt) {
        this._expireSingleHold(hold, now);
      }
    }
  }

  _serializeSeat(seat) {
    return {
      id: seat.id,
      section: seat.section,
      row: seat.row,
      number: seat.number,
      priceCents: seat.priceCents,
      status: seat.status,
      holdExpiresAt: seat.holdExpiresAt,
    };
  }

  _serializeHold(hold, { includePayingStartedAt = false } = {}) {
    const serialized = {
      id: hold.id,
      userId: hold.userId,
      seatIds: [...hold.seatIds],
      totalCents: hold.totalCents,
      status: hold.status,
      createdAt: hold.createdAt,
      expiresAt: hold.expiresAt,
      paymentId: hold.paymentId,
    };
    if (includePayingStartedAt) {
      serialized.payingStartedAt = hold.payingStartedAt;
    }
    return serialized;
  }
}
