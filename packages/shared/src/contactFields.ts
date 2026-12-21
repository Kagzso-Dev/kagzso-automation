// Contact names, headings and phones: the ONE set of rules for every place that brings contacts in (file imports,
// webhook, interested leads) and for the preview shown before an import. The browser preview and the importers call the
// same functions, so a name shown in the preview is the name that is saved. Do not add heading lists anywhere else.

/* ------------------------------------------------------------------ text */

// BOM, zero-width space, word joiner and direction marks (copied from phones and web pages). The zero-width joiner and
// non-joiner stay: emojis and some Indian-language words need them.
const HIDDEN = /[﻿​⁠‎‏‪-‮⁦-⁩]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000E-\u001F\u007F]/g;

/** Hidden characters out, every run of spaces / tabs / line breaks to one space, trimmed. Unicode text is kept. */
export function cleanText(raw: unknown): string {
  return String(raw ?? "")
    .normalize("NFC")
    .replace(HIDDEN, "")
    .replace(CONTROL, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Longest start of `s` that fits `max`, never cutting an emoji in half. */
function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const end = /[\uD800-\uDBFF]/.test(s[max - 1]!) ? max - 1 : max;
  return s.slice(0, end).trim();
}

/* ------------------------------------------------------------------ headings */

/** "Customer_Name", " customer  name", "CustomerName" and a heading after a BOM all give "customername". */
export function headingKey(heading: string): string {
  return cleanText(heading).toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, "");
}

// The order inside each list is the priority ("customer name" before "name"). Case, spaces, "_", "-" don't matter.
export const FULL_NAME_HEADINGS = [
  "customer name", "full name", "contact name", "name", "client name", "lead name", "person name", "contact person",
  "your name", "display name", "customer", "client", "person", "owner name", "owner",
] as const;
export const FIRST_NAME_HEADINGS = ["first name", "first", "given name", "fname"] as const;
export const LAST_NAME_HEADINGS = ["last name", "last", "surname", "family name", "lname"] as const;
export const PHONE_HEADINGS = [
  "phone", "phone number", "phone no", "mobile", "mobile number", "mobile no", "mobile phone", "contact number", "contact no",
  "whatsapp number", "whatsapp no", "whatsapp phone", "cell", "cell phone", "cell number", "telephone", "telephone number",
  "tel", "phone 1", "phone 1 value", "number",
] as const;
export const EMAIL_HEADINGS = ["email", "email address", "e mail", "mail", "mail id", "email id"] as const;
export const BUSINESS_HEADINGS = [
  "business name", "business", "company name", "company", "organisation", "organization", "firm", "shop name", "shop",
] as const;
/** Shown and picked as one "Industry" column with BUSINESS_HEADINGS; these are saved as the industry, those as the business name. */
export const INDUSTRY_HEADINGS = ["industry", "industry type", "business type", "business category", "category"] as const;
export const GENDER_HEADINGS = ["gender", "sex"] as const;

/** The first heading of the file that matches the list (list order = priority), leaving out those already used. */
export function findHeading(headers: readonly string[], aliases: readonly string[], used: ReadonlySet<string> = new Set()): string | null {
  return findHeadings(headers, aliases, used)[0] ?? null;
}

/** Every heading that matches the list, best first. */
export function findHeadings(headers: readonly string[], aliases: readonly string[], used: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  for (const alias of aliases) {
    const key = headingKey(alias);
    for (const h of headers) if (!used.has(h) && !out.includes(h) && headingKey(h) === key) out.push(h);
  }
  return out;
}

export interface NameColumns {
  /** The full name, or the first name when `last_name` is set. */
  name: string | null;
  /** Joined after `name`. */
  last_name: string | null;
}

/**
 * Which columns hold the name. First Name + Last Name are joined; otherwise the full-name column; a lone First Name or
 * Last Name is used as it is. "Name" + "Last Name" without a First Name column: "Name" is the first name.
 * A file with both kinds: the one with more names filled in (when the rows are given), else First + Last.
 */
export function detectNameColumns(
  headers: readonly string[],
  used: ReadonlySet<string> = new Set(),
  rows: readonly Record<string, unknown>[] = [],
): NameColumns {
  const full = findHeading(headers, FULL_NAME_HEADINGS, used);
  const first = findHeading(headers, FIRST_NAME_HEADINGS, used);
  const last = findHeading(headers, LAST_NAME_HEADINGS, used);
  if (first && last) {
    const split = { name: first, last_name: last };
    if (!full) return split;
    const whole = { name: full, last_name: null };
    const filled = (c: NameColumns) => rows.reduce((n, r) => n + (readFullName(r, c) ? 1 : 0), 0);
    return filled(whole) > filled(split) ? whole : split;
  }
  if (full) return { name: full, last_name: last };
  return { name: first, last_name: first ? null : last };
}

/* ------------------------------------------------------------------ names */

