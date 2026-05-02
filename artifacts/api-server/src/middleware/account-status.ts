import type { Request, RequestHandler } from "express";
import { eq } from "drizzle-orm";
import { db, usersTable, type AccountStatus } from "@workspace/db";
import { logger } from "../lib/logger";

// ─── Account-status middleware ─────────────────────────────────────────────
// Looks up the inbound user's `account_status` row. If status is "frozen"
// (or any non-"active" terminal state we treat as frozen), the request is
// intercepted with HTTP 403 BEFORE any other engine logic runs — including
// the rate limiter and the moderation pipeline. This means a frozen user
// pays no Anthropic cost, consumes no rate-limit budget, and writes no
// fragmented-bullying buffer entries.
//
// User-id derivation matches the rate-limiter so a single user is tracked
// consistently across endpoints:
//   1. body.senderId  →  2. body.userId  →  3. body.childId
//   4. params.connectionId  →  5. params.childId
// If none are present the middleware passes through (anonymous probes /
// unauthenticated calls aren't subject to per-user freezes — see KNOWN
// LIMITATIONS at the bottom of this file).
//
// A small bounded TTL cache (default 30s, max 10 000 entries with simple
// LRU eviction) avoids hitting Postgres on every request. Admin-initiated
// freezes won't take effect for up to TTL seconds; call
// clearAccountStatusCache(userId?) from an admin endpoint to force an
// immediate re-read.

export const DEFAULT_CACHE_TTL_MS = 30_000;
export const MAX_CACHE_ENTRIES = 10_000;
// Real user IDs are short. Anything beyond this is almost certainly an
// abuse attempt to inflate the cache; we refuse to cache or even look up
// such IDs and just pass the request through to the rate-limiter, where
// the IP-based fallback bucket will catch repeated abuse.
export const MAX_USER_ID_LENGTH = 256;

interface CacheEntry {
  status: string; // already normalized (trim + lowercase)
  expiresAt: number;
}

// Map preserves insertion order, so deleting the first key on overflow
// gives us a simple FIFO/LRU eviction. We refresh insertion order on hit
// (delete + set) so frequently-checked users stay warm.
const cache = new Map<string, CacheEntry>();

function cacheGet(key: string, now: number): CacheEntry | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    cache.delete(key);
    return undefined;
  }
  // Refresh recency.
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function cacheSet(key: string, entry: CacheEntry): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function clearAccountStatusCache(userId?: string): void {
  if (userId === undefined) {
    cache.clear();
    return;
  }
  cache.delete(userId);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function deriveUserId(req: Request): string | undefined {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const params = req.params as Record<string, string>;
  return (
    asString(body["senderId"]) ??
    asString(body["userId"]) ??
    asString(body["childId"]) ??
    asString(params["connectionId"]) ??
    asString(params["childId"])
  );
}

// Status comes from a free-form text column, so normalize before
// comparing — a row written as "Frozen" or " frozen " must still block.
function normalizeStatus(raw: string | null | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

// "frozen" is the canonical block reason. "suspended" is treated the
// same for fail-safe reasons. Anything else (including unknown rows
// represented as the empty string) passes through.
function isBlocked(normalizedStatus: string): boolean {
  return normalizedStatus === "frozen" || normalizedStatus === "suspended";
}

async function fetchAccountStatus(userId: string): Promise<string> {
  const rows = await db
    .select({ status: usersTable.accountStatus })
    .from(usersTable)
    .where(eq(usersTable.id, userId))
    .limit(1);
  if (rows.length === 0) return ""; // unknown user — represented as empty
  return normalizeStatus(rows[0]!.status as AccountStatus);
}

export interface AccountStatusOptions {
  cacheTtlMs?: number;
}

export function accountStatusMiddleware(
  options: AccountStatusOptions = {},
): RequestHandler {
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;

  return async (req, res, next) => {
    const userId = deriveUserId(req);

    // Anonymous request — pass through. The rate-limiter still applies
    // a per-IP bucket downstream so this isn't a free pass.
    if (!userId) return next();

    // Refuse to look up or cache absurdly long IDs. Pass through and let
    // the rate-limiter's IP-fallback bucket absorb any abuse.
    if (userId.length > MAX_USER_ID_LENGTH) {
      logger.warn(
        { length: userId.length, path: req.path },
        "account_status_oversized_user_id_skipped",
      );
      return next();
    }

    const now = Date.now();
    let entry = cacheGet(userId, now);
    if (!entry) {
      try {
        const status = await fetchAccountStatus(userId);
        entry = { status, expiresAt: now + cacheTtlMs };
        cacheSet(userId, entry);
      } catch (err) {
        // DB hiccup — fail OPEN so the moderation pipeline keeps working.
        // Rationale: failing closed would take the entire chat product
        // offline for every active user during a Postgres blip; a brief
        // window where a recently-frozen user can still send messages is
        // the lesser evil for a chat product. We log loudly and DO NOT
        // cache the failure (so recovery is immediate).
        logger.error(
          { err, userId, path: req.path },
          "account_status_lookup_failed",
        );
        return next();
      }
    }

    if (isBlocked(entry.status)) {
      logger.warn(
        { userId, path: req.path, method: req.method, status: entry.status },
        "account_frozen_request_blocked",
      );
      // 403 + JSON body that mirrors the rate-limiter's shape so clients
      // can switch on `reason` to differentiate "wait a minute" from
      // "contact your parent."
      res.status(403).json({
        status: "blocked",
        reason: "account_frozen",
      });
      return;
    }

    return next();
  };
}

// ─── KNOWN LIMITATIONS (deferred — out of scope for the freeze gate) ───
//
// 1. Identity is client-asserted. A frozen user can:
//      a) omit `senderId` entirely on routes that don't require it
//         (/check-message, /coach, /vibe-check accept anonymous calls), or
//      b) claim someone else's senderId.
//    Same root cause as the rate-limiter's `senderId`-rotation bypass:
//    the project has no auth layer. The proper fix is to bind identity
//    to a verified session/JWT subject and require it on every gated
//    route — that's an auth-system task, not a middleware tweak.
//
// 2. MemoryStore is per-instance. With N replicas behind a load balancer
//    each instance maintains its own freeze cache, so freezes propagate
//    in up to TTL × 1 (not TTL × N — every instance independently re-
//    reads from the same Postgres source-of-truth). Same trade-off as
//    the rate-limiter; switch to Redis when scaling out.
