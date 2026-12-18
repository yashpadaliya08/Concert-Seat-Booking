import http from 'node:http';
import { createRouter } from './http/router.js';

/**
 * Creates the HTTP server wired with the booking router and SSE lifecycle cleanup.
 */
export function createApp(bookingService, options = {}) {
  const sseClients = options.sseClients ?? new Set();
  const router = createRouter(bookingService, { ...options, sseClients });
  const server = http.createServer(router);

  function closeSseClients() {
    for (const client of sseClients) {
      try {
        client.end();
      } catch {}
    }
    sseClients.clear();
  }

  const origClose = server.close.bind(server);
  server.close = (cb) => {
    closeSseClients();
    server.closeIdleConnections?.();
    return origClose(cb);
  };

  server.on('close', closeSseClients);

  return server;
}
