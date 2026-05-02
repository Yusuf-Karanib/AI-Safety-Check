import { anthropic } from "@workspace/integrations-anthropic-ai";
import { detectLanguage, type Language } from "./translation-service";
import { logger } from "./logger";

export type AlternativeKind = "deflect" | "i_statement" | "neutral_rewrite";

export interface PoliteAlternative {
  kind: AlternativeKind;
  text: string;
}

export interface SocialCoachResult {
  language: Language;
  alternatives: PoliteAlternative[];
  coaching_tip: string;
}

const FALLBACKS: Record<Language, SocialCoachResult> = {
  en: {
    language: "en",
    alternatives: [
      { kind: "deflect", text: "That was a tough game." },
      { kind: "i_statement", text: "I'm frustrated right now." },
      { kind: "neutral_rewrite", text: "Can we take a break? I'm not feeling great about this." },
    ],
    coaching_tip:
      "It sounds like you're upset. Try naming the feeling instead of attacking the person — your friend will hear you better.",
  },
  ar: {
    language: "ar",
    alternatives: [
      { kind: "deflect", text: "كانت لعبة صعبة." },
      { kind: "i_statement", text: "أنا محبط الآن." },
      { kind: "neutral_rewrite", text: "ممكن نأخذ استراحة؟ مزاجي مو حلو الآن." },
    ],
    coaching_tip:
      "يبدو أنك منزعج. حاول تسمي شعورك بدل ما تهاجم صديقك — راح يسمعك أحسن.",
  },
};

export async function generateAlternatives(
  text: string,
  language?: Language,
): Promise<SocialCoachResult> {
  const lang = language ?? detectLanguage(text);
  const langName = lang === "ar" ? "Arabic" : "English";
  const langInstruction =
    lang === "ar"
      ? "All three alternatives and the coaching_tip MUST be written entirely in Arabic (Arabic script). Use natural, age-appropriate Arabic that a child aged 8–14 would actually say. Do not use stiff Modern Standard Arabic."
      : "All three alternatives and the coaching_tip MUST be written in plain, age-appropriate English that a child aged 8–14 would actually say.";

  try {
    const response = await anthropic.messages.create({
      model: "claude-haiku-4-5",
      max_tokens: 8192,
      messages: [
        {
          role: "user",
          content: `You are a social-emotional coach for children aged 8–14. A child just tried to send a message that is mean, aggressive, or hurtful. Your job is to give them THREE different polite alternatives so they can pick whichever feels closest to what they actually meant.

The original message is in ${langName}. ${langInstruction}

You MUST return three alternatives, in this exact order and style:

1. "deflect" — Reframe the situation externally, away from the other person. Example for "You are a loser": "That was a tough game."
2. "i_statement" — Name the child's own feeling using "I" / "أنا". Example: "I'm frustrated right now."
3. "neutral_rewrite" — A calm, polite version of what they were trying to say, with the cruelty removed.

Then write ONE short coaching_tip (1 sentence, in ${langName}) that helps the child understand WHY rephrasing helps — not a lecture, just a friendly nudge.

Return ONLY a raw JSON object — no markdown, no code fences, no extra text.

Format:
{
  "alternatives": [
    { "kind": "deflect",          "text": "<${langName} sentence>" },
    { "kind": "i_statement",      "text": "<${langName} sentence>" },
    { "kind": "neutral_rewrite",  "text": "<${langName} sentence>" }
  ],
  "coaching_tip": "<one short ${langName} sentence>"
}

Original message:
${text}`,
        },
      ],
    });

    const block = response.content[0];
    const raw = block.type === "text" ? block.text.trim() : "{}";
    const cleaned = raw
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();

    const parsed = JSON.parse(cleaned) as {
      alternatives?: PoliteAlternative[];
      coaching_tip?: string;
    };

    const alternatives = (parsed.alternatives ?? []).filter(
      (a): a is PoliteAlternative =>
        typeof a?.text === "string" &&
        a.text.trim().length > 0 &&
        ["deflect", "i_statement", "neutral_rewrite"].includes(a?.kind),
    );

    if (alternatives.length === 0) return FALLBACKS[lang];

    return {
      language: lang,
      alternatives,
      coaching_tip: parsed.coaching_tip?.trim() || FALLBACKS[lang].coaching_tip,
    };
  } catch (err) {
    logger.error({ err }, "social_coach_failed");
    return FALLBACKS[lang];
  }
}
