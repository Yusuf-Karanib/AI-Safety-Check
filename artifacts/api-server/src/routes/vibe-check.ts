import { Router } from "express";
import { desc, eq } from "drizzle-orm";
import { db, childMessagesTable } from "@workspace/db";
import { vibeCheck } from "../lib/vibe-check";

const router = Router();

// GET /api/connections/:id/vibe-check
// Pulls the last 10 messages for a connection and returns a directional
// trend (Improving | Declining | Stable) plus a one-line parent summary.
router.get("/connections/:connectionId/vibe-check", async (req, res) => {
  const { connectionId } = req.params;

  const recent = await db
    .select()
    .from(childMessagesTable)
    .where(eq(childMessagesTable.connectionId, connectionId))
    .orderBy(desc(childMessagesTable.createdAt))
    .limit(10);

  // DB returned newest-first; the analyser wants chronological order
  const ordered = [...recent].reverse();

  const result = await vibeCheck(
    ordered.map((m) => ({
      senderId: m.senderId,
      content: m.content,
      createdAt: m.createdAt,
    })),
  );

  res.json({
    connection_id: connectionId,
    ...result,
  });
});

// POST /api/vibe-check
// Stateless variant — caller passes the message array directly. Useful for
// callers who store conversations elsewhere and just want the analysis.
router.post("/vibe-check", async (req, res) => {
  const { messages } = req.body as {
    messages?: Array<{ senderId: string; content: string }>;
  };

  if (!Array.isArray(messages)) {
    res
      .status(400)
      .json({ error: "Body must include 'messages' as an array of {senderId, content}." });
    return;
  }

  const result = await vibeCheck(messages);
  res.json(result);
});

export default router;
