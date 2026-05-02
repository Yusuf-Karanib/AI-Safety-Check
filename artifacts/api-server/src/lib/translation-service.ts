import { anthropic } from "@workspace/integrations-anthropic-ai";
import { TRANSLATOR_SYSTEM } from "./system-prompts";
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
      system: TRANSLATOR_SYSTEM,
      messages: [
        {
          role: "user",
          content: `Translate the message below from ${sourceName} into ${targetName}, following all rules in your persona. Output ONLY the translated text.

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
