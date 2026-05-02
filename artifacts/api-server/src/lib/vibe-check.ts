import { anthropic } from "@workspace/integrations-anthropic-ai";

// Pure trend analyser. Caller supplies the recent messages (typically the last 10
// from the Supabase / Postgres conversation table) and receives a one-line
// Relationship Health summary plus a directional trend.
//
// Static tone classification ("supportive", "tense", etc.) lives in
// sentiment-aggregator.ts and relationship-summary.ts — that answers "what is
// the relationship like RIGHT NOW." vibeCheck answers a different question:
// "is it getting better, getting worse, or holding steady."

export type VibeTrend = "Improving" | "Declining" | "Stable" | "Insufficient_Data";

export interface VibeMessage {
  senderId: string;
  content: string;
  createdAt?: Date | string;
}

export interface VibeCheckResult {
  trend: VibeTrend;
  summary: string;
  message_count: number;
}

const WINDOW_SIZE = 10;
const MIN_FOR_TREND = 4;

const ALLOWED_TRENDS: VibeTrend[] = ["Improving", "Declining", "Stable"];

function buildLabelledTranscript(messages: VibeMessage[]): string {
  const senderIds = [...new Set(messages.map((m) => m.senderId))];
  const labelMap = new Map<string, string>();
  senderIds.forEach((id, i) =>
    labelMap.set(id, `Child${String.fromCharCode(65 + i)}`),
  );
  // Number the messages so the model can see the time progression
  return messages
    .map((m, i) => `${i + 1}. ${labelMap.get(m.senderId)}: ${m.content}`)
    .join("\n");
}

export async function vibeCheck(
  messages: VibeMessage[],
): Promise<VibeCheckResult> {
  // Use the most recent WINDOW_SIZE messages, in chronological order
  const window = messages.slice(-WINDOW_SIZE);

  if (window.length < MIN_FOR_TREND) {
    return {
      trend: "Insufficient_Data",
      summary:
        "Not enough conversation yet to detect a trend. Check back after they have chatted more.",
      message_count: window.length,
    };
  }

  const transcript = buildLabelledTranscript(window);
  const midpoint = Math.floor(window.length / 2);

  const response = await anthropic.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: 8192,
    messages: [
      {
        role: "user",
        content: `You are a child-relationship analyst writing a brief Relationship Health update for a parent.

Below are the ${window.length} most recent messages between two children, numbered in chronological order (1 = oldest, ${window.length} = newest).

Compare the EARLIER half (messages 1–${midpoint}) to the LATER half (messages ${midpoint + 1}–${window.length}). Read the emotional arc — is the relationship warming up, cooling down, or steady?

Choose exactly ONE trend label:
- "Improving" — later messages are noticeably warmer, kinder, more playful, or more reconciliatory than the earlier ones.
- "Declining" — later messages are noticeably colder, more hostile, more sarcastic, more distant, or contain new bullying / exclusion that wasn't there earlier.
- "Stable" — the emotional tone is roughly the same across both halves (whether that's consistently positive, consistently neutral, or consistently tense).

Then write ONE short, plain-language summary (1–2 sentences) for the parent.
- DO NOT quote any actual message.
- DO NOT name specific people, places, schools, games, or apps from the chat.
- Stay at the level of dynamic and arc only.
- Match this style: "The conversation started friendly but has cooled noticeably; the trend is Declining."

Return ONLY a raw JSON object — no markdown, no code fences, no extra text.

Format:
{
  "trend": "Improving" | "Declining" | "Stable",
  "summary": "<one or two short sentences in the style shown above>"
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

  let parsed: { trend: VibeTrend; summary: string };
  try {
    parsed = JSON.parse(cleaned) as { trend: VibeTrend; summary: string };
  } catch {
    parsed = {
      trend: "Stable",
      summary:
        "Unable to confidently classify the trend right now. The recent exchange does not show a clear directional shift.",
    };
  }

  const trend: VibeTrend = ALLOWED_TRENDS.includes(parsed.trend)
    ? parsed.trend
    : "Stable";

  return {
    trend,
    summary: parsed.summary,
    message_count: window.length,
  };
}
