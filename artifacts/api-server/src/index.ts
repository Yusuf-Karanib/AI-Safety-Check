import { createServer } from "node:http";
import app from "./app";
import { logger } from "./lib/logger";
import { attachSocketServer } from "./lib/socket-server";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

// Wrap Express in a raw http.Server so Socket.io can hook into the same
// listener. Without this we'd need a second port (which the shared proxy
// can't route to).
const httpServer = createServer(app);
const io = attachSocketServer(httpServer);

httpServer.listen(port, (err?: Error) => {
  if (err) {
    logger.error({ err }, "Error listening on port");
    process.exit(1);
  }

  logger.info({ port }, "Server listening (HTTP + Socket.io)");
});

// Graceful shutdown: close socket connections and the HTTP listener so
// in-flight Anthropic calls can settle and clients receive a clean
// disconnect rather than a TCP RST. Bounded by a hard timeout so a
// hung connection can't block redeploys forever.
let shuttingDown = false;
const SHUTDOWN_TIMEOUT_MS = 10_000;

function gracefulShutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "shutdown_initiated");

  const forceExit = setTimeout(() => {
    logger.warn({ signal }, "shutdown_timeout_force_exit");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  io.close(() => {
    httpServer.close((err) => {
      if (err) logger.error({ err }, "shutdown_http_close_error");
      else logger.info("shutdown_complete");
      process.exit(0);
    });
  });
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
