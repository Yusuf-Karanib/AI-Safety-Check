import { desc, eq } from "drizzle-orm";
import {
  childMessagesTable,
  db,
  parentContactsTable,
  type ParentContact,
} from "@workspace/db";
import type {
  DetectedLanguage,
  FlagCategory,
  GroomingPatternType,
  SafetyStatus,
  Sentiment,
} from "./process-message";
import { logger } from "./logger";

// Original spec name: alertDispatcher.js. Implemented in TypeScript per repo
// convention. Sends an immediate email (Resend) and/or SMS (Twilio) alert to
// a parent when the moderation engine reports a "Critical" flag.
//
// "Critical" = predatory language OR classic PII sharing. We deliberately do
// NOT include external_link / platform_mention (they're concerning but not
// "wake the parent up at 3am" critical) or bullying / inappropriate (those
// already surface through the in-app parent_alert pathway). This list is
// exported so other modules can stay in sync.
export const CRITICAL_FLAGS: ReadonlySet<FlagCategory> = new Set<FlagCategory>([
  "grooming",
  "phone_number",
  "email",
  "address",
]);

const CONTEXT_MESSAGE_LIMIT = 5;

// Per-child cooldown to prevent alert flooding. Without this, a child sending
// 10 flagged messages in a row would page the parent 10 times AND burn 10
// units of Twilio/Resend credit per incident. Five minutes is the sweet spot:
// long enough to coalesce a single incident, short enough that a *new* threat
// 6 minutes later still gets through.
//
// The dedup key is per-child only (not per-flag-set) intentionally: if a kid
// leaks their phone and then their address 30 seconds later, that's clearly
// the same incident from a parent's perspective — one alert is sufficient.
const ALERT_COOLDOWN_MS = 5 * 60 * 1000;

// In-memory because alert frequency far exceeds restart frequency in practice
// (a server restart "forgets" the cooldown, which at worst means a duplicate
// alert near the restart boundary — acceptable failure mode). A persistent
// store would be over-engineering for v1.
const lastDispatchByChild = new Map<string, number>();

function checkCooldown(childId: string, now: number): number | null {
  const last = lastDispatchByChild.get(childId);
  if (last == null) return null;
  const elapsed = now - last;
  if (elapsed >= ALERT_COOLDOWN_MS) return null;
  return last + ALERT_COOLDOWN_MS;
}

function recordDispatch(childId: string, now: number): void {
  lastDispatchByChild.set(childId, now);
  // Sweep stale entries opportunistically — only when the map grows past a
  // threshold, to amortise the cost.
  if (lastDispatchByChild.size > 1000) {
    for (const [key, ts] of lastDispatchByChild) {
      if (now - ts >= ALERT_COOLDOWN_MS) lastDispatchByChild.delete(key);
    }
  }
}

// Exported for tests and admin tooling that may need to clear the throttle
// state (e.g. after fixing a bad parent contact and wanting an alert to retry).
export function _resetAlertCooldown(childId?: string): void {
  if (childId) lastDispatchByChild.delete(childId);
  else lastDispatchByChild.clear();
}

// ─── Public types ────────────────────────────────────────────────────────────

export interface AlertInput {
  senderId: string;
  connectionId?: string;
  originalText: string;
  language: DetectedLanguage;
  status: SafetyStatus;
  flags: FlagCategory[];
  sentiment: Sentiment;
  groomingPatterns?: GroomingPatternType[];
}

export type ChannelStatus = "sent" | "skipped" | "failed";

export interface ChannelResult {
  channel: "email" | "sms" | "log";
  status: ChannelStatus;
  reason?: string;
  detail?: string;
}

export type DispatchSkipReason =
  | "not_critical"
  | "no_contact_on_file"
  | "rate_limited";

export interface DispatchResult {
  dispatched: boolean;
  reason?: DispatchSkipReason;
  critical_flags?: FlagCategory[];
  channels?: ChannelResult[];
  cooldown_until?: string;
}

