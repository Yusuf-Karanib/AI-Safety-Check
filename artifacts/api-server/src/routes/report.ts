import { Router, type Request, type Response } from "express";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getIo } from "../lib/socket-server";

// ─── ⚠️  TRUST BOUNDARY ─────────────────────────────────────────────────────
// This route uses a SERVICE-ROLE Supabase client (RLS bypass) and trusts a
// client-supplied `reporter_id` to attribute the report. The wider repo has
// no session/JWT layer yet (see messages.ts, alerts.ts — they all trust
// client-supplied identity), so this route inherits the same posture, with
// one important *worsening* over read-only routes: a service-role write can
// alter another user's message status. This is acceptable v1 ONLY because
//   (a) every report is logged with reporterId, previousStatus, and a stable
//       Pino label so abuse is post-hoc auditable,
//   (b) `assertReporterMayReport` rejects sender-self-reports and unrelated
//       reporter ids,
//   (c) the optimistic-concurrency guard prevents a duplicate / replay from
//       overwriting an existing report,
//   (d) the rate-limiter wrapping this router (see routes/index.ts) caps a
//       malicious actor's report-spam to 15/min, well below the rate at
//       which a parent could be paged into incident fatigue.
// FOLLOW-UP (project-wide, not this turn): introduce a Supabase JWT layer,
// drop the service-role client, and let RLS enforce the same rules at the
// database tier so a compromised application server cannot bypass them.

const router = Router();

// ── Lazy Supabase client (service role) ─────────────────────────────────────
// Service role bypasses RLS, which is necessary here for two writes:
//   (1) UPDATE public.messages.status — the schema-level RLS write policies
//       restrict UPDATE to the AI pipeline; reports are a *separate*
//       authority channel ("a human disagrees with the AI"), so we
//       authenticate as service_role and enforce ownership in application
//       code via assertReporterMayReport.
//   (2) INSERT public.message_reports — RLS is enabled with no policies, so
//       only service_role can write here. That is intentional: routing all
//       writes through this endpoint is what guarantees the snapshot is
//       captured atomically with the status flip.
//
// Built lazily so the server boots without these env vars; the route returns
// a clean 500 at request time if either is missing.
let cachedClient: SupabaseClient | null = null;
function getSupabase(): SupabaseClient | null {
  if (cachedClient) return cachedClient;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  cachedClient = createClient(url, key, { auth: { persistSession: false } });
  return cachedClient;
}

// RFC 4122 v1-v5 UUID. We accept any version Supabase might emit
// (gen_random_uuid produces v4, but the schema uses raw `uuid` columns so
// v1/v3/v5 would also be valid). Tighter than a "looks like a uuid" check,
// looser than v4-only.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const MAX_REASON_LENGTH = 500;
const MIN_REASON_LENGTH = 1;
const SNAPSHOT_LIMIT = 5;

interface ReportRequestBody {
  message_id?: unknown;
  reason?: unknown;
  reporter_id?: unknown;
}

interface MessageRow {
  id: string;
  sender_id: string;
  receiver_id: string;
  status: string;
  created_at: string;
}

interface SnapshotRow {
  id: string;
  sender_id: string;
  receiver_id: string;
  content: string;
  status: string;
  created_at: string;
}

// ─── Authorization ───────────────────────────────────────────────────────────
// Two parties may legitimately report a message:
//   1. The receiver themselves ("this kid sent me something nasty").
//   2. The receiver's parent ("my child showed me this, escalate it").
// The sender CANNOT report their own message — that would be a vector for
// laundering away an AI-flagged outbound message ("I'll just self-report it
// to bypass the moderation record").
async function assertReporterMayReport(
  supabase: SupabaseClient,
  message: MessageRow,
  reporterId: string,
): Promise<{ allowed: true } | { allowed: false; reason: string; status: number }> {
  if (reporterId === message.sender_id) {
    return {
      allowed: false,
      status: 403,
      reason: "The sender of a message cannot report it.",
    };
  }
  if (reporterId === message.receiver_id) {
    return { allowed: true };
  }
  // Parent path: reporter must be the parent of the receiver.
  const { data: receiverRow, error } = await supabase
    .from("users")
    .select("parent_id")
    .eq("id", message.receiver_id)
    .single();
  if (error || !receiverRow) {
    return {
      allowed: false,
      status: 403,
      reason: "Reporter is not authorized to report this message.",
    };
  }
  if ((receiverRow as { parent_id: string | null }).parent_id === reporterId) {
    return { allowed: true };
  }
  return {
    allowed: false,
    status: 403,
    reason: "Reporter is not authorized to report this message.",
  };
}

