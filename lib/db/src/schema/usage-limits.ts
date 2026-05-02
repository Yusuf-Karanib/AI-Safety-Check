import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

// Parent-defined per-child usage limits, enforced by the access-control
// middleware. All time fields are stored in UAE local time (UTC+4, no DST)
// because the parents and children using this product are UAE-based; the
// middleware converts the current UTC instant into UAE clock time before
// comparing.
//
// `dailyMessageLimit` corresponds to the "daily_minutes" field in the parent
// UI. We count outbound messages as the proxy for active engagement minutes
// because the chat backend has no concept of session duration. One message
// roughly equals one minute of attention; parents pick a number that makes
// sense to them.
export const usageLimitsTable = pgTable("usage_limits", {
  childId: text("child_id").primaryKey(),
  bedtimeStart: text("bedtime_start"),
  bedtimeEnd: text("bedtime_end"),
  dailyMessageLimit: integer("daily_message_limit"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertUsageLimitSchema = createInsertSchema(usageLimitsTable);
export type InsertUsageLimit = z.infer<typeof insertUsageLimitSchema>;
export type UsageLimit = typeof usageLimitsTable.$inferSelect;
