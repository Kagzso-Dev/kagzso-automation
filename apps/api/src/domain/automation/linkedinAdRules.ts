// LinkedIn ad creation rules (LinkedIn Automation, ENABLE_LINKEDIN_AD_CREATION): what can be created, checked BEFORE
// LinkedIn is called, with messages a person can act on. Pure — no network, no database — so every rule is unit-tested.
//
// LinkedIn's levels, and the Meta words they match:  campaign group (≈ Meta campaign) → campaign (≈ ad set: targeting,
// budget, schedule) → creative (≈ ad), which points at a company-page post (the ad's media, text and link).
//
// Version 1 supports Brand awareness, Website visits, Engagement and Video views (video only). Lead generation needs a
// Lead Gen Form, Website conversions a conversion, Job applicants a job — none of which this page sets up — so "Add ad"
// is disabled for them with the reason.

import { z } from "zod";

export const LI_SUPPORTED_OBJECTIVES = ["BRAND_AWARENESS", "WEBSITE_VISIT", "ENGAGEMENT", "VIDEO_VIEW"] as const;
export type LiSupportedObjective = (typeof LI_SUPPORTED_OBJECTIVES)[number];

export const isLiSupportedObjective = (o: string | null | undefined): o is LiSupportedObjective =>
  !!o && (LI_SUPPORTED_OBJECTIVES as readonly string[]).includes(o);

/** Why "Add ad" is off for a campaign (null = it is supported). The web app shows the same words. */
export function liUnsupportedObjectiveReason(objective: string | null | undefined): string | null {
  if (isLiSupportedObjective(objective)) return null;
  if (objective === "LEAD_GENERATION")
    return "Lead generation campaigns need a Lead Gen Form, which this page can't set up yet. Create the ad in Campaign Manager, or use a Brand awareness, Website visits, Engagement or Video views campaign.";
  if (objective === "WEBSITE_CONVERSION") return "Website conversion campaigns need a conversion set up in Campaign Manager. Create the ad there.";
  if (objective === "JOB_APPLICANT") return "Job applicant campaigns need a LinkedIn job post. Create the ad in Campaign Manager.";
  return "Only Brand awareness, Website visits, Engagement and Video views campaigns can get ads here. Create this one's ads in Campaign Manager.";
}

/**
 * How each objective is bid. Default = LinkedIn's automated bid ("maximum delivery"), so no bid amount is needed.
 * With a bid amount the campaign uses a manual bid of that amount instead (cost type below, optimization NONE).
 * UNVERIFIED against a real account: if LinkedIn asks for a bid on an objective, enter one in the wizard.
 */
export const BIDDING: Record<LiSupportedObjective, { costType: "CPM" | "CPC" | "CPV"; optimizationTargetType: string; manualCostType: "CPM" | "CPC" | "CPV" }> = {
  BRAND_AWARENESS: { costType: "CPM", optimizationTargetType: "MAX_IMPRESSION", manualCostType: "CPM" },
  WEBSITE_VISIT: { costType: "CPC", optimizationTargetType: "MAX_CLICK", manualCostType: "CPC" },
  ENGAGEMENT: { costType: "CPM", optimizationTargetType: "MAX_CLICK", manualCostType: "CPC" },
  VIDEO_VIEW: { costType: "CPV", optimizationTargetType: "MAX_VIDEO_VIEW", manualCostType: "CPV" },
};

/** Call-to-action labels LinkedIn accepts on sponsored posts. */
export const LI_CTA_TYPES = ["LEARN_MORE", "SIGN_UP", "REGISTER", "DOWNLOAD", "REQUEST_DEMO", "SUBSCRIBE", "APPLY", "JOIN", "ATTEND", "VIEW_QUOTE"] as const;

