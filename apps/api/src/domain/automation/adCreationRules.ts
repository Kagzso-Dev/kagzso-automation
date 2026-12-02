// Ad creation rules (Instagram Automation, ENABLE_AD_CREATION): what can be created, checked BEFORE Meta is called,
// with messages a person can act on. Pure — no network, no database — so every rule is unit-tested on its own.
//
// Version 1 supports campaigns whose objective is Traffic, Awareness or Engagement. Leads / Sales / App promotion need
// an Instant Form, a Pixel or an app (not built yet), so "Add ad" is disabled for them with the reason.
// Placements are Instagram only: Feed, Stories, Reels.

import { z } from "zod";

export const SUPPORTED_OBJECTIVES = ["OUTCOME_TRAFFIC", "OUTCOME_AWARENESS", "OUTCOME_ENGAGEMENT"] as const;
export type SupportedObjective = (typeof SUPPORTED_OBJECTIVES)[number];

export const isSupportedObjective = (o: string | null | undefined): o is SupportedObjective =>
  !!o && (SUPPORTED_OBJECTIVES as readonly string[]).includes(o);

/** Why "Add ad" is off for a campaign (null = it is supported). */
export function unsupportedObjectiveReason(objective: string | null | undefined): string | null {
  if (isSupportedObjective(objective)) return null;
  if (objective === "OUTCOME_LEADS")
    return "Leads campaigns need an Instant Form or a website Pixel, which this page can't set up yet. Create the ad in Ads Manager, or use a Traffic, Awareness or Engagement campaign.";
  if (objective === "OUTCOME_SALES") return "Sales campaigns need a Pixel or catalog, which this page can't set up. Create the ad in Ads Manager.";
  if (objective === "OUTCOME_APP_PROMOTION") return "App promotion campaigns need an app, which this page can't set up. Create the ad in Ads Manager.";
  return "Only Traffic, Awareness and Engagement campaigns can get ads here. Create this one's ads in Ads Manager.";
}

export interface GoalRule {
  value: string;
  label: string;
  billing: readonly string[];
  /** Ad set destination_type Meta expects for this goal (none for awareness goals). */
  destinationType?: string;
  /** The goal needs a video (ThruPlay). */
  videoOnly?: boolean;
}

export const GOALS: Record<SupportedObjective, readonly GoalRule[]> = {
  OUTCOME_TRAFFIC: [
    { value: "LINK_CLICKS", label: "Link clicks", billing: ["IMPRESSIONS", "LINK_CLICKS"], destinationType: "WEBSITE" },
    { value: "LANDING_PAGE_VIEWS", label: "Landing page views", billing: ["IMPRESSIONS"], destinationType: "WEBSITE" },
    { value: "REACH", label: "Daily unique reach", billing: ["IMPRESSIONS"], destinationType: "WEBSITE" },
    { value: "IMPRESSIONS", label: "Impressions", billing: ["IMPRESSIONS"], destinationType: "WEBSITE" },
  ],
  OUTCOME_AWARENESS: [
    { value: "REACH", label: "Reach", billing: ["IMPRESSIONS"] },
    { value: "IMPRESSIONS", label: "Impressions", billing: ["IMPRESSIONS"] },
    { value: "THRUPLAY", label: "ThruPlay (video views)", billing: ["IMPRESSIONS", "THRUPLAY"], videoOnly: true },
  ],
  OUTCOME_ENGAGEMENT: [
    { value: "POST_ENGAGEMENT", label: "Post engagement", billing: ["IMPRESSIONS"], destinationType: "ON_POST" },
    { value: "THRUPLAY", label: "ThruPlay (video views)", billing: ["IMPRESSIONS", "THRUPLAY"], destinationType: "ON_VIDEO", videoOnly: true },
  ],
};

export function goalRule(objective: SupportedObjective, goal: string): GoalRule | undefined {
  return GOALS[objective].find((g) => g.value === goal);
}

/** The wizard's placement names → Meta's instagram_positions. */
export const POSITIONS = { feed: "stream", stories: "story", reels: "reels" } as const;
export type Position = keyof typeof POSITIONS;

