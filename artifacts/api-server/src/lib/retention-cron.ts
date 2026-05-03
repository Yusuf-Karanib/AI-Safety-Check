import cron, { type ScheduledTask } from "node-cron";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { logger } from "./logger";

// ─── Retention policy ───────────────────────────────────────────────────────
// Permanently deletes rows from public.messages whose `created_at` exceeds a
// per-status retention window. Spec:
//
//   approved  → 30 days  (default chat data minimisation: an approved
//                         message is benign content, no audit value beyond
//                         the immediate UX of "show me yesterday's chat")
//   flagged   → 90 days  (parent-visible AI concerns: the parent may not
//                         log in for weeks, so we keep these long enough
//                         that a "what happened in summer" review is still
//                         possible)
//
// EXPLICITLY PRESERVED (never deleted by this sweep):
//   blocked       — AI-rejected outbound messages. The sender's parent has
//                   a legitimate interest in seeing these for as long as
//                   the account exists. Account deletion CASCADEs and
//                   removes them then.
//   Under_Review  — Human reports actively awaiting parent disposition.
//                   Deleting these out from under a parent who is mid-
//                   review would silently erase the very incidents the
//                   /api/report flow exists to surface.
//
// The user's spec named the statuses 'Approved' and 'Flagged' (capitalised).
// The schema's CHECK constraint stores them lowercase ('approved', 'flagged'),
// so the sweep matches on lowercase. Capitalised aliases in the spec map to
// the existing schema values one-to-one.
const RETENTION_POLICY: ReadonlyArray<{ status: string; days: number }> = [
  { status: "approved", days: 30 },
  { status: "flagged", days: 90 },
];

// Hard upper bound on rows deleted per batch. A single unbounded DELETE on
// a large table holds ROW EXCLUSIVE locks for the duration of the statement
// and can stall concurrent INSERTs from active chat sessions. Looping in
// 1000-row batches keeps each statement short and lets the retention sweep
// coexist with live traffic.
const DELETE_BATCH_SIZE = 1000;

// Defence against pathological tables (e.g. a backfill mishap) consuming
// the event loop indefinitely. If we somehow loop more than this, abort and
// log — the next nightly sweep will pick up where we left off.
const MAX_BATCHES_PER_SWEEP = 100;

// "Nightly at 02:00" → 0 2 * * *  (minute, hour, dom, month, dow).
//
// Why 2 AM rather than midnight: the previous version of this module ran at
// 00:00 UTC, which collides with multiple common end-of-day batch jobs
// (analytics rollups, billing windows). Pushing the sweep to 02:00 UTC puts
// it in a quieter window. We pin to UTC so the policy is deterministic
// across timezones / daylight-savings transitions.
const NIGHTLY_2AM_CRON = "0 2 * * *";
const CRON_TIMEZONE = "UTC";

// ─── Lazy Supabase client (service role) ────────────────────────────────────
// Same pattern as the /api/report and image-moderation routes: built lazily
// so the server boots without these env vars, with a clean failure mode at
// sweep time if they are missing.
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

export interface StatusSweepResult {
  status: string;
  retentionDays: number;
  cutoffIso: string;
  deletedCount: number;
  batches: number;
  hitBatchCap: boolean;
  errored: boolean;
}

export interface RetentionSweepResult {
  ran: boolean;
  reason?: "supabase_unconfigured" | "already_running";
  totalDeleted?: number;
  perStatus?: StatusSweepResult[];
  durationMs?: number;
}