/** Ad language (LinkedIn interface locale): who sees the ad, and the campaign's locale. */
export const LI_LOCALES = [
  { value: "en_US", label: "English" },
  { value: "hi_IN", label: "Hindi" },
  { value: "fr_FR", label: "French" },
  { value: "de_DE", label: "German" },
  { value: "es_ES", label: "Spanish" },
  { value: "pt_BR", label: "Portuguese" },
  { value: "it_IT", label: "Italian" },
  { value: "nl_NL", label: "Dutch" },
  { value: "ar_AE", label: "Arabic" },
  { value: "ja_JP", label: "Japanese" },
  { value: "zh_CN", label: "Chinese (Simplified)" },
] as const;
const LOCALE_VALUES = LI_LOCALES.map((l) => l.value) as [string, ...string[]];

/** The targeting facets the wizard searches (LinkedIn's typeahead) and the URN each value has. */
export const LI_FACETS = {
  locations: { facet: "urn:li:adTargetingFacet:locations", urn: /^urn:li:geo:\d{1,20}$/ },
  titles: { facet: "urn:li:adTargetingFacet:titles", urn: /^urn:li:title:\d{1,20}$/ },
  industries: { facet: "urn:li:adTargetingFacet:industries", urn: /^urn:li:industry:\d{1,20}$/ },
} as const;
export type LiFacet = keyof typeof LI_FACETS;
const LOCALE_FACET = "urn:li:adTargetingFacet:interfaceLocales";

/** Limits for the ad's text (LinkedIn single image / video ads). */
export const LI_TEXT_MAX = 600;
export const LI_HEADLINE_MAX = 200;

const DAY_MS = 24 * 60 * 60_000;
const digits = (what: string) => z.string().regex(/^\d{1,30}$/, `Invalid ${what} id`);
const isoTime = z.string().datetime({ offset: true, message: "Use a full date and time" });

const urnList = (facet: LiFacet, label: string, max: number) =>
  z
    .array(z.string().regex(LI_FACETS[facet].urn, `Invalid ${label}`))
    .max(max, `At most ${max} ${label}s`)
    .refine((l) => new Set(l).size === l.length, `A ${label} is listed twice`);

export const targetingInput = z.object({
  locations: urnList("locations", "location", 50).refine((l) => l.length > 0, "Pick at least one location"),
  language: z.enum(LOCALE_VALUES, { errorMap: () => ({ message: "Pick a language" }) }),
  titles: urnList("titles", "job title", 100).default([]),
  industries: urnList("industries", "industry", 100).default([]),
});
export type TargetingInput = z.infer<typeof targetingInput>;

const newGroup = z.object({ mode: z.literal("new"), name: z.string().trim().min(1, "Name the campaign group").max(200) });
const existingGroup = z.object({ mode: z.literal("existing"), id: digits("campaign group") });

const newCampaignObject = z.object({
  mode: z.literal("new"),
  group: z.discriminatedUnion("mode", [newGroup, existingGroup]),
  name: z.string().trim().min(1, "Name the campaign").max(200),
  objective: z.enum(LI_SUPPORTED_OBJECTIVES, { errorMap: () => ({ message: "Pick Brand awareness, Website visits, Engagement or Video views" }) }),
  dailyBudget: z.number({ required_error: "Set a daily budget" }).positive("Daily budget must be more than 0").max(1_000_000),
  /** Optional manual bid (account currency). Empty = LinkedIn's automated bid. */
  bidAmount: z.number().positive("Bid must be more than 0").max(100_000).optional().nullable(),
  startTime: isoTime.optional().nullable(),
  endTime: z.string({ required_error: "Pick an end date" }).datetime({ offset: true, message: "Pick an end date (full date and time)" }),
  targeting: targetingInput,
});

