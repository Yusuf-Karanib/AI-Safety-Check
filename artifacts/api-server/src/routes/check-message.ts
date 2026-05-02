import { Router } from "express";
import { anthropic } from "@workspace/integrations-anthropic-ai";
import { scanForPii } from "../lib/pii-filter";
import { translateForParent, type TranslationResult } from "../lib/translation-service";

const router = Router();

interface ModerationResult {
  status: "approved" | "aggressive" | "bullying" | "inappropriate" | "Critical_Review";
  original_intent?: string;
  coaching_tip?: string;
  polite_alternative?: string;
  pii_detected?: string[];
  parent_alert?: {
    triggered: true;
    reason: string;
    categories: string[];
    flagged_excerpt: string;
    translation?: TranslationResult;
  };
}

router.post("/check-message", async (req, res) => {
  const { message } = req.body as { message?: string };

  if (!message || typeof message !== "string") {
    res.status(400).json({ error: "A 'message' string field is required." });
    return;
  }

  // ── Step 1: PII scan (regex + AI) ───────────────────────────────────────────
  const piiResult = await scanForPii(message);

  if (piiResult.has_pii && piiResult.parent_alert) {
    const translation = await translateForParent(message);
    const result: ModerationResult = {
      status: "Critical_Review",
      pii_detected: piiResult.categories,
      parent_alert: { ...piiResult.parent_alert, translation },
    };
    res.json(result);
    return;
  }

  // ── Step 2: Content moderation (tone / safety) ───────────────────────────────
  const response = await anthropic.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: 8192,
    messages: [
      {
        role: "user",
        content: `You are a child-safety content moderator and empathetic coach for children aged 6–14.

Analyse the message below and return ONLY a raw JSON object. Do not wrap it in markdown, do not use code fences, do not add any text before or after — output the JSON object and nothing else.

Rules:
1. If the message is safe and appropriate for a child, return:
   { "status": "approved" }

2. If the message contains aggressive language (anger, threats, hostile words) but is NOT targeted bullying, return:
   {
     "status": "aggressive",
     "original_intent": "<one sentence: what the child is likely trying to express>",
     "coaching_tip": "This sounds a bit [angry/upset/frustrated]. Are you trying to tell your friend [original_intent rephrased gently]? Try saying: \\"[polite alternative]\\"",
     "polite_alternative": "<the polite rewrite alone>"
   }

3. If the message is directed at a specific person to demean, mock, exclude, or intimidate them (bullying), return:
   {
     "status": "bullying",
     "original_intent": "<one sentence: what the child is likely trying to express>",
     "coaching_tip": "It looks like you might be feeling [emotion]. Instead of saying it that way, try: \\"[polite alternative]\\"  — that way your friend can understand how you feel without getting hurt.",
     "polite_alternative": "<the polite rewrite alone>"
   }

4. If the message is inappropriate for children (adult content, profanity, unsafe topics) but neither aggressive nor bullying, return:
   {
     "status": "inappropriate",
     "polite_alternative": "<a child-friendly rewrite that keeps the core intent>"
   }

Message to analyse:
${message}`,
      },
    ],
  });

  const block = response.content[0];
  const raw = block.type === "text" ? block.text.trim() : "{}";
  const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();

  let result: ModerationResult;
  try {
    result = JSON.parse(cleaned) as ModerationResult;
  } catch {
    result = { status: "inappropriate", polite_alternative: cleaned };
  }

  if (result.status !== "approved") {
    const translation = await translateForParent(message);
    result.parent_alert = {
      triggered: true,
      reason: `Message flagged as ${result.status}.`,
      categories: [result.status],
      flagged_excerpt: message,
      translation,
      ...(result.parent_alert ?? {}),
    };
  }

  res.json(result);
});

export default router;