// ─── Per-status sweep ───────────────────────────────────────────────────────
// Encapsulates the SELECT-then-DELETE batching loop for a single status +
// retention window, so the top-level orchestrator can run it once per entry
// in RETENTION_POLICY and aggregate the counts.
//
// We can't ask Supabase for `DELETE ... LIMIT N` directly, so we SELECT the
// next page of expired ids matching `status = $1` and delete by `id IN (…)`.
// Slower than a single statement on small tables, but lock-friendly.
async function sweepOneStatus(
  supabase: SupabaseClient,
  status: string,
  retentionDays: number,
): Promise<StatusSweepResult> {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const cutoffIso = cutoff.toISOString();

  let deletedCount = 0;
  let batches = 0;
  let hitBatchCap = false;
  let errored = false;

  for (let i = 0; i < MAX_BATCHES_PER_SWEEP; i++) {
    const { data: expiredRows, error: selectErr } = await supabase
      .from("messages")
      .select("id")
      .eq("status", status)
      .lt("created_at", cutoffIso)
      .limit(DELETE_BATCH_SIZE);

    if (selectErr) {
      logger.error(
        { err: selectErr, status, cutoffIso, deletedSoFar: deletedCount },
        "retention_sweep_select_failed",
      );
      errored = true;
      break;
    }

    const ids = (expiredRows ?? []).map((r) => (r as { id: string }).id);
    if (ids.length === 0) break;

    const { error: deleteErr } = await supabase
      .from("messages")
      .delete()
      .in("id", ids);

    if (deleteErr) {
      logger.error(
        { err: deleteErr, status, batchSize: ids.length, deletedSoFar: deletedCount },
        "retention_sweep_delete_failed",
      );
      errored = true;
      break;
    }

    deletedCount += ids.length;
    batches += 1;

    // Stop early if we got a partial page — fewer rows remain than the
    // batch size, so this status is done for tonight.
    if (ids.length < DELETE_BATCH_SIZE) break;

    if (i === MAX_BATCHES_PER_SWEEP - 1) hitBatchCap = true;
  }

  return {
    status,
    retentionDays,
    cutoffIso,
    deletedCount,
    batches,
    hitBatchCap,
    errored,
  };
}

// ─── The orchestrator ───────────────────────────────────────────────────────
// Exported so it can be invoked manually (admin tooling, tests, or a
// one-shot back-fill) without going through the cron scheduler.
//
// Runs each policy entry sequentially rather than in parallel. The two
// statuses target the same table, and serialising the DELETE statements
// avoids contention on the index pages that both sweeps would otherwise
// touch concurrently. It also makes the per-status logs easier to reason
// about ("approved swept first, then flagged, totals at the end").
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

    const perStatus: StatusSweepResult[] = [];
    let totalDeleted = 0;

    for (const entry of RETENTION_POLICY) {
      const result = await sweepOneStatus(supabase, entry.status, entry.days);
      perStatus.push(result);
      totalDeleted += result.deletedCount;
    }

    const durationMs = Date.now() - startedAt;

    // Per-status summary log. The shape is intentionally machine-readable
    // (one object per policy entry) so an ops dashboard can chart deletes
    // over time without parsing free-form messages.
    logger.info(
      {
        totalDeleted,
        durationMs,
        anyErrored: perStatus.some((s) => s.errored),
        anyHitBatchCap: perStatus.some((s) => s.hitBatchCap),
        perStatus: perStatus.map((s) => ({
          status: s.status,
          retentionDays: s.retentionDays,
          deletedCount: s.deletedCount,
          batches: s.batches,
          hitBatchCap: s.hitBatchCap,
          errored: s.errored,
        })),
      },
      "RETENTION_SWEEP_COMPLETED",
    );

    return {
      ran: true,
      totalDeleted,
      perStatus,
      durationMs,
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
      totalDeleted: 0,
      perStatus: [],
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
// will fire the sweep at 02:00 UTC and race on the same DELETEs. The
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
    NIGHTLY_2AM_CRON,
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
      schedule: NIGHTLY_2AM_CRON,
      timezone: CRON_TIMEZONE,
      policy: RETENTION_POLICY.map((p) => `${p.status}:${p.days}d`).join(","),
    },
    "retention_cron_scheduled",
  );
  return task;
}
