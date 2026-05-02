import { anthropic } from "@workspace/integrations-anthropic-ai";
import { logger } from "./logger";

export type PiiCategory =
  | "phone_number"
  | "address"
  | "school_name"
  | "platform_migration"
  | "personal_contact";

export interface ParentAlert {
  triggered: true;
  reason: string;
  categories: PiiCategory[];
  flagged_excerpt: string;
}

export interface PiiScanResult {
  has_pii: boolean;
  categories: PiiCategory[];
  parent_alert: ParentAlert | null;
}

// ─── Regex layer ──────────────────────────────────────────────────────────────

const PHONE_RE =
  /(\+?1[\s.\-]?)?(\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4})/g;

const ADDRESS_RE =
  /\b\d{1,5}\s+(?:[A-Za-z0-9]+\s){1,4}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Lane|Ln|Court|Ct|Place|Pl|Way|Circle|Cir|Highway|Hwy|Terrace|Ter)\b/gi;

const PLATFORM_MIGRATION_RE =
  /\b(?:add|dm|msg|message|text|chat|find|hit up|contact|follow|reach)\s+(?:me\s+)?(?:on|at|via|through|in|@)?\s*(?:discord|snapchat|snap|instagram|insta|telegram|whatsapp|kik|signal|wechat|tiktok|skype)\b|\b(?:discord|snapchat|snap|telegram|kik)\s+(?:me|username|user|handle|tag|id)\b|(?:let[''`]?s?|move|take|switch|continue)\s+(?:this|the\s+chat|chat|convo|conversation)\s+(?:to|on|over\s+to)\s+(?:discord|snapchat|snap|instagram|telegram|kik|whatsapp)/gi;

function runRegexScan(message: string): PiiCategory[] {
  const found: PiiCategory[] = [];

  if (PHONE_RE.test(message)) found.push("phone_number");
  PHONE_RE.lastIndex = 0;

  if (ADDRESS_RE.test(message)) found.push("address");
  ADDRESS_RE.lastIndex = 0;

  if (PLATFORM_MIGRATION_RE.test(message)) found.push("platform_migration");
  PLATFORM_MIGRATION_RE.lastIndex = 0;

  return found;
}

// ─── AI layer ─────────────────────────────────────────────────────────────────

interface AiPiiResult {
  has_pii: boolean;
  categories: PiiCategory[];
  reason: string;
}

async function runAiScan(message: string): Promise<AiPiiResult> {
  const response = await anthropic.messages.create({
    model: "claude-haiku-4-5",
    max_tokens: 8192,
    messages: [
      {
        role: "user",
        content: `You are a child-safety PII detector. Analyse the message below for personally identifiable or unsafe information shared by or with a child.

Return ONLY a raw JSON object — no markdown, no code fences, no extra text.

Check for:
1. "phone_number" — any phone number, even partially written or disguised (e.g. "five five five...")
2. "address" — any home, building, or meeting-place address, or location specific enough to find someone (e.g. "I live near the big oak on Maple")
3. "school_name" — any named school, college, or educational institution
4. "platform_migration" — any attempt to move the conversation to another app or platform (Discord, Snapchat, Instagram, Telegram, etc.), even indirect (e.g. "I'll DM you somewhere else", "let's not talk here")
5. "personal_contact" — sharing or requesting personal contact details not covered above (email, home address described casually, full name + location combo)

Return format:
{
  "has_pii": true | false,
  "categories": [ ...list of matched category strings from the list above, empty array if none ],
  "reason": "<one sentence explaining what was detected, or 'No PII detected' if clean>"
}

Message:
${message}`,
      },
    ],
  });

  const block = response.content[0];
  const raw = block.type === "text" ? block.text.trim() : "{}";
  const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();

  try {
    return JSON.parse(cleaned) as AiPiiResult;
  } catch {
    return { has_pii: false, categories: [], reason: "Parse error — treated as clean" };
  }
}

// ─── Public scanner ───────────────────────────────────────────────────────────

export async function scanForPii(message: string): Promise<PiiScanResult> {
  // Fast regex pass first
  const regexCategories = runRegexScan(message);

  // AI pass for school names, evasive wording, and anything regex missed
  const aiResult = await runAiScan(message);

  // Merge both category lists (deduplicate)
  const allCategories: PiiCategory[] = [
    ...new Set([...regexCategories, ...aiResult.categories]),
  ];

  const hasPii = allCategories.length > 0;

  if (!hasPii) {
    return { has_pii: false, categories: [], parent_alert: null };
  }

  // Build human-readable reason from category list
  const categoryLabels: Record<PiiCategory, string> = {
    phone_number: "a phone number",
    address: "a physical address",
    school_name: "a school name",
    platform_migration: "an attempt to move the chat to another platform",
    personal_contact: "personal contact information",
  };
  const detectedLabels = allCategories.map((c) => categoryLabels[c]);
  const reason =
    aiResult.reason && aiResult.reason !== "No PII detected"
      ? aiResult.reason
      : `Detected: ${detectedLabels.join(", ")}.`;

  // Truncate for the alert excerpt
  const flagged_excerpt = message.length > 120 ? message.slice(0, 120) + "…" : message;

  const parent_alert: ParentAlert = {
    triggered: true,
    reason,
    categories: allCategories,
    flagged_excerpt,
  };

  // Server-side log so it's always recorded
  logger.warn(
    { categories: allCategories, excerpt: flagged_excerpt },
    "PARENT_ALERT: PII detected in child message"
  );

  return { has_pii: true, categories: allCategories, parent_alert };
}
