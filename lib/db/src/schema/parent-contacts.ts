import { boolean, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

// Per-child parent contact info, used by the alert dispatcher to know where
// to send a "Critical" alert when the moderation engine flags grooming or PII.
// Each channel is independently opt-in — a parent who only wants SMS can leave
// alertEmailEnabled = false even if an email is on file. Missing row → no
// dispatch (the log-only channel still records the alert internally).
export const parentContactsTable = pgTable("parent_contacts", {
  childId: text("child_id").primaryKey(),
  parentEmail: text("parent_email"),
  parentPhone: text("parent_phone"),
  alertEmailEnabled: boolean("alert_email_enabled").notNull().default(true),
  alertSmsEnabled: boolean("alert_sms_enabled").notNull().default(true),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertParentContactSchema = createInsertSchema(parentContactsTable);
export type InsertParentContact = z.infer<typeof insertParentContactSchema>;
export type ParentContact = typeof parentContactsTable.$inferSelect;
