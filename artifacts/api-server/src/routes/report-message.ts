import { Router, type Request, type Response } from "express";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

// ─── ⚠️  TRUST BOUNDARY ─────────────────────────────────────────────────────
// This route uses a SERVICE-ROLE Supabase client (RLS bypass) and trusts a
// client-supplied `reporter_id` to attribute the report. The wider repo has
// no session/JWT layer yet (see messages.ts, alerts.ts — they all trust
// client-supplied identity), so this route inherits the same posture, but
// with one important *worsening* over read-only routes: a service-role write
// can ALTER another user's message status. This is acceptable v1 ONLY because
//   (a) the row update is auditable (we log every report with reasonLength,
//       reporterId, previousStatus, and a stable Pino label),
//   (b) the application-level `assertReporterMayReport` check still rejects
//       sender-self-reports and unrelated reporter ids,
//   (c) the optimistic-concurrency guard prevents a duplicate / replay from
//       overwriting an existing report.
// FOLLOW-UP (project-wide, not this turn): introduce a Supabase JWT layer,
// drop the service-role client, and let RLS enforce the same rules at the
// database tier so a compromised application server cannot bypass them.

const router = Router();

// ── Lazy Supabase client (service role) ─────────────────────────────────────
// Service role bypasses RLS, which is necessary here: the reporter is often
// a *receiver* of the message, but the schema-level RLS write policies on
// public.messages restrict UPDATE to AI-pipeline service code. Reports are
// a separate authority channel ("a human disagrees with the AI"), so we
// authenticate with the service role and enforce ownership in application
// code instead. See `assertReporterMayReport` below.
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

// RFC 4122 v1-v5 UUID. We accept any version Supabase might emit (gen_random_uuid
// produces v4, but the schema uses raw `uuid` columns so v1/v3/v5 would also be
// stored). Tighter than a "looks like a uuid" check, looser than v4-only.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const MAX_REASON_LENGTH = 500;
const MIN_REASON_LENGTH = 1;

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

// ─── Route ──────────────────────────────────────────────────────────────────
//   POST /api/report-message
//   Body: {
//     message_id: uuid,                     (required)
//     reason: string (1-500 chars),         (required)
//     reporter_id?: uuid                    (optional — defaults to the
//                                            message's receiver_id, which
//                                            is the typical case: "I got
//                                            this message and I'm reporting
//                                            it." A parent reporting on
//                                            behalf of their child must
//                                            supply their own reporter_id
//                                            explicitly.)
//   }
//
// Pipeline:
//   1. Validate the request body shape; default reporter_id → receiver_id.
//   2. Look up the message; reject 404 if it does not exist or 409 if it
//      has already been reported.
//   3. Verify the reporter is the receiver or the receiver's parent (NOT
//      the sender).
//   4. UPDATE messages SET status='Reported_By_User', report_reason,
//      reported_at, reporter_id WHERE id = $1. The row update is the
//      "alert": Supabase Realtime broadcasts the change to any subscribed
//      parent-dashboard client, surfacing an immediate notification there.
//      No AI moderation is invoked — this route is the explicit
//      human-override channel.
router.post("/report-message", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as ReportRequestBody;
  const messageId = typeof body.message_id === "string" ? body.message_id.trim() : "";
  const reasonRaw = typeof body.reason === "string" ? body.reason.trim() : "";
  // reporter_id is OPTIONAL per the user's literal spec ("must take a
  // message_id and a reason"). When omitted, we default to the receiver
  // of the message — the canonical "I got this and I'm reporting it" path.
  // Parents reporting on their child's behalf must supply reporter_id.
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
      "Supabase env not configured for report-message route",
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
    .select("id, sender_id, receiver_id, status")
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
  // A second report on an already-reported message is a no-op, not an
  // error: the user dashboard can retry safely. Return 409 with the
  // existing state so the client knows nothing new happened.
  if (message.status === "Reported_By_User") {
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
      { messageId, reporterId, senderId: message.sender_id, receiverId: message.receiver_id },
      "Report rejected: reporter not authorized",
    );
    res.status(auth.status).json({
      status: "error",
      message: auth.reason,
    });
    return;
  }

  // ── Step 4: flip the row (= the alert) ──────────────────────────────────
  // We deliberately scope the UPDATE with `eq("status", message.status)` —
  // an optimistic-concurrency guard against a race where two reporters
  // file at the same time. If a concurrent report won, our UPDATE matches
  // 0 rows and we return the same 409 as the idempotency check above.
  const reportedAt = new Date().toISOString();
  const { data: updatedRows, error: updateErr } = await supabase
    .from("messages")
    .update({
      status: "Reported_By_User",
      report_reason: reasonRaw,
      reported_at: reportedAt,
      reporter_id: reporterId,
    })
    .eq("id", messageId)
    .neq("status", "Reported_By_User")
    .select("id, status, reported_at")
    .maybeSingle();

  if (updateErr) {
    req.log.error({ err: updateErr, messageId }, "Failed to update message status to Reported_By_User");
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

  // ── Audit log ───────────────────────────────────────────────────────────
  // We log the metadata (who reported what, when) but NOT the reason text
  // or the message content. The reason is user-supplied prose that may
  // contain PII or details about a sensitive incident; it lives in the
  // database row (parent dashboard reads it from there) and does not need
  // to live a second life in the application logs.
  req.log.warn(
    {
      messageId: message.id,
      senderId: message.sender_id,
      receiverId: message.receiver_id,
      reporterId,
      reportedAt,
      previousStatus: message.status,
      reasonLength: reasonRaw.length,
    },
    "MESSAGE_REPORTED_BY_USER",
  );

  res.status(200).json({
    status: "ok",
    message_id: message.id,
    new_status: "Reported_By_User",
    reported_at: reportedAt,
  });
});

export default router;
