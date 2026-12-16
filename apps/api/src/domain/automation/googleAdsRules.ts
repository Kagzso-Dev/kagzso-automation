// Google Ads rules (ENABLE_GOOGLE_ADS): what "Create campaign" and "Add ad group" can make, checked BEFORE Google is
// called, with messages a person can act on. Pure — no network, no database — so every rule is unit-tested on its own.
//
// Version 1 makes one kind of thing only: a Search campaign (Google Search network only — no Search partners, no
// Display) with one daily budget, a required end date, location + language targeting, Maximize clicks bidding (an
// optional maximum CPC), one ad group, one responsive search ad and its keywords (+ optional negative keywords).
// "Add ad group" adds one more ad group (with its ad and keywords) to a Search campaign that still has days to run.
// Excluded: Performance Max, Display, Video, Shopping, Demand Gen, App, and conversion-based bidding.

import { z } from "zod";

/** Common Google Ads language constants (Google's language codes table). */
export const GOOGLE_LANGUAGES = [
  { value: "languageConstants/1000", label: "English" },
  { value: "languageConstants/1023", label: "Hindi" },
  { value: "languageConstants/1130", label: "Tamil" },
  { value: "languageConstants/1131", label: "Telugu" },
  { value: "languageConstants/1086", label: "Kannada" },
  { value: "languageConstants/1098", label: "Malayalam" },
  { value: "languageConstants/1101", label: "Marathi" },
  { value: "languageConstants/1056", label: "Bengali" },
  { value: "languageConstants/1072", label: "Gujarati" },
  { value: "languageConstants/1110", label: "Punjabi" },
  { value: "languageConstants/1041", label: "Urdu" },
  { value: "languageConstants/1019", label: "Arabic" },
  { value: "languageConstants/1002", label: "French" },
  { value: "languageConstants/1001", label: "German" },
  { value: "languageConstants/1003", label: "Spanish" },
] as const;

export const MATCH_TYPES = ["BROAD", "PHRASE", "EXACT"] as const;
export type MatchType = (typeof MATCH_TYPES)[number];

/** Limits Google sets for responsive search ads and keywords. */
export const RSA = { headlinesMin: 3, headlinesMax: 15, headlineChars: 30, descriptionsMin: 2, descriptionsMax: 4, descriptionChars: 90, pathChars: 15 } as const;
export const KEYWORD = { max: 50, chars: 80, words: 10 } as const;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 3_600_000;
const uniq = (l: string[]) => new Set(l.map((x) => x.toLowerCase())).size === l.length;
const isRealDate = (s: string) => DATE.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);
const today = () => new Date().toISOString().slice(0, 10);

const httpsLink = z
  .string()
  .trim()
  .max(2000)
  .refine((s) => {
    try {
      const u = new URL(s);
      return u.protocol === "https:" && u.hostname.includes(".");
    } catch {
      return false;
    }
  }, "The final URL must be a full https:// address");

// Characters Google doesn't accept in keywords.
const BAD_KEYWORD_CHARS = /[!@%^*()={};~`<>?\\|,]/;
const keyword = z.object({
  text: z
    .string()
    .trim()
    .min(1, "A keyword is empty")
    .max(KEYWORD.chars, `Keywords are at most ${KEYWORD.chars} characters`)
    .refine((t) => t.split(/\s+/).length <= KEYWORD.words, `Keywords are at most ${KEYWORD.words} words`)
    .refine((t) => !BAD_KEYWORD_CHARS.test(t), "Keywords can't contain ! @ % ^ * ( ) = { } ; ~ ` < > ? \\ | ,"),
  matchType: z.enum(MATCH_TYPES),
});
export type KeywordInput = z.infer<typeof keyword>;

const textList = (min: number, max: number, chars: number, what: string) =>
  z
    .array(z.string().trim().min(1, `A ${what} is empty`).max(chars, `Each ${what} is at most ${chars} characters`))
    .min(min, `Write at least ${min} ${what}s`)
    .max(max, `At most ${max} ${what}s`)
    .refine(uniq, `A ${what} is listed twice`);

const path = z
  .string()
  .trim()
  .max(RSA.pathChars, `Display paths are at most ${RSA.pathChars} characters`)
  .regex(/^[^\s/]*$/, "Display paths can't contain spaces or /")
  .optional()
  .nullable();

