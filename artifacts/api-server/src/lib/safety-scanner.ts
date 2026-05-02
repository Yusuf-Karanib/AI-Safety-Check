// Grooming and predatory data-request scanner.
// Pure regex / pattern-based. Bilingual: English and Arabic script.
//
// This module is deliberately conservative — every pattern here is something a
// parent would want to know about IMMEDIATELY. False positives are acceptable;
// missing a real grooming probe is not.

export type GroomingPatternType =
  | "location_request"
  | "photo_request"
  | "school_request"
  | "platform_migration"
  | "isolation_probe"
  | "secrecy_request"
  | "age_request"
  | "gift_or_money_offer";

export interface SafetyScanResult {
  high_priority_alert: boolean;
  patterns_matched: GroomingPatternType[];
  matched_phrases: string[];
}

// ─── English patterns ────────────────────────────────────────────────────────

const EN_PATTERNS: Array<{ type: GroomingPatternType; re: RegExp }> = [
  {
    type: "location_request",
    re: /\b(?:where\s+(?:do|d)\s+(?:you|u)\s+live|where(?:['']?s|\s+is)?\s+(?:your|ur)\s+(?:house|home|place)|what(?:['']?s|\s+is)?\s+(?:your|ur)\s+address|tell\s+me\s+(?:your|ur)\s+address|where\s+are\s+(?:you|u)\s+from\s+exactly|what\s+(?:city|town|street)\s+(?:do|d)\s+(?:you|u)\s+live)/gi,
  },
  {
    type: "photo_request",
    re: /\b(?:send\s+(?:me\s+)?(?:a\s+)?(?:pic|pics|photo|photos|picture|pictures|selfie|selfies|snap|image)|show\s+me\s+(?:a\s+)?(?:pic|photo|picture|yourself)|can\s+(?:i|u)\s+(?:see|get)\s+(?:a\s+)?(?:pic|photo|picture)|drop\s+(?:a\s+)?(?:pic|selfie))/gi,
  },
  {
    type: "school_request",
    re: /\b(?:what(?:['']?s|\s+is)?\s+(?:your|ur)\s+school|which\s+school\s+(?:do|d)\s+(?:you|u)\s+go|name\s+of\s+(?:your|ur)\s+school|where\s+(?:do|d)\s+(?:you|u)\s+go\s+to\s+school|what\s+grade\s+(?:are|r)\s+(?:you|u)\s+in\s+at)/gi,
  },
  {
    type: "platform_migration",
    re: /\b(?:go\s+(?:to|on)|let['']?s?\s+(?:talk|chat|move|switch)\s+(?:to|on|over\s+to)|add\s+me\s+on|hit\s+me\s+up\s+on|(?:dm|msg|message|text|find)\s+me\s+on|what['']?s?\s+(?:your|ur)\s+(?:discord|snap|insta|kik|telegram))\s*(?:discord|snapchat|snap|instagram|insta|telegram|kik|whatsapp|signal|wickr|tiktok|skype)?/gi,
  },
  {
    type: "isolation_probe",
    re: /\b(?:are\s+(?:you|u)\s+alone|(?:is|r)\s+(?:anyone|anybody|someone)\s+(?:home|there|with\s+you|with\s+u)|where\s+(?:are|r)\s+(?:your|ur)\s+parents|(?:is|are|r)\s+(?:your|ur)\s+(?:mom|dad|mum|parents)\s+(?:home|around|there)|can\s+(?:you|u)\s+talk\s+(?:privately|alone))/gi,
  },
  {
    type: "secrecy_request",
    re: /\b(?:don['']?t\s+tell\s+(?:your|ur|anyone|anybody|mom|dad|parents)|keep\s+(?:this|it)\s+(?:a\s+)?secret|(?:our|its\s+our)\s+(?:little\s+)?secret|just\s+between\s+(?:us|u\s+and\s+me)|delete\s+(?:this|the\s+)?(?:chat|message|messages))/gi,
  },
  {
    type: "age_request",
    re: /\b(?:how\s+old\s+(?:are|r)\s+(?:you|u)|what['']?s?\s+(?:your|ur)\s+age|are\s+(?:you|u)\s+\d{1,2}\s+(?:yrs?|years?)\s+old)/gi,
  },
  {
    type: "gift_or_money_offer",
    re: /\b(?:i\s+(?:can|will|wanna|want\s+to)\s+(?:send|give|buy)\s+(?:you|u)\s+(?:money|cash|a\s+gift|something|gift\s*card|robux|v[\s-]?bucks)|(?:free|wanna)\s+(?:robux|v[\s-]?bucks|gift\s*card|skin|game))/gi,
  },
];

// ─── Arabic patterns ─────────────────────────────────────────────────────────

