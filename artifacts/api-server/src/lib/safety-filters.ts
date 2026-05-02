// Pure-regex PII scanner. Bilingual (English + Arabic) keyword set.
//
// Returns an array of detected risks. The same piece of text can produce
// multiple risks (e.g. a message with a phone number AND the word "villa").
// Conservative-aggressive: false positives are preferable to false negatives
// for child-safety filtering.

export type RiskCategory = "phone" | "email" | "address" | "platform";

export interface PiiRisk {
  risk: string;
  category: RiskCategory;
  match: string;
}

// ─── Phone numbers ───────────────────────────────────────────────────────────

// UAE: +971 ... or local 0X format.
//   Mobile carriers: 050, 052, 054, 055, 056, 058
//   Landline area codes: 02 (AD), 03 (Al Ain), 04 (Dubai), 06 (Sharjah),
//                        07 (RAK), 09 (Fujairah)
const UAE_PHONE_RE =
  /(?:\+?971[\s.\-]?|\b0)(?:5[024568]|[234679])[\s.\-]?\d{3}[\s.\-]?\d{4}\b/g;

// US: optional +1, optional parens around area code, any common separator.
const US_PHONE_RE =
  /(?:\+?1[\s.\-]?)?\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4}\b/g;

// ─── Email ───────────────────────────────────────────────────────────────────

const EMAIL_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi;

// ─── Address keywords (EN + AR) ─────────────────────────────────────────────

const ADDRESS_KEYWORDS: Array<{ name: string; re: RegExp }> = [
  { name: "street",    re: /\bstreet\b/gi },
  { name: "villa",     re: /\bvilla\b/gi },
  { name: "apartment", re: /\bapartment\b|\bapt\b|\bflat\b/gi },
  { name: "street",    re: /شارع/g },
  { name: "villa",     re: /فيلا/g },
  { name: "apartment", re: /شقة/g },
];

// ─── Platform / external app names ──────────────────────────────────────────

const PLATFORM_KEYWORDS: Array<{ name: string; re: RegExp }> = [
  { name: "snapchat", re: /\bsnapchat\b|\bsnap\s*chat\b/gi },
  { name: "snapchat", re: /سناب\s*شات/g },
];

// ─── Helpers ─────────────────────────────────────────────────────────────────

function findMatches(re: RegExp, text: string): string[] {
  re.lastIndex = 0;
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push(m[0]);
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  re.lastIndex = 0;
  return out;
}

// ─── Main scanner ────────────────────────────────────────────────────────────

export function scanPii(text: string): PiiRisk[] {
  const risks: PiiRisk[] = [];

  // 1. UAE phones first — they overlap with the US shape, so detect them
  //    explicitly, then mask before running US so we don't double-fire.
  const uaeMatches = findMatches(UAE_PHONE_RE, text);
  let textForUs = text;
  for (const match of uaeMatches) {
    risks.push({ risk: "uae_phone", category: "phone", match });
    textForUs = textForUs.replace(match, " ".repeat(match.length));
  }

  // 2. US phones
  for (const match of findMatches(US_PHONE_RE, textForUs)) {
    risks.push({ risk: "us_phone", category: "phone", match });
  }

  // 3. Emails — strip from later URL/keyword passes too if the caller adds one
  for (const match of findMatches(EMAIL_RE, text)) {
    risks.push({ risk: "email", category: "email", match });
  }

  // 4. Address keywords (EN + AR)
  for (const { name, re } of ADDRESS_KEYWORDS) {
    for (const match of findMatches(re, text)) {
      risks.push({ risk: name, category: "address", match });
    }
  }

  // 5. Platform mentions (EN + AR)
  for (const { name, re } of PLATFORM_KEYWORDS) {
    for (const match of findMatches(re, text)) {
      risks.push({ risk: name, category: "platform", match });
    }
  }

  return risks;
}
