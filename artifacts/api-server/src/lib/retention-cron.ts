import cron, { type ScheduledTask } from "node-cron";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { logger } from "./logger";

// ─── Retention policy ───────────────────────────────────────────────────────
// Permanently deletes rows from public.messages whose `created_at` is older
// than RETENTION_DAYS days. This is a data-minimisation control: a chat
// product for children should not retain conversation history beyond what is
// operationally necessary, and 30 days is the project's default cap.
//
// Per the user's spec ("any messages older than 30 days"), this sweep does
// NOT carve out an exception for `Reported_By_User` rows. Reports are an
// acute escalation to the parent, and the parent dashboard is expected to
// surface the report immediately (within minutes, not days). If long-term
// retention of reported messages is later required for audit/legal reasons,
// the right place to gate that is here, not at the report-write site —
// add a `status <> 'Reported_By_User'` predicate to the DELETE below.
const RETENTION_DAYS = 30;

// Hard upper bound on rows deleted per batch. A single unbounded DELETE on
// a large table will hold ROW EXCLUSIVE locks for the duration of the
// statement and can stall concurrent INSERTs from active chat sessions.
// Looping in 1000-row batches keeps each statement short and lets the
// retention sweep coexist with live traffic.
const DELETE_BATCH_SIZE = 1000;

// Defence against pathological tables (e.g. backfill mishap) consuming the
// event loop indefinitely. If we somehow loop more than this, abort and log
// — the next nightly sweep will pick up where we left off.
const MAX_BATCHES_PER_SWEEP = 100;

// "Daily at midnight" → 0 0 * * * (minute, hour, dom, month, dow).
// We pin to UTC so the policy is deterministic across timezones / daylight
// savings. The comment block on RETENTION_DAYS explains why this matters.
const MIDNIGHT_DAILY_CRON = "0 0 * * *";
const CRON_TIMEZONE = "UTC";

// ─── Lazy Supabase client (service role) ────────────────────────────────────
// Same pattern as the report-message and image-moderation routes: built
// lazily so the server can boot without these env vars, with a clean
// failure mode at sweep time if they are missing.
let cachedClient: SupabaseClient | null = null;
function getSupabase(): SupabaseClient | null {
  if (cachedClient) return cachedClient;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  cachedClient = createClient(url, key, { auth: { persistSession: false } });
  return cachedClient;
}

// ─── In-process concurrency guard ───────────────────────────────────────────
// node-cron will normally never overlap a job with itself (it waits for the
// previous tick to resolve), but we still guard against an admin-triggered
// manual sweep racing with the scheduled one. A second concurrent sweep is
// a no-op that returns immediately rather than risking duplicate work.
let sweepInFlight = false;

export interface RetentionSweepResult {
  ran: boolean;
  reason?: "supabase_unconfigured" | "already_running";
  deletedCount?: number;
  batches?: number;
  cutoffIso?: string;
  durationMs?: number;
  hitBatchCap?: boolean;
}

