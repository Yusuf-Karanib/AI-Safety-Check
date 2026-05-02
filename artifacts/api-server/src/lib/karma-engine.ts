import { eq } from "drizzle-orm";
import { db, kindnessScoresTable } from "@workspace/db";
import type { SafetyStatus, Sentiment } from "./process-message";

// Original spec name: karmaEngine.js. Implemented in TypeScript per the repo
// convention. Updates a child's kindness_score based on the moderation
// engine's classification of their outgoing message.
//
// Scoring rules (from spec):
//   • Safe + Supportive sentiment → +5
//   • Unsafe (any sentiment)      → -20
//   • Anything else               →  0  (no DB write at all)
//
// Sentiment mapping note: the existing moderator returns one of ten sentiment
// labels, none of which are literally "Supportive". The natural mapping for
// the spec's "Supportive" is the kind/positive emotional family — Happy,
// Excited, Affectionate. Anger and frustration are NOT supportive even when
// the category is Safe (a child can vent neutrally without earning karma).

export const POINTS_PER_LEVEL = 100;
export const SAFE_SUPPORTIVE_DELTA = 5;
export const UNSAFE_DELTA = -20;

export const SUPPORTIVE_SENTIMENTS: ReadonlySet<Sentiment> = new Set<Sentiment>([
  "Happy",
  "Excited",
  "Affectionate",
]);

export interface KarmaUpdateResult {
  child_id: string;
  delta: number;
  previous_score: number;
  new_score: number;
  previous_level: number;
  new_level: number;
  level_up: boolean;
}

// Pure: returns the requested point change before any score-floor is applied.
// Exposed so callers can preview the effect of a classification without
// hitting the database.
export function computeKarmaDelta(
  category: SafetyStatus,
  sentiment: Sentiment,
): number {
  if (category === "Unsafe") return UNSAFE_DELTA;
  if (category === "Safe" && SUPPORTIVE_SENTIMENTS.has(sentiment)) {
    return SAFE_SUPPORTIVE_DELTA;
  }
  return 0;
}

// Pure: derive level from score. Score 0–99 → Level 1, 100–199 → Level 2, etc.
export function levelOf(score: number): number {
  return Math.floor(Math.max(0, score) / POINTS_PER_LEVEL) + 1;
}

// Persists the score change for a child. Wrapped in a transaction so the
// read-modify-write is atomic against concurrent message moderation for the
// same child. Returns the full before/after picture including a level_up flag.
export async function applyKarma(
  childId: string,
  category: SafetyStatus,
  sentiment: Sentiment,
): Promise<KarmaUpdateResult> {
  const requestedDelta = computeKarmaDelta(category, sentiment);

  // Fast path: if nothing would change AND the child already has a row, skip
  // the transaction entirely. We still hit the DB for the SELECT so callers
  // get an accurate previous_score back, but we avoid the row lock.
  if (requestedDelta === 0) {
    const [existing] = await db
      .select()
      .from(kindnessScoresTable)
      .where(eq(kindnessScoresTable.childId, childId))
      .limit(1);

    if (existing) {
      const previousLevel = levelOf(existing.score);
      return {
        child_id: childId,
        delta: 0,
        previous_score: existing.score,
        new_score: existing.score,
        previous_level: previousLevel,
        new_level: previousLevel,
        level_up: false,
      };
    }
  }

  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(kindnessScoresTable)
      .where(eq(kindnessScoresTable.childId, childId))
      .for("update")
      .limit(1);

    const previousScore = existing?.score ?? 0;
    const newScore = Math.max(0, previousScore + requestedDelta);
    const actualDelta = newScore - previousScore;

    // Skip the write entirely when nothing changes — keeps updated_at honest
    // (it tracks real score movement, not just heartbeat traffic) and avoids
    // pointless DB writes on the Safe+Neutral common case.
    if (actualDelta !== 0 || !existing) {
      if (existing) {
        await tx
          .update(kindnessScoresTable)
          .set({ score: newScore, updatedAt: new Date() })
          .where(eq(kindnessScoresTable.childId, childId));
      } else {
        await tx
          .insert(kindnessScoresTable)
          .values({ childId, score: newScore });
      }
    }

    const previousLevel = levelOf(previousScore);
    const newLevel = levelOf(newScore);

    return {
      child_id: childId,
      delta: actualDelta,
      previous_score: previousScore,
      new_score: newScore,
      previous_level: previousLevel,
      new_level: newLevel,
      level_up: newLevel > previousLevel,
    };
  });
}

export async function readKarma(childId: string): Promise<{
  child_id: string;
  score: number;
  level: number;
  points_to_next_level: number;
  updated_at: Date | null;
}> {
  const [row] = await db
    .select()
    .from(kindnessScoresTable)
    .where(eq(kindnessScoresTable.childId, childId))
    .limit(1);

  const score = row?.score ?? 0;
  const level = levelOf(score);
  return {
    child_id: childId,
    score,
    level,
    points_to_next_level: POINTS_PER_LEVEL - (score % POINTS_PER_LEVEL),
    updated_at: row?.updatedAt ?? null,
  };
}
