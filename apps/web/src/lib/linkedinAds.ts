import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

// Ad creation on the LinkedIn Automation page (ENABLE_AUTOMATION + ENABLE_LINKEDIN_AD_CREATION, admins only).
// The switch is read from GET /api/automation/linkedin/ads/config: 404 (flag off) or 403 (not an admin) = off, and the
// page is exactly as before. Separate from Instagram's ad creation (lib/instagramAds.ts), which is unchanged.

export const LI_ADS_API = "/api/automation/linkedin/ads";

export interface LiAdsConfig {
  enabled: true;
  supportedObjectives: string[];
  callToActions: string[];
  languages: Array<{ value: string; label: string }>;
  text: { max: number; headlineMax: number };
  budget: { minDailyUsd: number; warnDailyUsd: number };
  limits: { imageMaxBytes: number; videoMinBytes: number; videoMaxBytes: number; chunkBytes: number };
}

export const LI_ADS_CONFIG_KEY = ["automation", "linkedin", "ads", "config"] as const;

/** On only for admins on the LinkedIn page with both flags on. `allowed` false = never asks the API. */
export function useLinkedInAdCreation(allowed: boolean): { enabled: boolean; config: LiAdsConfig | null } {
  const q = useQuery({
    queryKey: LI_ADS_CONFIG_KEY,
    queryFn: () => api<LiAdsConfig>(`${LI_ADS_API}/config`),
    enabled: allowed,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const config = allowed && q.data?.enabled ? q.data : null;
  return { enabled: !!config, config };
}

export type LiCheckState = "ok" | "warn" | "fail" | "untested";
export interface LiReadiness {
  ready: boolean;
  canCreatePosts: boolean;
  account: { name: string | null; currency: string | null; organizationUrn: string | null } | null;
  checks: Array<{ id: string; label: string; state: LiCheckState; message: string }>;
}

export interface LiCampaignCheck {
  id: string;
  name: string;
  objective: string | null;
  status: string | null;
  dailyBudget: number | null;
  currency: string | null;
  groupId: string | null;
  group: { id: string; name: string | null; status: string | null } | null;
  targeting: { hasTargeting: boolean; facets: Record<string, number> };
  start: number | null;
  end: number | null;
  supported: boolean;
  unsupportedReason: string | null;
}

export interface LiBudgetHints {
  currency: string | null;
  minDaily: number | null;
  source: "linkedin" | "usd_rule" | "unknown";
}

export type LiAdLogStatus = "in_progress" | "created_draft" | "orphaned_draft" | "failed" | "published" | "publish_failed";
export type LiReviewState = "draft" | "in_review" | "active" | "rejected" | "paused" | "issues" | "archived" | "unknown";

export interface LiAdsListItem {
  buildId: string;
  adName: string;
  objective: string | null;
  campaignGroupId: string | null;
  campaignGroupName: string | null;
  groupCreatedHere: boolean;
  campaignId: string | null;
  campaignName: string | null;
  campaignCreatedHere: boolean;
  postUrn: string | null;
  postCreatedHere: boolean;
  creativeId: string | null;
  format: string | null;
  dailyBudget: number | null;
  currency: string | null;
  endsAt: string | null;
  status: LiAdLogStatus;
  failedStep: string | null;
  errorMessage: string | null;
  createdByEmail: string;
  createdAt: string;
  publishedAt: string | null;
  publishedByEmail: string | null;
  live: { intendedStatus: string | null; reviewStatus: string | null; reviewState: LiReviewState; feedback: string[]; issues: string[] } | null;
}

export interface LiAdsList {
  total: number;
  page: number;
  pageSize: number;
  liveError: string | null;
  items: LiAdsListItem[];
}

export interface LiBuildResult {
  buildId: string;
  campaignGroupId: string | null;
  groupCreatedHere: boolean;
  campaignId: string;
  postUrn: string;
  creativeId: string;
  status: "DRAFT";
}

export interface LiPublishResult {
  creativeId: string;
  campaignId: string;
  campaignGroupId: string | null;
  groupActivated: boolean;
  status: "ACTIVE";
  note: string | null;
}

export const LI_OBJECTIVE_LABEL: Record<string, string> = {
  BRAND_AWARENESS: "Brand awareness",
  WEBSITE_VISIT: "Website visits",
  ENGAGEMENT: "Engagement",
  VIDEO_VIEW: "Video views",
  LEAD_GENERATION: "Lead generation",
  WEBSITE_CONVERSION: "Website conversions",
  JOB_APPLICANT: "Job applicants",
};

export const LI_CTA_LABEL: Record<string, string> = {
  LEARN_MORE: "Learn more",
  SIGN_UP: "Sign up",
  REGISTER: "Register",
  DOWNLOAD: "Download",
  REQUEST_DEMO: "Request demo",
  SUBSCRIBE: "Subscribe",
  APPLY: "Apply",
  JOIN: "Join",
  ATTEND: "Attend",
  VIEW_QUOTE: "View quote",
};

/** Same text as the API's liUnsupportedObjectiveReason (shown as the disabled "Add ad" tooltip). */
export function liUnsupportedReason(objective: string | null, supported: string[]): string | null {
  if (objective && supported.includes(objective)) return null;
  if (objective === "LEAD_GENERATION")
    return "Lead generation campaigns need a Lead Gen Form, which this page can't set up yet. Create the ad in Campaign Manager, or use a Brand awareness, Website visits, Engagement or Video views campaign.";
  if (objective === "WEBSITE_CONVERSION") return "Website conversion campaigns need a conversion set up in Campaign Manager. Create the ad there.";
  if (objective === "JOB_APPLICANT") return "Job applicant campaigns need a LinkedIn job post. Create the ad in Campaign Manager.";
  return "Only Brand awareness, Website visits, Engagement and Video views campaigns can get ads here. Create this one's ads in Campaign Manager.";
}

/* ------------------------------------------------------------------ budget */

const DAY_MS = 24 * 3_600_000;

/** Daily budget × whole days the campaign can run (rounded up), or null without an end. */
export function totalPossibleSpend(daily: number, startMs: number, endMs: number | null): { days: number; total: number } | null {
  if (!endMs || !(daily > 0) || endMs <= startMs) return null;
  const days = Math.max(1, Math.ceil((endMs - startMs) / DAY_MS));
  return { days, total: Math.round(daily * days * 100) / 100 };
}

/**
 * The "above 50 USD a day" warning. USD: compared directly. Other currencies: compared with 5 × LinkedIn's minimum
 * (the minimum is 10 USD or the equivalent) when LinkedIn gave it; otherwise no comparison is possible (null).
 */
export function highBudgetWarning(daily: number, currency: string | null, hints: LiBudgetHints | null, warnUsd: number, minUsd: number): string | null {
  if (!(daily > 0)) return null;
  const cur = currency ?? hints?.currency ?? "USD";
  if (cur === "USD") return daily > warnUsd ? `This is more than ${warnUsd} USD a day. Check the amount before publishing.` : null;
  if (hints?.minDaily && hints.currency === cur) {
    const limit = (hints.minDaily * warnUsd) / minUsd;
    return daily > limit ? `This is more than about ${warnUsd} USD a day (${Math.round(limit)} ${cur}). Check the amount before publishing.` : null;
  }
  return null;
}

export const money = (v: number, currency: string | null) => {
  try {
    return new Intl.NumberFormat("en", { style: "currency", currency: currency ?? "USD", maximumFractionDigits: 2 }).format(v);
  } catch {
    return `${v.toFixed(2)} ${currency ?? ""}`.trim();
  }
};

/* ------------------------------------------------------------------ media */

export const LI_IMAGE_MIME = ["image/jpeg", "image/png"];
export const LI_VIDEO_MIME = ["video/mp4"];
export type LiMediaKind = "image" | "video";

export function liKindOf(file: File): LiMediaKind | null {
  if (LI_IMAGE_MIME.includes(file.type)) return "image";
  if (LI_VIDEO_MIME.includes(file.type)) return "video";
  return null;
}

export const mb = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${Math.round(bytes / (1024 * 1024))} MB`);

/**
 * Uploads `file` in pieces of `chunkBytes` (≤ 8 MB each: under the server's request limit). `onProgress` gets 0–1.
 * The API registers the file with LinkedIn (for the company page) and passes the bytes on. Resolves with its URN.
 */
export async function uploadLiInChunks(file: File, chunkBytes: number, onProgress: (p: number) => void): Promise<{ kind: LiMediaKind; urn: string }> {
  const kind = liKindOf(file);
  if (!kind) throw new Error("Use a JPG / PNG image or an MP4 video.");
  const start = await api<{ uploadId: string; urn?: string; chunkBytes: number }>(`${LI_ADS_API}/media/${kind}`, {
    method: "POST",
    json: { fileName: file.name, fileSize: file.size, mimeType: file.type },
    notify: false,
  });
  const size = Math.min(chunkBytes, start.chunkBytes);
  let offset = 0;
  let last: { done: boolean; urn?: string } = { done: false };
  while (offset < file.size) {
    const piece = file.slice(offset, offset + size);
    last = await api(`${LI_ADS_API}/media/${start.uploadId}/chunk?offset=${offset}`, {
      method: "PUT",
      body: piece,
      headers: { "Content-Type": "application/octet-stream" },
      notify: false,
    });
    offset += piece.size;
    onProgress(offset / file.size);
  }
  if (!last.done || !last.urn) throw new Error("The upload didn't finish — try again.");
  return { kind, urn: last.urn };
}

/** Width × height of an image or video file in the browser (null when it can't be read). */
export function readLiDimensions(file: File): Promise<{ w: number; h: number } | null> {
  const kind = liKindOf(file);
  if (!kind || typeof URL.createObjectURL !== "function") return Promise.resolve(null);
  const url = URL.createObjectURL(file);
  return new Promise((resolve) => {
    const done = (v: { w: number; h: number } | null) => {
      URL.revokeObjectURL(url);
      resolve(v);
    };
    const timer = window.setTimeout(() => done(null), 8000);
    if (kind === "image") {
      const img = new Image();
      img.onload = () => {
        window.clearTimeout(timer);
        done({ w: img.naturalWidth, h: img.naturalHeight });
      };
      img.onerror = () => {
        window.clearTimeout(timer);
        done(null);
      };
      img.src = url;
    } else {
      const v = document.createElement("video");
      v.preload = "metadata";
      v.onloadedmetadata = () => {
        window.clearTimeout(timer);
        done({ w: v.videoWidth, h: v.videoHeight });
      };
      v.onerror = () => {
        window.clearTimeout(timer);
        done(null);
      };
      v.src = url;
    }
  });
}

/** Shape advice for LinkedIn single-image / video ads (a hint only: LinkedIn decides). */
export function liShapeWarnings(dims: { w: number; h: number } | null): string[] {
  if (!dims) return [];
  const r = dims.w / dims.h;
  const out: string[] = [];
  const close = (k: number) => Math.abs(r - k) < 0.03;
  if (!close(1.91) && !close(1) && !close(4 / 5) && !close(16 / 9)) out.push("LinkedIn shows 1.91:1 (1200 × 627), 1:1 (1080 × 1080) or 4:5 best; this shape may be cropped.");
  if (Math.min(dims.w, dims.h) < 400) out.push("Smaller than recommended: use at least 1080 px on the short side (or 1200 × 627).");
  return out;
}
