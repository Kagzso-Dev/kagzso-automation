import { useQuery } from "@tanstack/react-query";
import { api, ApiError } from "./api";

// The "Google Ads" page (Search campaigns; ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS, admins only). The switch is read from
// GET /api/automation/google-ads/config: 404 (flag off) or 403 (not an admin) = off — then there is no menu item and
// the address goes to the Dashboard.

export const GOOGLE_ADS_API = "/api/automation/google-ads";
export const GOOGLE_ADS_PATH = "/automation/google-ads";

export interface GoogleAdsConfig {
  enabled: true;
  languages: Array<{ value: string; label: string }>;
  matchTypes: string[];
  rsa: { headlinesMin: number; headlinesMax: number; headlineChars: number; descriptionsMin: number; descriptionsMax: number; descriptionChars: number; pathChars: number };
  keywords: { max: number; chars: number; words: number };
  warnDaily: Record<string, number>;
  credentialSettings: boolean;
}

/** On only for admins with both flags on. `allowed` false = never asks the API. */
export function useGoogleAds(allowed: boolean): { loading: boolean; enabled: boolean; config: GoogleAdsConfig | null } {
  const q = useQuery({
    queryKey: ["automation", "google-ads", "config"],
    queryFn: () => api<GoogleAdsConfig>(`${GOOGLE_ADS_API}/config`),
    enabled: allowed,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const config = allowed && q.data?.enabled ? q.data : null;
  return { loading: allowed && q.isLoading, enabled: !!config, config };
}

/** The menu item, with the Google mark (components/automation/BrandIcons, AdBrand). */
export const GOOGLE_ADS_NAV_ITEM = { to: GOOGLE_ADS_PATH, label: "Google Ads", icon: "campaigns" as const, brand: "google" as const };

/** Flag on: the Automation section gets "Google Ads" at the end. Off: `group` itself, untouched. */
export function withGoogleAdsItem<G extends { items: readonly object[] }>(group: G, on: boolean): G {
  return on ? ({ ...group, items: [...group.items, GOOGLE_ADS_NAV_ITEM] } as G) : group;
}

export type CheckState = "ok" | "warn" | "fail" | "untested";
export interface GoogleReadiness {
  ready: boolean;
  account: { name: string | null; currency: string | null; timeZone: string | null; testAccount: boolean } | null;
  checks: Array<{ id: string; label: string; state: CheckState; message: string }>;
}

export interface GoogleCampaign {
  id: string;
  name: string;
  status: string;
  state: "active" | "paused" | "ended" | "other";
  /** Read from the bidding type; "Other" when that doesn't say. */
  objective: string;
  network: string | null;
  dailyBudget: number | null;
  currency: string | null;
  endDate: string | null;
  spend: number | null;
  impressions: number | null;
  clicks: number | null;
  conversions: number | null;
  canPause: boolean;
  canResume: boolean;
  /** Why "Add ad group" is off for this campaign; null = it can be used. */
  addAdGroupBlocked: string | null;
}

export interface GoogleCampaignList {
  campaigns: GoogleCampaign[];
  metricsError: string | null;
  currency: string | null;
  account: { name: string | null; currency: string | null; status: string | null };
}

export interface GoogleBuildResult {
  buildId: string;
  budgetId: string | null;
  campaignId: string | null;
  adGroupId: string | null;
  adId: string | null;
  status: "PAUSED";
  startDate: string;
  endDate: string;
}

/** The server refused to publish because the campaign is running and nobody confirmed that it can spend at once. */
export const isCampaignRunning = (e: unknown) => e instanceof ApiError && (e.details as { campaignRunning?: unknown } | undefined)?.campaignRunning === true;

export type GoogleAdLogStatus = "in_progress" | "created_paused" | "failed" | "published" | "publish_failed";
export type GoogleReviewState = "in_review" | "active" | "limited" | "rejected" | "paused" | "archived" | "unknown";

export interface GoogleAdsListItem {
  buildId: string;
  adName: string;
  customerId: string;
  campaignId: string | null;
  campaignName: string | null;
  adGroupId: string | null;
  adId: string | null;
  keywordCount: number;
  dailyBudget: number | null;
  currency: string | null;
  startDate: string | null;
  endDate: string | null;
  status: GoogleAdLogStatus;
  failedStep: string | null;
  errorMessage: string | null;
  createdByEmail: string;
  createdAt: string;
  publishedAt: string | null;
  publishedByEmail: string | null;
  live: { adStatus: string | null; approvalStatus: string | null; reviewStatus: string | null; campaignStatus: string | null; reviewState: GoogleReviewState; feedback: string[] } | null;
}

export interface GoogleAdsList {
  total: number;
  page: number;
  pageSize: number;
  liveError: string | null;
  items: GoogleAdsListItem[];
}

/* ------------------------------------------------------------------ budget */

const DAY_MS = 24 * 3_600_000;
export const localToday = () => {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** Daily budget × days (start and end dates both included), or null without a usable end. */
export function totalPossibleSpend(daily: number, startDate: string, endDate: string): { days: number; total: number } | null {
  if (!endDate || !(daily > 0) || endDate < startDate) return null;
  const days = Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / DAY_MS) + 1;
  return { days, total: Math.round(daily * days * 100) / 100 };
}

/** "More than 50 USD / 4,000 INR a day" (other currencies: no comparison). */
export function highDailyWarning(daily: number, currency: string | null, warnDaily: Record<string, number>): string | null {
  const limit = currency ? warnDaily[currency] : undefined;
  if (!limit || !(daily > limit)) return null;
  return `This is more than ${limit.toLocaleString("en")} ${currency} a day. Check the amount before publishing.`;
}

export const money = (v: number, currency: string | null) => {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency: currency ?? "USD", maximumFractionDigits: 2 }).format(v);
  } catch {
    return `${v.toFixed(2)} ${currency ?? ""}`.trim();
  }
};

/** One entry per non-empty line, trimmed. */
export const lines = (s: string) => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