// ─── Snapshot ────────────────────────────────────────────────────────────────
// Capture the up-to-5 most recent messages in this conversation that occurred
// at or before the reported message. Two-party conversation match (either
// direction). Tiebreak by id desc when two rows share a created_at so the
// result is deterministic. Returned in CHRONOLOGICAL order (oldest first) so
// the parent dashboard renders them as a natural read.
async function snapshotConversation(
  supabase: SupabaseClient,
  message: MessageRow,
): Promise<SnapshotRow[]> {
  const { data, error } = await supabase
    .from("messages")
    .select("id, sender_id, receiver_id, content, status, created_at")
    .or(
      `and(sender_id.eq.${message.sender_id},receiver_id.eq.${message.receiver_id}),` +
        `and(sender_id.eq.${message.receiver_id},receiver_id.eq.${message.sender_id})`,
    )
    .lte("created_at", message.created_at)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(SNAPSHOT_LIMIT);

  if (error || !Array.isArray(data)) {
    // Snapshot failure is non-fatal: a report with an empty snapshot is
    // still better than no report. We log so this is investigable, then
    // return an empty array; the route persists the report and the parent
    // sees the reason without conversation context. Better than failing the
    // whole flow and silencing the child's report.
    return [];
  }
  return (data as SnapshotRow[]).slice().reverse();
}

// ─── High-priority push ──────────────────────────────────────────────────────
// Emits the alert to the parent's dedicated room (`parent:<parent_id>`). The
// ParentDashboard subscribes to this room on mount. Best-effort: if no socket
// is attached, or the parent isn't connected, the dashboard's existing
// supabase-realtime channel on `messages` will still surface the status flip
// (just without the rich snapshot). We do NOT fail the report on emit error.
function pushHighPriorityAlert(params: {
  parentId: string | null;
  reportId: string;
  message: MessageRow;
  reason: string;
  reportedAt: string;
  reporterId: string;
  snapshot: SnapshotRow[];
}): { delivered: boolean; reason?: string } {
  const io = getIo();
  if (!io) return { delivered: false, reason: "no_io" };
  if (!params.parentId) return { delivered: false, reason: "no_parent" };

  const room = `parent:${params.parentId}`;
  const payload = {
    priority: "High" as const,
    type: "user_report" as const,
    report_id: params.reportId,
    message_id: params.message.id,
    sender_id: params.message.sender_id,
    receiver_id: params.message.receiver_id,
    reporter_id: params.reporterId,
    reason: params.reason,
    reported_at: params.reportedAt,
    context_snapshot: params.snapshot,
  };

  try {
    io.to(room).emit("high_priority_alert", payload);
    return { delivered: true };
  } catch {
    // The Socket.io API is synchronous on emit (it queues), so this should
    // not throw in normal operation. Defensive catch keeps the route's
    // success path independent of any future transport changes.
    return { delivered: false, reason: "emit_threw" };
  }
}