/** Start not in the past; end date in the future and at least 24 hours after the start. */
function checkSchedule(v: { startTime?: string | null; endTime: string }, ctx: z.RefinementCtx, path: (string | number)[]) {
  const now = Date.now();
  const start = v.startTime ? Date.parse(v.startTime) : now;
  if (v.startTime && start < now - 5 * 60_000) ctx.addIssue({ code: "custom", path: [...path, "startTime"], message: "Start is in the past" });
  const end = Date.parse(v.endTime);
  if (end <= now) ctx.addIssue({ code: "custom", path: [...path, "endTime"], message: "End date is in the past" });
  else if (end - start < DAY_MS) ctx.addIssue({ code: "custom", path: [...path, "endTime"], message: "End date must be at least 24 hours after the start" });
}

export const newCampaignInput = newCampaignObject.superRefine((v, ctx) => checkSchedule(v, ctx, []));
export type NewCampaignInput = z.infer<typeof newCampaignObject>;

export const existingCampaignInput = z.object({ mode: z.literal("existing"), id: digits("campaign") });
export const campaignInput = z.discriminatedUnion("mode", [newCampaignObject, existingCampaignInput]);
export type CampaignInput = z.infer<typeof campaignInput>;

export const mediaInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("image"), urn: z.string().regex(/^urn:li:image:[A-Za-z0-9_-]{4,100}$/, "Invalid image") }),
  z.object({ kind: z.literal("video"), urn: z.string().regex(/^urn:li:video:[A-Za-z0-9_-]{4,100}$/, "Invalid video") }),
]);
export type MediaInput = z.infer<typeof mediaInput>;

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
  }, "Destination link must be a full https:// address");

/**
 * A post a creative can point at: urn:li:share:… or urn:li:ugcPost:…, as typed or inside a pasted URL (encoded or
 * not). Activity URNs (urn:li:activity:…) are NOT accepted: LinkedIn doesn't take them for ads. null = not usable.
 */
export function parsePostUrn(input: string): string | null {
  let text = input.trim();
  try {
    text = decodeURIComponent(text);
  } catch {
    /* keep as typed */
  }
  const m = /urn:li:(share|ugcPost):(\d{1,30})/.exec(text);
  return m ? `urn:li:${m[1]}:${m[2]}` : null;
}

export const newPostInput = z.object({
  mode: z.literal("new"),
  commentary: z.string().trim().min(1, "Write the ad text").max(LI_TEXT_MAX, `Ad text is at most ${LI_TEXT_MAX} characters`),
  headline: z.string().trim().min(1, "Write a headline").max(LI_HEADLINE_MAX, `Headline is at most ${LI_HEADLINE_MAX} characters`),
  link: httpsLink,
  callToAction: z.enum(LI_CTA_TYPES),
  media: mediaInput,
});
export type NewPostInput = z.infer<typeof newPostInput>;

export const existingPostInput = z.object({
  mode: z.literal("existing"),
  urn: z
    .string()
    .max(2000)
    .transform((s, ctx) => {
      const urn = parsePostUrn(s);
      if (!urn) {
        ctx.addIssue({ code: "custom", message: "Paste a post URN (urn:li:share:… or urn:li:ugcPost:…) or a post link that contains one. Activity links (urn:li:activity:…) can't be used for ads." });
        return z.NEVER;
      }
      return urn;
    }),
});
export const postInput = z.discriminatedUnion("mode", [newPostInput, existingPostInput]);
export type PostInput = z.infer<typeof postInput>;

/** The wizard's one-shot "Create ad": [group] → [campaign] → [post] → creative, everything DRAFT. */
export const buildInput = z
  .object({
    adName: z.string().trim().min(1, "Name the ad").max(200),
    campaign: campaignInput,
    post: postInput,
  })
  .superRefine((v, ctx) => {
    if (v.campaign.mode === "new") checkSchedule(v.campaign, ctx, ["campaign"]);
  });
export type BuildInput = z.infer<typeof buildInput>;

/** Publishing starts spending: the body must say so in as many words. */
export const publishInput = z.object({
  confirmSpend: z.literal(true, { errorMap: () => ({ message: "Confirm that publishing will start spending" }) }),
});