export const CTA_TYPES = ["LEARN_MORE", "SHOP_NOW", "SIGN_UP", "BOOK_NOW", "CONTACT_US", "DOWNLOAD", "GET_QUOTE", "APPLY_NOW", "SUBSCRIBE", "ORDER_NOW"] as const;

// Meta keeps budgets in the currency's smallest unit; these currencies have no minor unit there (offset 1).
// (Same list as services/automation/metaAds.ts, which this feature doesn't change.)
const OFFSET_1 = new Set(["CLP", "COP", "CRC", "HUF", "ISK", "IDR", "JPY", "KRW", "PYG", "TWD", "VND"]);
export const budgetOffset = (currency: string | null) => (currency && OFFSET_1.has(currency) ? 1 : 100);

export const AGE_MIN = 18;
export const AGE_MAX = 65;
const DAY_MS = 24 * 60 * 60_000;

const metaId = (what: string) => z.string().regex(/^\d{1,30}$/, `Invalid ${what} id`);
const isoTime = z
  .string()
  .datetime({ offset: true, message: "Use a full date and time" })
  .optional()
  .nullable();

export const adsetInput = z
  .object({
    campaignId: metaId("campaign"),
    name: z.string().trim().min(1, "Ad set name is required").max(200),
    /** Required only when the campaign has no budget of its own; refused when it has one. */
    dailyBudget: z.number().positive("Daily budget must be more than 0").max(1_000_000).optional().nullable(),
    startTime: isoTime,
    endTime: isoTime,
    countries: z
      .array(z.string().regex(/^[A-Z]{2}$/, "Countries are 2-letter codes, like IN or US"))
      .min(1, "Pick at least one country")
      .max(25, "At most 25 countries")
      .refine((c) => new Set(c).size === c.length, "A country is listed twice"),
    ageMin: z.number().int().min(AGE_MIN, `Minimum age is ${AGE_MIN}`).max(AGE_MAX),
    ageMax: z.number().int().min(AGE_MIN).max(AGE_MAX, `Maximum age is ${AGE_MAX} (65 means 65+)`),
    optimizationGoal: z.string().min(1, "Pick an optimization goal"),
    billingEvent: z.string().min(1, "Pick a billing event"),
    positions: z
      .array(z.enum(["feed", "stories", "reels"]))
      .min(1, "Pick at least one placement: Feed, Stories or Reels")
      .refine((p) => new Set(p).size === p.length, "A placement is listed twice"),
  })
  .superRefine((v, ctx) => {
    if (v.ageMin > v.ageMax) ctx.addIssue({ code: "custom", path: ["ageMin"], message: "Minimum age is above maximum age" });
    const start = v.startTime ? Date.parse(v.startTime) : Date.now();
    if (v.endTime) {
      const end = Date.parse(v.endTime);
      if (end <= Date.now()) ctx.addIssue({ code: "custom", path: ["endTime"], message: "End time is in the past" });
      else if (end - start < DAY_MS) ctx.addIssue({ code: "custom", path: ["endTime"], message: "End time must be at least 24 hours after the start" });
    }
  });
export type AdsetInput = z.infer<typeof adsetInput>;

const mediaItem = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("image"), hash: z.string().regex(/^[A-Za-z0-9_-]{6,64}$/, "Invalid image hash") }),
  z.object({ kind: z.literal("video"), videoId: metaId("video") }),
]);
export type MediaItem = z.infer<typeof mediaItem>;

const httpsLink = z
  .string()
  .trim()
  .max(1000)
  .refine((s) => {
    try {
      const u = new URL(s);
      return u.protocol === "https:" && u.hostname.includes(".");
    } catch {
      return false;
    }
  }, "Destination link must be a full https:// address");

