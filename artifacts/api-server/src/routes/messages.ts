import { Router } from "express";
import { db, childMessagesTable } from "@workspace/db";
import { accessControl } from "../middleware/access-control";

const router = Router();

// Seed/log a child-to-child message — used by clients to record conversations.
// The accessControl middleware short-circuits with HTTP 429 if the sender is
// past their parent-defined bedtime or has hit their daily message cap.
router.post(
  "/connections/:connectionId/messages",
  accessControl(),
  async (req, res) => {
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
  },
);

export default router;
