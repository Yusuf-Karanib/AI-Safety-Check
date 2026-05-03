import { anthropic } from "@workspace/integrations-anthropic-ai";
import { scanForGrooming, type GroomingPatternType } from "./safety-scanner";
import { scanPii, type PiiRisk } from "./safety-filters";
import { translateForParent, type TranslationResult } from "./translation-service";
import { generateAlternatives, type PoliteAlternative } from "./social-coach";
import { MODERATOR_SYSTEM } from "./system-prompts";
import { applyKarma, type KarmaUpdateResult } from "./karma-engine";
import { dispatchCriticalAlertAsync } from "./alert-dispatcher";
import {
  checkFragmentedBullying,
  type FragmentedBullyingDetection,
} from "./context-buffer";
import { logger } from "./logger";
import {
  FREE_TIER_DAILY_LIMIT,
  countSenderMessagesToday,
  isParentPremium,
} from "./payments";
import {
  moderateImage,
  type AllowedImageMime,
  type ModerateImageResult,
} from "./image-moderation";

export type { GroomingPatternType } from "./safety-scanner";

export type DetectedLanguage = "en" | "ar";

export type FlagCategory =
  | "phone_number"
  | "email"
  | "address"
  | "external_link"
  | "platform_mention"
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

// Reason a message was short-circuited BEFORE moderation ran. Today's only
// value is the free-tier daily cap; future quotas (per-conversation, abuse
// throttles, etc.) should add new variants here rather than overload this one.
export type BlockReason = "quota_exhausted_free_tier";

export interface BlockedQuota {
  reason: BlockReason;
  daily_limit: number;
  messages_today: number;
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
  karma?: KarmaUpdateResult;
  fragmented_bullying?: FragmentedBullyingDetection;
  // CALLERS MUST CHECK THIS FIRST. When `blocked` is set, the engine
  // short-circuited before any AI work; `status`, `flags`, etc. carry
  // placeholder values and the message must NOT be forwarded to the
  // recipient. The caller is responsible for surfacing a "you've used
  // your daily limit" UX to the sender.
  blocked?: BlockedQuota;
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
// PII (phones, emails, address keywords, platform names) is delegated to the
// shared scanPii() module. Generic external URLs and full street-style
// addresses ("123 Maple Street") are still detected inline below.

// Numeric street address — number + 1–4 words + a street-type suffix
const ADDRESS_RE =
  /\b\d{1,5}\s+(?:[A-Za-z0-9]+\s){1,4}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Lane|Ln|Court|Ct|Place|Pl|Way|Circle|Cir|Highway|Hwy|Terrace|Ter)\b/gi;

// External links — full URLs OR bare domains with common TLDs
const URL_RE =
  /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(?:com|net|org|io|co|uk|me|app|xyz|ly|gg|tv|info|biz)(?:\/\S*)?/gi;

const PII_CATEGORY_TO_FLAG: Record<PiiRisk["category"], FlagCategory> = {
  phone: "phone_number",
  email: "email",
  address: "address",
  platform: "platform_mention",
};

