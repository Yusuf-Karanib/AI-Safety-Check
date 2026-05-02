import { anthropic } from "@workspace/integrations-anthropic-ai";

export type SentimentLabel = "Healthy" | "Tense" | "Toxic" | "Insufficient_Data";

export interface SentimentMessage {
  senderId: string;
  content: string;
}

export interface SentimentResult {
  label: SentimentLabel;
  explanation: string;
  message_count: number;
}

const MAX_MESSAGES = 20;
const MIN_MESSAGES_FOR_ANALYSIS = 3;

function buildTranscript(messages: SentimentMessage[]): string {
  const senderIds = [...new Set(messages.map((m) => m.senderId))];
  const labelMap = new Map<string, string>();
  senderIds.forEach((id, i) =>
    labelMap.set(id, `Child${String.fromCharCode(65 + i)}`),
  );
  return messages
    .map((m) => `${labelMap.get(m.senderId)}: ${m.content}`)
    .join("\n");
}

export async function aggregateSentiment(
  messages: SentimentMessage[],
): Promise<SentimentResult> {
  const lastN = messages.slice(-MAX_MESSAGES);

  if (lastN.length < MIN_MESSAGES_FOR_ANALYSIS) {
    return {
      label: "Insufficient_Data",
      explanation:
        "There aren't enough messages yet to assess this relationship. Check back after they have chatted more.",
      message_count: lastN.length,
    };
  }

  const transcript = buildTranscript(lastN);

  const response = await anthropic.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: 8192,
    messages: [
      {
        role: "user",
        content: `You are a child-relationship analyst writing a one-line update for a parent. The parent will see only your label and your short explanation.

You will be shown up to 20 recent messages between two children. Read the OVERALL emotional tone — not individual lines.

Choose exactly one label:
- "Healthy" — kind, supportive, playful, mutually positive overall.
- "Tense" — friction, arguments, frustration, sarcasm, or competitive edge — but not cruel or dangerous. Kids can be Tense and still be okay.
- "Toxic" — sustained meanness, name-calling, threats, exclusion, manipulation, or dynamics that are hurting one child.

Then write ONE short, plain-language explanation (1–2 sentences max) for the parent.
- DO NOT quote any actual message.
- DO NOT name specific people, places, schools, or apps from the chat.
- Stay at the level of dynamic and tone.
- Match this style exactly: "The kids are arguing about a game; it is Tense but not Toxic."

Return ONLY a raw JSON object — no markdown, no code fences, no extra text.

Format:
{
  "label": "Healthy" | "Tense" | "Toxic",
  "explanation": "<one short sentence in the style shown above>"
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

  let parsed: { label: SentimentLabel; explanation: string };
  try {
    parsed = JSON.parse(cleaned) as { label: SentimentLabel; explanation: string };
  } catch {
    parsed = {
      label: "Healthy",
      explanation:
        "Unable to confidently classify this conversation right now. The exchange does not show signs of harm.",
    };
  }

  const allowed: SentimentLabel[] = ["Healthy", "Tense", "Toxic"];
  if (!allowed.includes(parsed.label)) {
    parsed.label = "Healthy";
  }

  return {
    label: parsed.label,
    explanation: parsed.explanation,
    message_count: lastN.length,
  };
}
