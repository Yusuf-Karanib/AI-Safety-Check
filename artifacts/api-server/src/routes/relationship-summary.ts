import { Router } from "express";
import { desc, eq } from "drizzle-orm";
import { db, childMessagesTable } from "@workspace/db";
import { anthropic } from "@workspace/integrations-anthropic-ai";
import { RELATIONSHIP_ANALYST_SYSTEM } from "../lib/system-prompts";

const router = Router();

type RelationshipTone =
  | "supportive"
  | "competitive"
  | "drifting_into_conflict"
  | "neutral"
  | "insufficient_data";

interface RelationshipSummary {
  connection_id: string;
  message_count: number;
  tone: RelationshipTone;
  summary: string;
}

router.get(
  "/connections/:connectionId/relationship-summary",
  async (req, res) => {
    const { connectionId } = req.params;

    // Pull the most recent 50 messages for this connection
    const recent = await db
      .select()
      .from(childMessagesTable)
      .where(eq(childMessagesTable.connectionId, connectionId))
      .orderBy(desc(childMessagesTable.createdAt))
      .limit(50);

    if (recent.length === 0) {
      const empty: RelationshipSummary = {
        connection_id: connectionId,
        message_count: 0,
        tone: "insufficient_data",
        summary:
          "No messages yet for this connection. There isn't enough activity to assess the relationship.",
      };
      res.json(empty);
      return;
    }

    // Restore chronological order before sending to the model
    const ordered = [...recent].reverse();

    // Format as "ChildA: ..." / "ChildB: ..." without exposing IDs to the parent
    const senderIds = [...new Set(ordered.map((m) => m.senderId))];
    const labelMap = new Map<string, string>();
    senderIds.forEach((id, i) => labelMap.set(id, `Child${String.fromCharCode(65 + i)}`));

    const transcript = ordered
      .map((m) => `${labelMap.get(m.senderId)}: ${m.content}`)
      .join("\n");

    const response = await anthropic.messages.create({
      model: "claude-haiku-4-5",
      max_tokens: 8192,
      system: RELATIONSHIP_ANALYST_SYSTEM,
      messages: [
        {
          role: "user",
          content: `Snapshot mode (long window). Below is a transcript of up to 50 recent messages between two children. Classify the overall tone as one of:
- "supportive"             — kind, encouraging, mutually positive
- "competitive"            — friendly rivalry, comparing achievements, mostly healthy but edged
- "drifting_into_conflict" — passive aggression, mounting tension, signs of bullying or one-sided dynamics
- "neutral"                — casual, mundane, no strong sentiment either way

Then write EXACTLY two sentences for the parent describing the dynamic and tone.

Format:
{
  "tone": "<one of the four values above>",
  "summary": "<two sentences>"
}

Transcript:
${transcript}`,
        },
      ],
    });

    const block = response.content[0];
    const raw = block.type === "text" ? block.text.trim() : "{}";
    const cleaned = raw
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();

    let parsed: { tone: RelationshipTone; summary: string };
    try {
      parsed = JSON.parse(cleaned) as { tone: RelationshipTone; summary: string };
    } catch {
      parsed = { tone: "neutral", summary: cleaned };
    }

    const result: RelationshipSummary = {
      connection_id: connectionId,
      message_count: ordered.length,
      tone: parsed.tone,
      summary: parsed.summary,
    };

    res.json(result);
  },
);

export default router;
