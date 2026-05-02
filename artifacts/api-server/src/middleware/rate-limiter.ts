import type { Request, RequestHandler } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { logger } from "../lib/logger";

// ─── Per-user message rate limiter ──────────────────────────────────────────
// Caps each user at 15 messages per 60 seconds across all moderation
// endpoints. Exceeding the limit returns HTTP 429 with the exact body
//   { status: "blocked", reason: "rate_limit_exceeded" }
// and the request never reaches the Anthropic API.
//
// "User" is determined in this priority order so a single child's bucket
// follows them across endpoints:
//   1. body.senderId       (process-message, messages, …)
//   2. body.userId         (alternate naming used by some clients)
//   3. body.childId        (parent-facing endpoints)
//   4. params.connectionId (POST /connections/:connectionId/messages)
//   5. params.childId      (GET /relationship-summary/:childId etc.)
//   6. req.ip              (fallback for unauthenticated/anonymous calls)
//
// IPv6-safe via `ipKeyGenerator` (express-rate-limit v8 requires this for
// IP-based keys to avoid bypass via /128 address spam).

export const DEFAULT_WINDOW_MS = 60_000;
export const DEFAULT_MAX_REQUESTS = 15;

export interface RateLimitOptions {
  windowMs?: number;
  max?: number;
  // Override if a downstream service needs a custom prefix (e.g. testing).
  keyPrefix?: string;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function deriveUserKey(req: Request): string {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const params = req.params as Record<string, string>;

  return (
    asString(body["senderId"]) ??
    asString(body["userId"]) ??
    asString(body["childId"]) ??
    asString(params["connectionId"]) ??
    asString(params["childId"]) ??
    // ipKeyGenerator normalises IPv6 to a /64 subnet so individual /128
    // addresses can't each get their own bucket.
    `ip:${ipKeyGenerator(req.ip ?? "unknown")}`
  );
}

export function createMessageRateLimiter(
  options: RateLimitOptions = {},
): RequestHandler {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const max = options.max ?? DEFAULT_MAX_REQUESTS;
  const prefix = options.keyPrefix ?? "msg";

  return rateLimit({
    windowMs,
    max,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    // express-rate-limit v8: returning a string from keyGenerator is
    // sufficient. We namespace by prefix so multiple limiters with different
    // configurations can coexist without bucket collisions.
    keyGenerator: (req) => `${prefix}:${deriveUserKey(req as Request)}`,
    handler: (req, res) => {
      const key = deriveUserKey(req as Request);
      logger.warn(
        {
          key,
          path: req.path,
          method: req.method,
          windowMs,
          max,
        },
        "rate_limit_exceeded",
      );
      // Exact response shape required by spec — do NOT add extra fields,
      // do NOT call the Anthropic API, do NOT continue the chain.
      res.status(429).json({
        status: "blocked",
        reason: "rate_limit_exceeded",
      });
    },
  });
}
