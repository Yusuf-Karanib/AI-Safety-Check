import type { Request, Response, NextFunction } from "express";
import { and, eq, gte, count } from "drizzle-orm";
import {
  db,
  usageLimitsTable,
  childMessagesTable,
  type UsageLimit,
} from "@workspace/db";

// Original spec name: accessControl.js. Implemented in TypeScript per the
// repo convention. Mounts in front of any route that should be gated by a
// child's parent-defined "bedtime" or "daily_minutes" limit.

// UAE is UTC+4 year-round. There is no DST in the UAE, so a fixed offset is
// exact for every instant.
const UAE_OFFSET_MS = 4 * 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const ONE_MIN_MS = 60 * 1000;

export type BlockReason = "bedtime_limit" | "daily_limit";

export interface BlockedResponse {
  status: "blocked";
  reason: BlockReason;
  message: string;
}

// Convert any UTC instant into the wall-clock minute-of-day in UAE.
// Returns 0–1439 (midnight..23:59 UAE local).
export function uaeMinutesSinceMidnight(now: Date): number {
  const uaeMs = now.getTime() + UAE_OFFSET_MS;
  return Math.floor((uaeMs % ONE_DAY_MS) / ONE_MIN_MS);
}

// Returns the UTC instant that corresponds to 00:00 today in UAE local time.
// Used as the lower bound when counting "messages sent today (UAE)".
export function startOfUaeDayUtc(now: Date): Date {
  const uaeMs = now.getTime() + UAE_OFFSET_MS;
  const uaeMidnightShifted = Math.floor(uaeMs / ONE_DAY_MS) * ONE_DAY_MS;
  return new Date(uaeMidnightShifted - UAE_OFFSET_MS);
}

// Parse "HH:MM" → minutes since midnight. Returns null on bad input so the
// gate is fail-open for that gate (a malformed bedtime should not lock a
// child out forever; the parent dashboard validates input on save).
function parseHHMM(value: string | null): number | null {
  if (!value) return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

// Bedtime windows can wrap past midnight (e.g. 21:00 → 07:00 means "asleep
// from 9pm UAE through 7am UAE the next morning"). Handle both shapes.
export function isWithinBedtime(
  startMinutes: number,
  endMinutes: number,
  nowMinutes: number,
): boolean {
  if (startMinutes === endMinutes) return false;
  if (startMinutes < endMinutes) {
    return nowMinutes >= startMinutes && nowMinutes < endMinutes;
  }
  // wraps midnight
  return nowMinutes >= startMinutes || nowMinutes < endMinutes;
}

// Pure decision function — no I/O. Exposed for unit testing and for callers
// that want to check limits without performing a DB lookup themselves.
export function evaluateLimits(
  limits: Pick<UsageLimit, "bedtimeStart" | "bedtimeEnd" | "dailyMessageLimit">,
  messagesSentToday: number,
  now: Date,
): BlockedResponse | null {
  const startMin = parseHHMM(limits.bedtimeStart);
  const endMin = parseHHMM(limits.bedtimeEnd);

  if (startMin !== null && endMin !== null) {
    const nowMin = uaeMinutesSinceMidnight(now);
    if (isWithinBedtime(startMin, endMin, nowMin)) {
      return {
        status: "blocked",
        reason: "bedtime_limit",
        message:
          "It is past bedtime. Messages are paused until the morning.",
      };
    }
  }

  if (
    typeof limits.dailyMessageLimit === "number" &&
    limits.dailyMessageLimit >= 0 &&
    messagesSentToday >= limits.dailyMessageLimit
  ) {
    return {
      status: "blocked",
      reason: "daily_limit",
      message:
        "Today's message limit has been reached. Messages will resume tomorrow.",
    };
  }

  return null;
}

interface CheckOptions {
  // Where to find the child id on the request. Defaults to body.senderId,
  // falling back to params.childId, params.senderId.
  childIdFrom?: (req: Request) => string | undefined;
}

const defaultChildIdFrom = (req: Request): string | undefined => {
  const fromBody = (req.body as { senderId?: unknown } | undefined)?.senderId;
  if (typeof fromBody === "string" && fromBody.length > 0) return fromBody;
  const paramChild = req.params.childId;
  if (typeof paramChild === "string" && paramChild.length > 0) return paramChild;
  const paramSender = req.params.senderId;
  if (typeof paramSender === "string" && paramSender.length > 0) return paramSender;
  return undefined;
};

export function accessControl(options: CheckOptions = {}) {
  const getChildId = options.childIdFrom ?? defaultChildIdFrom;

  return async function accessControlMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const childId = getChildId(req);

    // Without a child id we cannot enforce limits. Let the route handler
    // decide whether the missing field is a 400; we are not the validator.
    if (!childId) {
      next();
      return;
    }

    const [limits] = await db
      .select()
      .from(usageLimitsTable)
      .where(eq(usageLimitsTable.childId, childId))
      .limit(1);

    // No row → no limits configured → allow.
    if (!limits) {
      next();
      return;
    }

    const now = new Date();
    const dayStart = startOfUaeDayUtc(now);

    const [tally] = await db
      .select({ value: count() })
      .from(childMessagesTable)
      .where(
        and(
          eq(childMessagesTable.senderId, childId),
          gte(childMessagesTable.createdAt, dayStart),
        ),
      );

    const messagesSentToday = tally?.value ?? 0;

    const blocked = evaluateLimits(limits, messagesSentToday, now);

    if (blocked) {
      req.log?.info(
        { childId, reason: blocked.reason, messagesSentToday },
        "access_control_blocked",
      );
      res.status(429).json(blocked);
      return;
    }

    next();
  };
}
