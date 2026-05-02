import { Router } from "express";
import { processMessage } from "../lib/process-message";

const router = Router();

router.post("/process-message", async (req, res) => {
  const { text, senderId } = req.body as {
    text?: string;
    senderId?: string;
  };

  if (!text || typeof text !== "string") {
    res.status(400).json({ error: "A 'text' string field is required." });
    return;
  }

  const result = await processMessage(
    text,
    typeof senderId === "string" && senderId.length > 0 ? senderId : undefined,
  );
  res.json(result);
});

export default router;