/** Rules that need both the campaign's objective and the post: checked before anything is created. */
export function crossCheck(objective: string | null, post: PostInput): string | null {
  if (!isLiSupportedObjective(objective)) return liUnsupportedObjectiveReason(objective);
  if (objective === "VIDEO_VIEW" && post.mode === "new" && post.media.kind !== "video") return "Video views campaigns need a video ad.";
  return null;
}

/** LinkedIn targetingCriteria: every chosen facet must match (AND); values inside one facet are alternatives (OR). */
export function targetingCriteriaFor(t: TargetingInput) {
  const and: Array<{ or: Record<string, string[]> }> = [
    { or: { [LI_FACETS.locations.facet]: t.locations } },
    { or: { [LOCALE_FACET]: [`urn:li:locale:${t.language}`] } },
  ];
  if (t.titles.length) and.push({ or: { [LI_FACETS.titles.facet]: t.titles } });
  if (t.industries.length) and.push({ or: { [LI_FACETS.industries.facet]: t.industries } });
  return { include: { and } };
}

/** The campaign's locale from the ad language: en_US → { country: "US", language: "en" }. */
export function campaignLocale(language: string) {
  const [lang, country] = language.split("_");
  return { country: country ?? "US", language: lang ?? "en" };
}

export interface TargetingSummary {
  hasTargeting: boolean;
  /** facet name (locations, titles, …) → how many values */
  facets: Record<string, number>;
}

/** What an existing campaign targets (read-only in the wizard). No locations = no real targeting yet. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function summarizeTargeting(criteria: any): TargetingSummary {
  const facets: Record<string, number> = {};
  const and: unknown[] = Array.isArray(criteria?.include?.and) ? criteria.include.and : [];
  for (const clause of and) {
    const or = (clause as { or?: Record<string, unknown> })?.or ?? {};
    for (const [facet, values] of Object.entries(or)) {
      const name = facet.split(":").pop() ?? facet;
      facets[name] = (facets[name] ?? 0) + (Array.isArray(values) ? values.length : 0);
    }
  }
  return { hasTargeting: (facets.locations ?? 0) > 0, facets };
}

/** Whole days the campaign can run (rounded up): the "total possible spend" multiplier. */
export function runDays(startMs: number, endMs: number): number {
  return Math.max(1, Math.ceil((endMs - startMs) / DAY_MS));
}

/** LinkedIn's creative state → what the Ads section shows. */
export type LiReviewState = "draft" | "in_review" | "active" | "rejected" | "paused" | "issues" | "archived" | "unknown";
export function liReviewStateOf(c: { intendedStatus?: string | null; reviewStatus?: string | null; isServing?: boolean | null; holdReasons?: string[] }): LiReviewState {
  const intended = c.intendedStatus ?? "";
  if (["ARCHIVED", "CANCELED", "PENDING_DELETION", "REMOVED"].includes(intended)) return "archived";
  if (c.reviewStatus === "REJECTED") return "rejected";
  if (c.reviewStatus === "PENDING" || c.reviewStatus === "NEEDS_REVIEW") return "in_review";
  if (intended === "DRAFT") return "draft";
  if (intended === "PAUSED") return "paused";
  if (intended === "ACTIVE") return c.isServing === false && (c.holdReasons?.length ?? 0) > 0 ? "issues" : "active";
  return "unknown";
}

/** LinkedIn's reason codes (BAD_LANDING_PAGE, CAMPAIGN_GROUP_DRAFT, …) → "Bad landing page". */
export function reasonLines(codes: unknown): string[] {
  const list = Array.isArray(codes) ? codes : [];
  const out = list
    .map((c) => (typeof c === "string" ? c : typeof (c as { reason?: unknown })?.reason === "string" ? (c as { reason: string }).reason : ""))
    .filter(Boolean)
    .map((c) => {
      const words = c.toLowerCase().replace(/_/g, " ").trim();
      return words.charAt(0).toUpperCase() + words.slice(1);
    });
  return [...new Set(out)].slice(0, 10);
}
