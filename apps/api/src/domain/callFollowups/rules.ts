// Call follow-ups (WhatsApp follow-ups after AI calls) — the catalogue's rules, as pure functions. Unit-tested in
// test/callFollowupsRules.test.ts. catalog.ts only reads and writes rows.

import { AI_CALL_LANGUAGES } from "@dispatch/shared";

export const LIMITS = {
  industries: 30,
  industryName: 60,
  keywordsPerIndustry: 50,
  keyword: 40,
  clientName: 160,
  agentsPerClient: 20,
  listingTitle: 160,
  listingArea: 80,
  listingLocation: 160,
  listingPrice: 60,
  listingDetails: 1000,
  photosPerListing: 10,
  photoUrl: 1000,
  copyName: 120,
} as const;

/** Template copies: for any business, or for one industry. */
export const COPY_KINDS = ["company", "industry"] as const;
export type CopyKind = (typeof COPY_KINDS)[number];

export const APPROVAL = ["approved", "not_approved", "unchecked"] as const;
export type Approval = (typeof APPROVAL)[number];

/**
 * What a template placeholder can be filled with. contact.* are the values the existing WhatsApp send path fills by
 * itself; listing.* / client.* / industry.* come from this catalogue (the photo goes in as a LINK in the body — never
 * an image header).
 */
export const PLACEHOLDER_SOURCES = [
  "contact.first_name",
  "contact.last_name",
  "contact.full_name",
  "contact.business_name",
  "contact.phone",
  "listing.title",
  "listing.area",
  "listing.location",
  "listing.price",
  "listing.details",
  "listing.photo_url",
  "client.name",
  "industry.name",
] as const;
export type PlaceholderSource = (typeof PLACEHOLDER_SOURCES)[number];
export const SOURCE_LABEL: Record<PlaceholderSource, string> = {
  "contact.first_name": "Contact: first name",
  "contact.last_name": "Contact: last name",
  "contact.full_name": "Contact: full name",
  "contact.business_name": "Contact: business name",
  "contact.phone": "Contact: phone",
  "listing.title": "Listing: title",
  "listing.area": "Listing: area",
  "listing.location": "Listing: location",
  "listing.price": "Listing: price",
  "listing.details": "Listing: details",
  "listing.photo_url": "Listing: photo link",
  "client.name": "Client: name",
  "industry.name": "Industry: name",
};

/** Tidy a name: trimmed, inner spaces collapsed. */
export const tidy = (s: string | null | undefined): string => (s ?? "").trim().replace(/\s+/g, " ");
const key = (s: string) => tidy(s).toLowerCase();

/** An industry name problem, or null. `others`: the other industries' names. */
export function industryNameProblem(name: string, others: readonly string[]): string | null {
  const n = tidy(name);
  if (!n) return "Enter the industry's name.";
  if (n.length > LIMITS.industryName) return `An industry name can have at most ${LIMITS.industryName} characters.`;
  if (others.some((o) => key(o) === key(n))) return `"${n}" already exists.`;
  return null;
}

/**
 * Keywords tidied (trimmed, duplicates in another case dropped, empty dropped) and checked: at most 50, each up to
 * 40 characters, and never a keyword of ANOTHER industry (one keyword must point to one industry).
 */
export function cleanKeywords(raw: readonly string[], othersByIndustry: Record<string, readonly string[]>): { keywords: string[]; problem: string | null } {
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const r of raw) {
    const k = tidy(r);
    if (!k || seen.has(key(k))) continue;
    seen.add(key(k));
    keywords.push(k);
  }
  if (keywords.length > LIMITS.keywordsPerIndustry) return { keywords, problem: `At most ${LIMITS.keywordsPerIndustry} keywords per industry.` };
  const long = keywords.find((k) => k.length > LIMITS.keyword);
  if (long) return { keywords, problem: `"${long.slice(0, 20)}…" is too long (at most ${LIMITS.keyword} characters).` };
  for (const [industry, list] of Object.entries(othersByIndustry)) {
    const clash = keywords.find((k) => list.some((o) => key(o) === key(k)));
    if (clash) return { keywords, problem: `"${clash}" is already a keyword of ${industry}.` };
  }
  return { keywords, problem: null };
}

export const stringList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** A photo link must be an https:// address. */
export function photoUrlProblem(url: string): string | null {
  const u = url.trim();
  if (u.length > LIMITS.photoUrl) return "A photo link is too long.";
  try {
    const p = new URL(u);
    if (p.protocol !== "https:") return "A photo link must start with https://";
    return null;
  } catch {
    return `"${u.slice(0, 40)}" is not a web address.`;
  }
}

/** The call language a Meta template language code is for ("en_US" → en, "ta" → ta), or null when it is no call language. */
export function callLanguageOf(metaCode: string | null | undefined): string | null {
  const base = (metaCode ?? "").trim().toLowerCase().split(/[_-]/)[0];
  return (AI_CALL_LANGUAGES as readonly string[]).includes(base) ? base : null;
}

/** A sensible starting mapping: a placeholder named like a contact value maps to it ("first_name" → contact.first_name). */
export function defaultPlaceholderMap(placeholders: readonly string[]): Record<string, PlaceholderSource> {
  const out: Record<string, PlaceholderSource> = {};
  for (const p of placeholders) {
    const guess = `contact.${p}` as PlaceholderSource;
    if ((PLACEHOLDER_SOURCES as readonly string[]).includes(guess)) out[p] = guess;
  }
  return out;
}

/**
 * Problems with a placeholder mapping, checked against the template's placeholders (empty = fine):
 *   - every placeholder of the template has a source
 *   - no mapping for a placeholder the template does not have
 *   - every source is a known one
 *   - a listing.* source needs a listing on the copy, a client.* source a client, industry.* an industry
 */
export function placeholderMapProblems(
  placeholders: readonly string[],
  map: Record<string, string>,
  has: { industry: boolean; client: boolean; listing: boolean },
): string[] {
  const p: string[] = [];
  const known = new Set(placeholders);
  for (const name of Object.keys(map)) if (!known.has(name)) p.push(`The template has no placeholder {{${name}}}.`);
  for (const name of placeholders) {
    const src = map[name];
    if (!src) {
      p.push(`Choose what fills {{${name}}}.`);
      continue;
    }
    if (!(PLACEHOLDER_SOURCES as readonly string[]).includes(src)) p.push(`{{${name}}}: unknown value "${src}".`);
    else if (src.startsWith("listing.") && !has.listing) p.push(`{{${name}}} uses a listing value: pick the copy's listing first.`);
    else if (src.startsWith("client.") && !has.client) p.push(`{{${name}}} uses the client's name: pick the copy's client first.`);
    else if (src.startsWith("industry.") && !has.industry) p.push(`{{${name}}} uses the industry's name: a company template has no industry.`);
  }
  return p;
}

/** The approval verdict from a check: approved | not_approved | unchecked (Meta could not be asked). */
export function approvalOf(check: { approved: boolean; checked: boolean }): Approval {
  if (!check.checked) return "unchecked";
  return check.approved ? "approved" : "not_approved";
}
