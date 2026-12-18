import { SeatStore } from '../domain/seatStore.js';
import { PaymentService } from './paymentService.js';

/**
 * Unified booking facade composing SeatStore (inventory & holds) with
 * PaymentService (idempotent payments, timeouts, refunds & reconciliations).
 */
export class BookingService {
  constructor(options = {}) {
    this.seatStore = new SeatStore(options);
    this.paymentService = new PaymentService({
      ...options,
      seatStore: this.seatStore,
    });
  }

  get clock() {
    return this.seatStore.clock;
  }

  get seats() {
    return this.seatStore.seats;
  }

  get holds() {
    return this.seatStore.holds;
  }

  get payments() {
    return this.paymentService.payments;
  }

  get refunds() {
    return this.paymentService.refunds;
  }

  get pendingReconciliations() {
    return this.paymentService.pendingReconciliations;
  }

  startSweeper(intervalMs) {
    return this.seatStore.startSweeper(intervalMs);
  }

  stopSweeper() {
    return this.seatStore.stopSweeper();
  }

  expireStaleHolds() {
    return this.seatStore.expireStaleHolds();
  }

  listSeats(filters) {
    return this.seatStore.listSeats(filters);
  }

  getSummary() {
    return this.seatStore.getSummary();
  }

  createHold(params) {
    return this.seatStore.createHold(params);
  }

  getHold(holdId) {
    return this.seatStore.getHold(holdId);
  }

  releaseHold(params) {
    return this.seatStore.releaseHold(params);
  }

  payHold(params) {
    return this.paymentService.payHold(params);
  }

  getPendingReconciliations() {
    return this.paymentService.getPendingReconciliations();
  }

  reconcilePendingRefunds() {
    return this.paymentService.reconcilePendingRefunds();
  }

  getMetrics() {
    return {
      ...this.seatStore.getStats(),
      paymentsCount: this.paymentService.payments.size,
      refundsCount: this.paymentService.refunds.size,
      pendingReconciliationsCount: this.paymentService.pendingReconciliations.size,
    };
  }

  _emitterForEvent(event) {
    if (
      typeof event === 'string' &&
      (event.startsWith('payment:') || event.startsWith('refund:'))
    ) {
      return this.paymentService;
    }
    return this.seatStore;
  }

  on(event, listener) {
    this._emitterForEvent(event).on(event, listener);
    return this;
  }

  once(event, listener) {
    this._emitterForEvent(event).once(event, listener);
    return this;
  }

  off(event, listener) {
    this._emitterForEvent(event).off(event, listener);
    return this;
  }

  removeListener(event, listener) {
    return this.off(event, listener);
  }
}
