import { Router } from "express";
import { anthropic } from "@workspace/integrations-anthropic-ai";

const router = Router();

router.post("/check-message", async (req, res) => {
  const { message } = req.body as { message?: string };

  if (!message || typeof message !== "string") {
    res.status(400).json({ error: "A 'message' string field is required." });
    return;
  }

  const response = await anthropic.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: 8192,
    messages: [
      {
        role: "user",
        content: `You are a child-safety content moderator. A message needs to be checked for whether it is appropriate for children.

If the message is safe and appropriate for a child, respond with exactly one word: approved

If the message is NOT safe or appropriate for a child, respond with a polite, child-friendly alternative version of the message that conveys a similar intent in an appropriate way. Do not explain or add any preamble — just provide the alternative message text directly.

Message to check:
${message}`,
      },
    ],
  });

  const block = response.content[0];
  const result = block.type === "text" ? block.text.trim() : "";

  res.json({ result });
});

export default router;
