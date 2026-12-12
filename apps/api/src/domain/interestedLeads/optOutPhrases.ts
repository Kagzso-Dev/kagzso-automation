// Interested leads — STOP-type replies after THIS feature's WhatsApp message, in English, Tamil, Hindi and Kannada.
//
// A reply that matches puts the number on the Interested leads opt-out list (engine.ts syncResults). Only short replies
// count, and only PHRASES: a bare "no" word in any language (PLAIN_NO_WORDS) never counts, alone or as the whole reply.
//
// FOR THE NATIVE-SPEAKER REVIEW: each language has its own list below, in its own script. The romanised (Latin-letter)
// phrases are kept apart in OPT_OUT_PHRASES_ROMANISED so any of them can be removed without touching the rest. A phrase
// matches as whole words (no letter right before or after it), case and punctuation ignored, so list each spelling you
// want to count. English is the pattern that was already live before (unchanged).

/** English: unchanged from before (Meta's "Stop promotions" button included). */
export const OPT_OUT_RE_EN = /\b(stop|unsubscribe|opt[\s-]?out|stop promotions|remove me|don'?t (message|contact)|no more messages)\b/i;

/** Tamil, in Tamil script. */
export const OPT_OUT_PHRASES_TA: readonly string[] = [
  "நிறுத்து", // stop
  "நிறுத்துங்க",
  "நிறுத்துங்கள்",
  "நிறுத்தவும்",
  "அனுப்ப வேண்டாம்", // don't send
  "அனுப்பவேண்டாம்",
  "அனுப்பாதீங்க",
  "அனுப்பாதீர்கள்",
  "அனுப்பாதே",
  "மெசேஜ் வேண்டாம்", // no messages
  "தொடர்பு கொள்ள வேண்டாம்", // don't contact
  "கால் பண்ண வேண்டாம்", // don't call
  "கூப்பிட வேண்டாம்",
  "தொந்தரவு பண்ணாதீங்க", // don't disturb
  "தொந்தரவு செய்ய வேண்டாம்",
  "தொந்தரவு செய்யாதீர்கள்",
];

/** Hindi, in Devanagari. */
export const OPT_OUT_PHRASES_HI: readonly string[] = [
  "बंद करो", // stop it
  "बंद करें",
  "बंद कीजिए",
  "बंद कर दो",
  "मत भेजो", // don't send
  "मत भेजिए",
  "मत भेजें",
  "मैसेज नहीं चाहिए", // don't want messages
  "कॉल मत करो", // don't call
  "फोन मत करो",
  "फ़ोन मत करो",
  "संपर्क मत करो", // don't contact
  "संपर्क न करें",
  "परेशान मत करो", // don't disturb
  "परेशान मत कीजिए",
  "परेशान न करें",
  "अनसब्सक्राइब", // unsubscribe
];

/** Kannada, in Kannada script. */
export const OPT_OUT_PHRASES_KN: readonly string[] = [
  "ನಿಲ್ಲಿಸಿ", // stop
  "ನಿಲ್ಲಿಸು",
  "ಕಳಿಸಬೇಡಿ", // don't send
  "ಕಳುಹಿಸಬೇಡಿ",
  "ಕಳಿಸಬೇಡ",
  "ಮೆಸೇಜ್ ಬೇಡ", // no messages
  "ಕರೆ ಮಾಡಬೇಡಿ", // don't call
  "ಫೋನ್ ಮಾಡಬೇಡಿ",
  "ತೊಂದರೆ ಕೊಡಬೇಡಿ", // don't disturb
  "ತೊಂದರೆ ಮಾಡಬೇಡಿ",
];

/** Romanised (Latin letters), per language: kept apart so each can be removed on its own. */
export const OPT_OUT_PHRASES_ROMANISED: Readonly<Record<"ta" | "hi" | "kn", readonly string[]>> = {
  ta: ["niruthu", "niruthunga", "nirutthu", "anuppa vendam", "anuppa vendaam", "anupadheenga", "anuppatheenga", "message vendam", "message venam", "call panna vendam", "disturb pannadheenga", "disturb panna vendam"],
  hi: ["band karo", "band kar do", "band karein", "mat bhejo", "mat bhejiye", "message mat bhejo", "msg mat bhejo", "message nahi chahiye", "call mat karo", "phone mat karo", "pareshan mat karo"],
  kn: ["nillisi", "kalisabedi", "kalisbedi", "message beda", "call madabedi", "phone madabedi", "tondare kodabedi"],
};

/** A plain "no" in each language: NEVER a STOP on its own (a reply that is only this is just a reply). */
export const PLAIN_NO_WORDS: readonly string[] = [
  "no", "nope", "no thanks", "no thank you", "not interested",
  "வேண்டாம்", "வேணாம்", "இல்லை", "இல்ல", "vendam", "vendaam", "venam", "illa", "illai",
  "नहीं", "ना", "नहीं चाहिए", "nahi", "nahin", "na", "nahi chahiye",
  "ಬೇಡ", "ಇಲ್ಲ", "beda", "illa",
];

/** Longest reply that is still read as a STOP: English as before; the other scripts need more characters per word. */
export const MAX_REPLY_EN = 60;
export const MAX_REPLY_OTHER = 80;

export type OptOutLanguage = "en" | "ta" | "hi" | "kn";
export interface OptOutMatch {
  phrase: string;
  language: OptOutLanguage;
  romanised: boolean;
}

/** Lower case, NFC, punctuation and symbols (emoji included) to spaces, single spaces. Letters and marks are kept. */
export function normaliseReply(text: string): string {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const LETTER = /[\p{L}\p{M}\p{N}]/u;

/** `phrase` as whole words inside `text` (both already normalised). */
function containsPhrase(text: string, phrase: string): boolean {
  if (!phrase) return false;
  let from = 0;
  for (;;) {
    const at = text.indexOf(phrase, from);
    if (at < 0) return false;
    const before = at > 0 ? text[at - 1] : "";
    const after = text[at + phrase.length] ?? "";
    if (!LETTER.test(before) && !LETTER.test(after)) return true;
    from = at + 1;
  }
}

const TABLE: readonly { language: OptOutLanguage; romanised: boolean; phrases: readonly string[] }[] = [
  { language: "ta", romanised: false, phrases: OPT_OUT_PHRASES_TA },
  { language: "hi", romanised: false, phrases: OPT_OUT_PHRASES_HI },
  { language: "kn", romanised: false, phrases: OPT_OUT_PHRASES_KN },
  { language: "ta", romanised: true, phrases: OPT_OUT_PHRASES_ROMANISED.ta },
  { language: "hi", romanised: true, phrases: OPT_OUT_PHRASES_ROMANISED.hi },
  { language: "kn", romanised: true, phrases: OPT_OUT_PHRASES_ROMANISED.kn },
];
const PLAIN_NO = new Set(PLAIN_NO_WORDS.map(normaliseReply));

/**
 * The STOP phrase in a reply (its text or its button payload), or null. English first, exactly as before; then the
 * Tamil, Hindi and Kannada lists, then the romanised ones. A reply that is only a plain "no" never matches.
 */
export function optOutPhraseIn(text: string | null | undefined): OptOutMatch | null {
  const raw = (text ?? "").trim();
  if (!raw) return null;
  if (raw.length <= MAX_REPLY_EN) {
    const m = OPT_OUT_RE_EN.exec(raw);
    if (m) return { phrase: m[0].toLowerCase(), language: "en", romanised: false };
  }
  if (raw.length > MAX_REPLY_OTHER) return null;
  const t = normaliseReply(raw);
  if (!t || PLAIN_NO.has(t)) return null;
  for (const row of TABLE) {
    for (const p of row.phrases) {
      const phrase = normaliseReply(p);
      if (PLAIN_NO.has(phrase)) continue; // a plain "no" put in a list by mistake still never counts
      if (containsPhrase(t, phrase)) return { phrase: p, language: row.language, romanised: row.romanised };
    }
  }
  return null;
}
