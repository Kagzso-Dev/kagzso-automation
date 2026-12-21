// The list pages' search box → a Prisma filter (rules: @dispatch/shared listSearch.ts). Every list searches ALL its rows
// in the database, never only the page on screen; the caller adds the result next to its other filters with AND, so the
// status / stage / tab filters and paging keep working with a search.
//
// Case: MySQL columns use a _ci collation (utf8mb4_unicode_ci), so `contains` is already case-insensitive for English,
// and Tamil (no letter case) matches as typed; the term is NFC-normalised first. Prisma's `mode` is Postgres-only.

import { cleanListSearch, listSearchWords, phoneSearchDigits } from "@dispatch/shared";

export interface ListSearchFields {
  /** Text columns ("customerName", or a to-one relation's column: "customer.customerName"), or a filter for one word. */
  text: readonly (string | ((contains: string) => Where))[];
  /** Phone columns: searched by digits, with or without +91, spaces and dashes. */
  phone?: readonly string[];
}

type Where = Record<string, unknown>;

/** { a: { b: filter } } for "a.b". */
function at(path: string, filter: unknown): Where {
  return path
    .split(".")
    .reverse()
    .reduce<unknown>((inner, key) => ({ [key]: inner }), filter) as Where;
}

/**
 * The industry as the lists show it (shared industry.ts displayIndustry): the industry, and the business name only where
 * there is no industry. `relation`: "customer." for a to-one relation's columns.
 */
export const shownIndustry =
  (relation = "") =>
  (contains: string): Where => ({
    OR: [
      at(`${relation}industry`, { contains }),
      { AND: [{ OR: [at(`${relation}industry`, null), at(`${relation}industry`, "")] }, at(`${relation}businessName`, { contains })] },
    ],
  });

/**
 * The filter for a search, or undefined when there is no search (empty or only spaces). Each word must be in one of
 * the text columns; a phone-like search also matches the phone columns by digits.
 */
export function listSearchWhere<W = Where>(raw: unknown, fields: ListSearchFields): W | undefined {
  const term = cleanListSearch(raw);
  if (!term) return undefined;
  const words = listSearchWords(term);
  const byWords: Where = { AND: words.map((w) => ({ OR: fields.text.map((f) => (typeof f === "string" ? at(f, { contains: w }) : f(w))) })) };
  const digits = fields.phone?.length ? phoneSearchDigits(term) : [];
  if (!digits.length) return byWords as W;
  return { OR: [...fields.phone!.flatMap((f) => digits.map((d) => at(f, { contains: d }))), byWords] } as W;
}