// ─── Critical-flag classification (pure) ─────────────────────────────────────

export function pickCriticalFlags(flags: FlagCategory[]): FlagCategory[] {
  return flags.filter((f) => CRITICAL_FLAGS.has(f));
}

export function isCritical(flags: FlagCategory[]): boolean {
  return flags.some((f) => CRITICAL_FLAGS.has(f));
}

// ─── Conversation context lookup ─────────────────────────────────────────────

interface ContextMessage {
  sender_id: string;
  content: string;
  created_at: Date;
}

async function loadConversationContext(
  connectionId: string | undefined,
): Promise<ContextMessage[]> {
  if (!connectionId) return [];
  const rows = await db
    .select({
      senderId: childMessagesTable.senderId,
      content: childMessagesTable.content,
      createdAt: childMessagesTable.createdAt,
    })
    .from(childMessagesTable)
    .where(eq(childMessagesTable.connectionId, connectionId))
    .orderBy(desc(childMessagesTable.createdAt))
    .limit(CONTEXT_MESSAGE_LIMIT);

  return rows
    .reverse()
    .map((r) => ({ sender_id: r.senderId, content: r.content, created_at: r.createdAt }));
}

// ─── Channel: log (always available, used as audit trail) ────────────────────

function dispatchLog(
  contact: ParentContact | null,
  payload: AlertPayload,
): ChannelResult {
  logger.warn(
    {
      childId: payload.senderId,
      criticalFlags: payload.criticalFlags,
      groomingPatterns: payload.groomingPatterns,
      parentEmail: contact?.parentEmail ?? null,
      parentPhone: contact?.parentPhone ?? null,
    },
    "CRITICAL_ALERT_DISPATCHED",
  );
  return { channel: "log", status: "sent" };
}

// ─── Channel: Resend email ───────────────────────────────────────────────────

interface ResendConfig {
  apiKey: string;
  fromEmail: string;
}

function readResendConfig(): ResendConfig | null {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return null;
  const fromEmail = process.env.ALERT_FROM_EMAIL || "onboarding@resend.dev";
  return { apiKey, fromEmail };
}

