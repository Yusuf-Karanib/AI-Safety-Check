import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";
import { errorHandler } from "./middleware/error-handler";

const app: Express = express();

// This artifact runs behind the Replit shared proxy at localhost:80.
// Without `trust proxy`, every request appears to come from the proxy's
// loopback address, which collapses the rate-limiter's IP-fallback bucket
// into a single global one and breaks the limiter for unauthenticated
// callers. Trust exactly one hop (the shared proxy) — never `true`, which
// would let any client spoof X-Forwarded-For.
app.set("trust proxy", 1);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use("/api", router);

// Global error handler — MUST be last. Catches:
//   - Anthropic SDK throws (connection failures, timeouts, API errors)
//     auto-bubbled from async route handlers (Express 5 behavior).
//   - express.json() body-parse errors (malformed JSON → SyntaxError).
//   - Any other unhandled exception in route handlers or middleware.
// Returns the spec-fixed body { status: "error", message: "System
// processing delay" } and logs the full error+stack via pino.
app.use(errorHandler);

export default app;
