// ─── API client for the Express backend ─────────────────────────────────────
// Three exported functions plus a small request helper. Every error path
// surfaces as an `ApiError` with a UI-safe `userMessage` so callers can
// render it directly without leaking server internals (stack traces,
// raw 500 bodies, network details, etc.).
//
// Server contract notes:
//   - The api-server's global error handler returns
//       { status: "error", message: "System processing delay" }
//     with HTTP 500 for any unhandled error or Anthropic SDK failure.
//     We surface that `message` verbatim when the body matches.
//   - The rate limiter responds 429 with a JSON body. We always render a
//     friendly "slow down" message regardless of the body shape.
// ────────────────────────────────────────────────────────────────────────────

// Resolve the base URL once. In a Vite app this is set via
// `VITE_API_BASE_URL`; in a Node/test environment fall back to
// `process.env.API_BASE_URL`; in the browser default to "/api" so the
// request is same-origin and goes through whatever proxy is in front.
// This file is ESM (top-level `export`), so it will never be parsed as
// CommonJS — `import.meta` is always available. The `?.` chain guards
// only against bundlers that don't populate `import.meta.env`.
const API_BASE_URL = (() => {
  if (import.meta?.env?.VITE_API_BASE_URL) {
    return stripTrailingSlash(import.meta.env.VITE_API_BASE_URL);
  }
  if (typeof process !== "undefined" && process.env?.API_BASE_URL) {
    return stripTrailingSlash(process.env.API_BASE_URL);
  }
  return "/api";
})();

function stripTrailingSlash(s) {
  return s.endsWith("/") ? s.slice(0, -1) : s;
}

/**
 * Error type thrown by every function in this module. Always has a
 * `userMessage` that is safe to render directly in the UI.
 *
 *   code         — short machine-readable tag (e.g. "rate_limited",
 *                  "server_error", "network_error", "bad_request").
 *   userMessage  — UI-safe string. Never contains server stack traces.
 *   status       — HTTP status when applicable, else null.
 *   cause        — original Error / response body for debugging.
 */
export class ApiError extends Error {
  constructor({ code, userMessage, status = null, cause = null }) {
    super(userMessage);
    this.name = "ApiError";
    this.code = code;
    this.userMessage = userMessage;
    this.status = status;
    this.cause = cause;
  }
}

// Default UI-safe messages keyed by error code.
const DEFAULT_MESSAGES = {
  rate_limited:
    "You're sending messages too quickly. Please wait a moment and try again.",
  server_error:
    "We're having trouble processing your request. Please try again in a moment.",
  network_error:
    "Couldn't reach the server. Please check your connection and try again.",
  bad_request:
    "That request couldn't be completed. Please double-check and try again.",
  unauthorized:
    "You need to sign in again to continue.",
  forbidden:
    "You don't have permission to do that.",
  not_found:
    "We couldn't find what you were looking for.",
  unknown:
    "Something went wrong. Please try again.",
};

// Try to pull a server-provided user-safe message out of a response body
// without trusting it blindly. We accept it only if it's a non-empty
// string of reasonable length and doesn't look like a stack trace or
// raw error dump.
function pickServerMessage(body) {
  if (!body || typeof body !== "object") return null;
  const candidates = [body.message, body.error, body.reason];
  for (const c of candidates) {
    if (typeof c !== "string") continue;
    const trimmed = c.trim();
    if (trimmed.length === 0 || trimmed.length > 200) continue;
    // Reject things that look like stack traces / file paths / code refs.
    if (/\n|\bat\s+\w|\.js:\d|node_modules|TypeError:|SyntaxError:/.test(trimmed)) {
      continue;
    }
    return trimmed;
  }
  return null;
}

