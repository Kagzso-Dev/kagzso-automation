// Dates, times and numbers in the display language. Only how they look: what is stored and sent never changes.
// English keeps exactly the formats each screen had before.

import { t, uiLanguage } from "./index";

type When = string | number | Date;

/** For Intl. English is India's: "16 Dec", "8:27 pm". */
export const intlLocale = () => (uiLanguage() === "en" ? "en-IN" : uiLanguage());
/** The same, but English follows the browser's own English (the app's plain toLocaleString() dates). */
const browserLocale = () => (uiLanguage() === "en" && /^en\b/i.test(navigator.language) ? undefined : intlLocale());

/** "Today" (0), "Yesterday" (-1). */
export function relativeDay(days: number): string {
  const text = new Intl.RelativeTimeFormat(intlLocale(), { numeric: "auto" }).format(days, "day");
  return text.charAt(0).toLocaleUpperCase(intlLocale()) + text.slice(1);
}
/** "8:27 pm" */
export const formatTime = (at: When) => new Date(at).toLocaleTimeString(intlLocale(), { hour: "numeric", minute: "2-digit" });
/** "16 Dec", with the year when it isn't this year's. */
export function formatShortDate(at: When): string {
  const date = new Date(at);
  return date.toLocaleDateString(intlLocale(), { day: "numeric", month: "short", year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
}
/** "Yesterday, 8:27 pm" */
export const joinDayTime = (day: string, time: string) => t("format.dayTime", { day, time });
/** The full date and time: "16/12/2026, 8:27:00 pm". */
export const formatDateTime = (at: When) => new Date(at).toLocaleString(browserLocale());

/** A count. English keeps plain digits ("123456"); the others group them their own way ("1,23,456"). */
export const formatCount = (n: number) => (uiLanguage() === "en" ? String(n) : new Intl.NumberFormat(intlLocale()).format(n));

/** A language's name in the display language; English keeps the name the API or the app gives it. */
export const languageName = (code: string, englishName: string) =>
  uiLanguage() === "en" ? englishName : (new Intl.DisplayNames([intlLocale()], { type: "language", fallback: "none" }).of(code) ?? englishName);
