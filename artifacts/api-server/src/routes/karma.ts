import { Router } from "express";
import { applyKarma, readKarma } from "../lib/karma-engine";
import type { SafetyStatus, Sentiment } from "../lib/process-message";

const router = Router();

const VALID_STATUSES: SafetyStatus[] = ["Safe", "Questionable", "Unsafe"];
const VALID_SENTIMENTS: Sentiment[] = [
  "Happy",
  "Sad",
  "Angry",
  "Frustrated",
  "Excited",
  "Anxious",
  "Affectionate",
  "Passive-Aggressive",
  "Hostile",
  "Neutral",
];

// GET /api/karma/:childId — current score, level, points to next level
router.get("/karma/:childId", async (req, res) => {
  const result = await readKarma(req.params.childId);
  res.json(result);
});

// POST /api/karma/award — apply a karma update directly. Used internally by
// process-message and exposed for callers that want to award karma based on
// classification done elsewhere.
router.post("/karma/award", async (req, res) => {
  const { child_id, category, sentiment } = (req.body ?? {}) as {
    child_id?: string;
    category?: string;
    sentiment?: string;
  };

  if (!child_id || typeof child_id !== "string") {
    res.status(400).json({ error: "'child_id' is required." });
    return;
  }
  if (!category || !VALID_STATUSES.includes(category as SafetyStatus)) {
    res.status(400).json({
      error: `'category' must be one of: ${VALID_STATUSES.join(", ")}.`,
    });
    return;
  }
  if (!sentiment || !VALID_SENTIMENTS.includes(sentiment as Sentiment)) {
    res.status(400).json({
      error: `'sentiment' must be one of: ${VALID_SENTIMENTS.join(", ")}.`,
    });
    return;
  }

  const result = await applyKarma(
    child_id,
    category as SafetyStatus,
    sentiment as Sentiment,
  );

  res.json(result);
});

export default router;