export const creativeInput = z
  .object({
    name: z.string().trim().min(1, "Creative name is required").max(200),
    format: z.enum(["image", "video", "carousel"]),
    media: z.array(mediaItem).min(1, "Add an image or video").max(10, "A carousel has at most 10 cards"),
    primaryText: z.string().trim().min(1, "Primary text is required").max(2200, "Instagram captions are at most 2,200 characters"),
    headline: z.string().trim().min(1, "Headline is required").max(255),
    callToAction: z.enum(CTA_TYPES),
    link: httpsLink,
  })
  .superRefine((v, ctx) => {
    const images = v.media.filter((m) => m.kind === "image").length;
    const videos = v.media.length - images;
    if (v.format === "image" && !(images === 1 && videos === 0))
      ctx.addIssue({ code: "custom", path: ["media"], message: "A single-image ad has exactly one image" });
    if (v.format === "video" && !(videos === 1 && images === 0))
      ctx.addIssue({ code: "custom", path: ["media"], message: "A single-video ad has exactly one video" });
    if (v.format === "carousel" && (v.media.length < 2 || v.media.length > 10))
      ctx.addIssue({ code: "custom", path: ["media"], message: "A carousel has 2 to 10 cards" });
  });
export type CreativeInput = z.infer<typeof creativeInput>;

export const adInput = z.object({
  name: z.string().trim().min(1, "Ad name is required").max(200),
  adsetId: metaId("ad set"),
  creativeId: metaId("creative"),
  buildId: z.string().uuid().optional(),
});

/** The wizard's one-shot "Create ad": ad set → creative → ad, all PAUSED. */
export const buildInput = z.object({
  adName: z.string().trim().min(1, "Ad name is required").max(200),
  adset: adsetInput,
  creative: creativeInput,
});
export type BuildInput = z.infer<typeof buildInput>;

/** Publishing starts spending: the body must say so in as many words. */
export const publishInput = z.object({
  confirmSpend: z.literal(true, { errorMap: () => ({ message: "Confirm that publishing will start spending" }) }),
});

/** Rules that need the campaign (objective) and the media: checked before anything is created. */
export function crossCheck(objective: string | null, adset: AdsetInput, creative: CreativeInput | null): string | null {
  if (!isSupportedObjective(objective)) return unsupportedObjectiveReason(objective);
  const goal = goalRule(objective, adset.optimizationGoal);
  if (!goal) return `“${adset.optimizationGoal}” isn't an optimization goal for this campaign. Use one of: ${GOALS[objective].map((g) => g.label).join(", ")}.`;
  if (!goal.billing.includes(adset.billingEvent))
    return `Billing event “${adset.billingEvent}” doesn't work with ${goal.label}. Use: ${goal.billing.join(" or ")}.`;
  if (creative && goal.videoOnly && creative.format !== "video") return `${goal.label} needs a single-video ad.`;
  return null;
}

/** The ad set's targeting: Instagram only, the chosen positions, no Advantage+ audience expansion. */
export function targetingFor(adset: AdsetInput) {
  return {
    geo_locations: { countries: adset.countries },
    age_min: adset.ageMin,
    age_max: adset.ageMax,
    publisher_platforms: ["instagram"],
    instagram_positions: adset.positions.map((p) => POSITIONS[p]),
    targeting_automation: { advantage_audience: 0 },
  };
}

/** Meta's effective_status → what the Ads section shows. */
export type ReviewState = "in_review" | "active" | "rejected" | "paused" | "issues" | "archived" | "unknown";
export function reviewStateOf(effectiveStatus: string | null | undefined): ReviewState {
  switch (effectiveStatus) {
    case "IN_PROCESS":
    case "PENDING_REVIEW":
      return "in_review";
    case "ACTIVE":
      return "active";
    case "DISAPPROVED":
      return "rejected";
    case "PAUSED":
    case "ADSET_PAUSED":
    case "CAMPAIGN_PAUSED":
      return "paused";
    case "WITH_ISSUES":
    case "PENDING_BILLING_INFO":
      return "issues";
    case "ARCHIVED":
    case "DELETED":
      return "archived";
    default:
      return "unknown";
  }
}

/** Meta's ad_review_feedback ({ global: { "Reason": "text" }, placement_specific: {...} }) → readable lines. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function reviewFeedbackLines(feedback: any): string[] {
  const out: string[] = [];
  const add = (obj: unknown) => {
    if (!obj || typeof obj !== "object") return;
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof v === "string") out.push(v.trim() ? `${k}: ${v.trim()}` : k);
      else if (v && typeof v === "object") add(v);
    }
  };
  add(feedback?.global);
  add(feedback?.placement_specific);
  return [...new Set(out)].slice(0, 10);
}
