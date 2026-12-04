// "Meta Ads" page rules (ENABLE_META_ADS_PAGE): Facebook + Instagram placements, checked BEFORE Meta is called, with
// messages a person can act on. Pure — no network, no database.
//
// Reused unchanged from the Instagram ad creation rules (adCreationRules.ts): the supported objectives (Traffic,
// Awareness, Engagement) and their optimization goals / billing events, the creative rules (image / video / carousel,
// text, headline, call to action, https link), the publish confirmation, the review-state mapping.
// New here: Facebook placements next to Instagram's, a REQUIRED ad-set end date, and the new-or-existing campaign.
// Advantage+ (automatic) placements are never used: placements are always listed explicitly.

import { z } from "zod";
import {
  AGE_MAX,
  AGE_MIN,
  creativeInput,
  GOALS,
  goalRule,
  isSupportedObjective,
  SUPPORTED_OBJECTIVES,
  unsupportedObjectiveReason,
  type CreativeInput,
} from "./adCreationRules.js";

export { SUPPORTED_OBJECTIVES, GOALS, isSupportedObjective, unsupportedObjectiveReason };

/** The wizard's placement names → Meta's facebook_positions / instagram_positions. */
export const FB_POSITIONS = { feed: "feed", stories: "story", reels: "facebook_reels", video_feeds: "video_feeds", marketplace: "marketplace" } as const;
export const IG_POSITIONS = { feed: "stream", stories: "story", reels: "reels" } as const;
export type FbPosition = keyof typeof FB_POSITIONS;
export type IgPosition = keyof typeof IG_POSITIONS;

const DAY_MS = 24 * 60 * 60_000;
const metaId = (what: string) => z.string().regex(/^\d{1,30}$/, `Invalid ${what} id`);
const isoTime = z.string().datetime({ offset: true, message: "Use a full date and time" });

const uniq = <T>(l: T[]) => new Set(l).size === l.length;

const adsetObject = z.object({
  name: z.string().trim().min(1, "Ad set name is required").max(200),
  /** Required only when the campaign has no budget of its own; refused when it has one. */
  dailyBudget: z.number().positive("Daily budget must be more than 0").max(1_000_000).optional().nullable(),
  startTime: isoTime.optional().nullable(),
  endTime: z.string({ required_error: "Pick an end date" }).datetime({ offset: true, message: "Pick an end date (full date and time)" }),
  countries: z
    .array(z.string().regex(/^[A-Z]{2}$/, "Countries are 2-letter codes, like IN or US"))
    .min(1, "Pick at least one country")
    .max(25, "At most 25 countries")
    .refine(uniq, "A country is listed twice"),
  ageMin: z.number().int().min(AGE_MIN, `Minimum age is ${AGE_MIN}`).max(AGE_MAX),
  ageMax: z.number().int().min(AGE_MIN).max(AGE_MAX, `Maximum age is ${AGE_MAX} (65 means 65+)`),
  optimizationGoal: z.string().min(1, "Pick an optimization goal"),
  billingEvent: z.string().min(1, "Pick a billing event"),
  facebookPositions: z.array(z.enum(Object.keys(FB_POSITIONS) as [FbPosition, ...FbPosition[]])).max(5).refine(uniq, "A placement is listed twice").default([]),
  instagramPositions: z.array(z.enum(Object.keys(IG_POSITIONS) as [IgPosition, ...IgPosition[]])).max(3).refine(uniq, "A placement is listed twice").default([]),
});