// Best-effort JSON parse — returns null on any failure (empty body, HTML
// error pages from upstream proxies, etc.). Never throws.
async function safeReadJson(res) {
  const text = await res.text().catch(() => "");
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Core request helper. Maps every failure mode to an ApiError before
// returning. Callers should `await request(...)` and catch ApiError.
async function request(path, { method = "GET", body, signal } = {}) {
  const url = `${API_BASE_URL}${path}`;
  const init = {
    method,
    headers: { Accept: "application/json" },
    signal,
  };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    // fetch() rejects on network errors, DNS failures, CORS pre-flight
    // failures, and AbortError. Surface AbortError as-is so the caller
    // can distinguish user-cancelled requests; everything else is a
    // network_error from the UI's perspective.
    if (err?.name === "AbortError") throw err;
    throw new ApiError({
      code: "network_error",
      userMessage: DEFAULT_MESSAGES.network_error,
      cause: err,
    });
  }

  const data = await safeReadJson(res);

  if (res.ok) return data;

  // ─── Map non-2xx to a clean ApiError ───────────────────────────────
  const status = res.status;
  let code = "unknown";
  if (status === 400) code = "bad_request";
  else if (status === 401) code = "unauthorized";
  else if (status === 403) code = "forbidden";
  else if (status === 404) code = "not_found";
  else if (status === 429) code = "rate_limited";
  else if (status >= 500) code = "server_error";

  // For 5xx we surface a server message ONLY when it (a) lives inside
  // the api-server's spec shape `{status:"error", message:"..."}` AND
  // (b) passes the same safety heuristic we apply to 4xx — short, no
  // newlines, no stack-trace markers. Today the global error handler
  // always returns "System processing delay" so this is the same
  // outcome, but if a future 500-emitting layer adds richer text, the
  // heuristic still keeps internals out of the UI.
  let userMessage;
  if (code === "server_error") {
    const serverMsg =
      data?.status === "error" ? pickServerMessage(data) : null;
    userMessage = serverMsg ?? DEFAULT_MESSAGES.server_error;
  } else if (code === "rate_limited") {
    // Always show the friendly "slow down" string — a server-supplied
    // message here is unlikely to be more user-appropriate.
    userMessage = DEFAULT_MESSAGES.rate_limited;
  } else if (code === "unknown") {
    // Unmapped 4xx (409, 422, 451, …): treat as a generic bad-request
    // for UX purposes rather than the vaguer "Something went wrong".
    userMessage = pickServerMessage(data) ?? DEFAULT_MESSAGES.bad_request;
  } else {
    userMessage = pickServerMessage(data) ?? DEFAULT_MESSAGES[code] ?? DEFAULT_MESSAGES.unknown;
  }

  throw new ApiError({ code, userMessage, status, cause: data });
}

// ─── Public API ────────────────────────────────────────────────────────────

/**
 * Send a chat message through the moderation pipeline.
 * Resolves with the server's moderation result on success.
 * Throws ApiError on any failure (rate-limit, server error, network, …).
 *
 * @param {string} text        — message body
 * @param {string} senderId    — id of the sending user
 * @param {string} receiverId  — id of the intended recipient
 * @param {object} [opts]
 * @param {AbortSignal} [opts.signal] — optional abort signal for cancellation
 */
export function sendMessage(text, senderId, receiverId, { signal } = {}) {
  if (typeof text !== "string" || text.length === 0) {
    return Promise.reject(
      new ApiError({
        code: "bad_request",
        userMessage: "Please type a message before sending.",
      }),
    );
  }
  if (typeof senderId !== "string" || senderId.length === 0) {
    return Promise.reject(
      new ApiError({
        code: "bad_request",
        userMessage: "Missing sender id — please sign in again.",
      }),
    );
  }
  if (typeof receiverId !== "string" || receiverId.length === 0) {
    return Promise.reject(
      new ApiError({
        code: "bad_request",
        userMessage: "Pick someone to send this message to.",
      }),
    );
  }
  return request("/process-message", {
    method: "POST",
    body: { text, senderId, receiverId },
    signal,
  });
}

/**
 * Fetch the parent dashboard — the list of flagged messages for every
 * child linked to this parent.
 * Throws ApiError on any failure.
 *
 * @param {string} parentId
 * @param {object} [opts]
 * @param {AbortSignal} [opts.signal]
 */
export function fetchParentDashboard(parentId, { signal } = {}) {
  if (typeof parentId !== "string" || parentId.length === 0) {
    return Promise.reject(
      new ApiError({
        code: "bad_request",
        userMessage: "A parent id is required to load the dashboard.",
      }),
    );
  }
  // encodeURIComponent so an attacker-controlled id can't break out of
  // the path or inject query-string segments.
  return request(
    `/parents/${encodeURIComponent(parentId)}/flagged-messages`,
    { method: "GET", signal },
  );
}

/**
 * Approve or deny a pending connection between two children.
 * Throws ApiError on any failure.
 *
 * @param {string} connectionId
 * @param {"approved"|"pending"} status
 * @param {object} [opts]
 * @param {AbortSignal} [opts.signal]
 */
export function updateConnectionStatus(connectionId, status, { signal } = {}) {
  if (typeof connectionId !== "string" || connectionId.length === 0) {
    return Promise.reject(
      new ApiError({
        code: "bad_request",
        userMessage: "Missing connection id.",
      }),
    );
  }
  // Validate against the backend's CHECK constraint values up-front so
  // the user gets immediate feedback instead of a round-trip 400.
  if (status !== "approved" && status !== "pending") {
    return Promise.reject(
      new ApiError({
        code: "bad_request",
        userMessage: "Connection status must be either 'approved' or 'pending'.",
      }),
    );
  }
  return request(`/connections/${encodeURIComponent(connectionId)}`, {
    method: "PATCH",
    body: { status },
    signal,
  });
}
