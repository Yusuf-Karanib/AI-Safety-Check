import { Router } from "express";
import { generateAlternatives } from "../lib/social-coach";

const router = Router();

router.post("/coach", async (req, res) => {
  const { text, language } = req.body as {
    text?: string;
    language?: "en" | "ar";
  };

  if (!text || typeof text !== "string") {
    res.status(400).json({ error: "A 'text' string field is required." });
    return;
  }

  const result = await generateAlternatives(text, language);
  res.json(result);
});

export default router;
