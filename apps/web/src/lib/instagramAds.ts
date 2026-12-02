import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

// Ad creation on the Instagram Automation page (ENABLE_AUTOMATION + ENABLE_AD_CREATION, admins only).
// The switch is read from GET /api/automation/instagram/ads/config: 404 (flag off) or 403 (not an admin) = off, and
// the page is exactly as before.

const BASE = "/api/automation/instagram/ads";
export const ADS_API = BASE;

export interface GoalRule {
  value: string;
  label: string;
  billing: string[];
  destinationType?: string;
  videoOnly?: boolean;
}

export interface AdsConfig {
  enabled: true;
  supportedObjectives: string[];
  goals: Record<string, GoalRule[]>;
  callToActions: string[];
  limits: { imageMaxBytes: number; videoMaxBytes: number; chunkBytes: number };
}

export const ADS_CONFIG_KEY = ["automation", "instagram", "ads", "config"] as const;

/** On only for admins on the Instagram page with both flags on. `allowed` false = never asks the API. */
export function useAdCreation(allowed: boolean): { enabled: boolean; config: AdsConfig | null } {
  const q = useQuery({
    queryKey: ADS_CONFIG_KEY,
    queryFn: () => api<AdsConfig>(`${BASE}/config`),
    enabled: allowed,
    retry: false,
    staleTime: 5 * 60_000,
  });
  const config = allowed && q.data?.enabled ? q.data : null;
  return { enabled: !!config, config };
}

export type CheckState = "ok" | "warn" | "fail";
export interface Readiness {
  ready: boolean;
  account: { name: string | null; currency: string | null } | null;
  checks: Array<{ id: string; label: string; state: CheckState; message: string }>;
}

export interface CampaignCheck {
  id: string;
  name: string;
  objective: string | null;
  status: string | null;
  hasBudget: boolean;
  supported: boolean;
  unsupportedReason: string | null;
}

export type AdLogStatus = "in_progress" | "created_paused" | "orphaned_paused" | "failed" | "published" | "publish_failed";
export type ReviewState = "in_review" | "active" | "rejected" | "paused" | "issues" | "archived" | "unknown";

export interface AdsListItem {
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

export interface AdsList {
  total: number;
  page: number;
  pageSize: number;
  liveError: string | null;
  items: AdsListItem[];
}

export interface BuildResult {
  buildId: string;
  adsetId: string;
  creativeId: string;
  adId: string;
  status: "PAUSED";
  campaignStatus: string | null;
}

export interface PublishResult {
  adId: string;
  adsetId: string;
  status: "ACTIVE";
  campaignStatus: string | null;
  note: string | null;
}

export const CTA_LABEL: Record<string, string> = {
  LEARN_MORE: "Learn more",
  SHOP_NOW: "Shop now",
  SIGN_UP: "Sign up",
  BOOK_NOW: "Book now",
  CONTACT_US: "Contact us",
  DOWNLOAD: "Download",
  GET_QUOTE: "Get quote",
  APPLY_NOW: "Apply now",
  SUBSCRIBE: "Subscribe",
  ORDER_NOW: "Order now",
};

export const OBJECTIVE_LABEL: Record<string, string> = {
  OUTCOME_TRAFFIC: "Traffic",
  OUTCOME_AWARENESS: "Awareness",
  OUTCOME_ENGAGEMENT: "Engagement",
  OUTCOME_LEADS: "Leads",
  OUTCOME_SALES: "Sales",
  OUTCOME_APP_PROMOTION: "App promotion",
};

/** Same text as the API's unsupportedObjectiveReason (shown as the disabled "Add ad" tooltip). */
export function unsupportedReason(objective: string | null, supported: string[]): string | null {
  if (objective && supported.includes(objective)) return null;
  if (objective === "OUTCOME_LEADS")
    return "Leads campaigns need an Instant Form or a website Pixel, which this page can't set up yet. Create the ad in Ads Manager, or use a Traffic, Awareness or Engagement campaign.";
  if (objective === "OUTCOME_SALES") return "Sales campaigns need a Pixel or catalog, which this page can't set up. Create the ad in Ads Manager.";
  if (objective === "OUTCOME_APP_PROMOTION") return "App promotion campaigns need an app, which this page can't set up. Create the ad in Ads Manager.";
  return "Only Traffic, Awareness and Engagement campaigns can get ads here. Create this one's ads in Ads Manager.";
}

/* ------------------------------------------------------------------ media */

export const IMAGE_MIME = ["image/jpeg", "image/png"];
export const VIDEO_MIME = ["video/mp4", "video/quicktime"];
export type MediaKind = "image" | "video";

export function kindOf(file: File): MediaKind | null {
  if (IMAGE_MIME.includes(file.type)) return "image";
  if (VIDEO_MIME.includes(file.type)) return "video";
  return null;
}

export const mb = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;

export type UploadDone = { kind: "image"; hash: string; url: string | null } | { kind: "video"; videoId: string };

/**
 * Uploads `file` in pieces of `chunkBytes` (≤ 8 MB each: under the server's request limit). `onProgress` gets 0–1.
 * The API joins images and hands them to Meta; video pieces go on to Meta as they arrive.
 */
export async function uploadInChunks(file: File, chunkBytes: number, onProgress: (p: number) => void): Promise<UploadDone> {
  const kind = kindOf(file);
  if (!kind) throw new Error("Use a JPG / PNG image or an MP4 / MOV video.");
  const start = await api<{ uploadId: string; videoId?: string; chunkBytes: number }>(`${BASE}/media/${kind}`, {
    method: "POST",
    json: { fileName: file.name, fileSize: file.size, mimeType: file.type },
    notify: false,
  });
  const size = Math.min(chunkBytes, start.chunkBytes);
  let offset = 0;
  let last: { done: boolean; hash?: string; url?: string | null; videoId?: string } = { done: false };
  while (offset < file.size) {
    const piece = file.slice(offset, offset + size);
    last = await api(`${BASE}/media/${start.uploadId}/chunk?offset=${offset}`, {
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

/** Width × height of an image or video file in the browser (null when it can't be read). */
export function readDimensions(file: File): Promise<{ w: number; h: number } | null> {
  const kind = kindOf(file);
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

/** "9:16", "1:1", "4:5", "16:9" or "1.33:1". */
export function ratioLabel(w: number, h: number): string {
  const r = w / h;
  const known: Array<[number, string]> = [[9 / 16, "9:16"], [4 / 5, "4:5"], [1, "1:1"], [1.91, "1.91:1"], [16 / 9, "16:9"]];
  const hit = known.find(([k]) => Math.abs(r - k) < 0.02);
  return hit ? hit[1] : `${r.toFixed(2)}:1`;
}

/** Shape advice for the chosen placements (a hint only: Meta decides). */
export function shapeWarnings(dims: { w: number; h: number } | null, positions: string[]): string[] {
  if (!dims) return [];
  const r = dims.w / dims.h;
  const out: string[] = [];
  if (positions.includes("feed") && (r < 0.8 - 0.01 || r > 1.91 + 0.01)) out.push("Feed needs 1:1 or 4:5 (between 4:5 and 1.91:1).");
  if ((positions.includes("stories") || positions.includes("reels")) && Math.abs(r - 9 / 16) > 0.05) out.push("Stories / Reels look best at 9:16; other shapes get borders or cropping.");
  if (Math.min(dims.w, dims.h) < 500) out.push("Smaller than recommended: use at least 1080 px wide.");
  return out;
}
