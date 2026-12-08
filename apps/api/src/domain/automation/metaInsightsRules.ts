// Meta Ads → Insights rules (ENABLE_META_INSIGHTS): the query a request may ask for, checked BEFORE Meta is called,
// and how Meta's insights rows become the numbers the page shows. Pure: no I/O.
//
//   range       today | 7d | 30d (Meta's own presets, in the ad account's time zone; 7d / 30d exclude today)
//               custom: since..until (YYYY-MM-DD), at most META_INSIGHTS_MAX_RANGE_DAYS days, not in the future
//   level       campaign | adset | ad   (the table: one row per campaign / ad set / ad)
//   id          optional: charts for only this campaign / ad set / ad (its digits); none = the whole ad account
//   breakdown   age_gender | region | placement | device
//
// Conversations = Meta's "messaging conversations started" action, 7-day attribution
// (onsite_conversion.messaging_conversation_started_7d). Cost per conversation = spend / conversations.

import { z } from "zod";
import { META_INSIGHTS_MAX_RANGE_DAYS } from "../../config/metaInsights.js";

export const RANGES = ["today", "7d", "30d", "custom"] as const;
export type RangeKey = (typeof RANGES)[number];
export const ENTITY_LEVELS = ["campaign", "adset", "ad"] as const;
export type EntityLevel = (typeof ENTITY_LEVELS)[number];
export const BREAKDOWNS = ["age_gender", "region", "placement", "device"] as const;
export type BreakdownKey = (typeof BREAKDOWNS)[number];

/** Meta's `breakdowns` parameter for each chart. */
export const META_BREAKDOWN: Record<BreakdownKey, string> = {
  age_gender: "age,gender",
  region: "region",
  placement: "publisher_platform,platform_position",
  device: "device_platform",
};

const PRESET: Record<Exclude<RangeKey, "custom">, string> = { today: "today", "7d": "last_7d", "30d": "last_30d" };

export const CONVERSATION_ACTION = "onsite_conversion.messaging_conversation_started_7d";

