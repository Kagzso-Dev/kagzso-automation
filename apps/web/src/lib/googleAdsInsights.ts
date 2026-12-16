import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { GOOGLE_ADS_API, GOOGLE_ADS_PATH, money as googleMoney, type GoogleReviewState } from "./googleAds";

// Google Ads → Insights (ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS + ENABLE_GOOGLE_ADS_INSIGHTS, admins only). READ-ONLY.
// The switch is read from GET /api/automation/google-ads/insights/config: 404 (off) or 403 (not an admin) = off —
// then the Google Ads page shows no "Insights" card and the address goes to the Dashboard.

export const GOOGLE_INSIGHTS_API = `${GOOGLE_ADS_API}/insights`;
export const GOOGLE_INSIGHTS_PATH = `${GOOGLE_ADS_PATH}/insights`;

export interface GoogleInsightsConfig {
  enabled: true;
  maxRangeDays: number;
  cacheMinutes: number;
}

/** On only for admins with all three switches on. `allowed` false = never asks the API. */
export function useGoogleInsights(allowed: boolean): { loading: boolean; enabled: boolean; config: GoogleInsightsConfig | null } {
  const q = useQuery({
    queryKey: ["automation", "google-ads-insights", "config"],
    queryFn: () => api<GoogleInsightsConfig>(`${GOOGLE_INSIGHTS_API}/config`),
    enabled: allowed,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const config = allowed && q.data?.enabled ? q.data : null;
  return { loading: allowed && q.isLoading, enabled: !!config, config };
}

export type RangeKey = "7d" | "30d" | "90d" | "custom";
export interface Range {
  key: RangeKey;
  since?: string;
  until?: string;
}
export type EntityLevel = "campaign" | "adgroup" | "ad";

/** Money in the account's currency; `ctr` and `conversionRate` in percent. */
export interface Metrics {
  spend: number;
  impressions: number;
  clicks: number;
  ctr: number | null;
  cpc: number | null;
  conversions: number;
  costPerConversion: number | null;
  conversionRate: number | null;
}

export interface Freshness {
  cachedAt: string;
  stale: boolean;
  staleReason: string | null;
}

export interface Overview extends Freshness {
  account: { id: string; name: string | null; currency: string | null; timezone: string | null; status: string | null; testAccount: boolean };
  range: { key: RangeKey; label: string; since: string; until: string };
  scopeId: string | null;
  totals: Metrics | null;
  daily: { date: string; metrics: Metrics }[];
}

export interface Entity {
  id: string;
  level: EntityLevel;
  name: string;
  status: string | null;
  effectiveStatus: string | null;
  reviewState: GoogleReviewState;
  feedback: string[];
  issues: string[];
  createdTime: string | null;
  endTime: string | null;
  campaignId: string | null;
  campaignName: string | null;
  /** Google's ad group (the field has the same name as in Meta Insights). */
  adsetId: string | null;
  adsetName: string | null;
  metrics: Metrics | null;
}
export interface EntityList extends Freshness {
  level: EntityLevel;
  entities: Entity[];
  truncated: boolean;
  metricsError: string | null;
}

export type BreakdownKey = "device" | "location" | "keyword";
export interface Breakdown extends Freshness {
  by: BreakdownKey;
  rows: { label: string; group: null; metrics: Pick<Metrics, "spend" | "impressions" | "clicks" | "conversions"> }[];
  truncated: boolean;
}

export const money = (v: number | null | undefined, currency: string | null) => (v === null || v === undefined ? "—" : googleMoney(v, currency));

/* ------------------------------------------------------------------ table sorting */

export type SortKey = "name" | "status" | keyof Metrics;
export interface Sort {
  key: SortKey;
  desc: boolean;
}

/** Sorted copy; rows without a value stay at the bottom in both directions. */
export function sortEntities(list: Entity[], { key, desc }: Sort): Entity[] {
  const value = (e: Entity): string | number | null => (key === "name" ? e.name : key === "status" ? e.status : (e.metrics?.[key] ?? null));
  return [...list].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    const order = typeof x === "string" ? x.localeCompare(String(y)) : x - Number(y);
    return desc ? -order : order;
  });
}
