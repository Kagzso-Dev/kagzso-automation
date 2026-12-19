// Sir / Mam and greetings: the ONE place that decides how a contact is addressed, for imports, saved contacts, message
// templates and sent messages. Do not write "Sir", "Mam" or a Madam check anywhere else.
// The voice backend has the same rules in Python (kagzso-voice-backend-english/app/core/salutation.py); both are
// checked against kagzso-voice-backend-english/tests/fixtures/madam_cases.json.

import { cleanText } from "./contactFields.js";

export const SIR = "Sir";
export const MAM = "Mam";

// Left exactly as they are: {{variables}}, HTML tags, links, e-mail addresses and domains. (Lengths are limited, so a long
// text stays fast.)
const KEEP =
  "\\{\\{[^{}]*\\}\\}|<[^<>]*>|(?:https?:\\/\\/|www\\.)[^\\s<>\"']+|[A-Za-z0-9_.+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\\.[A-Za-z0-9-]{1,63}){1,8}" +
  "|[A-Za-z0-9-]{1,63}(?:\\.[A-Za-z0-9-]{1,63}){0,8}\\.(?:com|in|org|net|co|io|ai|shop|store|info|biz)(?![A-Za-z0-9-])(?:\\/[^\\s<>\"']*)?";
const APOSTROPHE = "(?:['\\u2018\\u2019\\u02bc\\uff07`\\u00b4]|&#0?39;|&#x27;|&apos;|&rsquo;|&lsquo;)";
// Latin letters only at the edges, so a Tamil ending joins the title ("madam-க்கு" → "Mam-க்கு"). The last part steps
// over every other word whole ("Madampatti" stays).
const MADAM_RE = new RegExp(`(?:${KEEP})|(madame?|ma${APOSTROPHE}a?m|maam|mam)(?![A-Za-z0-9_@]|-[A-Za-z0-9]|\\/(?!sir))|[A-Za-z0-9_-]+`, "gi");

/** "Madam", "MADAM", "Madame", "Ma'am", "Maam", "mam" → "Mam". Words that only contain it ("Madampatti") stay. */
export function normalizeMadam(text: string): string {
  return text.replace(MADAM_RE, (whole: string, madam: string | undefined, at: number) => {
    if (!madam) return whole;
    const before = text.slice(Math.max(0, at - 4), at).toLowerCase();
    // "#madam" and "/madam" (a path) stay; "Sir/Madam" doesn't.
    return /[@#]$/.test(before) || (before.endsWith("/") && before !== "sir/") ? whole : MAM;
  });
}

/** normalizeMadam for an optional value: null / undefined stay as they are. */
export const normalizeMadamIn = <T extends string | null | undefined>(v: T): T => (typeof v === "string" ? (normalizeMadam(v) as T) : v);

/** The same for every text inside a JSON value (a template's links, meeting, button labels). Keys are not touched. */
export function normalizeMadamDeep<T>(v: T): T {
  if (typeof v === "string") return normalizeMadam(v) as T;
  if (Array.isArray(v)) return v.map(normalizeMadamDeep) as T;
  if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalizeMadamDeep(x)])) as T;
  }
  return v;
}

/** "Sir" for male, "Mam" for female, "" for anything else: there is no default. */
export function titleFor(gender: string | null | undefined): string {
  const g = (gender ?? "").trim().toLowerCase();
  return g === "male" ? SIR : g === "female" ? MAM : "";
}

/** {{greeting}}: "Hi Karthik Sir", "Hi Priya Mam", "Hi Alex" (gender not known), "Hello" (no name). Never empty. */
export function greetingFor(c: { name?: string | null; gender?: string | null }): string {
  const name = normalizeMadam(cleanText(c.name));
  const title = titleFor(c.gender);
  if (!name) return title ? `Hello ${title}` : "Hello";
  // A saved name may already end with the title ("Priya Mam").
  return title && !name.toLowerCase().endsWith(` ${title.toLowerCase()}`) ? `Hi ${name} ${title}` : `Hi ${name}`;
}
