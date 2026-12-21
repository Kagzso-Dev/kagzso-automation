// The ONE "Industry" shown for a contact, on every screen and in every message. Contacts keep two values: `industry` (what the
// Industry field saves, migration 0067) and `businessName` (older contacts and files with a "Business name" column). Only
// one is ever shown: the industry, else the business name. Neither is ever copied into the other.

import { z } from "zod";

/** Words that say "nothing here", compared without case, spaces or punctuation ("N/A" = "na"). */
export const NO_BUSINESS_WORDS: ReadonlySet<string> = new Set(["na", "nan", "nil", "none", "null", "undefined", "unknown", "tbd", "notavailable", "notapplicable"]);

export const INDUSTRY_MAX = 160;
/** What a list shows when a contact has neither. */
export const NO_INDUSTRY = "—";

/**
 * The value exactly as it was saved, or null when there is none: empty, only punctuation ("-"), one of the words above, or
 * "Generic" (the name of the fallback template, not an industry).
 */
export function cleanIndustry(raw: string | null | undefined): string | null {
  const key = String(raw ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  return key && key !== "generic" && !NO_BUSINESS_WORDS.has(key) ? String(raw) : null;
}

/** The Industry field of every contact form. Absent = unchanged; null, "" and "Generic" = none. */
export const industryInput = z
  .string()
  .trim()
  .max(INDUSTRY_MAX)
  .nullable()
  .optional()
  .transform((v) => (v === undefined ? undefined : cleanIndustry(v)));

export interface IndustrySource {
  industry?: string | null;
  businessName?: string | null;
}

/** Industry, else business name, else null. Used by lists, search, exports, template variables and AI calls. */
export function displayIndustry(contact: IndustrySource | null | undefined): string | null {
  return cleanIndustry(contact?.industry) ?? cleanIndustry(contact?.businessName);
}

/** displayIndustry as a list cell: a dash when there is none. */
export const industryText = (contact: IndustrySource | null | undefined): string => displayIndustry(contact) ?? NO_INDUSTRY;

/**
 * What the Industry field of a dialog sends. Unchanged text sends nothing, so a business name that was only shown there is
 * not saved as the industry; an emptied field clears the industry. The business name is never sent.
 */
export function industryEdit(saved: IndustrySource | null | undefined, typed: string): { industry?: string | null } {
  const next = typed.trim();
  return next === (displayIndustry(saved) ?? "").trim() ? {} : { industry: next || null };
}

/** What an import may change: an empty cell keeps the saved value, and the value already shown is not saved again. */
export function industryUpdate(saved: IndustrySource | null | undefined, incoming: string | null | undefined): { industry?: string } {
  const next = cleanIndustry(incoming)?.trim();
  return !next || next === displayIndustry(saved)?.trim() ? {} : { industry: next };
}
