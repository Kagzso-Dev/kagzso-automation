// The app's texts in the chosen display language (react-i18next).
//   t("call.recorded")              a text; also fine outside components (toasts, label helpers)
//   t("leads.pageOf", { page, … })  with values: "Page {page} of {pages}" in the file
//   t("remove.bulkTitle", { count }) picks the language's plural form (bulkTitle_one, bulkTitle_other)
//   useUiLanguage()                 the language and how to change it; a component that calls it redraws on a change
// App calls useUiLanguage(), so a change redraws every page at once: pages only need t(). Don't keep a t() result in a
// module constant, a useMemo or a useState: it would stay in the old language (use labels() or a getter).
// A text missing from a language's file shows in English. Names, numbers, messages and transcripts are data: never t().

import i18next from "i18next";
import { initReactI18next, useTranslation } from "react-i18next";
import { directionOf, fontOf, loadLocale, UI_LANGUAGES } from "./languages";
import en from "./locales/en.json";

const STORAGE_KEY = "dispatch:ui-language";
const ACCESS_KEY = "dispatch:ui-languages";

void i18next.use(initReactI18next).init({
  lng: "en",
  fallbackLng: "en",
  resources: { en: { translation: en } },
  initAsync: false, // ready at once: the first render already has its texts
  showSupportNotice: false,
  returnEmptyString: false, // an empty translation counts as missing
  interpolation: { prefix: "{", suffix: "}", escapeValue: false }, // React escapes
  // Not even in English (a key built from a value this version doesn't know): never show the raw key.
  parseMissingKeyHandler: (key: string, fallback?: string) => fallback ?? key.split(".").pop()!.replace(/_/g, " "),
});

export const t = i18next.t.bind(i18next) as typeof i18next.t;

/** The display language now. */
export const uiLanguage = () => i18next.language;

/** `{ sent: "Sent", … }` whose texts follow the language: `<prefix>.<key>` is read each time one is used. */
export function labels<K extends string>(prefix: string, keys: readonly K[]): Readonly<Record<K, string>> {
  const out = {} as Record<K, string>;
  for (const key of keys) Object.defineProperty(out, key, { enumerable: true, get: () => i18next.t(`${prefix}.${key}` as never) as string });
  return out;
}

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // storage unavailable
  }
}

/** The saved choice, else the first of the browser's languages the app has, else English. */
export function preferredLanguage(): string {
  const wanted = [stored(STORAGE_KEY), ...(navigator.languages ?? [navigator.language]).map((l) => l.split("-")[0])];
  return wanted.find((l): l is string => !!l && UI_LANGUAGES.includes(l)) ?? "en";
}

/** Who had the other languages here last time (release.ts): everyone, an admin before the release, or nobody. */
export type Access = "released" | "admin" | null;
export const knownAccess = () => stored(ACCESS_KEY) as Access;
export function rememberAccess(access: Access) {
  try {
    if (access) localStorage.setItem(ACCESS_KEY, access);
    else localStorage.removeItem(ACCESS_KEY);
  } catch {
    /* storage unavailable: asked again next time */
  }
}

/** The first frame's language. Before the release an admin gets only a language they chose, never the browser's. */
export function startLanguage(): string {
  const access = knownAccess();
  const saved = stored(STORAGE_KEY);
  if (access === "released") return preferredLanguage();
  return access === "admin" && saved && UI_LANGUAGES.includes(saved) ? saved : "en";
}

let latest = 0;
/** Shows the app in `code`, without a reload. Rejects when its file can't be downloaded (the language then stays). */
export async function showLanguage(code: string): Promise<void> {
  const mine = ++latest;
  if (!i18next.hasResourceBundle(code, "translation")) i18next.addResourceBundle(code, "translation", await loadLocale(code));
  if (mine !== latest) return; // another language was picked meanwhile
  applyToDocument(code);
  await i18next.changeLanguage(code);
}

export async function chooseLanguage(code: string): Promise<void> {
  await showLanguage(code);
  try {
    localStorage.setItem(STORAGE_KEY, code);
  } catch {
    /* storage unavailable: lasts until the page is closed */
  }
}

/** <html lang dir>, and the script's web font (i18n.css puts --ui-script-font after the app's Latin fonts). */
function applyToDocument(code: string) {
  const root = document.documentElement;
  root.lang = code;
  root.dir = directionOf(code);
  const font = fontOf(code);
  if (!font) {
    root.style.removeProperty("--ui-script-font");
    return;
  }
  root.style.setProperty("--ui-script-font", `"${font}"`);
  const id = `ui-font-${code}`;
  if (document.getElementById(id)) return;
  const href = `https://fonts.googleapis.com/css2?family=${font.replace(/ /g, "+")}:wght@400..700&display=swap`;
  document.head.appendChild(Object.assign(document.createElement("link"), { id, rel: "stylesheet", href }));
}

export function useUiLanguage() {
  const { i18n } = useTranslation();
  return { language: i18n.language, languages: UI_LANGUAGES, choose: chooseLanguage };
}
