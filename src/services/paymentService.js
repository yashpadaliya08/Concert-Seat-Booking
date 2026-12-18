import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DEFAULT_CONFIG } from '../config.js';
import { BookingError, ERROR_CODES } from '../domain/errors.js';

const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Creates the default simulated in-process payment gateway.
 */
export function createDefaultPaymentGateway() {
  return {
    async charge({ holdId, userId, amountCents, idempotencyKey }) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {
        transactionId: `tx_${randomUUID().slice(0, 12)}`,
        holdId,
        userId,
        amountCents,
        idempotencyKey,
      };
    },
    async refund({ transactionId, amountCents, reason }) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return {
        refundId: `rf_${randomUUID().slice(0, 12)}`,
        transactionId,
        amountCents,
        reason,
      };
    },
  };
}

function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item)).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalizeValue(value[key])}`);
  return `{${entries.join(',')}}`;
}

/**
 * Computes a deterministic SHA-256 hex digest for a request payload.
 */
export function computePayloadFingerprint(payload) {
  return createHash('sha256').update(canonicalizeValue(payload)).digest('hex');
}

/**
 * Orchestrates idempotent, timeout-bounded payment execution and automatic
 * refund/reconciliation recovery against a SeatStore and external gateway.
 */
export class PaymentService extends EventEmitter {
  constructor({
    seatStore,
    paymentGateway,
    paymentProcessingTimeoutMs,
    idempotencyTtlMs,
    clock,
  } = {}) {
    super();
    this.seatStore = seatStore;
    this.clock = clock ?? seatStore?.clock ?? (() => Date.now());
    this.paymentGateway = paymentGateway ?? createDefaultPaymentGateway();
    this.paymentProcessingTimeoutMs =
      paymentProcessingTimeoutMs ??
      seatStore?.paymentProcessingTimeoutMs ??
      DEFAULT_CONFIG.paymentProcessingTimeoutMs;
    this.idempotencyTtlMs =
      idempotencyTtlMs ??
      DEFAULT_CONFIG.idempotencyTtlMs ??
      DEFAULT_IDEMPOTENCY_TTL_MS;

    this.payments = new Map();
    this.refunds = new Map();
    this.pendingReconciliations = new Map();
    this.idempotencyCache = new Map();
    this.inFlightIdempotency = new Map();
    this._reconcilingIds = new Set();
  }

  _purgeExpiredIdempotency(now = this.clock()) {
    for (const [key, entry] of this.idempotencyCache.entries()) {
      if (now >= entry.expiresAt) {
        this.idempotencyCache.delete(key);
      }
    }
  }

  async payHold({ holdId, userId, idempotencyKey }) {
    if (typeof userId !== 'string' || !userId.trim()) {
      throw new BookingError(400, ERROR_CODES.INVALID_USER, 'userId must be a non-empty string');
    }
    if (typeof holdId !== 'string' || !holdId.trim()) {
      throw new BookingError(400, ERROR_CODES.INVALID_HOLD, 'holdId must be a non-empty string');
    }

    const normalizedUserId = userId.trim();
    const normalizedHoldId = holdId.trim();
    const rawIdempotencyKey =
      idempotencyKey !== undefined && idempotencyKey !== null
        ? String(idempotencyKey).trim()
        : '';
    const normalizedKey = rawIdempotencyKey
      ? `${normalizedUserId}:${rawIdempotencyKey}`
      : null;

    const fingerprint = computePayloadFingerprint({
      holdId: normalizedHoldId,
      userId: normalizedUserId,
    });

    this._purgeExpiredIdempotency(this.clock());

    if (normalizedKey) {
      if (this.idempotencyCache.has(normalizedKey)) {
        const entry = this.idempotencyCache.get(normalizedKey);
        if (entry.fingerprint !== fingerprint) {
          throw new BookingError(
            422,
            ERROR_CODES.IDEMPOTENCY_CONFLICT,
            'Idempotency key already used with a different request payload'
          );
        }
        return { replayed: true, payment: entry.payment };
      }

      if (this.inFlightIdempotency.has(normalizedKey)) {
        const inFlightFingerprint = this.inFlightIdempotency.get(normalizedKey);
        if (inFlightFingerprint !== fingerprint) {
          throw new BookingError(
            422,
            ERROR_CODES.IDEMPOTENCY_CONFLICT,
            'Idempotency key already in flight with a different request payload'
          );
        }
        throw new BookingError(
          409,
          ERROR_CODES.PAYMENT_IN_PROGRESS,
          'A payment with this idempotency key is already in progress'
        );
      }
    }

    // Acquire paying lock synchronously before awaiting gateway I/O
    const hold = this.seatStore.beginPayment({
      holdId: normalizedHoldId,
      userId: normalizedUserId,
    });

    if (normalizedKey) {
      this.inFlightIdempotency.set(normalizedKey, fingerprint);
    }

    const paymentId = `pay_${randomUUID()}`;
    const chargePromise = Promise.resolve().then(() =>
      this.paymentGateway.charge({
        holdId: hold.id,
        userId: hold.userId,
        amountCents: hold.totalCents,
        idempotencyKey: rawIdempotencyKey || hold.id,
      })
    );

    let timeoutId;
    let timedOut = false;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        reject(
          new BookingError(
            504,
            ERROR_CODES.PAYMENT_TIMEOUT,
            'Payment gateway timed out; hold was not finalized'
          )
        );
      }, this.paymentProcessingTimeoutMs);
      if (typeof timeoutId.unref === 'function') {
        timeoutId.unref();
      }
    });

    let chargeResult;
    try {
      chargeResult = await Promise.race([chargePromise, timeoutPromise]);
    } catch (err) {
      if (normalizedKey) {
        this.inFlightIdempotency.delete(normalizedKey);
      }
      this.seatStore.abortPayment({ holdId: hold.id });

      if (timedOut) {
        // Ensure any hung gateway call that settles later is automatically refunded
        chargePromise
          .then(
            (lateCharge) => {
              if (lateCharge?.transactionId) {
                return this._attemptRefund({
                  transactionId: lateCharge.transactionId,
                  holdId: hold.id,
                  userId: hold.userId,
                  amountCents: hold.totalCents,
                  reason: 'late_charge_after_timeout',
                });
              }
              return undefined;
            },
            () => {}
          )
          .catch(() => {});
        throw err;
      }

      throw new BookingError(
        402,
        ERROR_CODES.PAYMENT_FAILED,
        err?.message || 'Payment declined; no seats were sold'
      );
    } finally {
      clearTimeout(timeoutId);
    }

    const completion = this.seatStore.completePayment({
      holdId: hold.id,
      paymentId,
    });

    if (!completion.committed) {
      if (normalizedKey) {
        this.inFlightIdempotency.delete(normalizedKey);
      }
      const refundResult = await this._attemptRefund({
        transactionId: chargeResult?.transactionId,
        holdId: hold.id,
        userId: hold.userId,
        amountCents: hold.totalCents,
        reason: 'hold_expired_during_payment',
      });
      throw new BookingError(
        410,
        ERROR_CODES.HOLD_EXPIRED_REFUNDED,
        'Hold timed out during payment; automatic refund initiated/queued for reconciliation',
        {
          reason: completion.reason,
          refunded: refundResult.refunded,
          reconciliationRequired: !refundResult.refunded,
          transactionId: chargeResult?.transactionId,
        }
      );
    }

    const payment = {
      id: paymentId,
      transactionId: chargeResult?.transactionId ?? null,
      holdId: hold.id,
      userId: hold.userId,
      seatIds: [...hold.seatIds],
      amountCents: hold.totalCents,
      status: 'succeeded',
      paidAt: completion.soldAt,
    };

    this.payments.set(payment.id, payment);

    let idempotency = null;
    if (normalizedKey) {
      const expiresAt = this.clock() + this.idempotencyTtlMs;
      this.inFlightIdempotency.delete(normalizedKey);
      this.idempotencyCache.set(normalizedKey, {
        payment,
        fingerprint,
        expiresAt,
      });
      idempotency = { cacheKey: normalizedKey, fingerprint, expiresAt };
    }

    this.emit('payment:succeeded', { payment, idempotency });

    return { replayed: false, payment };
  }

  async _attemptRefund({ transactionId, holdId, userId, amountCents, reason }) {
    const attemptedAt = this.clock();
    try {
      const gatewayResult = await this.paymentGateway.refund({
        transactionId,
        amountCents,
        reason,
      });
      const refund = {
        id: gatewayResult?.refundId ?? `rf_${randomUUID()}`,
        transactionId,
        holdId,
        userId,
        amountCents,
        reason,
        status: 'refunded',
        refundedAt: this.clock(),
      };
      this.refunds.set(refund.id, refund);
      this.emit('payment:refunded', { refund });
      return { refunded: true, refund };
    } catch (err) {
      const reconciliation = {
        id: `rec_${randomUUID()}`,
        transactionId,
        holdId,
        userId,
        amountCents,
        reason,
        error: err?.message || String(err),
        attempts: 1,
        createdAt: attemptedAt,
        lastAttemptAt: attemptedAt,
        status: 'pending_refund_reconciliation',
      };
      this.pendingReconciliations.set(reconciliation.id, reconciliation);
      this.emit('refund:reconciliation_required', { reconciliation });
      return { refunded: false, reconciliation };
    }
  }

  getPendingReconciliations() {
    return Array.from(this.pendingReconciliations.values()).map((record) => ({ ...record }));
  }

  async reconcilePendingRefunds() {
    const records = Array.from(this.pendingReconciliations.values());
    let attempted = 0;
    let succeeded = 0;

    for (const record of records) {
      if (
        !this.pendingReconciliations.has(record.id) ||
        this._reconcilingIds.has(record.id)
      ) {
        continue;
      }

      this._reconcilingIds.add(record.id);
      attempted += 1;
      const attemptTime = this.clock();

      try {
        const gatewayResult = await this.paymentGateway.refund({
          transactionId: record.transactionId,
          amountCents: record.amountCents,
          reason: record.reason,
        });
        const refund = {
          id: gatewayResult?.refundId ?? `rf_${randomUUID()}`,
          transactionId: record.transactionId,
          holdId: record.holdId,
          userId: record.userId,
          amountCents: record.amountCents,
          reason: record.reason,
          reconciliationId: record.id,
          status: 'refunded',
          refundedAt: this.clock(),
        };
        this.refunds.set(refund.id, refund);
        this.pendingReconciliations.delete(record.id);
        succeeded += 1;
        this.emit('payment:refunded', { refund });
      } catch (err) {
        record.attempts += 1;
        record.lastAttemptAt = attemptTime;
        record.error = err?.message || String(err);
      } finally {
        this._reconcilingIds.delete(record.id);
      }
    }

    return {
      attempted,
      succeeded,
      remaining: this.pendingReconciliations.size,
    };
  }
}