async function dispatchEmail(
  contact: ParentContact,
  payload: AlertPayload,
): Promise<ChannelResult> {
  if (!contact.alertEmailEnabled) {
    return { channel: "email", status: "skipped", reason: "channel_disabled_for_child" };
  }
  if (!contact.parentEmail) {
    return { channel: "email", status: "skipped", reason: "no_email_on_file" };
  }
  const config = readResendConfig();
  if (!config) {
    return { channel: "email", status: "skipped", reason: "RESEND_API_KEY_not_configured" };
  }

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: config.fromEmail,
        to: [contact.parentEmail],
        subject: buildSubject(payload),
        html: buildEmailHtml(payload),
        text: buildPlainTextBody(payload),
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      return {
        channel: "email",
        status: "failed",
        reason: `resend_http_${res.status}`,
        detail: detail.slice(0, 500),
      };
    }
    return { channel: "email", status: "sent" };
  } catch (err) {
    return {
      channel: "email",
      status: "failed",
      reason: "resend_network_error",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

// ─── Channel: Twilio SMS ─────────────────────────────────────────────────────

interface TwilioConfig {
  accountSid: string;
  authToken: string;
  fromNumber: string;
}

function readTwilioConfig(): TwilioConfig | null {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const fromNumber = process.env.TWILIO_FROM_NUMBER;
  if (!accountSid || !authToken || !fromNumber) return null;
  return { accountSid, authToken, fromNumber };
}

async function dispatchSms(
  contact: ParentContact,
  payload: AlertPayload,
): Promise<ChannelResult> {
  if (!contact.alertSmsEnabled) {
    return { channel: "sms", status: "skipped", reason: "channel_disabled_for_child" };
  }
  if (!contact.parentPhone) {
    return { channel: "sms", status: "skipped", reason: "no_phone_on_file" };
  }
  const config = readTwilioConfig();
  if (!config) {
    return { channel: "sms", status: "skipped", reason: "TWILIO_credentials_not_configured" };
  }

  const url = `https://api.twilio.com/2010-04-01/Accounts/${config.accountSid}/Messages.json`;
  const auth = Buffer.from(`${config.accountSid}:${config.authToken}`).toString("base64");
  const body = new URLSearchParams({
    To: contact.parentPhone,
    From: config.fromNumber,
    Body: buildSmsBody(payload),
  });

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      return {
        channel: "sms",
        status: "failed",
        reason: `twilio_http_${res.status}`,
        detail: detail.slice(0, 500),
      };
    }
    return { channel: "sms", status: "sent" };
  } catch (err) {
    return {
      channel: "sms",
      status: "failed",
      reason: "twilio_network_error",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

// ─── Message bodies (pure) ───────────────────────────────────────────────────

interface AlertPayload {
  senderId: string;
  originalText: string;
  language: DetectedLanguage;
  status: SafetyStatus;
  criticalFlags: FlagCategory[];
  allFlags: FlagCategory[];
  sentiment: Sentiment;
  groomingPatterns: GroomingPatternType[];
  context: ContextMessage[];
}

function humanFlag(f: FlagCategory): string {
  const map: Record<FlagCategory, string> = {
    phone_number: "Phone number shared",
    email: "Email address shared",
    address: "Home address shared",
    external_link: "External link",
    platform_mention: "Other platform mentioned",
    bullying: "Bullying language",
    inappropriate: "Inappropriate language",
    grooming: "Possible grooming pattern",
  };
  return map[f] ?? f;
}

function buildSubject(p: AlertPayload): string {
  const headlines = p.criticalFlags.map(humanFlag).join(", ");
  return `[Child Safety] Critical alert: ${headlines}`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildEmailHtml(p: AlertPayload): string {
  // Defensive escaping: every dynamic field is escaped, even ones that
  // "should" only contain safe values (status, language, sentiment). A
  // compromised or malicious upstream caller could inject markup via senderId
  // or any field — costs nothing to escape, prevents email-client XSS.
  const flagsList = p.criticalFlags.map((f) => `<li>${escapeHtml(humanFlag(f))}</li>`).join("");
  const contextHtml = p.context.length
    ? `<h3>Recent conversation</h3><ol>${p.context
        .map(
          (m) =>
            `<li><strong>${escapeHtml(m.sender_id)}</strong> &middot; <em>${escapeHtml(m.created_at.toISOString())}</em><br>${escapeHtml(m.content)}</li>`,
        )
        .join("")}</ol>`
    : "<p><em>No prior conversation context available.</em></p>";

  return `
    <div style="font-family: -apple-system, BlinkMacSystemFont, sans-serif; max-width: 640px;">
      <h2 style="color: #b00020;">Critical safety alert</h2>
      <p>Your child's account (<strong>${escapeHtml(p.senderId)}</strong>) just sent a message that triggered an immediate safety review.</p>
      <h3>Why this alert was triggered</h3>
      <ul>${flagsList}</ul>
      <h3>Flagged message</h3>
      <blockquote style="border-left: 4px solid #b00020; padding: 8px 12px; background: #fff4f4; margin: 0;">
        ${escapeHtml(p.originalText)}
      </blockquote>
      <p><small>Language: ${escapeHtml(p.language)} &middot; Sentiment: ${escapeHtml(p.sentiment)} &middot; Status: ${escapeHtml(p.status)}</small></p>
      ${contextHtml}
      <hr>
      <p style="color: #666; font-size: 12px;">This alert was generated automatically by your child-safety chat moderation system. If this looks like a false alarm, no action is needed.</p>
    </div>
  `.trim();
}

function buildPlainTextBody(p: AlertPayload): string {
  const headerFlags = p.criticalFlags.map(humanFlag).join(", ");
  const contextLines = p.context.length
    ? `\nRecent conversation:\n${p.context
        .map((m) => `  [${m.created_at.toISOString()}] ${m.sender_id}: ${m.content}`)
        .join("\n")}`
    : "";
  return [
    `CRITICAL SAFETY ALERT`,
    ``,
    `Child: ${p.senderId}`,
    `Triggered by: ${headerFlags}`,
    ``,
    `Flagged message (${p.language}, ${p.sentiment}, ${p.status}):`,
    `  ${p.originalText}`,
    contextLines,
  ].join("\n");
}

function buildSmsBody(p: AlertPayload): string {
  // SMS is hard-capped at ~160 chars per segment; longer messages get split
  // and billed per segment. Keep it tight: critical flags + clipped quote.
  const headerFlags = p.criticalFlags.map(humanFlag).join(", ");
  const quote =
    p.originalText.length > 80 ? `${p.originalText.slice(0, 77)}...` : p.originalText;
  return `[Child Safety] Critical alert for ${p.senderId}: ${headerFlags}. Message: "${quote}"`;
}

// ─── Public dispatcher ───────────────────────────────────────────────────────

export async function dispatchCriticalAlert(input: AlertInput): Promise<DispatchResult> {
  const criticalFlags = pickCriticalFlags(input.flags);
  if (criticalFlags.length === 0) {
    return { dispatched: false, reason: "not_critical" };
  }

  // Cooldown check happens BEFORE the contact lookup so a flooding child
  // cannot drive load on the DB either.
  const now = Date.now();
  const cooldownEnd = checkCooldown(input.senderId, now);
  if (cooldownEnd !== null) {
    return {
      dispatched: false,
      reason: "rate_limited",
      critical_flags: criticalFlags,
      cooldown_until: new Date(cooldownEnd).toISOString(),
    };
  }

  const [contact] = await db
    .select()
    .from(parentContactsTable)
    .where(eq(parentContactsTable.childId, input.senderId))
    .limit(1);

  const context = await loadConversationContext(input.connectionId);

  const payload: AlertPayload = {
    senderId: input.senderId,
    originalText: input.originalText,
    language: input.language,
    status: input.status,
    criticalFlags,
    allFlags: input.flags,
    sentiment: input.sentiment,
    groomingPatterns: input.groomingPatterns ?? [],
    context,
  };

  // The log channel always fires — even when no parent contact is on file —
  // so the operator has an internal audit trail of every critical event.
  const logResult = dispatchLog(contact ?? null, payload);

  if (!contact) {
    return {
      dispatched: false,
      reason: "no_contact_on_file",
      critical_flags: criticalFlags,
      channels: [logResult],
    };
  }

  const [emailResult, smsResult] = await Promise.all([
    dispatchEmail(contact, payload),
    dispatchSms(contact, payload),
  ]);

  // Record the cooldown only after we've actually attempted delivery — this
  // way "skipped because no API key" doesn't burn the cooldown window and
  // suppress a real, deliverable alert 30 seconds later when keys arrive.
  const anyDelivered = emailResult.status === "sent" || smsResult.status === "sent";
  if (anyDelivered) recordDispatch(input.senderId, now);

  return {
    dispatched: true,
    critical_flags: criticalFlags,
    channels: [logResult, emailResult, smsResult],
  };
}

// Fire-and-forget wrapper used inside processMessage so a slow Resend/Twilio
// call cannot delay the moderation response. Errors are caught and logged.
export function dispatchCriticalAlertAsync(input: AlertInput): void {
  dispatchCriticalAlert(input).catch((err) => {
    logger.error(
      { err: err instanceof Error ? err.message : String(err), senderId: input.senderId },
      "alert_dispatcher_unhandled_error",
    );
  });
}