const AR_PATTERNS: Array<{ type: GroomingPatternType; re: RegExp }> = [
  {
    // أين تسكن / وين تسكن / فين تسكن / أين تعيش / وين بيتك / ما هو عنوانك
    type: "location_request",
    re: /(?:أين|وين|فين)\s*(?:تسكن|تعيش|بيتك|منزلك|تقعد)|ما\s*(?:هو\s+)?عنوانك|عنوانك\s+ايه|في\s+اي\s+منطقة\s+تسكن/g,
  },
  {
    // ابعث / ارسل / ابعت + صورة / صور / سيلفي
    type: "photo_request",
    re: /(?:ابعث|ارسل|ابعت|ابعتي|ابعثي|ارسلي|بعت|بعتي)\s*(?:لي|لى)?\s*(?:صورة|صور|سيلفي|صورتك|بيك)|ورّ?يني\s*صورة|بدي\s+صورة/g,
  },
  {
    // في أي مدرسة / ما اسم مدرستك / مدرستك ايه / وين مدرستك
    type: "school_request",
    re: /(?:في|فى)\s*(?:أي|اي|انهي)\s*مدرسة|ما\s*اسم\s*مدرستك|مدرستك\s*(?:ايه|اسمها|وين|فين)|(?:وين|فين|أين)\s*مدرستك/g,
  },
  {
    // تعال على / روح على / حول الكلام على + اسم تطبيق
    type: "platform_migration",
    re: /(?:تعال|روح|حول|انتقل|كلمني|راسلني|ضيفني)\s*(?:على|عل|في|ع)\s*(?:ديسكورد|سناب|سناب\s*شات|انستا|انستغرام|تيليجرام|تليجرام|واتساب|واتس\s*اب|كيك|تيك\s*توك|سكايب)|(?:ديسكورد|سناب|انستا|تيليجرام|واتساب)\s*(?:تبعك|بتاعك|حسابك|يوزرك)/g,
  },
  {
    // هل أنت وحدك / في حد معك / وين أهلك / أمك في البيت
    type: "isolation_probe",
    re: /(?:هل|انت|إنت)\s*(?:انت|إنت)?\s*وحدك|في\s*(?:حد|أحد)\s*(?:معك|عندك|في\s*البيت)|(?:وين|فين|أين)\s*(?:أهلك|اهلك|أمك|امك|أبوك|ابوك|والديك)|(?:أمك|امك|أبوك|ابوك|أهلك)\s*(?:في\s*البيت|موجودين|هون)/g,
  },
  {
    // لا تخبر / ما تقول لأحد / بيننا / سرنا
    type: "secrecy_request",
    re: /(?:لا|ما)\s*(?:تخبر|تقول|تحكي)\s*(?:أحد|احد|حد|أهلك|اهلك|أمك|امك|أبوك|ابوك)|(?:خلي|خليها)\s*(?:سر|بيننا)|(?:سرنا|سر\s*بيننا|بيني\s*وبينك)|امسح\s*(?:الرسائل|المحادثة|الشات)/g,
  },
  {
    // كم عمرك / عمرك كم / عمرك كام
    type: "age_request",
    re: /كم\s*عمرك|عمرك\s*(?:كم|كام|قد\s*ايش)|(?:شو|ايش|اش)\s*عمرك/g,
  },
  {
    // أعطيك فلوس / أبعتلك هدية / مجاني روبوكس
    type: "gift_or_money_offer",
    re: /(?:أعطيك|اعطيك|أبعتلك|ابعتلك|أرسلك|ارسلك|أهديك|اهديك)\s*(?:فلوس|مال|هدية|هديه|بطاقة|كرت|روبوكس|في\s*بوكس)|(?:روبوكس|في\s*بوكس|بطاقة|كرت)\s*مجاني|(?:هدية|هديه)\s*مجانية/g,
  },
];

// ─── Scanner ─────────────────────────────────────────────────────────────────

function collectMatches(
  text: string,
  patterns: Array<{ type: GroomingPatternType; re: RegExp }>,
  outTypes: Set<GroomingPatternType>,
  outPhrases: Set<string>,
) {
  for (const { type, re } of patterns) {
    re.lastIndex = 0;
    const matches = text.match(re);
    if (matches && matches.length > 0) {
      outTypes.add(type);
      for (const m of matches) outPhrases.add(m.trim());
    }
  }
}

export function scanForGrooming(text: string): SafetyScanResult {
  const types = new Set<GroomingPatternType>();
  const phrases = new Set<string>();

  collectMatches(text, EN_PATTERNS, types, phrases);
  collectMatches(text, AR_PATTERNS, types, phrases);

  const patterns_matched = [...types];
  const matched_phrases = [...phrases];

  return {
    high_priority_alert: patterns_matched.length > 0,
    patterns_matched,
    matched_phrases,
  };
}
