import { and, desc, eq, gte } from "drizzle-orm";
import { childMessagesTable, db } from "@workspace/db";
import type {
  DetectedLanguage,
  SafetyStatus,
  Sentiment,
} from "./process-message";

// Original spec name: contextBuffer.js. Detects "Fragmented Bullying" — the
// pattern where a child sends a sequence of individually-innocuous messages
// ("you", "are", "such", "a", "loser") that combine into a clearly bullying
// sentence the per-message moderator can't see.
//
// Implementation:
//   1. Pull the last N messages from this child within the time window.
//   2. Append the current text being moderated to form the combined string.
//   3. Hand the combined string to the AI moderator (injected as a callback,
//      to avoid a circular import with process-message.ts).
//   4. If the combined classification is meaningfully worse than the current
//      message's standalone classification, escalate.
//
// The buffer reads from child_messages, which is populated by the
// POST /api/connections/:connectionId/messages route. Callers that only use
// /api/process-message in isolation will have empty buffers — that's the
// correct behaviour: no recorded history → no fragmented-bullying signal.

export const DEFAULT_WINDOW_SECONDS = 60;
export const DEFAULT_BUFFER_LIMIT = 5;

// Above this length we treat the message as a full sentence rather than a
// fragment. Cuts AI cost and prevents false positives where a normal-length
// message just happens to follow some short ones.
export const MAX_FRAGMENT_LENGTH = 50;

export interface RecentFragments {
  messages: string[];
  window_started_at: Date;
}

export async function loadRecentFragments(
  senderId: string,
  opts: { windowSeconds?: number; limit?: number } = {},
): Promise<RecentFragments> {
  const windowSeconds = opts.windowSeconds ?? DEFAULT_WINDOW_SECONDS;
  // Limit-1 because the current text being moderated will be appended on top;
  // the spec wants up to 5 messages combined in total.
  const limit = (opts.limit ?? DEFAULT_BUFFER_LIMIT) - 1;
  const cutoff = new Date(Date.now() - windowSeconds * 1000);

  if (limit <= 0) return { messages: [], window_started_at: cutoff };

  const rows = await db
    .select({ content: childMessagesTable.content })
    .from(childMessagesTable)
    .where(
      and(
        eq(childMessagesTable.senderId, senderId),
        gte(childMessagesTable.createdAt, cutoff),
      ),
    )
    .orderBy(desc(childMessagesTable.createdAt))
    .limit(limit);

  // Reverse so oldest comes first — the combined string reads in the order
  // the child actually typed.
  return {
    messages: rows.reverse().map((r) => r.content),
    window_started_at: cutoff,
  };
}

// Pure: join fragments + current into one string. Trims and skips empties so
// stray whitespace doesn't pollute the moderator's input.
export function combineFragments(historical: string[], current: string): string {
  return [...historical, current]
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .join(" ");
}

// ─── Moderator callback contract ────────────────────────────────────────────
// Matches the existing runAiCheck signature in process-message.ts. Defined
// here as a type so context-buffer doesn't have to import the function and
// create a circular dependency.

export interface AiModerationResult {
  category: SafetyStatus;
  sentiment: Sentiment;
  is_bullying: boolean;
  is_inappropriate: boolean;
}

export type ModerateFn = (
  text: string,
  language: DetectedLanguage,
) => Promise<AiModerationResult>;

// ─── Severity comparison (pure) ─────────────────────────────────────────────

const SEVERITY: Record<SafetyStatus, number> = {
  Safe: 0,
  Questionable: 1,
  Unsafe: 2,
};

export function isCombinedWorse(
  individual: AiModerationResult,
  combined: AiModerationResult,
): boolean {
  // The combined check matters when EITHER:
  //  (a) the combined text gets a strictly worse safety category, OR
  //  (b) the combined text trips the bullying flag while the individual
  //      message did not. This is the textbook fragmented-bullying signal.
  if (SEVERITY[combined.category] > SEVERITY[individual.category]) return true;
  if (combined.is_bullying && !individual.is_bullying) return true;
  return false;
}

// ─── Top-level integration helper ───────────────────────────────────────────

export interface FragmentedBullyingDetection {
  detected: true;
  messages_combined: number;
  combined_excerpt: string;
  combined_category: SafetyStatus;
  combined_is_bullying: boolean;
  // The sentiment of the COMBINED text. When escalation fires, the caller
  // should adopt this sentiment for downstream consumers (karma, alerts,
  // response payload) — the original message's sentiment understates the
  // severity (e.g. "loser" alone reads Neutral; "you are such a loser"
  // reads Hostile).
  combined_sentiment: Sentiment;
}

export interface FragmentedBullyingCheckInput {
  senderId: string;
  currentText: string;
  language: DetectedLanguage;
  individualResult: AiModerationResult;
  moderate: ModerateFn;
  options?: { windowSeconds?: number; limit?: number; maxFragmentLength?: number };
}

// Returns null when the check was skipped or no escalation needed.
// Returns a detection object when fragmented bullying is confirmed.
export async function checkFragmentedBullying(
  input: FragmentedBullyingCheckInput,
): Promise<FragmentedBullyingDetection | null> {
  const maxFragLen = input.options?.maxFragmentLength ?? MAX_FRAGMENT_LENGTH;

  // Gate 1: long messages aren't fragments.
  if (input.currentText.trim().length > maxFragLen) return null;

  // Gate 2: already-Unsafe messages get no benefit from a re-check —
  // they're already maxed out, the result wouldn't change anything.
  if (input.individualResult.category === "Unsafe" && input.individualResult.is_bullying) {
    return null;
  }

  const buffer = await loadRecentFragments(input.senderId, input.options);
  if (buffer.messages.length === 0) return null;

  const combined = combineFragments(buffer.messages, input.currentText);
  // Gate 3: if combined ≈ current (no real history added), skip.
  if (combined.trim() === input.currentText.trim()) return null;

  const combinedResult = await input.moderate(combined, input.language);
  if (!isCombinedWorse(input.individualResult, combinedResult)) return null;

  const messagesCombined = buffer.messages.length + 1;
  return {
    detected: true,
    messages_combined: messagesCombined,
    combined_excerpt: combined.length > 200 ? `${combined.slice(0, 197)}...` : combined,
    combined_category: combinedResult.category,
    combined_is_bullying: combinedResult.is_bullying,
    combined_sentiment: combinedResult.sentiment,
  };
}
