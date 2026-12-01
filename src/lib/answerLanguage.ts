import type { Language } from "./i18n";

// Checks that an AI answer is written in the language the reader chose, so a
// Korean reader who uploads an English notice (or an English question) still
// gets Korean back. Only the answer's own prose is checked: links, quotes from
// the document, and source titles may be in any language.

const SKIP_KEYS = new Set(["url", "official_url", "quote", "before", "after", "number", "sources", "id", "source_ids"]);

export function answerText(value: unknown, key = ""): string {
  if (SKIP_KEYS.has(key)) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((v) => answerText(v, key)).join(" ");
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => answerText(v, k))
      .join(" ");
  }
  return "";
}

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

// Common short words: plentiful in running prose, rare in the other languages.
const WORDS: Record<"en" | "es" | "tl", Set<string>> = {
  en: new Set(["the", "and", "of", "to", "is", "that", "for", "this", "with", "are", "it", "be", "you", "your", "will", "can", "if", "or", "by", "would"]),
  es: new Set(["el", "la", "los", "las", "de", "del", "que", "y", "en", "es", "para", "por", "con", "una", "un", "se", "su", "lo", "al", "si"]),
  tl: new Set(["ang", "ng", "sa", "mga", "na", "ay", "at", "ito", "kung", "para", "mo", "ka", "nang", "hindi", "may", "o", "siya", "kanilang", "iyong", "dapat"]),
};

function wordCounts(text: string) {
  const words = text.toLowerCase().match(/[a-záéíóúñü]+/g) ?? [];
  const tally = { en: 0, es: 0, tl: 0 };
  for (const word of words) for (const lang of ["en", "es", "tl"] as const) if (WORDS[lang].has(word)) tally[lang]++;
  return tally;
}

// True when the text reads as the chosen language. English answers aren't
// checked, and very short answers (a refusal, an empty field) always pass.
export function isInLanguage(text: string, language: Language): boolean {
  const letters = count(text, /\p{L}/gu);
  if (language === "en" || letters < 80) return true;
  switch (language) {
    case "ko":
      return count(text, /[가-힯ᄀ-ᇿ㄰-㆏]/g) / letters >= 0.3;
    case "zh-Hans":
    case "zh-Hant":
      return count(text, /\p{Script=Han}/gu) / letters >= 0.3;
    case "vi":
      // Letters only Vietnamese uses (ă â đ ê ô ơ ư and stacked tone marks).
      return count(text, /[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/gi) / letters >= 0.02;
    case "es":
    case "tl": {
      const tally = wordCounts(text);
      return tally[language] >= tally.en;
    }
  }
}
