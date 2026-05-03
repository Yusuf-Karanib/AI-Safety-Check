import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { logger } from "./logger";
import { startOfUaeDayUtc } from "../middleware/access-control";

// Original spec name: paymentService.js. Implemented in TypeScript per the
// repo convention.
//
// SCOPE NOTE: A full Stripe checkout + webhook flow was scoped earlier but
// deferred (the user dismissed the Stripe integration prompt). For now this
// module is a *premium-status reader* only — it answers the question "is
// this sender's parent on the paid tier?" and "how many messages have they
// sent today?" so the moderation engine can enforce the free-tier daily
// cap. The is_premium flag is flipped manually in the users table until the
// Stripe path lands. See replit.md for the deferred-payments tracking note.

// ─── Free-tier policy ───────────────────────────────────────────────────────
// Non-premium senders are capped at this many successful messages per
// UAE-local day. The engine consults this BEFORE any Anthropic call so a
// quota-blocked child never costs us tokens.
//
// 5 was chosen because it's the smallest number that lets a child have a
// real exchange (greeting + reply + reaction) without immediately tripping
// the limit on day one and causing parents to churn before they've seen
// the product work.
export const FREE_TIER_DAILY_LIMIT = 5;

// ─── Lazy Supabase client (service role) ────────────────────────────────────
// Same pattern as retention-cron, /api/report, and image-moderation: the
// server boots without these env vars, with a clean failure mode at lookup
// time if they are missing.
let cachedClient: SupabaseClient | null = null;
function getSupabase(): SupabaseClient | null {
  if (cachedClient) return cachedClient;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  cachedClient = createClient(url, key, { auth: { persistSession: false } });
  return cachedClient;
}

interface UserRow {
  id: string;
  role: "parent" | "child";
  parent_id: string | null;
  is_premium: boolean;
}

// ─── Premium status resolver ────────────────────────────────────────────────
// Resolves a sender (parent OR child) to the relevant PARENT account's
// is_premium flag. Children inherit by following parent_id; parents return
// their own flag directly. The schema CHECK constraint
// `users_premium_only_on_parents` guarantees a child row's own
// is_premium can never be TRUE on its own, so this resolver is the
// single source of truth.
//
// Failure modes (all return FALSE = "treat as free tier", quota will apply):
//   • Supabase env missing → false (logged as warn).
//   • DB error on either lookup → false (logged as error).
//   • Sender not found → false.
//   • Child with NULL parent_id (schema-violating) → false (logged).
//
// Direction of the failure: free is the SAFER default. Returning true on
// failure would mean an unauthenticated or DB-down caller gets unlimited
// quota; returning false caps them at FREE_TIER_DAILY_LIMIT.
export async function isParentPremium(senderId: string): Promise<boolean> {
  const supabase = getSupabase();
  if (!supabase) {
    logger.warn(
      { senderId },
      "is_parent_premium_skipped_supabase_unconfigured",
    );
    return false;
  }

  const { data, error } = await supabase
    .from("users")
    .select("id, role, parent_id, is_premium")
    .eq("id", senderId)
    .maybeSingle();

  if (error) {
    logger.error({ err: error, senderId }, "is_parent_premium_lookup_failed");
    return false;
  }
  if (!data) return false;

  const row = data as UserRow;
  if (row.role === "parent") return Boolean(row.is_premium);

  if (!row.parent_id) {
    // Schema CHECK `users_parent_link_matches_role` forbids this state, but
    // RLS or a future migration could in principle break the invariant.
    // Log loudly and fail closed.
    logger.error({ senderId }, "child_user_missing_parent_id");
    return false;
  }

  const { data: parentData, error: parentErr } = await supabase
    .from("users")
    .select("id, role, is_premium")
    .eq("id", row.parent_id)
    .maybeSingle();

  if (parentErr) {
    logger.error(
      { err: parentErr, senderId, parentId: row.parent_id },
      "is_parent_premium_parent_lookup_failed",
    );
    return false;
  }
  if (!parentData) return false;
  return Boolean((parentData as UserRow).is_premium);
}

// ─── Daily message count ────────────────────────────────────────────────────
// Counts messages this sender has WRITTEN today (UAE-local day → UTC
// instant boundary, mirroring the access-control middleware so both gates
// see the same notion of "today"). Excludes status='blocked' rows: an
// AI-rejected outbound message was never delivered, so charging it against
// the user's daily quota would punish them for writing a message they
// weren't allowed to send in the first place.
//
// Failure mode: returns 0 on any error. Reasoning: the only realistic
// failure here is Supabase down, in which case the entire chat layer is
// down anyway and the 5/day gate doesn't matter — message inserts will
// fail at the next step.
export async function countSenderMessagesToday(senderId: string): Promise<number> {
  const supabase = getSupabase();
  if (!supabase) {
    logger.warn(
      { senderId },
      "count_sender_messages_today_skipped_supabase_unconfigured",
    );
    return 0;
  }

  const dayStart = startOfUaeDayUtc(new Date()).toISOString();

  const { count, error } = await supabase
    .from("messages")
    .select("*", { count: "exact", head: true })
    .eq("sender_id", senderId)
    .gte("created_at", dayStart)
    .neq("status", "blocked");

  if (error) {
    logger.error(
      { err: error, senderId },
      "count_sender_messages_today_failed",
    );
    return 0;
  }
  return count ?? 0;
}
