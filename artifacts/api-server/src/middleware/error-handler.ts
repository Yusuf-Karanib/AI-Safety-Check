import type { ErrorRequestHandler } from "express";
import { logger } from "../lib/logger";

// ─── Global error handler ──────────────────────────────────────────────
// Last middleware in the stack. Catches:
//   1. Anthropic SDK errors (APIConnectionError, APIConnectionTimeoutError,
//      APIError, APIUserAbortError, RateLimitError, …) thrown from any
//      route handler that awaits an Anthropic call. Express 5 auto-routes
//      async throws to error middleware — handlers do not need try/catch.
//   2. Any other unhandled error from a route handler or downstream
//      middleware.
//
// What it does:
//   - Logs the full error (name, message, stack — pino's default Error
//     serializer captures all three) with structured context. Stacks
//     never leak to the client.
//   - Returns a deliberately vague HTTP 500 body so we never leak
//     internal details to a 10-year-old's chat client. Body shape is
//     fixed by spec; do not change without coordinating with the mobile
//     app's error-handling code.
//
// Detection strategy: we match Anthropic-class errors by `err.name`
// rather than `instanceof` against imported classes, because:
//   - api-server doesn't directly depend on @anthropic-ai/sdk; the SDK
//     is reached via @workspace/integrations-anthropic-ai. Adding a
//     direct import here would couple two packages unnecessarily.
//   - Name-based matching survives SDK minor-version bumps that may
//     reshuffle class identities.
// All error names exposed by the SDK that we care about begin with
// "API" (APIError, APIConnectionError, APIConnectionTimeoutError,
// APIUserAbortError) plus "RateLimitError" and "AuthenticationError"
// which extend APIError. We log all of them under the same "anthropic"
// category so ops can grep one tag.

// Matches the Anthropic SDK error class names. The "API[a-zA-Z]*Error"
// branch deliberately allows zero chars between "API" and "Error" so the
// base `APIError` class itself matches (it's the most common one — every
// non-2xx HTTP response from Anthropic is an APIError unless promoted
// to a more specific subclass).
const ANTHROPIC_ERROR_NAME_PATTERN =
  /^(API[a-zA-Z]*Error|RateLimitError|AuthenticationError|PermissionDeniedError|NotFoundError|UnprocessableEntityError|InternalServerError|BadRequestError|ConflictError)$/;

function isAnthropicError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return typeof name === "string" && ANTHROPIC_ERROR_NAME_PATTERN.test(name);
}

// Best-effort connection/timeout categorization for log clarity. We don't
// branch the response on this — the spec says "API connection failures
// AND timeouts" both return the same generic 500 body — but ops want to
// see at a glance whether Anthropic is unreachable vs. just slow.
function anthropicErrorCategory(err: unknown): string {
  const name =
    (err as { name?: string } | null)?.name ?? "UnknownAnthropicError";
  if (name.includes("Timeout")) return "anthropic_timeout";
  if (name.includes("Connection")) return "anthropic_connection";
  if (name === "RateLimitError") return "anthropic_rate_limit";
  if (name === "AuthenticationError") return "anthropic_auth";
  return "anthropic_api";
}

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  // If the response has already started streaming we cannot replace it.
  // Express's default handler is what closes the socket in this case;
  // we just log and fall through.
  if (res.headersSent) {
    logger.error(
      { err, path: req.path, method: req.method },
      "error_after_response_started",
    );
    return _next(err);
  }

  if (isAnthropicError(err)) {
    const category = anthropicErrorCategory(err);
    logger.error(
      {
        err,
        category,
        path: req.path,
        method: req.method,
      },
      category,
    );
  } else {
    logger.error(
      { err, path: req.path, method: req.method },
      "unhandled_error",
    );
  }

  // Body is fixed by spec. DO NOT add extra fields — clients (incl. the
  // mobile app) match on the exact shape.
  res.status(500).json({
    status: "error",
    message: "System processing delay",
  });
};