// ─── The sweep itself ───────────────────────────────────────────────────────
// Exported so it can be invoked manually (admin tooling, tests, or a
// one-shot back-fill) without going through the cron scheduler.
export async function runRetentionSweep(): Promise<RetentionSweepResult> {
  if (sweepInFlight) {
    logger.warn("retention_sweep_already_running");
    return { ran: false, reason: "already_running" };
  }
  sweepInFlight = true;
  const startedAt = Date.now();

  try {
    const supabase = getSupabase();
    if (!supabase) {
      logger.error(
        {
          hasUrl: Boolean(process.env.SUPABASE_URL),
          hasKey: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
        },
        "retention_sweep_skipped_supabase_unconfigured",
      );
      return { ran: false, reason: "supabase_unconfigured" };
    }

    const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const cutoffIso = cutoff.toISOString();

    let deletedCount = 0;
    let batches = 0;
    let hitBatchCap = false;

    // Batched delete loop. We can't ask Supabase for `DELETE ... LIMIT N`
    // directly; we instead SELECT the next page of expired ids and delete
    // by `id IN (...)`. This is slower than a single statement on small
    // tables but keeps locks short and bounded.
    for (let i = 0; i < MAX_BATCHES_PER_SWEEP; i++) {
      const { data: expiredRows, error: selectErr } = await supabase
        .from("messages")
        .select("id")
        .lt("created_at", cutoffIso)
        .limit(DELETE_BATCH_SIZE);

      if (selectErr) {
        logger.error(
          { err: selectErr, cutoffIso, deletedSoFar: deletedCount },
          "retention_sweep_select_failed",
        );
        return {
          ran: true,
          deletedCount,
          batches,
          cutoffIso,
          durationMs: Date.now() - startedAt,
          hitBatchCap,
        };
      }

      const ids = (expiredRows ?? []).map((r) => (r as { id: string }).id);
      if (ids.length === 0) break;

      const { error: deleteErr } = await supabase
        .from("messages")
        .delete()
        .in("id", ids);

      if (deleteErr) {
        logger.error(
          { err: deleteErr, batchSize: ids.length, deletedSoFar: deletedCount },
          "retention_sweep_delete_failed",
        );
        return {
          ran: true,
          deletedCount,
          batches,
          cutoffIso,
          durationMs: Date.now() - startedAt,
          hitBatchCap,
        };
      }

      deletedCount += ids.length;
      batches += 1;

      // Stop early if we got a partial page — there are fewer rows
      // remaining than the batch size, so we're done.
      if (ids.length < DELETE_BATCH_SIZE) break;

      if (i === MAX_BATCHES_PER_SWEEP - 1) hitBatchCap = true;
    }

    const durationMs = Date.now() - startedAt;
    logger.info(
      {
        deletedCount,
        batches,
        cutoffIso,
        retentionDays: RETENTION_DAYS,
        durationMs,
        hitBatchCap,
      },
      "RETENTION_SWEEP_COMPLETED",
    );

    return {
      ran: true,
      deletedCount,
      batches,
      cutoffIso,
      durationMs,
      hitBatchCap,
    };
  } catch (err) {
    // Catch-all so a thrown error inside the sweep cannot crash the parent
    // process. node-cron does NOT catch unhandled rejections by default.
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      "retention_sweep_unhandled_error",
    );
    return {
      ran: true,
      deletedCount: 0,
      batches: 0,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    sweepInFlight = false;
  }
}

// ─── Scheduler ──────────────────────────────────────────────────────────────
// `startRetentionCron` returns the ScheduledTask handle so the caller can
// `.stop()` it during graceful shutdown. Returns null when retention is
// intentionally disabled (test runs, or a deploy that opts out).
//
// IMPORTANT: This module assumes a SINGLE-PROCESS deployment. If the api-
// server is ever scaled horizontally (multiple replicas), every replica
// will fire the sweep at midnight UTC and race on the same DELETEs. The
// optimistic `id IN (...)` deletion pattern means duplicates are no-ops,
// but the redundant work wastes Supabase egress. For multi-replica
// deployments, gate this with a leader-election lock or move the cron out
// to an external scheduler (Replit deployment cron, GitHub Actions, etc.).
export function startRetentionCron(): ScheduledTask | null {
  if (process.env.NODE_ENV === "test") {
    logger.info("retention_cron_disabled_in_test_env");
    return null;
  }
  if (process.env.RETENTION_CRON_DISABLED === "1") {
    logger.info("retention_cron_disabled_via_env");
    return null;
  }

  const task = cron.schedule(
    MIDNIGHT_DAILY_CRON,
    () => {
      // Fire-and-forget. The sweep itself never throws (it has its own
      // try/catch above) so this won't surface unhandled rejections.
      void runRetentionSweep();
    },
    {
      timezone: CRON_TIMEZONE,
    },
  );

  logger.info(
    {
      schedule: MIDNIGHT_DAILY_CRON,
      timezone: CRON_TIMEZONE,
      retentionDays: RETENTION_DAYS,
    },
    "retention_cron_scheduled",
  );
  return task;
}
