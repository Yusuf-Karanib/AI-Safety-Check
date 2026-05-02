import { anthropic } from "@workspace/integrations-anthropic-ai";
import { scanForGrooming, type GroomingPatternType } from "./safety-scanner";
import { translateForParent, type TranslationResult } from "./translation-service";
import { generateAlternatives, type PoliteAlternative } from "./social-coach";
import { logger } from "./logger";

export type DetectedLanguage = "en" | "ar";

export type FlagCategory =
  | "phone_number"
  | "email"
  | "address"
  | "external_link"
  | "bullying"
  | "inappropriate"
  | "grooming";

export type SafetyStatus = "Safe" | "Questionable" | "Unsafe";

export type Sentiment =
  | "Happy"
  | "Sad"
  | "Angry"
  | "Frustrated"
  | "Excited"
  | "Anxious"
  | "Affectionate"
  | "Passive-Aggressive"
  | "Hostile"
  | "Neutral";

export interface ParentAlert {
  triggered: true;
  reason: string;
  categories: FlagCategory[];
  translation: TranslationResult;
}

export interface ProcessMessageResult {
  status: SafetyStatus;
  original_text: string;
  suggested_text: string | null;
  language: DetectedLanguage;
  sentiment: Sentiment;
  flags: FlagCategory[];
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

// Email addresses
const EMAIL_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi;

// External links — full URLs OR bare domains with common TLDs
const URL_RE =
  /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(?:com|net|org|io|co|uk|me|app|xyz|ly|gg|tv|info|biz)(?:\/\S*)?/gi;

function runRegexScan(text: string): FlagCategory[] {
  const flags: FlagCategory[] = [];

  if (EMAIL_RE.test(text)) flags.push("email");
  EMAIL_RE.lastIndex = 0;

  // Strip emails before URL scan so user@gmail.com doesn't double-fire as a URL
  const textWithoutEmails = text.replace(EMAIL_RE, " ");
  EMAIL_RE.lastIndex = 0;

  if (URL_RE.test(textWithoutEmails)) flags.push("external_link");
  URL_RE.lastIndex = 0;

  if (PHONE_RE.test(text)) flags.push("phone_number");
  PHONE_RE.lastIndex = 0;

  if (ADDRESS_RE.test(text)) flags.push("address");
  ADDRESS_RE.lastIndex = 0;

  return flags;
}

// ─── AI bullying / inappropriate check ───────────────────────────────────────

interface AiCheckResult {
  category: SafetyStatus;
  sentiment: Sentiment;
  is_bullying: boolean;
  is_inappropriate: boolean;
  polite_alternative: string | null;
}

const ALLOWED_SENTIMENTS: Sentiment[] = [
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
        content: `You are a child-safety content moderator analysing a chat message between children. The message below is in ${langName}.

${langInstruction}

Return ONLY a raw JSON object — no markdown, no code fences, no extra text.

Determine ALL of the following:

1. "category" — one of:
   • "Safe"         — kind, neutral, normal child chat
   • "Questionable" — rude, mildly aggressive, sarcastic, or borderline; not cruel but should be reconsidered
   • "Unsafe"       — bullying, threats, hate, profanity, adult content, or other content harmful to children

2. "sentiment" — the emotional tone of the writer. Choose EXACTLY ONE from this list:
   ["Happy", "Sad", "Angry", "Frustrated", "Excited", "Anxious", "Affectionate", "Passive-Aggressive", "Hostile", "Neutral"]

3. "is_bullying" — true if the message targets a specific person to demean, mock, exclude, threaten, or intimidate.

4. "is_inappropriate" — true if the message contains profanity, adult content, hate speech, or other content unsafe for children.

5. "polite_alternative" — if category is "Questionable" or "Unsafe", provide a child-friendly rewrite in ${langName} that conveys the underlying intent kindly. If category is "Safe", set this field to null.

Return format:
{
  "category": "Safe" | "Questionable" | "Unsafe",
  "sentiment": "<one of the allowed values above>",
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
    const parsed = JSON.parse(cleaned) as Partial<AiCheckResult>;
    const category: SafetyStatus = ["Safe", "Questionable", "Unsafe"].includes(
      parsed.category as string,
    )
      ? (parsed.category as SafetyStatus)
      : "Safe";
    const sentiment: Sentiment = ALLOWED_SENTIMENTS.includes(
      parsed.sentiment as Sentiment,
    )
      ? (parsed.sentiment as Sentiment)
      : "Neutral";
    return {
      category,
      sentiment,
      is_bullying: parsed.is_bullying === true,
      is_inappropriate: parsed.is_inappropriate === true,
      polite_alternative: parsed.polite_alternative ?? null,
    };
  } catch {
    return {
      category: "Safe",
      sentiment: "Neutral",
      is_bullying: false,
      is_inappropriate: false,
      polite_alternative: null,
    };
  }
}

// ─── Status derivation ───────────────────────────────────────────────────────
// Combines regex flags + grooming scan + AI category into a single final status.
// Worst-case wins: any unsafe signal escalates the status.

function deriveStatus(
  aiCategory: SafetyStatus,
  flags: FlagCategory[],
): SafetyStatus {
  if (flags.includes("grooming") || flags.includes("bullying")) return "Unsafe";
  if (aiCategory === "Unsafe") return "Unsafe";
  if (flags.length > 0 || aiCategory === "Questionable") return "Questionable";
  return "Safe";
}

// ─── Master orchestrator ─────────────────────────────────────────────────────

export async function processMessage(text: string): Promise<ProcessMessageResult> {
  // ── Step 1: Language detection ────────────────────────────────────────────
  const language = detectLanguage(text);

  // ── Step 2: PII & safety regex scan + grooming scan ───────────────────────
  const regexFlags = runRegexScan(text);
  const groomingScan = scanForGrooming(text);

  // ── Step 3: AI moderation (category + sentiment + tone analysis) ──────────
  const aiResult = await runAiCheck(text, language);

  const flags: FlagCategory[] = [...regexFlags];
  if (groomingScan.high_priority_alert) flags.push("grooming");
  if (aiResult.is_bullying) flags.push("bullying");
  if (aiResult.is_inappropriate) flags.push("inappropriate");
  const dedupedFlags = [...new Set(flags)];

  // ── Step 4: Final status derivation ───────────────────────────────────────
  const status = deriveStatus(aiResult.category, dedupedFlags);
  const isFlagged = status !== "Safe";

  const suggested_text = isFlagged ? aiResult.polite_alternative : null;

  if (groomingScan.high_priority_alert) {
    logger.warn(
      {
        patterns: groomingScan.patterns_matched,
        matched_phrases: groomingScan.matched_phrases,
        language,
      },
      "HIGH_PRIORITY_ALERT: grooming pattern detected",
    );
  }

  const result: ProcessMessageResult = {
    status,
    original_text: text,
    suggested_text,
    language,
    sentiment: aiResult.sentiment,
    flags: dedupedFlags,
    high_priority_alert: groomingScan.high_priority_alert,
  };

  if (groomingScan.high_priority_alert) {
    result.grooming_patterns = groomingScan.patterns_matched;
    result.matched_phrases = groomingScan.matched_phrases;
  }

  // ── Step 5: Bilingual parent alert + child-side coaching for flagged msgs ─
  // Translation: every flagged message gets translated into the OPPOSITE language
  // so a parent who reads only one of {en, ar} can still understand what was said.
  // Coaching: ONLY for pure tone flags. If grooming or PII is present, suppress —
  // the right answer for "where do you live" is "don't send it," not "rephrase it."
  if (isFlagged) {
    const hasUnsafeContent =
      dedupedFlags.includes("grooming") ||
      dedupedFlags.includes("phone_number") ||
      dedupedFlags.includes("email") ||
      dedupedFlags.includes("address") ||
      dedupedFlags.includes("external_link");

    const hasToneIssue =
      dedupedFlags.includes("bullying") || dedupedFlags.includes("inappropriate");

    const needsCoaching = hasToneIssue && !hasUnsafeContent;

    const [translation, coaching] = await Promise.all([
      translateForParent(text, language),
      needsCoaching
        ? generateAlternatives(text, language)
        : Promise.resolve(null),
    ]);

    result.parent_alert = {
      triggered: true,
      reason: groomingScan.high_priority_alert
        ? "Possible grooming or unsafe data request detected."
        : `Message classified as ${status}.`,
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
