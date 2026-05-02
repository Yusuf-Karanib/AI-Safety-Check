import { anthropic } from "@workspace/integrations-anthropic-ai";
import { scanForGrooming, type GroomingPatternType } from "./safety-scanner";
import { translateForParent, type TranslationResult } from "./translation-service";
import { generateAlternatives, type PoliteAlternative } from "./social-coach";
import { logger } from "./logger";

export type DetectedLanguage = "en" | "ar";

export type FlagCategory =
  | "phone_number"
  | "address"
  | "external_link"
  | "bullying"
  | "inappropriate"
  | "grooming";

export interface ParentAlert {
  triggered: true;
  reason: string;
  categories: FlagCategory[];
  translation: TranslationResult;
}

export interface ProcessMessageResult {
  isSafe: boolean;
  detectedLanguage: DetectedLanguage;
  flags: FlagCategory[];
  suggestedText: string | null;
  high_priority_alert: boolean;
  grooming_patterns?: GroomingPatternType[];
  matched_phrases?: string[];
  parent_alert?: ParentAlert;
  alternatives?: PoliteAlternative[];
  coaching_tip?: string;
}

// ─── Language detection ──────────────────────────────────────────────────────

const ARABIC_CHAR_RE = /[\u0600-\u06FF]/g;
const ANY_LETTER_RE = /\p{L}/gu;

function detectLanguage(text: string): DetectedLanguage {
  const arabicCount = text.match(ARABIC_CHAR_RE)?.length ?? 0;
  const letterCount = text.match(ANY_LETTER_RE)?.length ?? 0;
  if (letterCount === 0) return "en";
  return arabicCount / letterCount > 0.3 ? "ar" : "en";
}

// ─── Regex patterns ──────────────────────────────────────────────────────────

// Phone numbers — handles +1-555, (555) 123-4567, 555.123.4567, and international
// 7+ consecutive digits (also catches Arabic-locale numbers entered in Latin digits)
const PHONE_RE =
  /(\+?\d{1,3}[\s.\-]?)?(\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4})|\b\d{7,}\b/g;

// Street addresses — number + 1–4 words + a street-type suffix
const ADDRESS_RE =
  /\b\d{1,5}\s+(?:[A-Za-z0-9]+\s){1,4}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Lane|Ln|Court|Ct|Place|Pl|Way|Circle|Cir|Highway|Hwy|Terrace|Ter)\b/gi;

// External links — full URLs OR bare domains with common TLDs
const URL_RE =
  /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(?:com|net|org|io|co|uk|me|app|xyz|ly|gg|tv|info|biz)(?:\/\S*)?/gi;

function runRegexScan(text: string): FlagCategory[] {
  const flags: FlagCategory[] = [];

  if (URL_RE.test(text)) flags.push("external_link");
  URL_RE.lastIndex = 0;

  if (PHONE_RE.test(text)) flags.push("phone_number");
  PHONE_RE.lastIndex = 0;

  if (ADDRESS_RE.test(text)) flags.push("address");
  ADDRESS_RE.lastIndex = 0;

  return flags;
}

// ─── AI bullying / inappropriate check ───────────────────────────────────────

interface AiCheckResult {
  is_bullying: boolean;
  is_inappropriate: boolean;
  polite_alternative: string | null;
}

