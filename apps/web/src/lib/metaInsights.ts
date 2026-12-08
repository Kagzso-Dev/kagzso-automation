import { useQuery } from "@tanstack/react-query";
import { api, ApiError } from "./api";

// Meta Ads → Insights (ENABLE_AUTOMATION + ENABLE_META_ADS_PAGE + ENABLE_META_INSIGHTS, admins only). READ-ONLY.
// The switch is read from GET /api/automation/meta-insights/config: 404 (off) or 403 (not an admin) = off — then
// the Meta Ads page shows no "Insights" button and the address goes to the Dashboard.

export const META_INSIGHTS_API = "/api/automation/meta-insights";
export const META_INSIGHTS_PATH = "/automation/meta-ads/insights";

export interface MetaInsightsConfig {
  enabled: true;
  maxRangeDays: number;
  cacheMinutes: number;
}

/** On only for admins with all three switches on. `allowed` false = never asks the API. */
export function useMetaInsights(allowed: boolean): { loading: boolean; enabled: boolean; config: MetaInsightsConfig | null } {
  const q = useQuery({
    queryKey: ["automation", "meta-insights", "config"],
    queryFn: () => api<MetaInsightsConfig>(`${META_INSIGHTS_API}/config`),
    enabled: allowed,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const config = allowed && q.data?.enabled ? q.data : null;
  return { loading: allowed && q.isLoading, enabled: !!config, config };
}

export type RangeKey = "today" | "7d" | "30d" | "custom";
export interface Range {
  key: RangeKey;
  since?: string;
  until?: string;
}
export type EntityLevel = "campaign" | "adset" | "ad";
export type BreakdownKey = "age_gender" | "region" | "placement" | "device";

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

export interface Freshness {
  cachedAt: string;
  stale: boolean;
  staleReason: string | null;
}

export interface Overview extends Freshness {
  account: { id: string; name: string | null; currency: string | null; timezone: string | null; status: number | null };
  range: { key: RangeKey; label: string; since: string | null; until: string | null };
  scopeId: string | null;
  totals: Metrics | null;
  daily: { date: string; metrics: Metrics }[];
}

export interface Breakdown extends Freshness {
  by: BreakdownKey;
  rows: { label: string; group: string | null; metrics: Metrics }[];
  truncated: boolean;
}

export type ReviewState = "in_review" | "active" | "rejected" | "paused" | "issues" | "archived" | "unknown";
export interface Entity {
  id: string;
  level: EntityLevel;
  name: string;
  status: string | null;
  effectiveStatus: string | null;
  reviewState: ReviewState;
  feedback: string[];
  issues: string[];
  createdTime: string | null;
  endTime: string | null;
  campaignId: string | null;
  campaignName: string | null;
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

export interface WhatsAppLeads extends Freshness {
  available: boolean;
  note: string | null;
  ads: { adId: string; conversations: number; firstAt: string | null; lastAt: string | null }[];
  window: { from: string; to: string };
}

/** The query string for a range (+ extra params). */
export function rangeParams(r: Range, extra: Record<string, string | undefined> = {}): string {
  const p = new URLSearchParams({ range: r.key });
  if (r.key === "custom") {
    if (r.since) p.set("since", r.since);
    if (r.until) p.set("until", r.until);
  }
  for (const [k, v] of Object.entries(extra)) if (v) p.set(k, v);
  return p.toString();
}

/** Days in a custom range, inclusive (NaN when a date is missing). */
export function rangeDays(since?: string, until?: string): number {
  if (!since || !until) return NaN;
  return Math.round((Date.parse(`${until}T00:00:00Z`) - Date.parse(`${since}T00:00:00Z`)) / 86_400_000) + 1;
}

/** Why a custom range can't be used yet (null = fine). */
export function customRangeProblem(since: string | undefined, until: string | undefined, maxDays: number): string | null {
  const days = rangeDays(since, until);
  if (Number.isNaN(days)) return "Pick a start and an end date.";
  if (days < 1) return "The end date is before the start date.";
  if (days > maxDays) return `Pick at most ${maxDays} days.`;
  return null;
}

/** Meta rejected the token: the server's message already says where to put a new one. */
export const isTokenProblem = (e: unknown) => e instanceof ApiError && e.status === 502 && /access token/i.test(e.message);

export const money = (v: number | null | undefined, currency: string | null) => {
  if (v === null || v === undefined) return "—";
  try {
    return new Intl.NumberFormat("en-IN", { style: "currency", currency: currency ?? "INR", maximumFractionDigits: 2 }).format(v);
  } catch {
    return `${v.toFixed(2)} ${currency ?? ""}`.trim();
  }
};
export const pct = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${v.toFixed(2)}%`);