/** Ages in order; at least one placement; end date in the future, ≥ 24 h after the start; start not in the past. */
function checkAdset(v: z.infer<typeof adsetObject>, ctx: z.RefinementCtx, path: (string | number)[]) {
  if (v.ageMin > v.ageMax) ctx.addIssue({ code: "custom", path: [...path, "ageMin"], message: "Minimum age is above maximum age" });
  if (v.facebookPositions.length + v.instagramPositions.length === 0)
    ctx.addIssue({ code: "custom", path: [...path, "facebookPositions"], message: "Pick at least one Facebook or Instagram placement" });
  const now = Date.now();
  const start = v.startTime ? Date.parse(v.startTime) : now;
  if (v.startTime && start < now - 5 * 60_000) ctx.addIssue({ code: "custom", path: [...path, "startTime"], message: "Start is in the past" });
  const end = Date.parse(v.endTime);
  if (end <= now) ctx.addIssue({ code: "custom", path: [...path, "endTime"], message: "End date is in the past" });
  else if (end - start < DAY_MS) ctx.addIssue({ code: "custom", path: [...path, "endTime"], message: "End date must be at least 24 hours after the start" });
}

export const metaAdsetInput = adsetObject.superRefine((v, ctx) => checkAdset(v, ctx, []));
export type MetaAdsetInput = z.infer<typeof adsetObject>;

const newCampaign = z.object({
  mode: z.literal("new"),
  name: z.string().trim().min(1, "Name the campaign").max(200),
  objective: z.enum(SUPPORTED_OBJECTIVES, { errorMap: () => ({ message: "Pick Traffic, Awareness or Engagement" }) }),
});
const existingCampaign = z.object({ mode: z.literal("existing"), id: metaId("campaign") });
export const metaCampaignInput = z.discriminatedUnion("mode", [newCampaign, existingCampaign]);
export type MetaCampaignInput = z.infer<typeof metaCampaignInput>;

/** The wizard's one-shot "Create ad": [campaign] → ad set → creative → ad, everything PAUSED. */
export const metaBuildInput = z
  .object({
    adName: z.string().trim().min(1, "Ad name is required").max(200),
    campaign: metaCampaignInput,
    adset: adsetObject,
    creative: creativeInput,
  })
  .superRefine((v, ctx) => checkAdset(v.adset, ctx, ["adset"]));
export type MetaBuildInput = z.infer<typeof metaBuildInput>;

/** Rules that need the objective, the ad set and the media: checked before anything is created. */
export function metaCrossCheck(objective: string | null, adset: MetaAdsetInput, creative: CreativeInput): string | null {
  if (!isSupportedObjective(objective)) return unsupportedObjectiveReason(objective);
  const goal = goalRule(objective, adset.optimizationGoal);
  if (!goal) return `“${adset.optimizationGoal}” isn't an optimization goal for this campaign. Use one of: ${GOALS[objective].map((g) => g.label).join(", ")}.`;
  if (!goal.billing.includes(adset.billingEvent)) return `Billing event “${adset.billingEvent}” doesn't work with ${goal.label}. Use: ${goal.billing.join(" or ")}.`;
  if (goal.videoOnly && creative.format !== "video") return `${goal.label} needs a single-video ad.`;
  if (adset.facebookPositions.includes("video_feeds") && creative.format !== "video") return "Facebook video feeds show videos only: remove that placement or use a video.";
  return null;
}

export const needsInstagram = (adset: Pick<MetaAdsetInput, "instagramPositions">) => adset.instagramPositions.length > 0;

/** The ad set's targeting: the chosen placements only (no Advantage+ placements or audience expansion). */
export function metaTargetingFor(adset: MetaAdsetInput) {
  const platforms = [...(adset.facebookPositions.length ? ["facebook"] : []), ...(adset.instagramPositions.length ? ["instagram"] : [])];
  return {
    geo_locations: { countries: adset.countries },
    age_min: adset.ageMin,
    age_max: adset.ageMax,
    publisher_platforms: platforms,
    ...(adset.facebookPositions.length ? { facebook_positions: adset.facebookPositions.map((p) => FB_POSITIONS[p]) } : {}),
    ...(adset.instagramPositions.length ? { instagram_positions: adset.instagramPositions.map((p) => IG_POSITIONS[p]) } : {}),
    targeting_automation: { advantage_audience: 0 },
  };
}

/** Whole days the ad set can run (rounded up): the "total possible spend" multiplier. */
export function runDays(startMs: number, endMs: number): number {
  return Math.max(1, Math.ceil((endMs - startMs) / DAY_MS));
}
