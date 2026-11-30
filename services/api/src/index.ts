import { loadEnv } from "./config/env";
import { createApp } from "./app";
import { prisma } from "@parada/database";

async function main() {
  const env = loadEnv();
  // Reservation expiry + "expiring" alerts, published live once a minute.
  const app = createApp({ reservationSweepMs: 60_000 });

  // Express 5 hands a listen failure (e.g. EADDRINUSE) to this callback
  // instead of throwing, so it must be checked here.
  const server = app.listen(env.port, env.host, (error?: Error) => {
    if (error) {
      console.error(`[api] failed to start on ${env.host}:${env.port}:`, error.message);
      process.exit(1);
    }
    console.log(`[api] PARADA API listening on http://${env.host}:${env.port}`);
  });

  const shutdown = async () => {
    // Stop accepting connections; exit once every open one has finished.
    server.close(async () => {
      await prisma.$disconnect();
      process.exit(0);
    });
    // Idle keep-alive sockets never complete a request on their own, and open
    // SSE streams (/realtime/stream) count as active for as long as the client
    // stays subscribed, so close() alone would wait until the platform's
    // SIGKILL. Drop idle sockets now, end the rest after a short grace period
    // (clients reconnect and resync), and never outlive a 10 s grace window.
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), 5_000).unref();
    setTimeout(() => process.exit(0), 10_000).unref();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[api] failed to start:", err);
  process.exit(1);
});
