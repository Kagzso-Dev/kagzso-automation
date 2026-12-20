// The app's display languages: one file per language in ./locales. To add a language, add its file (ur.json, bn.json, …)
// and nothing else: its name, its font and its writing direction are worked out from the code.
// This is the language of the app itself, not of the AI calls (lib/aiCallLanguage.tsx).

/** A language's texts, shaped like en.json. Texts it leaves out show in English. */
export type LocaleFile = Record<string, unknown>;
const files = import.meta.glob<LocaleFile>(["./locales/*.json", "!./locales/en.json"], { import: "default" });
const codeOf = (file: string) => file.slice("./locales/".length, -".json".length);

/** The order in the list; a language that isn't named here comes after these. */
const FIRST = ["en", "ta", "hi", "te", "kn", "ml"];
const place = (code: string) => (FIRST.includes(code) ? FIRST.indexOf(code) : FIRST.length);
export const UI_LANGUAGES: readonly string[] = ["en", ...Object.keys(files).map(codeOf)].sort((a, b) => place(a) - place(b) || a.localeCompare(b));

/** Downloads one language's texts (English is built in). */
export const loadLocale = (code: string): Promise<LocaleFile> => files[`./locales/${code}.json`]!();

/** The language in its own script: தமிழ், हिन्दी, English. */
export function ownName(code: string): string {
  const name = new Intl.DisplayNames([code], { type: "language" }).of(code) ?? code;
  return name.charAt(0).toLocaleUpperCase(code) + name.slice(1);
}

/** Google Fonts' Noto family for a script. Latin needs none: the app's own fonts have it. */
const SCRIPT_FONT: Record<string, string> = {
  Taml: "Noto Sans Tamil",
  Deva: "Noto Sans Devanagari",
  Telu: "Noto Sans Telugu",
  Knda: "Noto Sans Kannada",
  Mlym: "Noto Sans Malayalam",
  Beng: "Noto Sans Bengali",
  Gujr: "Noto Sans Gujarati",
  Guru: "Noto Sans Gurmukhi",
  Orya: "Noto Sans Oriya",
  Arab: "Noto Sans Arabic",
  Hebr: "Noto Sans Hebrew",
};
const RTL_SCRIPTS = ["Arab", "Hebr", "Thaa", "Syrc", "Nkoo"];
const scriptOf = (code: string) => new Intl.Locale(code).maximize().script ?? "Latn";
export const fontOf = (code: string): string | undefined => SCRIPT_FONT[scriptOf(code)];
export const directionOf = (code: string): "ltr" | "rtl" => (RTL_SCRIPTS.includes(scriptOf(code)) ? "rtl" : "ltr");
