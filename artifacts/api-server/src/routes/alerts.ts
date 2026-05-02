import { Router } from "express";
import { dispatchCriticalAlert } from "../lib/alert-dispatcher";
import type {
  DetectedLanguage,
  FlagCategory,
  SafetyStatus,
  Sentiment,
} from "../lib/process-message";

const router = Router();

// POST /api/alerts/test — manually trigger the dispatcher for an arbitrary
// child + payload. Useful for verifying parent-contact wiring and provider
// credentials without having to send a real flagged chat message through the
// full pipeline.
router.post("/alerts/test", async (req, res) => {
  const body = (req.body ?? {}) as {
    senderId?: string;
    connectionId?: string;
    originalText?: string;
    language?: DetectedLanguage;
    status?: SafetyStatus;
    flags?: FlagCategory[];
    sentiment?: Sentiment;
  };

  if (!body.senderId || typeof body.senderId !== "string") {
    res.status(400).json({ error: "'senderId' is required." });
    return;
  }
  if (!body.originalText || typeof body.originalText !== "string") {
    res.status(400).json({ error: "'originalText' is required." });
    return;
  }
  if (!Array.isArray(body.flags)) {
    res.status(400).json({ error: "'flags' must be an array." });
    return;
  }

  const result = await dispatchCriticalAlert({
    senderId: body.senderId,
    connectionId: body.connectionId,
    originalText: body.originalText,
    language: body.language ?? "en",
    status: body.status ?? "Unsafe",
    flags: body.flags,
    sentiment: body.sentiment ?? "Neutral",
  });

  res.json(result);
});

export default router;
