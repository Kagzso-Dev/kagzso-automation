// Google Ads → Insights rules (ENABLE_GOOGLE_ADS_INSIGHTS): the query a request may ask for, checked BEFORE Google is
// called, the GAQL text for it, and how Google's rows become the numbers the page shows. Pure: no I/O.
//
//   range       7d | 30d | 90d   full days up to yesterday, in the ad account's time zone (like Google's LAST_30_DAYS;
//                                Google has no 90-day preset, so every range is sent as explicit dates)
//               custom           since..until (YYYY-MM-DD), at most GOOGLE_INSIGHTS_MAX_RANGE_DAYS days, not in the future
//   level       account          totals + one point per day (the same shape as Meta Insights' overview)
//               campaign | adgroup | ad   one row each (the same shape as Meta Insights' entities)
//   by          device | location | keyword   the bar charts (the same shape as Meta Insights' breakdowns)
//   campaignId  optional: only this campaign
//
// The only text that reaches GAQL is two checked dates, one all-digits id, a fixed row limit, and location names
// (geoTargetConstants/<digits>) that Google itself sent.
// Google answers money in micros (1,000,000 = one unit of the account's currency) and rates as fractions (0.05 = 5%).

import { z } from "zod";
import { GOOGLE_INSIGHTS_MAX_RANGE_DAYS, GOOGLE_INSIGHTS_MAX_ROWS } from "../../config/googleAdsInsights.js";
import { fromMicros, googleReviewStateOf, policyLines, type GoogleReviewState } from "./googleAdsRules.js";

export const RANGES = ["7d", "30d", "90d", "custom"] as const;
export type RangeKey = (typeof RANGES)[number];
export const ENTITY_LEVELS = ["campaign", "adgroup", "ad"] as const;
export type EntityLevel = (typeof ENTITY_LEVELS)[number];
export const LEVELS = ["account", ...ENTITY_LEVELS] as const;

export const BREAKDOWNS = ["device", "location", "keyword"] as const;
export type BreakdownKey = (typeof BREAKDOWNS)[number];

