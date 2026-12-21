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
/**
 * What a copy's placeholders may use. A company copy: only what it has (no industry, client or listing). An industry
 * copy (Phase C): listing.* and client.* also without a fixed listing or client — the listing a person picks when
 * sending, and the client matched from the call's AI agent, fill them; an empty one then blocks that send.
 */
export function fillScope(c: { kind: string; industryId: string | null; clientId: string | null; listingId: string | null }) {
  if (c.kind === "industry") return { industry: !!c.industryId, client: true, listing: true };
  return { industry: !!c.industryId, client: !!c.clientId, listing: !!c.listingId };
}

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

/* ================================================================== Phase C: matching (pure) */

export interface IndustryLite {
  id: string;
  name: string;
  keywords: readonly string[];
}

/** Lower case, letters and digits only, one space between words, padded: " billing software for kot ". */
const words = (s: string | null | undefined) => ` ${(s ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

/** How many of the industry's name and keywords appear as whole words in `text` (already passed through `words`). */
function hitsIn(text: string, ind: IndustryLite): number {
  const terms = new Set([ind.name, ...ind.keywords].map((t) => words(t)).filter((t) => t.trim()));
  let n = 0;
  for (const t of terms) if (text.includes(t)) n++;
  return n;
}

/** The industry with the most hits in `text`; null when none or a tie (never a guess). */
function bestIn(text: string, industries: readonly IndustryLite[]): { industry: IndustryLite | null; tie: boolean } {
  if (!text.trim()) return { industry: null, tie: false };
  const scored = industries.map((i) => ({ i, n: hitsIn(text, i) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
  if (!scored.length) return { industry: null, tie: false };
  if (scored.length > 1 && scored[0]!.n === scored[1]!.n) return { industry: null, tie: true };
  return { industry: scored[0]!.i, tie: false };
}

/** The one industry this text names (its name or a keyword), or null when none or more than one fits equally well. */
export const industryFromText = (text: string | null | undefined, industries: readonly IndustryLite[]): IndustryLite | null => bestIn(words(text), industries).industry;

export type MatchedBy = "business" | "topic" | "stated" | "stated_conflict" | "person";

/** 0058: the contact record's industry and the one the customer named on the call differ (both shown, call one used). */
export interface IndustryConflict {
  contactIndustry: string;
  contactBusiness: string;
  callIndustry: string;
  callBusiness: string;
}

export const INDUSTRY_CONFLICT_REASON = "Industry differs from contact record";
export const conflictText = (c: IndustryConflict) =>
  `${INDUSTRY_CONFLICT_REASON}: contact record ${c.contactIndustry} (“${c.contactBusiness}”), call ${c.callIndustry} (“${c.callBusiness}”)`;

/**
 * The lead's industry, ONLY from the configured list (never invented):
 *   1. the customer's business name on the contact record (its words against each industry's name and keywords) —
 *      unless the business the customer named ON THE CALL (0058, `stated`) points to a DIFFERENT industry: then the
 *      call's industry is used (matchedBy stated_conflict) and `conflict` carries both, for Needs review
 *   2. else the business named on the call (matchedBy stated)
 *   3. else the topic asked on the call (KOT, HMS, …) and the AI's own pick from the list, against the same
 *   4. else none: a Company template and Needs review
 * A tie between industries counts as not found at that step (a tied call business never overrides the record).
 */
export function matchIndustry(
  input: { business?: string | null; stated?: string | null; topic?: string | null; aiField?: string | null },
  industries: readonly IndustryLite[],
): { industry: IndustryLite | null; matchedBy: MatchedBy | null; reason: string; conflict?: IndustryConflict } {
  const b = bestIn(words(input.business), industries);
  const s = bestIn(words(input.stated), industries);
  if (b.industry && s.industry && s.industry.id !== b.industry.id) {
    const conflict: IndustryConflict = {
      contactIndustry: b.industry.name,
      contactBusiness: (input.business ?? "").trim(),
      callIndustry: s.industry.name,
      callBusiness: (input.stated ?? "").trim(),
    };
    return { industry: s.industry, matchedBy: "stated_conflict", reason: conflictText(conflict), conflict };
  }
  if (b.industry) return { industry: b.industry, matchedBy: "business", reason: `From the business name: ${b.industry.name}` };
  if (s.industry) return { industry: s.industry, matchedBy: "stated", reason: `From the business named on the call: ${s.industry.name}` };
  const t = bestIn(words(`${input.topic ?? ""} ${input.aiField ?? ""}`), industries);
  if (t.industry) return { industry: t.industry, matchedBy: "topic", reason: `From the topic asked: ${t.industry.name}` };
  const why = b.tie || s.tie || t.tie ? "it matches more than one industry" : "neither the business name nor the topic matches an industry";
  return { industry: null, matchedBy: null, reason: `Industry not found (${why}): the Generic template was picked` };
}

/**
 * An amount in rupees from free text: "95L", "95 lakhs", "1.2 Cr", "1.2 crore", "50k", "₹45,00,000", "4500000".
 * null when there is no number.
 */
export function parseMoney(raw: string | null | undefined): number | null {
  const s = (raw ?? "").toLowerCase().replace(/(\d),(?=\d)/g, "$1").replace(/₹|\brs\.?|\binr\b/g, " ");
  const m = /(\d+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|lac|l|k|thousand)?(?![a-z])/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = m[2] ?? "";
  const mult = /^cr/.test(unit) ? 1e7 : /^(lakh|lac|l$)/.test(unit) ? 1e5 : unit === "k" || unit === "thousand" ? 1e3 : 1;
  return Math.round(n * mult);
}

export interface ListingLite {
  id: string;
  title: string;
  area: string | null;
  location: string | null;
  price: string | null;
  active: boolean;
}

export const MAX_SUGGESTIONS = 3;

/**
 * Up to 3 active listings that fit the location and budget heard on the call. Location: each word (3+ letters) of the
 * hint found in the listing's location, area or title. Budget: the price within the budget, or at most 20 % above.
 * Nothing heard (or nothing fits) → no suggestion; a person can still pick any listing.
 */
export function suggestListings(listings: readonly ListingLite[], hint: { location?: string | null; budget?: string | null }, max = MAX_SUGGESTIONS): string[] {
  const place = words(hint.location)
    .trim()
    .split(" ")
    .filter((w) => w.length >= 3);
  const budget = parseMoney(hint.budget);
  if (!place.length && budget === null) return [];
  const scored = listings
    .filter((l) => l.active)
    .map((l) => {
      const where = words(`${l.location ?? ""} ${l.area ?? ""} ${l.title}`);
      let score = place.filter((w) => where.includes(` ${w} `)).length * 2;
      const price = parseMoney(l.price);
      if (budget !== null && price !== null) score += price <= budget ? 2 : price <= budget * 1.2 ? 1 : -2;
      return { l, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.l.title.localeCompare(b.l.title));
  return scored.slice(0, max).map((x) => x.l.id);
}

export interface CopyLite {
  id: string;
  name: string;
  kind: string;
  industryId: string | null;
  clientId: string | null;
  listingId: string | null;
  language: string;
  approvalStatus: string;
  /** The copy can be used at all: its source template is unchanged and its header needs no parameter. */
  usable: boolean;
}

/**
 * The template copy to pre-select. Industry known: that industry's copies in the call's language — one made for the
 * picked listing first, then one for the client, then one for the whole industry; none → null (see pickCopyOrGeneric).
 * Industry not known: a company copy. A copy Meta did not approve is never picked.
 */
export function pickCopy(copies: readonly CopyLite[], want: { industryId: string | null; clientId: string | null; listingId: string | null; language: string }): CopyLite | null {
  const ok = copies.filter((c) => c.language === want.language && c.usable && c.approvalStatus !== "not_approved");
  const rank = (c: CopyLite) => (c.listingId ? 3 : c.clientId ? 2 : 1) * 10 + (c.approvalStatus === "approved" ? 1 : 0);
  const pool = want.industryId
    ? ok.filter(
        (c) =>
          c.kind === "industry" &&
          c.industryId === want.industryId &&
          (!c.clientId || c.clientId === want.clientId) &&
          (!c.listingId || c.listingId === want.listingId),
      )
    : ok.filter((c) => c.kind === "company");
  return [...pool].sort((a, b) => rank(b) - rank(a) || a.name.localeCompare(b.name))[0] ?? null;
}

/**
 * 0063: the industry's own copy, else the GENERIC one (a company copy in the call's language). Pre-selected for a person's
 * send; which one an automatic send may use is autoRules.ts's (0065: only the default message, and only when its option
 * is ON). `defaultId`: the default message of this language, picked first among the Generic ones while it can be used.
 */
export function pickCopyOrGeneric(
  copies: readonly CopyLite[],
  want: { industryId: string | null; clientId: string | null; listingId: string | null; language: string },
  defaultId?: string | null,
): CopyLite | null {
  const own = want.industryId ? pickCopy(copies, want) : null;
  return own ?? pickCopy(copies.filter((c) => c.id === defaultId), { ...want, industryId: null }) ?? pickCopy(copies, { ...want, industryId: null });
}

/** What fills the placeholders at send time. */
export interface FillContext {
  contact: Record<string, string>;
  listing: { title: string; area: string | null; location: string | null; price: string | null; details: string | null; photoUrls: readonly string[] } | null;
  client: { name: string } | null;
  industry: { name: string } | null;
}

/** Each placeholder's value from its mapped source (the photo: the listing's FIRST link, as text); `missing` = empty. */
export function resolvePlaceholders(placeholders: readonly string[], map: Record<string, string>, ctx: FillContext): { values: Record<string, string>; missing: string[] } {
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const p of placeholders) {
    const src = map[p] ?? "";
    const [scope, key] = src.split(".") as [string, string];
    let v: string | null | undefined = null;
    if (scope === "contact") v = ctx.contact[key];
    else if (scope === "listing" && ctx.listing) v = key === "photo_url" ? ctx.listing.photoUrls[0] : (ctx.listing as unknown as Record<string, string | null>)[key];
    else if (scope === "client") v = key === "name" ? ctx.client?.name : null;
    else if (scope === "industry") v = key === "name" ? ctx.industry?.name : null;
    const value = (v ?? "").trim();
    values[p] = value;
    if (!value) missing.push(p);
  }
  return { values, missing };
}

/** {{name}} → value, for the preview and the send log's body. */
export function renderBody(body: string, values: Record<string, string>): string {
  return body.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_m, name: string) => values[name] ?? "");
}

export type BlockCode =
  | "mode_off"
  | "not_sendable"
  | "industry_unconfirmed"
  | "stop_heard" // 0067
  | "test_mode" // 0067
  | "no_consent_evidence"
  | "suppressed"
  | "no_template"
  | "duplicate_template"
  | "template_not_approved"
  | "template_changed"
  | "placeholder_missing"
  | "mapping_unsafe"
  | "outside_window"
  | "cap_reached";

/* ================================================================== mapping guard: follow-up-only templates */

/**
 * WhatsApp templates whose variables carry CONTACT-field names (the "Create in Meta" form only offers those) but MEAN
 * industry / client / listing values. Known by their Meta template name; the "Call follow-up only" display-name marker
 * is a second signal (for later templates), never the only one.
 */
export const FOLLOW_UP_ONLY_TEMPLATES: readonly string[] = ["industry_interest_v1", "client_visit_v1", "listing_share_v1"];
export const FOLLOW_UP_ONLY_MARK = "call follow-up only";
const CATALOG_SOURCE = /^(industry|client|listing)\./;

/** True for a follow-up-only template: its Meta name is in the list, or its display name carries the marker. */
export function isFollowUpOnlyTemplate(t: { metaTemplateName?: string | null; displayName?: string | null }): boolean {
  return FOLLOW_UP_ONLY_TEMPLATES.includes((t.metaTemplateName ?? "").trim()) || (t.displayName ?? "").toLowerCase().includes(FOLLOW_UP_ONLY_MARK);
}

/**
 * In a follow-up-only template, the placeholders (all but first_name) NOT filled from Industry, Client or Listing —
 * left on a contact field (the default mapping: the customer's own name, business or phone) or not mapped at all.
 * Empty for any other template.
 */
export function unsafeMappings(placeholders: readonly string[], map: Record<string, string>, followUpOnly: boolean): string[] {
  if (!followUpOnly) return [];
  return placeholders.filter((p) => p !== "first_name" && !CATALOG_SOURCE.test(map[p] ?? ""));
}

/** The reason shown on the copy ("Not ready") and on the send (block mapping_unsafe). */
export function unsafeMappingText(unsafe: readonly string[]): string {
  return `${unsafe.map((p) => `{{${p}}}`).join(", ")} must be filled from the industry, client or listing (this is a Call follow-up template), not from the customer's own details: change the mapping in Templates.`;
}