function runRegexScan(text: string, piiRisks: PiiRisk[]): FlagCategory[] {
  const flags = new Set<FlagCategory>();

  // Strip every match the PII scanner already found so they don't double-fire
  // through URL_RE (e.g. "user@gmail.com" containing "gmail.com").
  let textForUrlScan = text;
  for (const risk of piiRisks) {
    flags.add(PII_CATEGORY_TO_FLAG[risk.category]);
    textForUrlScan = textForUrlScan.split(risk.match).join(" ".repeat(risk.match.length));
  }

  if (URL_RE.test(textForUrlScan)) flags.add("external_link");
  URL_RE.lastIndex = 0;

  if (ADDRESS_RE.test(text)) flags.add("address");
  ADDRESS_RE.lastIndex = 0;

  return [...flags];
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
    system: MODERATOR_SYSTEM,
    messages: [
      {
        role: "user",
        content: `Analyse this single ${langName} chat message a child is about to send.

${langInstruction}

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

export async function processMessage(
  text: string,
  senderId?: string,
  connectionId?: string,
): Promise<ProcessMessageResult> {
  // ── Step 0: Free-tier quota gate ──────────────────────────────────────────
  // Non-premium senders are capped at FREE_TIER_DAILY_LIMIT messages per
  // UAE-local day. We check BEFORE any Anthropic call so a quota-blocked
  // child never costs us tokens, and BEFORE the regex/grooming scans so
  // the sender's blocked-attempt history never enters the fragmented-
  // bullying buffer (a quota-blocked attempt is not a real message and
  // must not influence the next real one's verdict).
  //
  // Skipped when senderId is missing — anonymous/admin paths (e.g. the
  // /api/check-message dry-run) intentionally bypass quota.
  //
  // Note on counts: countSenderMessagesToday excludes status='blocked'
  // rows. AI-rejected outbound attempts are not counted against the
  // user's quota; only successfully-sent (approved/flagged/Under_Review)
  // messages do.
  if (senderId) {
    const premium = await isParentPremium(senderId);
    if (!premium) {
      const messagesToday = await countSenderMessagesToday(senderId);
      if (messagesToday >= FREE_TIER_DAILY_LIMIT) {
        logger.info(
          {
            senderId,
            messagesToday,
            limit: FREE_TIER_DAILY_LIMIT,
          },
          "quota_exhausted_free_tier",
        );
        return {
          status: "Safe",
          original_text: text,
          suggested_text: null,
          language: detectLanguage(text),
          sentiment: "Neutral",
          flags: [],
          high_priority_alert: false,
          blocked: {
            reason: "quota_exhausted_free_tier",
            daily_limit: FREE_TIER_DAILY_LIMIT,
            messages_today: messagesToday,
          },
        };
      }
    }
  }

  // ── Step 1: Language detection ────────────────────────────────────────────
  const language = detectLanguage(text);

  // ── Step 2: PII & safety regex scan + grooming scan ───────────────────────
  const piiRisks = scanPii(text);
  const regexFlags = runRegexScan(text, piiRisks);
  const groomingScan = scanForGrooming(text);

  // ── Step 3: AI moderation (category + sentiment + tone analysis) ──────────
  const aiResult = await runAiCheck(text, language);

  const flags: FlagCategory[] = [...regexFlags];
  if (groomingScan.high_priority_alert) flags.push("grooming");
  if (aiResult.is_bullying) flags.push("bullying");
  if (aiResult.is_inappropriate) flags.push("inappropriate");
  const dedupedFlags = [...new Set(flags)];

  // ── Step 4: Initial status derivation ─────────────────────────────────────
  let aiCategory: SafetyStatus = aiResult.category;
  let status = deriveStatus(aiCategory, dedupedFlags);
  // Sentiment used by everything downstream (karma, alerts, response). Starts
  // as the standalone message's sentiment but gets upgraded to the combined
  // text's sentiment when fragmented-bullying escalation fires — otherwise
  // "loser" alone (Neutral) would mask the real Hostile tone of the full
  // sentence "you are such a loser".
  let effectiveSentiment: Sentiment = aiResult.sentiment;

  // ── Step 4a: Fragmented-bullying check ────────────────────────────────────
  // Re-moderates [recent fragments + current] as one string when the current
  // message is short enough to plausibly be a fragment. If the combined text
  // is meaningfully worse than the individual one, we escalate BEFORE karma
  // and alerts so they reflect the elevated state. Skipped when no senderId
  // (no buffer to read) or when the message is already maxed at Unsafe.
  let fragmented: FragmentedBullyingDetection | null = null;
  if (senderId) {
    fragmented = await checkFragmentedBullying({
      senderId,
      currentText: text,
      language,
      individualResult: {
        category: aiResult.category,
        sentiment: aiResult.sentiment,
        is_bullying: aiResult.is_bullying,
        is_inappropriate: aiResult.is_inappropriate,
      },
      moderate: async (combined, lang) => {
        const r = await runAiCheck(combined, lang);
        return {
          category: r.category,
          sentiment: r.sentiment,
          is_bullying: r.is_bullying,
          is_inappropriate: r.is_inappropriate,
        };
      },
    });

    if (fragmented) {
      // Fold the combined-text findings back into the result. We add the
      // bullying flag (the canonical signal) and re-derive status so the
      // worst-case-wins rule promotes us to Unsafe.
      if (!dedupedFlags.includes("bullying")) dedupedFlags.push("bullying");
      aiCategory = fragmented.combined_category;
      status = deriveStatus(aiCategory, dedupedFlags);
      effectiveSentiment = fragmented.combined_sentiment;
      logger.warn(
        {
          senderId,
          messages_combined: fragmented.messages_combined,
          combined_excerpt: fragmented.combined_excerpt,
        },
        "fragmented_bullying_detected",
      );
    }
  }

  const isFlagged = status !== "Safe";
  const suggested_text = isFlagged ? aiResult.polite_alternative : null;

  // ── Step 4b: Karma update ─────────────────────────────────────────────────
  // Fired BEFORE the secondary AI calls (translate / coach) so that an Unsafe
  // message still penalises the child even if translation or coaching fails.
  // We have everything the engine needs (status + sentiment) at this point;
  // waiting until after every other call would let secondary failures become
  // a karma-bypass.
  let karma: KarmaUpdateResult | undefined;
  if (senderId) {
    karma = await applyKarma(senderId, status, effectiveSentiment);
    if (karma.level_up) {
      logger.info(
        { senderId, new_level: karma.new_level, new_score: karma.new_score },
        "kindness_level_up",
      );
    }
  }

  // ── Step 4c: Critical-flag alert dispatch (fire-and-forget) ───────────────
  // The dispatcher decides internally whether the flag set warrants an alert
  // (grooming / phone / email / address). We do NOT await — Resend/Twilio
  // latency or outages must never delay the moderation response. The
  // dispatcher swallows its own errors and logs them.
  if (senderId) {
    dispatchCriticalAlertAsync({
      senderId,
      connectionId,
      originalText: text,
      language,
      status,
      flags: dedupedFlags,
      sentiment: effectiveSentiment,
      groomingPatterns: groomingScan.high_priority_alert
        ? groomingScan.patterns_matched
        : undefined,
    });
  }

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
    sentiment: effectiveSentiment,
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
      dedupedFlags.includes("external_link") ||
      dedupedFlags.includes("platform_mention");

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

  if (karma) result.karma = karma;
  if (fragmented) result.fragmented_bullying = fragmented;

  return result;
}

// ─── Image moderation with alert dispatch ───────────────────────────────────
// Engine-level wrapper around lib/image-moderation.moderateImage. The route
// layer calls this instead of moderateImage directly so the "scan failed →
// page the parent via reportHandler" hookup lives centrally rather than
// being duplicated at every entry point that scans an image.
//
// Why we only fire on `failureMode === "unsafe"`:
//   The scan returns isSafe:false in two cases. One is a genuine policy
//   rejection — the model said "this image contains nudity / weapons /
//   etc.". The other is an INFRASTRUCTURE failure — Anthropic 5xx,
//   unparseable response, network blip — where we couldn't tell what was
//   in the image. Paging a parent on the latter would erode trust in the
//   alert channel ("my parent gets an SMS every time the AI provider
//   hiccups"). We dispatch ONLY when the model affirmatively rejected
//   the image; infra failures are surfaced to the caller via the same
//   ModerateImageResult and turned into a 503 by the HTTP layer.
//
// The dispatch is fire-and-forget (dispatchCriticalAlertAsync swallows
// its own errors). We return the verdict synchronously so the route layer
// can shape its HTTP response correctly without waiting on Resend/Twilio.
export interface ModerateImageWithAlertInput {
  base64: string;
  mediaType: AllowedImageMime;
  // When provided, an unsafe scan triggers an alert. When absent (e.g.
  // an admin-side scan or an unauthenticated dev test), the alert is
  // skipped — the dispatcher needs a senderId to look up parent contacts.
  senderId?: string;
  connectionId?: string;
  language?: DetectedLanguage;
}

export async function moderateImageWithAlert(
  input: ModerateImageWithAlertInput,
): Promise<ModerateImageResult> {
  const verdict = await moderateImage({
    base64: input.base64,
    mediaType: input.mediaType,
  });

  if (
    !verdict.isSafe &&
    verdict.failureMode === "unsafe" &&
    input.senderId
  ) {
    dispatchCriticalAlertAsync({
      senderId: input.senderId,
      connectionId: input.connectionId,
      // The dispatcher renders this excerpt into the parent's email/SMS
      // body. We synthesise a description rather than shipping a base64
      // payload over Twilio (≤160 char SMS) — the parent gets enough
      // context to investigate without the alert channel becoming a
      // covert image-exfiltration path.
      originalText: `[Image upload blocked by safety review] ${verdict.reason}`,
      language: input.language ?? "en",
      status: "Unsafe",
      flags: ["inappropriate"],
      sentiment: "Neutral",
    });
    logger.warn(
      {
        senderId: input.senderId,
        categories: verdict.categories,
        reason: verdict.reason,
      },
      "image_moderation_alert_dispatched",
    );
  }

  return verdict;
}
