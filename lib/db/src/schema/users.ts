import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

// Authoritative user record consulted by the account-status middleware on
// every moderation-route request. The id column matches the `senderId`
// convention used everywhere else in the codebase (text, not serial), so
// the middleware can look up by the same id the rate-limiter and engine
// already use.
//
// `account_status` is intentionally a free-form text column rather than a
// pgEnum so adding new states (e.g. "pending_review") doesn't require a
// schema migration — valid values are enforced at insert time by the Zod
// schema below. Today's recognised values:
//   - "active"    → request proceeds normally
//   - "frozen"    → request short-circuits with HTTP 403
//   - "suspended" → reserved for future use; currently treated as "frozen"
//                   by the middleware to fail safe
export const ACCOUNT_STATUS_VALUES = [
  "active",
  "frozen",
  "suspended",
] as const;
export type AccountStatus = (typeof ACCOUNT_STATUS_VALUES)[number];

export const usersTable = pgTable("users", {
  id: text("id").primaryKey(),
  accountStatus: text("account_status").notNull().default("active"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertUserSchema = createInsertSchema(usersTable, {
  accountStatus: z.enum(ACCOUNT_STATUS_VALUES).optional(),
}).omit({
  createdAt: true,
  updatedAt: true,
});
export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof usersTable.$inferSelect;