export const MANUAL_CHECK_TEXT = "Manual Check: listen to the call and choose the industry or Generic first";

export const STOP_HEARD_TEXT = "The AI heard a request not to be contacted on this call. It is never sent: use Add to opt-out if the customer said so.";
export const TEST_MODE_TEXT = "Test mode is ON: this number is not on the test allowlist (Settings, Interested leads).";

export interface Block {
  code: BlockCode;
  reason: string;
}

export interface BlockInput {
  modeOff: boolean;
  /** Why this lead can't be sent now (status, attempts), or null. */
  notSendable: string | null;
  /** 0063: the industry is unclear and no person has chosen it yet (Manual Check). */
  manualCheck?: boolean;
  /**
   * Why there is no usable consent evidence (none saved and no customer line ticked, a ticked line not in the
   * transcript, or the customer said no on the call), or null when there is.
   */
  consentProblem: string | null;
  /** 0067: the AI heard "don't contact me" but could not quote it. Never sent, whoever clicks. */
  stopHeard?: boolean;
  /** 0067: test mode is ON and the number is not on its allowlist: it counts for a person's send too. */
  testMode?: boolean;
  /** Why the number may not be messaged (this feature's opt-out list, the existing do-not-contact lists, an opted-out contact), or null. */
  suppressed: string | null;
  copyName: string | null;
  /** The number already received (or is being sent) this template, from any feature. */
  duplicate: boolean;
  approval: { checked: boolean; approved: boolean; detail: string };
  /** The source template was changed / deleted, or its header needs a parameter: the copy can't be sent. */
  copyProblem: string | null;
  missing: readonly string[];
  /** A follow-up-only template's placeholders still filled from the customer's own details (unsafeMappings). */
  unsafeMapping?: readonly string[];
  window: { open: boolean; opensAt: Date | null };
  sentToday: number;
  dailyCap: number;
}

