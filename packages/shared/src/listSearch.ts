// List search: the ONE set of rules for the search box on every list page (contacts, Send Queue, follow-ups, templates,
// AI agents, …). The API turns a search into a database filter with these rules (apps/api domain/listSearch.ts) and the
// pages that already hold every row (templates, agents, knowledge items) filter with matchesListSearch, so a search
// finds the same rows everywhere.
//
//   • Text: case-insensitive, English and Tamil (any Unicode text). Every word must be found, in any of the row's
//     fields, in any order: "ravi kumar" finds first name Ravi + last name Kumar, and "kumar ravi" too.
//   • Phone: "+91 98765 43210", "919876543210", "98765-43210" and "098765 43210" all find a number saved as
//     +919876543210, 919876543210 or 9876543210 (each list stores numbers its own way).

import { cleanText } from "./contactFields.js";

/** The longest search kept (longer input is cut). */
export const LIST_SEARCH_MAX = 100;
/** The pause after the last key before a search runs. */
export const LIST_SEARCH_DELAY_MS = 300;
/** Words looked at; a longer search keeps its first 6 words. */
const MAX_WORDS = 6;
/** Digits a phone search needs: fewer would match almost every number. */
const MIN_PHONE_DIGITS = 3;

/** What was typed, ready to search: hidden characters out, Unicode NFC, spaces collapsed, trimmed, cut to 100. "" = no search. */
export function cleanListSearch(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return cleanText(raw).slice(0, LIST_SEARCH_MAX).trim();
}

/** The search's words (at most 6), each to be found somewhere in the row. */
export function listSearchWords(term: string): string[] {
  return cleanListSearch(term).split(" ").filter(Boolean).slice(0, MAX_WORDS);
}

/**
 * The digit strings to look for in phone columns, or [] when the search is not a phone number (it has a letter, or
 * fewer than 3 digits). "+91 98765 43210" → ["919876543210", "9876543210"]; "098765 43210" → ["098765…", "9876543210"].
 */
export function phoneSearchDigits(term: string): string[] {
  const t = cleanListSearch(term);
  if (!/^[\d\s+\-().]+$/.test(t)) return [];
  const digits = t.replace(/\D/g, "");
  if (digits.length < MIN_PHONE_DIGITS) return [];
  const out = new Set([digits]);
  const noZeros = digits.replace(/^0+/, ""); // a trunk 0 (098…) or 0091…
  if (noZeros.length >= MIN_PHONE_DIGITS) out.add(noZeros);
  // India's +91 left off: an explicit "+" / "00", or more than a 10-digit Indian number.
  const withCode = /^91\d/.test(noZeros) && (t.startsWith("+") || digits.startsWith("00") || noZeros.length > 10);
  if (withCode && noZeros.length - 2 >= MIN_PHONE_DIGITS) out.add(noZeros.slice(2));
  return [...out];
}

const lower = (s: string) => s.normalize("NFC").toLocaleLowerCase();

/**
 * True when the row fits the search (an empty search fits every row). `texts`: the row's names, business, title, file
 * name…; `phones`: its phone numbers, in any format. Same rules as the API's filter.
 */
export function matchesListSearch(
  term: string,
  texts: readonly (string | null | undefined)[],
  phones: readonly (string | null | undefined)[] = [],
): boolean {
  const clean = cleanListSearch(term);
  if (!clean) return true;
  const fields = texts.filter((t): t is string => !!t).map(lower);
  const digits = phoneSearchDigits(clean);
  if (digits.length) {
    const numbers = phones.filter((p): p is string => !!p).map((p) => p.replace(/\D/g, ""));
    if (numbers.some((n) => digits.some((d) => n.includes(d)))) return true;
    // A phone-like search can still be a text field's words ("2024 Traders"): checked below.
  }
  return listSearchWords(clean).every((w) => {
    const word = lower(w);
    return fields.some((f) => f.includes(word));
  });
}