/** The insights fields every request asks for (all read-only metrics). */
export const INSIGHT_FIELDS = ["impressions", "reach", "frequency", "clicks", "inline_link_clicks", "spend", "cpc", "ctr", "cpm", "actions"] as const;

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-01");
const DAY_MS = 24 * 3_600_000;
const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`);

export const rangeQuery = z
  .object({
    range: z.enum(RANGES).default("7d"),
    since: DATE.optional(),
    until: DATE.optional(),
  })
  .superRefine((q, ctx) => {
    if (q.range !== "custom") return;
    if (!q.since || !q.until) {
      ctx.addIssue({ code: "custom", path: ["since"], message: "A custom range needs a start and an end date." });
      return;
    }
    const s = dayMs(q.since);
    const u = dayMs(q.until);
    if (Number.isNaN(s) || Number.isNaN(u)) {
      ctx.addIssue({ code: "custom", path: ["since"], message: "Those aren't real dates." });
      return;
    }
    if (u < s) ctx.addIssue({ code: "custom", path: ["until"], message: "The end date is before the start date." });
    else if ((u - s) / DAY_MS + 1 > META_INSIGHTS_MAX_RANGE_DAYS)
      ctx.addIssue({ code: "custom", path: ["until"], message: `A custom range is at most ${META_INSIGHTS_MAX_RANGE_DAYS} days.` });
    // One day of slack: the ad account's time zone can be ahead of the server's.
    if (u > Date.now() + DAY_MS) ctx.addIssue({ code: "custom", path: ["until"], message: "The end date is in the future." });
  });
export type RangeQuery = z.infer<typeof rangeQuery>;

const ID = z.string().regex(/^\d{1,30}$/, "Invalid id");

export const overviewQuery = z.object({ id: ID.optional(), refresh: z.enum(["0", "1"]).optional() }).and(rangeQuery);
export const breakdownQuery = z
  .object({ by: z.enum(BREAKDOWNS), id: ID.optional(), refresh: z.enum(["0", "1"]).optional() })
  .and(rangeQuery);
export const entitiesQuery = z
  .object({ level: z.enum(ENTITY_LEVELS).default("campaign"), refresh: z.enum(["0", "1"]).optional() })
  .and(rangeQuery);
export const leadsQuery = z.object({ refresh: z.enum(["0", "1"]).optional() }).and(rangeQuery);

/** Meta's date parameters for a checked range: a preset, or an explicit time_range. */
export function metaDateParams(q: RangeQuery): Record<string, string> {
  if (q.range === "custom") return { time_range: JSON.stringify({ since: q.since, until: q.until }) };
  return { date_preset: PRESET[q.range] };
}

/** Human label for a range ("Last 7 days (not today)"). */
export function rangeLabel(q: RangeQuery): string {
  if (q.range === "custom") return `${q.since} – ${q.until}`;
  return q.range === "today" ? "Today" : q.range === "7d" ? "Last 7 days (not today)" : "Last 30 days (not today)";
}

/**
 * The date window in UTC for the WhatsApp count (Meta's presets are in the ad account's time zone; this is the
 * nearest server-side equivalent, so the label on the page says "approximately").
 */
export function utcWindow(q: RangeQuery, now = new Date()): { from: Date; to: Date } {
  const startOfToday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (q.range === "custom") return { from: new Date(dayMs(q.since!)), to: new Date(dayMs(q.until!) + DAY_MS) };
  if (q.range === "today") return { from: new Date(startOfToday), to: new Date(startOfToday + DAY_MS) };
  const days = q.range === "7d" ? 7 : 30;
  return { from: new Date(startOfToday - days * DAY_MS), to: new Date(startOfToday) };
}

/* ------------------------------------------------------------------ rows → numbers */

export interface Metrics {
  spend: number;
  impressions: number;
  reach: number | null;
  frequency: number | null;
  clicks: number;
  linkClicks: number;
  cpc: number | null;
  ctr: number | null;
  cpm: number | null;
  conversations: number;
  costPerConversation: number | null;
}

const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const round = (n: number, places = 2) => Math.round(n * 10 ** places) / 10 ** places;

/** The value of one action type in Meta's `actions` list (0 when absent). */
export function actionValue(actions: unknown, type: string): number {
  if (!Array.isArray(actions)) return 0;
  const hit = actions.find((a) => a && typeof a === "object" && (a as { action_type?: unknown }).action_type === type) as { value?: unknown } | undefined;
  return num(hit?.value) ?? 0;
}

export const costPer = (spend: number, count: number): number | null => (count > 0 ? round(spend / count) : null);

/** One Meta insights row → the page's numbers. Missing values are 0 (counts) or null (rates). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function metricsOf(row: any): Metrics {
  const spend = num(row?.spend) ?? 0;
  const conversations = actionValue(row?.actions, CONVERSATION_ACTION);
  return {
    spend: round(spend),
    impressions: num(row?.impressions) ?? 0,
    reach: num(row?.reach),
    frequency: num(row?.frequency) === null ? null : round(num(row?.frequency)!),
    clicks: num(row?.clicks) ?? 0,
    linkClicks: num(row?.inline_link_clicks) ?? 0,
    cpc: num(row?.cpc) === null ? null : round(num(row?.cpc)!),
    ctr: num(row?.ctr) === null ? null : round(num(row?.ctr)!),
    cpm: num(row?.cpm) === null ? null : round(num(row?.cpm)!),
    conversations,
    costPerConversation: costPer(spend, conversations),
  };
}

export const EMPTY_METRICS: Metrics = metricsOf({});

/** Adds rows that can be added (spend, impressions, clicks, conversations); rates are worked out again from the sums. */
export function sumMetrics(list: Metrics[]): Metrics {
  const spend = list.reduce((s, m) => s + m.spend, 0);
  const impressions = list.reduce((s, m) => s + m.impressions, 0);
  const clicks = list.reduce((s, m) => s + m.clicks, 0);
  const linkClicks = list.reduce((s, m) => s + m.linkClicks, 0);
  const conversations = list.reduce((s, m) => s + m.conversations, 0);
  return {
    spend: round(spend),
    impressions,
    reach: null, // people can be counted in more than one row, so reach can't be added up
    frequency: null,
    clicks,
    linkClicks,
    cpc: clicks > 0 ? round(spend / clicks) : null,
    ctr: impressions > 0 ? round((clicks / impressions) * 100) : null,
    cpm: impressions > 0 ? round((spend / impressions) * 1000) : null,
    conversations,
    costPerConversation: costPer(spend, conversations),
  };
}

const PLATFORM: Record<string, string> = { facebook: "Facebook", instagram: "Instagram", audience_network: "Audience Network", messenger: "Messenger", threads: "Threads" };
const POSITION: Record<string, string> = {
  feed: "Feed",
  story: "Stories",
  instagram_stories: "Stories",
  facebook_stories: "Stories",
  reels: "Reels",
  instagram_reels: "Reels",
  facebook_reels: "Reels",
  facebook_reels_overlay: "Reels overlay",
  video_feeds: "Video feeds",
  marketplace: "Marketplace",
  search: "Search",
  right_hand_column: "Right column",
  instream_video: "In-stream video",
  instagram_explore: "Explore",
  instagram_explore_grid_home: "Explore home",
  instagram_profile_feed: "Profile feed",
  messenger_inbox: "Inbox",
  an_classic: "Native, banner & interstitial",
  rewarded_video: "Rewarded video",
};
const GENDER: Record<string, string> = { male: "Men", female: "Women", unknown: "Unknown" };
const DEVICE: Record<string, string> = { mobile_app: "Mobile app", mobile_web: "Mobile web", desktop: "Desktop" };
const title = (s: string) => s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

export interface BreakdownRow {
  /** The bar's label (age band, region, "Instagram · Reels", device). */
  label: string;
  /** Age × gender only: the gender, for grouped bars. */
  group: string | null;
  metrics: Metrics;
}

/** One breakdown row from Meta → a labelled bar. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function breakdownRowOf(by: BreakdownKey, row: any): BreakdownRow {
  const s = (v: unknown) => (typeof v === "string" && v ? v : "unknown");
  const metrics = metricsOf(row);
  switch (by) {
    case "age_gender":
      return { label: s(row?.age), group: GENDER[s(row?.gender)] ?? title(s(row?.gender)), metrics };
    case "region":
      return { label: s(row?.region) === "unknown" ? "Unknown" : s(row?.region), group: null, metrics };
    case "placement": {
      const p = PLATFORM[s(row?.publisher_platform)] ?? title(s(row?.publisher_platform));
      const pos = POSITION[s(row?.platform_position)] ?? title(s(row?.platform_position));
      return { label: `${p} · ${pos}`, group: null, metrics };
    }
    case "device":
      return { label: DEVICE[s(row?.device_platform)] ?? title(s(row?.device_platform)), group: null, metrics };
  }
}