/** Every rule a manual WhatsApp follow-up breaks, in order; the first one is the reason it is refused. Empty = send. */
export function followUpBlocks(i: BlockInput): Block[] {
  const out: Block[] = [];
  const add = (code: BlockCode, reason: string) => out.push({ code, reason });
  if (i.modeOff) add("mode_off", "Interested leads is Off: choose Review first in Settings to send.");
  if (i.notSendable) add("not_sendable", i.notSendable);
  if (i.manualCheck) add("industry_unconfirmed", `${MANUAL_CHECK_TEXT}.`);
  if (i.stopHeard) add("stop_heard", STOP_HEARD_TEXT);
  if (i.consentProblem) add("no_consent_evidence", i.consentProblem);
  if (i.suppressed) add("suppressed", `${i.suppressed}.`);
  if (i.testMode) add("test_mode", TEST_MODE_TEXT);
  if (!i.copyName) add("no_template", "No approved template copy for this industry and language, and no default message set: add one in Templates.");
  else {
    if (i.duplicate) add("duplicate_template", "This number already received this template (from this or any other feature).");
    if (!i.approval.checked) add("template_not_approved", `Meta could not be asked whether “${i.copyName}” is approved right now (${i.approval.detail}). Try again.`);
    else if (!i.approval.approved) add("template_not_approved", `“${i.copyName}” is not approved in Meta (${i.approval.detail}).`);
    if (i.copyProblem) add("template_changed", i.copyProblem);
    if (i.unsafeMapping?.length) add("mapping_unsafe", `“${i.copyName}”: ${unsafeMappingText(i.unsafeMapping)}`);
    if (i.missing.length) add("placeholder_missing", `No value for ${i.missing.map((m) => `{{${m}}}`).join(", ")}: pick a listing, or fill the customer's details.`);
  }
  if (!i.window.open) add("outside_window", `Outside the sending hours${i.window.opensAt ? `: next window opens ${i.window.opensAt.toISOString()}` : ""}.`);
  if (i.sentToday >= i.dailyCap) add("cap_reached", `Today's cap is reached (${i.sentToday} of ${i.dailyCap}).`);
  return out;
}
