import { DEFAULT_CONFIG } from './config.js';
import { BookingService } from './services/bookingService.js';
import { createApp } from './server.js';

const bookingService = new BookingService({
  dbPath: DEFAULT_CONFIG.dbPath,
  holdTtlMs: DEFAULT_CONFIG.holdTtlMs,
  cancelGraceMs: DEFAULT_CONFIG.cancelGraceMs,
  maxSeatsPerHold: DEFAULT_CONFIG.maxSeatsPerHold,
  paymentProcessingTimeoutMs: DEFAULT_CONFIG.paymentProcessingTimeoutMs,
});

bookingService.startSweeper(DEFAULT_CONFIG.sweepIntervalMs);

const server = createApp(bookingService);

server.listen(DEFAULT_CONFIG.port, () => {
  console.log(
    `Concert Seat Booking service listening on http://localhost:${DEFAULT_CONFIG.port}`
  );
  console.log(
    `Hold TTL: ${DEFAULT_CONFIG.holdTtlMs}ms | Max seats/hold: ${DEFAULT_CONFIG.maxSeatsPerHold}`
  );
});

let shuttingDown = false;

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  bookingService.stopSweeper();
  server.close(() => {
    bookingService.close();
    process.exit(0);
  });
  server.closeAllConnections?.();
  setTimeout(() => {
    bookingService.close();
    process.exit(0);
  }, 5000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
