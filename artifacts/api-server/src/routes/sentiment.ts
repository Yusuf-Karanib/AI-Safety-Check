import { Router } from "express";
import { desc, eq } from "drizzle-orm";
import { db, childMessagesTable } from "@workspace/db";
import { aggregateSentiment } from "../lib/sentiment-aggregator";

const router = Router();

router.get("/connections/:connectionId/sentiment", async (req, res) => {
  const { connectionId } = req.params;

  const recent = await db
    .select({
      senderId: childMessagesTable.senderId,
      content: childMessagesTable.content,
    })
    .from(childMessagesTable)
    .where(eq(childMessagesTable.connectionId, connectionId))
    .orderBy(desc(childMessagesTable.createdAt))
    .limit(20);

  const ordered = [...recent].reverse();
  const result = await aggregateSentiment(ordered);

  res.json({
    connection_id: connectionId,
    ...result,
  });
});

export default router;
