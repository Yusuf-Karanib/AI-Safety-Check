import { Router } from "express";
import { db, childMessagesTable } from "@workspace/db";

const router = Router();

// Seed/log a child-to-child message — used by clients to record conversations
router.post("/connections/:connectionId/messages", async (req, res) => {
  const { connectionId } = req.params;
  const { senderId, content } = req.body as {
    senderId?: string;
    content?: string;
  };

  if (!senderId || !content) {
    res
      .status(400)
      .json({ error: "Both 'senderId' and 'content' are required." });
    return;
  }

  const [inserted] = await db
    .insert(childMessagesTable)
    .values({ connectionId, senderId, content })
    .returning();

  res.json(inserted);
});

export default router;