async function runAiCheck(
  text: string,
  language: DetectedLanguage,
): Promise<AiCheckResult> {
  const langName = language === "ar" ? "Arabic" : "English";
  const langInstruction =
    language === "ar"
      ? "The original message is in Arabic. The 'polite_alternative' MUST be written entirely in Arabic (Arabic script). Do not respond in English."
      : "The original message is in English. The 'polite_alternative' MUST be written in English.";

  const response = await anthropic.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: 8192,
    messages: [
      {
        role: "user",
        content: `You are a child-safety content moderator. The message below is in ${langName}.

${langInstruction}

Analyse the message and return ONLY a raw JSON object — no markdown, no code fences, no extra text.

Determine:
1. "is_bullying" — true if the message targets a person to demean, mock, exclude, threaten, or intimidate.
2. "is_inappropriate" — true if the message contains profanity, adult content, hate, or other content unsafe for children.
3. "polite_alternative" — if either of the above is true, provide a child-friendly rewrite in ${langName} that conveys the underlying intent kindly. If both are false, set this field to null.

Return format:
{
  "is_bullying": true | false,
  "is_inappropriate": true | false,
  "polite_alternative": "<rewrite in ${langName}>" | null
}

Message:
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

  try {
    return JSON.parse(cleaned) as AiCheckResult;
  } catch {
    return { is_bullying: false, is_inappropriate: false, polite_alternative: null };
  }
}

// ─── Master orchestrator ─────────────────────────────────────────────────────

export async function processMessage(text: string): Promise<ProcessMessageResult> {
  const detectedLanguage = detectLanguage(text);
  const regexFlags = runRegexScan(text);
  const groomingScan = scanForGrooming(text);
  const aiResult = await runAiCheck(text, detectedLanguage);

  const flags: FlagCategory[] = [...regexFlags];
  if (groomingScan.high_priority_alert) flags.push("grooming");
  if (aiResult.is_bullying) flags.push("bullying");
  if (aiResult.is_inappropriate) flags.push("inappropriate");

  const isSafe = flags.length === 0;

  // Prefer the AI's polite rewrite when it produced one (it understands context).
  // Otherwise, if regex caught something but the AI saw nothing tone-wise,
  // there's no automatic safe rewrite — return null and let the caller decide.
  const suggestedText = isSafe ? null : aiResult.polite_alternative;

  // High-priority alert always logged server-side so it's captured for the parent.
  if (groomingScan.high_priority_alert) {
    logger.warn(
      {
        patterns: groomingScan.patterns_matched,
        matched_phrases: groomingScan.matched_phrases,
        language: detectedLanguage,
      },
      "HIGH_PRIORITY_ALERT: grooming pattern detected",
    );
  }

  const dedupedFlags = [...new Set(flags)];

  const result: ProcessMessageResult = {
    isSafe,
    detectedLanguage,
    flags: dedupedFlags,
    suggestedText,
    high_priority_alert: groomingScan.high_priority_alert,
  };

  if (groomingScan.high_priority_alert) {
    result.grooming_patterns = groomingScan.patterns_matched;
    result.matched_phrases = groomingScan.matched_phrases;
  }

  // For any flagged message:
  //   • translate so the parent can read it in either language
  //   • generate polite alternatives ONLY for pure tone flags (bullying / inappropriate).
  //     If grooming OR any PII is present, suppress coaching entirely — there is no safe
  //     rewrite of "where do you live" or "call me at 555-1234". The correct answer is
  //     "do not send this at all," and a coached rewrite would actively undermine that.
  if (!isSafe) {
    const hasUnsafeContent =
      dedupedFlags.includes("grooming") ||
      dedupedFlags.includes("phone_number") ||
      dedupedFlags.includes("address") ||
      dedupedFlags.includes("external_link");

    const hasToneIssue =
      dedupedFlags.includes("bullying") || dedupedFlags.includes("inappropriate");

    const needsCoaching = hasToneIssue && !hasUnsafeContent;

    const [translation, coaching] = await Promise.all([
      translateForParent(text, detectedLanguage),
      needsCoaching
        ? generateAlternatives(text, detectedLanguage)
        : Promise.resolve(null),
    ]);

    result.parent_alert = {
      triggered: true,
      reason: groomingScan.high_priority_alert
        ? "Possible grooming or unsafe data request detected."
        : "Message flagged by safety filters.",
      categories: dedupedFlags,
      translation,
    };

    if (coaching) {
      result.alternatives = coaching.alternatives;
      result.coaching_tip = coaching.coaching_tip;
    }
  }

  return result;
}
