import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { kindOf, type AdLogStatus, type CampaignCheck, type GoalRule, type ReviewState, type UploadDone } from "./instagramAds";

// The "Meta Ads" page (Facebook + Instagram placements; ENABLE_AUTOMATION + ENABLE_META_ADS_PAGE, admins only).
// The switch is read from GET /api/automation/meta-ads/config: 404 (flag off) or 403 (not an admin) = off — then there
// is no menu item and the address goes to the Dashboard. Separate from the Instagram page (lib/instagramAds.ts), whose
// pure helpers are reused here unchanged.

export const META_ADS_API = "/api/automation/meta-ads";
export const META_ADS_PATH = "/automation/meta-ads";

export interface MetaAdsConfig {
  enabled: true;
  supportedObjectives: string[];
  goals: Record<string, GoalRule[]>;
  callToActions: string[];
  placements: { facebook: string[]; instagram: string[] };
  /** Warn above these daily amounts (account currency). */
  warnDaily: Record<string, number>;
  limits: { imageMaxBytes: number; videoMaxBytes: number; chunkBytes: number };
}

/** On only for admins with both flags on. `allowed` false = never asks the API. */
export function useMetaAdsPage(allowed: boolean): { loading: boolean; enabled: boolean; config: MetaAdsConfig | null } {
  const q = useQuery({
    queryKey: ["automation", "meta-ads", "config"],
    queryFn: () => api<MetaAdsConfig>(`${META_ADS_API}/config`),
    enabled: allowed,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const config = allowed && q.data?.enabled ? q.data : null;
  return { loading: allowed && q.isLoading, enabled: !!config, config };
}

/** The menu item, with the Meta mark (components/automation/BrandIcons, AdBrand). */
export const META_ADS_NAV_ITEM = { to: META_ADS_PATH, label: "Meta Ads", icon: "campaigns" as const, brand: "meta" as const };

/** Flag on: the Automation section gets "Meta Ads" at the end. Off: `group` itself, untouched. */
export function withMetaAdsItem<G extends { items: readonly object[] }>(group: G, on: boolean): G {
  return on ? ({ ...group, items: [...group.items, META_ADS_NAV_ITEM] } as G) : group;
}

export const FB_LABEL: Record<string, string> = { feed: "Feed", stories: "Stories", reels: "Reels", video_feeds: "Video feeds", marketplace: "Marketplace" };
export const IG_LABEL: Record<string, string> = { feed: "Feed", stories: "Stories", reels: "Reels" };

export type CheckState = "ok" | "warn" | "fail";
export interface MetaReadiness {
  ready: boolean;
  instagramAvailable: boolean;
  account: { name: string | null; currency: string | null } | null;
  checks: Array<{ id: string; label: string; state: CheckState; message: string }>;
}

export type MetaCampaignCheck = CampaignCheck;

export interface MetaBuildResult {
  buildId: string;
  campaignId: string;
  campaignCreatedHere: boolean;
  adsetId: string;
  creativeId: string;
  adId: string;
  status: "PAUSED";
  campaignStatus: string | null;
}

export interface MetaAdsListItem {
  buildId: string;
  adName: string;
  campaignId: string | null;
  campaignName: string | null;
  adsetId: string | null;
  creativeId: string | null;
  adId: string | null;
  format: string | null;
  status: AdLogStatus;
  failedStep: string | null;
  errorMessage: string | null;
  createdByEmail: string;
  createdAt: string;
  publishedAt: string | null;
  publishedByEmail: string | null;
  live: { status: string | null; effectiveStatus: string | null; reviewState: ReviewState; feedback: string[]; issues: string[] } | null;
}

/* ------------------------------------------------------------------ budget */

const DAY_MS = 24 * 3_600_000;

/** Daily budget × whole days (rounded up), or null without a usable end. */
export function totalPossibleSpend(daily: number, startMs: number, endMs: number | null): { days: number; total: number } | null {
  if (!endMs || !(daily > 0) || endMs <= startMs) return null;
  const days = Math.max(1, Math.ceil((endMs - startMs) / DAY_MS));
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

/* ------------------------------------------------------------------ uploads */

/** Same as the Instagram page's uploadInChunks, through this page's endpoints (≤ 8 MB pieces). */
export async function uploadMetaInChunks(file: File, chunkBytes: number, onProgress: (p: number) => void): Promise<UploadDone> {
  const kind = kindOf(file);
  if (!kind) throw new Error("Use a JPG / PNG image or an MP4 / MOV video.");
  const start = await api<{ uploadId: string; videoId?: string; chunkBytes: number }>(`${META_ADS_API}/media/${kind}`, {
    method: "POST",
    json: { fileName: file.name, fileSize: file.size, mimeType: file.type },
    notify: false,
  });
  const size = Math.min(chunkBytes, start.chunkBytes);
  let offset = 0;
  let last: { done: boolean; hash?: string; url?: string | null; videoId?: string } = { done: false };
  while (offset < file.size) {
    const piece = file.slice(offset, offset + size);
    last = await api(`${META_ADS_API}/media/${start.uploadId}/chunk?offset=${offset}`, {
      method: "PUT",
      body: piece,
      headers: { "Content-Type": "application/octet-stream" },
      notify: false,
    });
    offset += piece.size;
    onProgress(offset / file.size);
  }
  if (!last.done) throw new Error("The upload didn't finish — try again.");
  return kind === "image" ? { kind, hash: last.hash!, url: last.url ?? null } : { kind, videoId: last.videoId ?? start.videoId! };
}
