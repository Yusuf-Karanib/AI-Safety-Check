import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

// Per-child kindness score, updated by the karma engine after every moderated
// message. Score is floored at 0 — children should never accumulate "debt"
// they cannot dig out of, only climb back up. Level is computed from score on
// read (Math.floor(score / 100) + 1) so it can never drift out of sync.
export const kindnessScoresTable = pgTable("kindness_scores", {
  childId: text("child_id").primaryKey(),
  score: integer("score").notNull().default(0),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertKindnessScoreSchema = createInsertSchema(kindnessScoresTable);
export type InsertKindnessScore = z.infer<typeof insertKindnessScoreSchema>;
export type KindnessScore = typeof kindnessScoresTable.$inferSelect;