export interface ContactName {
  firstName: string | null;
  lastName: string | null;
}

export const NAME_PART_MAX = 120;
const NO_NAME = new Set(["n/a", "#n/a", "null", "undefined", "#name?", "#ref!", "#value!"]);

/** A usable name, or "" for: blank, punctuation only, "N/A" / "null", or a cell that is just a phone number. */
export function cleanName(raw: unknown): string {
  // A leading ' is how a spreadsheet (and our own export) marks text that starts with = + - @.
  const s = cleanText(raw).replace(/^'(?=[=+\-@])/, "");
  if (!s || NO_NAME.has(s.toLowerCase())) return "";
  if (/^[\p{P}\p{Z}]+$/u.test(s)) return "";
  if (/^[+\d\s().\-/]+$/.test(s) && s.replace(/\D/g, "").length >= 7) return "";
  return s;
}

/** "Priya" + "Kumar" → "Priya Kumar"; blanks are left out. */
export function joinName(first: string | null | undefined, last: string | null | undefined): string {
  return [cleanText(first), cleanText(last)].filter(Boolean).join(" ");
}

// "S. Ravi Kumar" and "Dr Priya": the initial or title stays with the name after it, so {{first_name}} is never "S.".
const LEAD_IN = /^(?:\p{Lu}\.?|(?:mr|mrs|ms|miss|dr|prof|er)\.?)$/iu;

/** "Ravi Kumar" → first "Ravi", last "Kumar". Joining them again always gives the same full name. */
export function splitName(name: string | null | undefined): ContactName {
  const words = cleanText(name).split(" ").filter(Boolean);
  if (words.length === 0) return { firstName: null, lastName: null };
  let i = 0;
  while (i < words.length - 1 && LEAD_IN.test(words[i]!)) i++;
  return { firstName: words.slice(0, i + 1).join(" "), lastName: words.slice(i + 1).join(" ") || null };
}

/** First and last name as they are stored: cleaned and cut to the column size. */
export function storedName(n: ContactName): ContactName {
  return {
    firstName: n.firstName ? clip(n.firstName, NAME_PART_MAX) || null : null,
    lastName: n.lastName ? clip(n.lastName, NAME_PART_MAX) || null : null,
  };
}

/** A full name from anywhere (a lead, a webhook) → first / last as stored. */
export const nameFromFull = (full: unknown): ContactName => storedName(splitName(cleanName(full)));

const firstNameKeys = new Set(FIRST_NAME_HEADINGS.map(headingKey));

/** One row's name from the chosen columns. */
export function readName(row: Record<string, unknown>, columns: NameColumns): ContactName {
  const a = columns.name ? cleanName(row[columns.name]) : "";
  const b = columns.last_name && columns.last_name !== columns.name ? cleanName(row[columns.last_name]) : "";
  if (!columns.last_name || columns.last_name === columns.name) {
    // A "First Name" column on its own holds first names: "Mary Ann" is not split.
    return columns.name && firstNameKeys.has(headingKey(columns.name)) ? storedName({ firstName: a || null, lastName: null }) : nameFromFull(a);
  }
  // "Name" = "Priya Kumar" beside "Last Name" = "Kumar": not "Priya Kumar Kumar".
  if (a && b && a.toLowerCase().endsWith(` ${b.toLowerCase()}`)) return storedName({ firstName: a.slice(0, a.length - b.length).trim(), lastName: b });
  return storedName({ firstName: a || null, lastName: b || null });
}

/** The row's full name as one text ("" = none). */
export function readFullName(row: Record<string, unknown>, columns: NameColumns): string {
  const n = readName(row, columns);
  return joinName(n.firstName, n.lastName);
}

/**
 * What an import may change on a saved contact's name. Nothing when the file has no name, or the same full name (the saved
 * first / last split is then kept), or only the start of the saved name ("Priya" for "Priya Kumar"). Another name replaces both
 * parts together, so two names are never mixed.
 */
export function nameUpdate(saved: Partial<ContactName> | null | undefined, incoming: Partial<ContactName>): Partial<ContactName> {
  const inFirst = cleanText(incoming.firstName);
  const inLast = cleanText(incoming.lastName);
  if (!inFirst && !inLast) return {};
  const first = cleanText(saved?.firstName);
  const last = cleanText(saved?.lastName);
  if (joinName(inFirst, inLast) === joinName(first, last)) return {};
  if (!inFirst) return inLast === last ? {} : { lastName: inLast };
  if (!inLast && (inFirst === first || joinName(first, last).startsWith(`${inFirst} `))) return {}; // the file has less, not another name
  return { firstName: inFirst, lastName: inLast || null };
}

/** The name to show or export: the saved name; only when there is none, the WhatsApp profile name. */
export function displayName(saved: Partial<ContactName> | null | undefined, profileName?: string | null): string {
  return joinName(saved?.firstName, saved?.lastName) || cleanText(profileName);
}