/** One ad group with its responsive search ad and keywords: the same in a new campaign and in an existing one. */
const adGroupFields = {
  adName: z.string().trim().min(1, "Name the ad").max(200),
  adGroupName: z.string().trim().min(1, "Name the ad group").max(200),
  keywords: z.array(keyword).min(1, "Add at least one keyword").max(KEYWORD.max, `At most ${KEYWORD.max} keywords`),
  negativeKeywords: z.array(keyword).max(KEYWORD.max).default([]),
  ad: z.object({
    headlines: textList(RSA.headlinesMin, RSA.headlinesMax, RSA.headlineChars, "headline"),
    descriptions: textList(RSA.descriptionsMin, RSA.descriptionsMax, RSA.descriptionChars, "description"),
    finalUrl: httpsLink,
    path1: path,
    path2: path,
  }),
};
const checkAdGroup = (v: { ad: { path1?: string | null; path2?: string | null }; keywords: KeywordInput[] }, ctx: z.RefinementCtx) => {
  if (v.ad.path2 && !v.ad.path1) ctx.addIssue({ code: "custom", path: ["ad", "path2"], message: "Fill display path 1 before path 2" });
  const kw = v.keywords.map((k) => `${k.matchType}:${k.text.toLowerCase()}`);
  if (new Set(kw).size !== kw.length) ctx.addIssue({ code: "custom", path: ["keywords"], message: "A keyword is listed twice" });
};

/** "Add ad group": everything else (budget, dates, locations, languages) is the campaign's own. */
export const googleAdGroupInput = z.object(adGroupFields).superRefine(checkAdGroup);
export type GoogleAdGroupInput = z.infer<typeof googleAdGroupInput>;

export const googleBuildInput = z
  .object({
    ...adGroupFields,
    campaign: z.object({
      name: z.string().trim().min(1, "Name the campaign").max(200),
      dailyBudget: z.number({ required_error: "Set a daily budget" }).positive("Daily budget must be more than 0").max(1_000_000),
      /** Maximize clicks' bid limit (account currency). Empty = no limit. */
      maxCpc: z.number().positive("Max CPC must be more than 0").max(10_000).optional().nullable(),
      /** YYYY-MM-DD in the account's time zone. Empty = today. */
      startDate: z.string().refine(isRealDate, "Use a date like 2026-12-31").optional().nullable(),
      endDate: z.string({ required_error: "Pick an end date" }).refine(isRealDate, "Pick an end date (like 2026-12-31)"),
      locations: z
        .array(z.string().regex(/^geoTargetConstants\/\d{1,12}$/, "Invalid location"))
        .min(1, "Pick at least one location")
        .max(25, "At most 25 locations")
        .refine((l) => new Set(l).size === l.length, "A location is listed twice"),
      languages: z
        .array(z.string().regex(/^languageConstants\/\d{1,6}$/, "Invalid language"))
        .min(1, "Pick at least one language")
        .max(10)
        .refine((l) => new Set(l).size === l.length, "A language is listed twice"),
    }),
  })
  .superRefine((v, ctx) => {
    const start = v.campaign.startDate ?? today();
    if (v.campaign.startDate && v.campaign.startDate < today()) ctx.addIssue({ code: "custom", path: ["campaign", "startDate"], message: "The start date is in the past" });
    if (v.campaign.endDate < today()) ctx.addIssue({ code: "custom", path: ["campaign", "endDate"], message: "The end date is in the past" });
    else if (v.campaign.endDate < start) ctx.addIssue({ code: "custom", path: ["campaign", "endDate"], message: "The end date is before the start date" });
    checkAdGroup(v, ctx);
  });
export type GoogleBuildInput = z.infer<typeof googleBuildInput>;

/**
 * Publishing turns on the ad and its ad group, never the campaign. In a paused campaign nothing spends; in a running
 * one the ad can spend at once, so that needs confirmSpend: true (checked against the campaign's state on Google).
 */
export const publishInput = z.object({ confirmSpend: z.boolean().default(false) });

/* ------------------------------------------------------------------ what the Campaigns table says */

/**
 * Google has no campaign objective like Meta's, so it is read from the bidding type — only where the bidding type
 * itself says what is being bought. Everything else is "Other", never a guess.
 */
export const OBJECTIVE_BY_BIDDING: Readonly<Record<string, string>> = {
  TARGET_SPEND: "Website traffic", // Maximize clicks (what this page creates)
  MAXIMIZE_CONVERSIONS: "Conversions",
  TARGET_CPA: "Conversions",
  MAXIMIZE_CONVERSION_VALUE: "Conversion value",
  TARGET_ROAS: "Conversion value",
  TARGET_IMPRESSION_SHARE: "Visibility",
};
export const objectiveOf = (biddingType: string | null): string => (biddingType && Object.hasOwn(OBJECTIVE_BY_BIDDING, biddingType) ? OBJECTIVE_BY_BIDDING[biddingType]! : "Other");

