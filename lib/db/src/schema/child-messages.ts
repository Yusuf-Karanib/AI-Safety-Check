import { pgTable, serial, text, timestamp, index } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const childMessagesTable = pgTable(
  "child_messages",
  {
    id: serial("id").primaryKey(),
    connectionId: text("connection_id").notNull(),
    senderId: text("sender_id").notNull(),
    content: text("content").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("child_messages_connection_idx").on(t.connectionId, t.createdAt),
    // Required by the context-buffer fragmented-bullying lookup (per-sender,
    // last-N within a time window) and by the access-control daily-message
    // count query. Both filter by senderId and order by createdAt.
    index("child_messages_sender_idx").on(t.senderId, t.createdAt),
  ],
);

export const insertChildMessageSchema = createInsertSchema(childMessagesTable).omit({
  id: true,
  createdAt: true,
});
export type InsertChildMessage = z.infer<typeof insertChildMessageSchema>;
export type ChildMessage = typeof childMessagesTable.$inferSelect;