const DAY_MS = 24 * 3_600_000;
const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`);
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** "2026-02-31" has the right form but isn't a day. */
const isRealDate = (d: string) => !Number.isNaN(dayMs(d)) && isoDay(dayMs(d)) === d;

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-01");

const queryFields = {
  campaignId: z.string().regex(/^\d{1,20}$/, "Invalid id").optional(),
  range: z.enum(RANGES).default("30d"),
  since: DATE.optional(),
  until: DATE.optional(),
  refresh: z.enum(["0", "1"]).optional(),
};
const checkRange = (q: { range: RangeKey; since?: string; until?: string }, ctx: z.RefinementCtx) => {
  if (q.range !== "custom") return;
  const issue = (path: "since" | "until", message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (!q.since || !q.until) return issue("since", "A custom range needs a start and an end date.");
  if (!isRealDate(q.since) || !isRealDate(q.until)) return issue("since", "Those aren't real dates.");
  const s = dayMs(q.since);
  const u = dayMs(q.until);
  if (u < s) issue("until", "The end date is before the start date.");
  else if ((u - s) / DAY_MS + 1 > GOOGLE_INSIGHTS_MAX_RANGE_DAYS) issue("until", `A custom range is at most ${GOOGLE_INSIGHTS_MAX_RANGE_DAYS} days.`);
  // One day of slack: the ad account's time zone can be ahead of the server's.
  if (u > Date.now() + DAY_MS) issue("until", "The end date is in the future.");
};
export const insightsQuery = z.object({ level: z.enum(LEVELS).default("account"), ...queryFields }).superRefine(checkRange);
export type InsightsQuery = z.infer<typeof insightsQuery>;
export const breakdownQuery = z.object({ by: z.enum(BREAKDOWNS), ...queryFields }).superRefine(checkRange);
export type BreakdownQuery = z.infer<typeof breakdownQuery>;
export type RangeQuery = Pick<InsightsQuery, "range" | "since" | "until">;

export interface DateWindow {
  since: string;
  until: string;
}

/** Today in the ad account's time zone (Google's segments.date is in it); UTC when the zone is unknown. */
export function todayIn(timeZone: string | null, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch {
    return isoDay(now.getTime());
  }
}

const DAYS: Record<Exclude<RangeKey, "custom">, number> = { "7d": 7, "30d": 30, "90d": 90 };

/** A checked range → first and last day, both included. Presets end yesterday. */
export function dateWindow(q: RangeQuery, today: string): DateWindow {
  if (q.range === "custom") return { since: q.since!, until: q.until! };
  return { since: isoDay(dayMs(today) - DAYS[q.range] * DAY_MS), until: isoDay(dayMs(today) - DAY_MS) };
}

/** Human label for a range ("Last 30 days (not today)"). */
export const rangeLabel = (q: RangeQuery): string => (q.range === "custom" ? `${q.since} – ${q.until}` : `Last ${DAYS[q.range]} days (not today)`);

/* ------------------------------------------------------------------ GAQL */

export const METRIC_FIELDS = [
  "metrics.impressions",
  "metrics.clicks",
  "metrics.ctr",
  "metrics.average_cpc",
  "metrics.cost_micros",
  "metrics.conversions",
  "metrics.cost_per_conversion",
  "metrics.conversions_from_interactions_rate",
] as const;

const between = (w: DateWindow) => `segments.date BETWEEN '${w.since}' AND '${w.until}'`;
const select = (fields: readonly string[], from: string, where: string[], tail = "") =>
  `SELECT ${fields.join(", ")} FROM ${from}${where.length ? ` WHERE ${where.join(" AND ")}` : ""}${tail ? ` ${tail}` : ""}`;
const overviewScope = (campaignId?: string) => ({ from: campaignId ? "campaign" : "customer", where: campaignId ? [`campaign.id = ${campaignId}`] : [] });

/** One row: the whole range added up by Google, for the account or one campaign. */
export function totalsGaql(w: DateWindow, campaignId?: string): string {
  const s = overviewScope(campaignId);
  return select(METRIC_FIELDS, s.from, [between(w), ...s.where]);
}

/** One row per day with delivery, for the account or one campaign. */
export function dailyGaql(w: DateWindow, campaignId?: string): string {
  const s = overviewScope(campaignId);
  return select(["segments.date", ...METRIC_FIELDS], s.from, [between(w), ...s.where], "ORDER BY segments.date");
}

const CAMPAIGN_NAME = ["campaign.id", "campaign.name", "campaign.status"];
const ENTITY: Record<EntityLevel, { from: string; fields: string[]; status: string[]; order: string }> = {
  campaign: { from: "campaign", fields: [...CAMPAIGN_NAME, "campaign.end_date_time"], status: ["campaign.status"], order: "campaign.id" },
  adgroup: { from: "ad_group", fields: ["ad_group.id", "ad_group.name", "ad_group.status", ...CAMPAIGN_NAME], status: ["ad_group.status", "campaign.status"], order: "ad_group.id" },
  ad: {
    from: "ad_group_ad",
    fields: [
      "ad_group_ad.ad.id",
      "ad_group_ad.ad.name",
      "ad_group_ad.ad.responsive_search_ad.headlines",
      "ad_group_ad.status",
      "ad_group_ad.policy_summary.approval_status",
      "ad_group_ad.policy_summary.review_status",
      "ad_group_ad.policy_summary.policy_topic_entries",
      "ad_group.id",
      "ad_group.name",
      ...CAMPAIGN_NAME,
    ],
    status: ["ad_group_ad.status", "ad_group.status", "campaign.status"],
    order: "ad_group_ad.ad.id",
  },
};
const onlyCampaign = (campaignId?: string) => (campaignId ? [`campaign.id = ${campaignId}`] : []);
/** One more than the table shows, so that "there are more" is known. */
const LIMIT = `LIMIT ${GOOGLE_INSIGHTS_MAX_ROWS + 1}`;

/** Every campaign / ad group / ad that isn't removed, newest first (no numbers). */
export function entityListGaql(level: EntityLevel, campaignId?: string): string {
  const e = ENTITY[level];
  return select(e.fields, e.from, [...e.status.map((s) => `${s} != 'REMOVED'`), ...onlyCampaign(campaignId)], `ORDER BY ${e.order} DESC ${LIMIT}`);
}

/** The numbers per campaign / ad group / ad, biggest spend first — removed ones too, so rows add up to the totals. */
export function entityMetricsGaql(level: EntityLevel, w: DateWindow, campaignId?: string): string {
  const e = ENTITY[level];
  return select([...e.fields, ...METRIC_FIELDS], e.from, [between(w), ...onlyCampaign(campaignId)], `ORDER BY metrics.cost_micros DESC ${LIMIT}`);
}

/** The bar charts only need numbers that can be added up. */
const SUM_FIELDS = ["metrics.impressions", "metrics.clicks", "metrics.cost_micros", "metrics.conversions"];
const MOST_SEEN = `ORDER BY metrics.impressions DESC ${LIMIT}`;

/** Results by device, by state / region (where the searcher was, or was interested in), or by keyword. */
export function breakdownGaql(by: BreakdownKey, w: DateWindow, campaignId?: string): string {
  const where = [between(w), ...onlyCampaign(campaignId)];
  switch (by) {
    case "device":
      return select(["segments.device", ...SUM_FIELDS], overviewScope(campaignId).from, where);
    case "location":
      // A campaign isn't part of geographic_view itself: GAQL wants campaign.id selected when it is filtered on.
      return select(["segments.geo_target_region", ...(campaignId ? ["campaign.id"] : []), ...SUM_FIELDS], "geographic_view", where, MOST_SEEN);
    case "keyword":
      return select(["ad_group_criterion.keyword.text", "ad_group_criterion.keyword.match_type", ...SUM_FIELDS], "keyword_view", where, MOST_SEEN);
  }
}

const GEO = /^geoTargetConstants\/\d{1,12}$/;
/** The names of locations Google sent as geoTargetConstants/<digits>; null when there are none to look up. */
export function locationNamesGaql(resourceNames: string[]): string | null {
  const ok = [...new Set(resourceNames)].filter((n) => GEO.test(n));
  return ok.length ? select(["geo_target_constant.resource_name", "geo_target_constant.name"], "geo_target_constant", [`geo_target_constant.resource_name IN (${ok.map((n) => `'${n}'`).join(", ")})`]) : null;
}

/* ------------------------------------------------------------------ rows → numbers */

export interface Metrics {
  /** Account currency. */
  spend: number;
  impressions: number;
  clicks: number;
  /** Percent (5 = 5%). */
  ctr: number | null;
  /** Average cost per click, account currency. */
  cpc: number | null;
  conversions: number;
  costPerConversion: number | null;
  /** Percent of interactions (clicks, for Search) that became conversions. */
  conversionRate: number | null;
}

const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const round = (n: number) => Math.round(n * 100) / 100;

/** Google's micros → the account's currency, to two decimals ("125500000" → 125.5). Missing = null. */
export const microsToCurrency = (micros: unknown): number | null => {
  const v = fromMicros(num(micros));
  return v === null ? null : round(v);
};
/** Google's fraction → percent, to two decimals (0.0333 → 3.33). Missing = null. */
export const fractionToPercent = (fraction: unknown): number | null => {
  const v = num(fraction);
  return v === null ? null : round(v * 100);
};

/** One row's `metrics` → the page's numbers. Missing counts are 0; a rate with nothing to divide by is null. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function metricsOf(m: any): Metrics {
  const impressions = num(m?.impressions) ?? 0;
  const clicks = num(m?.clicks) ?? 0;
  const conversions = round(num(m?.conversions) ?? 0);
  return {
    spend: microsToCurrency(m?.costMicros) ?? 0,
    impressions,
    clicks,
    ctr: impressions > 0 ? fractionToPercent(m?.ctr) : null,
    cpc: clicks > 0 ? microsToCurrency(m?.averageCpc) : null,
    conversions,
    costPerConversion: conversions > 0 ? microsToCurrency(m?.costPerConversion) : null,
    conversionRate: fractionToPercent(m?.conversionsFromInteractionsRate),
  };
}

/** Nothing happened: Google answers a row of zeros for an account without delivery. */
export const isEmpty = (m: Metrics) => m.spend === 0 && m.impressions === 0 && m.clicks === 0 && m.conversions === 0;

export interface DailyPoint {
  date: string;
  metrics: Metrics;
}

/** One point per day of the window; days Google left out (no delivery) are zeros. */
export function dailyPoints(rows: unknown[], w: DateWindow): DailyPoint[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const byDate = new Map((rows as any[]).map((r) => [r?.segments?.date, metricsOf(r?.metrics)]));
  const out: DailyPoint[] = [];
  for (let t = dayMs(w.since); t <= dayMs(w.until); t += DAY_MS) out.push({ date: isoDay(t), metrics: byDate.get(isoDay(t)) ?? metricsOf({}) });
  return out;
}

export interface BreakdownRow {
  label: string;
  group: null;
  metrics: Pick<Metrics, "spend" | "impressions" | "clicks" | "conversions">;
}

const DEVICE: Readonly<Record<string, string>> = { MOBILE: "Mobile", DESKTOP: "Computers", TABLET: "Tablets", CONNECTED_TV: "TV screens", OTHER: "Other" };
const MATCH: Readonly<Record<string, string>> = { BROAD: "broad", PHRASE: "phrase", EXACT: "exact" };

/** What one row is about, before locations are given their names. Null = the row can't be named. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function breakdownKeyOf(by: BreakdownKey, r: any): string | null {
  if (by === "device") return DEVICE[r?.segments?.device] ?? "Unknown";
  if (by === "location") return str(r?.segments?.geoTargetRegion) ?? "Unknown";
  const k = r?.adGroupCriterion?.keyword;
  const text = str(k?.text);
  return text ? `${text}${MATCH[k?.matchType] ? ` (${MATCH[k.matchType]})` : ""}` : null;
}

/** Google's rows → one bar each (the same device / region / keyword in several campaigns is added up), most seen first. */
export function breakdownRows(by: BreakdownKey, rows: unknown[], names: ReadonlyMap<string, string> = new Map()): BreakdownRow[] {
  const sums = new Map<string, { micros: number; impressions: number; clicks: number; conversions: number }>();
  for (const r of rows) {
    const key = breakdownKeyOf(by, r);
    if (key === null) continue;
    const label = by === "location" ? (names.get(key) ?? "Unknown") : key;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m = (r as any)?.metrics;
    const s = sums.get(label) ?? { micros: 0, impressions: 0, clicks: 0, conversions: 0 };
    s.micros += num(m?.costMicros) ?? 0;
    s.impressions += num(m?.impressions) ?? 0;
    s.clicks += num(m?.clicks) ?? 0;
    s.conversions += num(m?.conversions) ?? 0;
    sums.set(label, s);
  }
  return [...sums]
    .map(([label, s]) => ({ label, group: null, metrics: { spend: microsToCurrency(s.micros) ?? 0, impressions: s.impressions, clicks: s.clicks, conversions: round(s.conversions) } }))
    .filter((r) => r.metrics.impressions || r.metrics.clicks || r.metrics.spend || r.metrics.conversions)
    .sort((a, b) => b.metrics.impressions - a.metrics.impressions);
}

/** Same field names as Meta Insights' entities; `adset…` holds Google's ad group. */
export interface Entity {
  id: string;
  level: EntityLevel;
  name: string;
  status: string | null;
  effectiveStatus: string | null;
  reviewState: GoogleReviewState;
  feedback: string[];
  issues: string[];
  /** Google doesn't report a creation time. */
  createdTime: string | null;
  /** Campaigns only: the last day, YYYY-MM-DD. */
  endTime: string | null;
  campaignId: string | null;
  campaignName: string | null;
  adsetId: string | null;
  adsetName: string | null;
  /** Numbers for the chosen range; null = no delivery in it. */
  metrics: Metrics | null;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function entityOf(level: EntityLevel, r: any): Entity {
  const campaignStatus = str(r?.campaign?.status);
  const own = level === "campaign" ? r?.campaign : level === "adgroup" ? r?.adGroup : r?.adGroupAd;
  const id = str(level === "ad" ? own?.ad?.id : own?.id) ?? "";
  const status = str(own?.status);
  const policy = own?.policySummary;
  return {
    id,
    level,
    // Search ads have no name of their own: the first headline says which one it is.
    name: level === "ad" ? (str(own?.ad?.name) ?? str(own?.ad?.responsiveSearchAd?.headlines?.[0]?.text) ?? `Ad ${id}`) : (str(own?.name) ?? "(no name)"),
    status,
    effectiveStatus: status,
    reviewState:
      level === "ad"
        ? googleReviewStateOf({ adStatus: status, approvalStatus: str(policy?.approvalStatus), reviewStatus: str(policy?.reviewStatus), campaignStatus })
        : status === "ENABLED"
          ? "active"
          : googleReviewStateOf({ adStatus: status }),
    feedback: level === "ad" ? policyLines(policy?.policyTopicEntries) : [],
    issues: [],
    createdTime: null,
    endTime: level === "campaign" ? (str(own?.endDateTime)?.slice(0, 10) ?? null) : null,
    campaignId: level === "campaign" ? null : str(r?.campaign?.id),
    campaignName: level === "campaign" ? null : str(r?.campaign?.name),
    adsetId: level === "ad" ? str(r?.adGroup?.id) : null,
    adsetName: level === "ad" ? str(r?.adGroup?.name) : null,
    metrics: null,
  };
}

/** The list + the numbers → one row each, biggest spend first. A removed one appears only if it delivered in the range. */
export function mergeEntities(level: EntityLevel, listRows: unknown[], metricRows: unknown[]): { entities: Entity[]; truncated: boolean } {
  const key = (e: Entity) => `${e.adsetId ?? ""}~${e.id}`;
  const byKey = new Map<string, Entity>();
  for (const r of listRows) {
    const e = entityOf(level, r);
    if (e.id) byKey.set(key(e), e);
  }
  for (const r of metricRows) {
    const metrics = metricsOf((r as { metrics?: unknown } | null)?.metrics);
    const e = entityOf(level, r);
    if (!e.id || isEmpty(metrics)) continue;
    byKey.set(key(e), { ...(byKey.get(key(e)) ?? e), metrics });
  }
  const all = [...byKey.values()].sort((a, b) => (b.metrics?.spend ?? -1) - (a.metrics?.spend ?? -1));
  return { entities: all.slice(0, GOOGLE_INSIGHTS_MAX_ROWS), truncated: all.length > GOOGLE_INSIGHTS_MAX_ROWS };
}