const CHANNEL: Readonly<Record<string, string>> = { PERFORMANCE_MAX: "Performance Max", DISPLAY: "Display", VIDEO: "Video", SHOPPING: "Shopping", DEMAND_GEN: "Demand Gen", MULTI_CHANNEL: "App" };
/** Where a campaign's ads show: a Search campaign's own switches, or the campaign type. Null = Google didn't say. */
export function networkOf(channel: string | null, settings: { targetGoogleSearch?: unknown; targetSearchNetwork?: unknown; targetContentNetwork?: unknown } | null | undefined): string | null {
  if (channel !== "SEARCH") return channel ? (Object.hasOwn(CHANNEL, channel) ? CHANNEL[channel]! : "Other") : null;
  const on = [settings?.targetGoogleSearch === true && "Google Search", settings?.targetSearchNetwork === true && "Search partners", settings?.targetContentNetwork === true && "Display"];
  return on.filter(Boolean).join(" + ") || null;
}

/** Google's end date field → YYYY-MM-DD, or null without a real one (2037-12-30 is Google's old "runs forever"). */
export function endDateOf(endDateTime: unknown): string | null {
  const d = typeof endDateTime === "string" ? endDateTime.slice(0, 10) : "";
  return DATE.test(d) && d < "2037-12-30" ? d : null;
}

export type GoogleCampaignState = "active" | "paused" | "ended" | "other";
/** A campaign past its last day is "ended" whatever its switch says. `today` is the account's day. */
export function campaignStateOf(status: string | null, endDate: string | null, today: string): GoogleCampaignState {
  if (status === "REMOVED" || (endDate && endDate < today)) return "ended";
  return status === "ENABLED" ? "active" : status === "PAUSED" ? "paused" : "other";
}

/** Why "Add ad group" can't be used on a campaign (null = it can). */
export function adGroupBlock(c: { channel: string | null; state: GoogleCampaignState; endDate: string | null }): string | null {
  if (c.channel !== "SEARCH") return "Only Search campaigns can get an ad group here.";
  if (c.state === "ended") return "This campaign has ended.";
  if (!c.endDate) return "This campaign has no end date. Set one in Google Ads first.";
  return null;
}

/** Money → Google's micros, rounded to whole cents (Google wants budgets in the currency's minimum unit). */
export const toMicros = (amount: number) => String(Math.round(amount * 100) * 10_000);
export const fromMicros = (micros: unknown): number | null => {
  const n = typeof micros === "number" ? micros : typeof micros === "string" ? Number(micros) : NaN;
  return Number.isFinite(n) ? n / 1_000_000 : null;
};

/** Days the campaign can run, start and end dates both included: the "total possible spend" multiplier. */
export function runDays(startDate: string, endDate: string): number {
  return Math.max(1, Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / DAY_MS) + 1);
}

/** Google Ads' campaign time fields (v23+): "yyyy-MM-dd HH:mm:ss" in the account's time zone, whole days. */
export const startDateTime = (date: string) => `${date} 00:00:00`;
export const endDateTime = (date: string) => `${date} 23:59:59`;

/** Google's ad status + policy summary → what the Ads section shows. */
export type GoogleReviewState = "in_review" | "active" | "limited" | "rejected" | "paused" | "archived" | "unknown";
export function googleReviewStateOf(a: { adStatus?: string | null; approvalStatus?: string | null; reviewStatus?: string | null; campaignStatus?: string | null }): GoogleReviewState {
  if (a.adStatus === "REMOVED" || a.campaignStatus === "REMOVED") return "archived";
  if (a.approvalStatus === "DISAPPROVED") return "rejected";
  if (a.reviewStatus === "REVIEW_IN_PROGRESS" || a.reviewStatus === "UNDER_APPEAL") return "in_review";
  if (a.adStatus === "PAUSED" || a.campaignStatus === "PAUSED") return "paused";
  if (a.approvalStatus === "APPROVED_LIMITED" || a.approvalStatus === "AREA_OF_INTEREST_ONLY") return "limited";
  if (a.approvalStatus === "APPROVED") return "active";
  return "unknown";
}

/** policy_summary.policy_topic_entries → "Trademarks (limited)". */
export function policyLines(entries: unknown): string[] {
  const list = Array.isArray(entries) ? entries : [];
  const out = list
    .map((e) => {
      const topic = typeof e?.topic === "string" ? e.topic.replace(/_/g, " ").toLowerCase() : "";
      const type = typeof e?.type === "string" ? e.type.replace(/_/g, " ").toLowerCase() : "";
      if (!topic) return "";
      const t = topic.charAt(0).toUpperCase() + topic.slice(1);
      return type ? `${t} (${type})` : t;
    })
    .filter(Boolean);
  return [...new Set(out)].slice(0, 10);
}
