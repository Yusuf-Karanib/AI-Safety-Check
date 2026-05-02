import { anthropic } from "@workspace/integrations-anthropic-ai";
import { logger } from "./logger";

export type Language = "en" | "ar";

export interface TranslationResult {
  original_text: string;
  original_language: Language;
  translated_text: string;
  translated_language: Language;
}

const ARABIC_CHAR_RE = /[\u0600-\u06FF]/g;
const ANY_LETTER_RE = /\p{L}/gu;

export function detectLanguage(text: string): Language {
  const arabicCount = text.match(ARABIC_CHAR_RE)?.length ?? 0;
  const letterCount = text.match(ANY_LETTER_RE)?.length ?? 0;
  if (letterCount === 0) return "en";
  return arabicCount / letterCount > 0.3 ? "ar" : "en";
}

export async function translateForParent(
  text: string,
  sourceLanguage?: Language,
): Promise<TranslationResult> {
  const original_language = sourceLanguage ?? detectLanguage(text);
  const translated_language: Language = original_language === "ar" ? "en" : "ar";

  const sourceName = original_language === "ar" ? "Arabic" : "English";
  const targetName = translated_language === "ar" ? "Arabic" : "English";

  try {
    const response = await anthropic.messages.create({
      model: "claude-haiku-4-5",
      max_tokens: 8192,
      messages: [
        {
          role: "user",
          content: `You are a professional translator producing a parent-facing translation of a child's chat message that has been flagged by a safety system.

Translate the following message from ${sourceName} into ${targetName}.

Strict rules:
- Preserve the EMOTIONAL TONE and REGISTER. Slang stays as the natural ${targetName} equivalent. Aggressive language stays aggressive. Pleading stays pleading. Do NOT soften, sanitize, or polite-wash the translation — the parent needs to see what was actually said.
- Preserve cultural context. Use natural, idiomatic ${targetName} a parent would actually say, not a literal word-for-word translation. Adapt idioms to their closest cultural equivalent.
- Keep proper nouns, brand names, app names (Discord, Snapchat, Instagram, TikTok, etc.), URLs, phone numbers, and addresses EXACTLY as they appear in the original. Do not translate or transliterate them.
- If the original is already in ${targetName} or contains no translatable text, return it unchanged.
- Output ONLY the translated text. No quotes, no labels, no explanation, no markdown, no code fences.

Message to translate:
${text}`,
        },
      ],
    });

    const block = response.content[0];
    const translated_text =
      block.type === "text" ? block.text.trim() : text;

    return {
      original_text: text,
      original_language,
      translated_text,
      translated_language,
    };
  } catch (err) {
    logger.error({ err }, "translation_failed");
    return {
      original_text: text,
      original_language,
      translated_text: text,
      translated_language,
    };
  }
}