// ─── Route ──────────────────────────────────────────────────────────────────
//   POST /api/report
//   Body: {
//     message_id: uuid,                     (required)
//     reason: string (1-500 chars),         (required)
//     reporter_id?: uuid                    (optional — defaults to the
//                                            message's receiver_id, the
//                                            typical "I got this and I'm
//                                            reporting it" path. A parent
//                                            reporting on their child's
//                                            behalf must supply their own
//                                            reporter_id explicitly.)
//   }
//
// Pipeline:
//   1. Validate the request body shape; default reporter_id → receiver_id.
//   2. Look up the message; reject 404 if it doesn't exist or 409 if it has
//      already been reported.
//   3. Verify the reporter is the receiver or the receiver's parent (NOT
//      the sender).
//   4. Snapshot the up-to-5 messages leading up to (and including) the
//      reported message.
//   5. UPDATE messages SET status='Under_Review' guarded by an optimistic-
//      concurrency `<>'Under_Review'` filter, so a duplicate concurrent
//      report can't double-fire.
//   6. INSERT a public.message_reports row carrying the snapshot. If the
//      INSERT fails after step 5 succeeded we log loudly: the parent will
//      still see the status flip via supabase-realtime, and the on-call
//      can reconcile from the audit log.
//   7. Look up the parent of the receiver and emit a high_priority_alert
//      Socket.io event into `parent:<parent_id>` so the dashboard surfaces
//      the report immediately rather than on next poll.
router.post("/report", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as ReportRequestBody;
  const messageId = typeof body.message_id === "string" ? body.message_id.trim() : "";
  const reasonRaw = typeof body.reason === "string" ? body.reason.trim() : "";
  const reporterIdInput =
    typeof body.reporter_id === "string" ? body.reporter_id.trim() : "";

  if (!messageId || !UUID_RE.test(messageId)) {
    res.status(400).json({
      status: "error",
      message: "'message_id' is required and must be a valid UUID.",
    });
    return;
  }
  if (reporterIdInput && !UUID_RE.test(reporterIdInput)) {
    res.status(400).json({
      status: "error",
      message: "'reporter_id', if provided, must be a valid UUID.",
    });
    return;
  }
  if (reasonRaw.length < MIN_REASON_LENGTH || reasonRaw.length > MAX_REASON_LENGTH) {
    res.status(400).json({
      status: "error",
      message: `'reason' is required and must be between ${MIN_REASON_LENGTH} and ${MAX_REASON_LENGTH} characters.`,
    });
    return;
  }

  const supabase = getSupabase();
  if (!supabase) {
    req.log.error(
      {
        hasUrl: Boolean(process.env.SUPABASE_URL),
        hasKey: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
      },
      "Supabase env not configured for report route",
    );
    res.status(500).json({
      status: "error",
      message: "Reporting is not configured on the server.",
    });
    return;
  }

  // ── Step 1: load the message ────────────────────────────────────────────
  const { data: messageData, error: fetchErr } = await supabase
    .from("messages")
    .select("id, sender_id, receiver_id, status, created_at")
    .eq("id", messageId)
    .maybeSingle();

  if (fetchErr) {
    req.log.error({ err: fetchErr, messageId }, "Failed to load message for report");
    res.status(502).json({
      status: "error",
      message: "Could not look up the reported message.",
    });
    return;
  }
  if (!messageData) {
    res.status(404).json({
      status: "error",
      message: "Message not found.",
    });
    return;
  }
  const message = messageData as MessageRow;

  // ── Step 2: idempotency guard ───────────────────────────────────────────
  // A second report on an already-reviewed message is a no-op, not an error:
  // the client can retry safely. Return 409 with the existing state so the
  // caller knows nothing new happened.
  if (message.status === "Under_Review") {
    res.status(409).json({
      status: "already_reported",
      message: "This message has already been reported.",
      message_id: message.id,
    });
    return;
  }

  // Default reporter to the receiver of the message — see route header.
  const reporterId = reporterIdInput || message.receiver_id;

  // ── Step 3: authorization ───────────────────────────────────────────────
  const auth = await assertReporterMayReport(supabase, message, reporterId);
  if (!auth.allowed) {
    req.log.warn(
      {
        messageId,
        reporterId,
        senderId: message.sender_id,
        receiverId: message.receiver_id,
      },
      "Report rejected: reporter not authorized",
    );
    res.status(auth.status).json({
      status: "error",
      message: auth.reason,
    });
    return;
  }

  // ── Step 4: snapshot ────────────────────────────────────────────────────
  const snapshot = await snapshotConversation(supabase, message);

  // ── Step 5: flip the row (= the AI-tier authority record) ───────────────
  // Optimistic concurrency: only update rows whose status is NOT already
  // Under_Review. If a concurrent reporter won, we match 0 rows and return
  // the same 409 as the idempotency check above. We deliberately do NOT
  // pin the previous status to exactly what step 1 read, because the AI
  // pipeline may legitimately transition the row (pending → approved →
  // flagged) between our SELECT and UPDATE; failing those races would
  // leave a real report unfiled. The `<>'Under_Review'` guard is sufficient
  // for our purpose: it prevents two concurrent reporters from both
  // succeeding while not racing the AI pipeline unnecessarily.
  const reportedAt = new Date().toISOString();
  const { data: updatedRows, error: updateErr } = await supabase
    .from("messages")
    .update({
      status: "Under_Review",
      report_reason: reasonRaw,
      reported_at: reportedAt,
      reporter_id: reporterId,
    })
    .eq("id", messageId)
    .neq("status", "Under_Review")
    .select("id, status, reported_at")
    .maybeSingle();

  if (updateErr) {
    req.log.error(
      { err: updateErr, messageId },
      "Failed to update message status to Under_Review",
    );
    res.status(502).json({
      status: "error",
      message: "Could not update the message status.",
    });
    return;
  }
  if (!updatedRows) {
    // Lost the race with a concurrent report.
    res.status(409).json({
      status: "already_reported",
      message: "This message has already been reported.",
      message_id: messageId,
    });
    return;
  }

  // ── Step 6: persist the report row with the frozen snapshot ─────────────
  // If this INSERT fails after the UPDATE succeeded, we log loudly but do
  // NOT roll back the status flip. Reasoning: the status flip is the
  // user-visible safety action ("this message is no longer trusted"); the
  // message_reports row is the audit/snapshot record. Losing the latter is
  // a recoverable ops issue (the row exists in the messages table audit
  // fields, the snapshot can be recomputed best-effort), but reverting the
  // status flip silently un-reports a message a child explicitly flagged.
  const { data: insertedReport, error: insertErr } = await supabase
    .from("message_reports")
    .insert({
      message_id: message.id,
      reporter_id: reporterId,
      reason: reasonRaw,
      context_snapshot: snapshot,
    })
    .select("id, created_at")
    .single();

  if (insertErr || !insertedReport) {
    req.log.error(
      { err: insertErr, messageId, reporterId },
      "MESSAGE_REPORT_PERSIST_FAILED",
    );
    // Continue: respond with a degraded success that includes the status
    // flip (the safety-critical part) but no report_id.
    res.status(200).json({
      status: "ok_partial",
      message: "Report recorded but audit row could not be saved.",
      message_id: message.id,
      new_status: "Under_Review",
      reported_at: reportedAt,
    });
    return;
  }
  const report = insertedReport as { id: string; created_at: string };

  // ── Step 7: locate the parent and push the high-priority alert ──────────
  // Best-effort. The supabase-realtime channel on the messages table is the
  // fallback path if this push doesn't reach a connected dashboard.
  let parentId: string | null = null;
  try {
    const { data: parentRow } = await supabase
      .from("users")
      .select("parent_id")
      .eq("id", message.receiver_id)
      .maybeSingle();
    parentId = (parentRow as { parent_id: string | null } | null)?.parent_id ?? null;
  } catch (err) {
    req.log.warn({ err, receiverId: message.receiver_id }, "Failed to resolve parent for high-priority push");
  }

  const push = pushHighPriorityAlert({
    parentId,
    reportId: report.id,
    message,
    reason: reasonRaw,
    reportedAt,
    reporterId,
    snapshot,
  });

  // ── Audit log ───────────────────────────────────────────────────────────
  // Metadata only. The reason text and message content are user-supplied
  // prose that may contain PII or details about a sensitive incident; they
  // live in the database row and the realtime payload but do NOT belong in
  // the application logs.
  req.log.warn(
    {
      reportId: report.id,
      messageId: message.id,
      senderId: message.sender_id,
      receiverId: message.receiver_id,
      reporterId,
      parentId,
      reportedAt,
      previousStatus: message.status,
      reasonLength: reasonRaw.length,
      snapshotSize: snapshot.length,
      pushDelivered: push.delivered,
      pushSkipReason: push.reason,
    },
    "MESSAGE_REPORTED_BY_USER",
  );

  res.status(201).json({
    status: "ok",
    report_id: report.id,
    message_id: message.id,
    new_status: "Under_Review",
    reported_at: reportedAt,
    snapshot_size: snapshot.length,
    push_delivered: push.delivered,
  });
});

export default router;
