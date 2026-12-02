// Meta Marketing API — ad creation for the Instagram Automation page (ENABLE_AD_CREATION).
//
// Reuses the existing connection: the ads token, ad account and Graph version (metaAdsSettings) and the Facebook Page +
// Instagram account ids (instagramMessagingSettings). Plain requests go through upstream.ts (token in the header only,
// timeout, scrubbed errors). File uploads need multipart, which upstream.ts doesn't do, so they use postMultipart()
// below: same rules, same error mapping (toUpstreamError), nothing in upstream.ts changed.
//
//   campaign      GET  /{campaign_id}?fields=…            must belong to the connected ad account
//   ad set        POST /{act}/adsets                      status PAUSED, Instagram placements only
//   creative      POST /{act}/adcreatives                 object_story_spec with page_id + instagram_user_id
//   ad            POST /{act}/ads                         status PAUSED
//   publish       POST /{ad_id} status=ACTIVE, then /{adset_id} status=ACTIVE (the campaign is never touched)
//   image upload  POST /{act}/adimages                    multipart, after the pieces are joined in a temp file
//   video upload  POST graph-video…/{act}/advideos        Meta's chunked upload: start → transfer… → finish
//   video status  GET  /{video_id}?fields=status
//   list          GET  /?ids=…&fields=…,ad_review_feedback

import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AD_IMAGE_MAX_BYTES, AD_UPLOAD_CHUNK_BYTES, AD_VIDEO_MAX_BYTES } from "../../config/adCreation.js";
import { instagramMessagingSettings, isAutomationCredentialSettingsEnabled, metaAdsSettings } from "../../config/automation.js";
import {
  budgetOffset,
  goalRule,
  targetingFor,
  type AdsetInput,
  type CreativeInput,
  type SupportedObjective,
} from "../../domain/automation/adCreationRules.js";
import { AppError } from "../../http/errors.js";
import { logger } from "../../logger.js";
import { toUpstreamError, upstream } from "./upstream.js";

const TOKEN_VAR = "META_ADS_ACCESS_TOKEN";

function creds() {
  const s = metaAdsSettings();
  if (!s.configured || !s.token || !s.adAccountId) {
    throw new AppError(409, "Instagram ads aren't connected: set META_ADS_ACCESS_TOKEN and META_AD_ACCOUNT_ID, then reload.", "not_connected");
  }
  return { token: s.token, account: s.adAccountId, accountDigits: s.adAccountId.replace(/^act_/, ""), version: s.graphVersion };
}

function identity() {
  const ig = instagramMessagingSettings();
  if (!ig.pageId || !ig.igAccountId) {
    throw new AppError(
      409,
      "Ads need the Facebook Page and Instagram account: set INSTAGRAM_PAGE_ID and INSTAGRAM_ACCOUNT_ID (the same ones the DM feature uses).",
      "identity_missing",
    );
  }
  return { pageId: ig.pageId, igUserId: ig.igAccountId };
}

async function graph(path: string, init: { method?: "GET" | "POST"; form?: Record<string, string> } = {}) {
  const c = creds();
  return upstream({ platform: "meta", url: `https://graph.facebook.com/${c.version}/${path}`, token: c.token, method: init.method, form: init.form, tokenEnvVar: TOKEN_VAR });
}

/** Multipart POST (file uploads) with the same rules as upstream(): header token, timeout, mapped + scrubbed errors. */
async function postMultipart(url: string, form: FormData, timeoutMs = 120_000) {
  const c = creds();
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${c.token}` }, body: form, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    const timedOut = name === "TimeoutError" || name === "AbortError";
    logger.warn({ platform: "meta", timedOut }, "ad upload unreachable");
    throw timedOut
      ? new AppError(504, "Meta didn't answer in time — try the upload again.", "upstream_timeout")
      : new AppError(502, "Couldn't reach Meta — check the server's internet connection.", "upstream_unreachable");
  }
  const text = await res.text().catch(() => "");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) throw explain(toUpstreamError({ platform: "meta", tokenEnvVar: TOKEN_VAR }, res.status, body, res.headers));
  return body;
}

/**
 * Meta's own words are already in the error (scrubbed); for the common ad-creation refusals, say what to do first.
 * Only messages are changed — status and code stay, so the web app's handling is the same.
 */
export function explain(err: unknown): unknown {
  if (!(err instanceof AppError) || err.code !== "upstream_rejected") return err;
  const m = err.message.toLowerCase();
  const hint =
    m.includes("payment method") || m.includes("funding source") || m.includes("billing")
      ? "The ad account has no usable payment method. Add one in Ads Manager → Billing, then try again."
      : m.includes("aspect ratio") || m.includes("aspect_ratio") || m.includes("image size") || m.includes("too small")
        ? "Meta didn't accept the media's shape or size for these placements. Use 1:1 or 4:5 for Feed and 9:16 for Stories / Reels (at least 600 px wide)."
        : m.includes("polic") || m.includes("disapproved") || m.includes("prohibited")
          ? "Meta refused the ad under its advertising policies. Change the text, link or media and try again."
          : m.includes("instagram") && (m.includes("account") || m.includes("actor") || m.includes("user"))
            ? "Meta couldn't use the Instagram account for this ad. Connect it to the ad account in Business settings → Accounts → Instagram accounts → Connected assets."
            : null;
  return hint ? new AppError(err.status, `${hint} (${err.message})`, err.code, err.details) : err;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null);
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number.parseFloat(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

/* ------------------------------------------------------------------ campaign + account */

export interface CampaignInfo {
  id: string;
  name: string;
  objective: string | null;
  status: string | null;
  /** The campaign has its own (daily or lifetime) budget: its ad sets can't have one. */
  hasBudget: boolean;
}

export async function getCampaign(campaignId: string): Promise<CampaignInfo> {
  const c = creds();
  let res;
  try {
    res = await graph(`${campaignId}?fields=id,name,objective,status,daily_budget,lifetime_budget,account_id`);
  } catch (err) {
    if (err instanceof AppError && err.code === "upstream_not_found") throw new AppError(404, "Campaign not found in the connected ad account.", "not_found");
    throw explain(err);
  }
  const b = res.body ?? {};
  if (str(b.account_id) !== c.accountDigits) throw new AppError(404, "Campaign not found in the connected ad account.", "not_found");
  return {
    id: String(b.id ?? campaignId),
    name: str(b.name) ?? "(no name)",
    objective: str(b.objective),
    status: str(b.status),
    hasBudget: (num(b.daily_budget) ?? 0) > 0 || (num(b.lifetime_budget) ?? 0) > 0,
  };
}

async function accountCurrency(): Promise<string | null> {
  const c = creds();
  const res = await graph(`${c.account}?fields=currency`);
  return str(res.body?.currency);
}

/* ------------------------------------------------------------------ ad set / creative / ad */

export async function createAdset(input: AdsetInput, campaign: CampaignInfo & { objective: SupportedObjective }): Promise<string> {
  const c = creds();
  const goal = goalRule(campaign.objective, input.optimizationGoal)!;
  const form: Record<string, string> = {
    name: input.name,
    campaign_id: campaign.id,
    status: "PAUSED",
    billing_event: input.billingEvent,
    optimization_goal: input.optimizationGoal,
    targeting: JSON.stringify(targetingFor(input)),
  };
  if (goal.destinationType) form.destination_type = goal.destinationType;
  if (input.startTime) form.start_time = input.startTime;
  if (input.endTime) form.end_time = input.endTime;
  if (!campaign.hasBudget && input.dailyBudget) {
    form.daily_budget = String(Math.round(input.dailyBudget * budgetOffset(await accountCurrency())));
    form.bid_strategy = "LOWEST_COST_WITHOUT_CAP";
  }
  const res = await graph(`${c.account}/adsets`, { method: "POST", form }).catch((e) => Promise.reject(explain(e)));
  const id = str(res.body?.id);
  if (!id) throw new AppError(502, "Meta didn't return the new ad set's id.", "upstream_error");
  return id;
}

/** A video's cover image (video ads and video carousel cards need one). */
async function videoThumbnail(videoId: string): Promise<string> {
  const res = await graph(`${videoId}/thumbnails?fields=uri,is_preferred`).catch((e) => Promise.reject(explain(e)));
  const list: Array<{ uri?: string; is_preferred?: boolean }> = Array.isArray(res.body?.data) ? res.body.data : [];
  const pick = list.find((t) => t.is_preferred && t.uri) ?? list.find((t) => t.uri);
  if (!pick?.uri) throw new AppError(409, "The video is still being processed by Meta (no cover image yet). Wait until it shows Ready, then try again.", "video_not_ready");
  return pick.uri;
}

export async function createCreative(input: CreativeInput): Promise<string> {
  const c = creds();
  const id = identity();
  const cta = { type: input.callToAction, value: { link: input.link } };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let spec: Record<string, any>;
  if (input.format === "image") {
    const m = input.media[0] as { kind: "image"; hash: string };
    spec = { link_data: { image_hash: m.hash, link: input.link, message: input.primaryText, name: input.headline, call_to_action: cta } };
  } else if (input.format === "video") {
    const m = input.media[0] as { kind: "video"; videoId: string };
    spec = { video_data: { video_id: m.videoId, image_url: await videoThumbnail(m.videoId), message: input.primaryText, title: input.headline, call_to_action: cta } };
  } else {
    const cards = [];
    for (const m of input.media) {
      cards.push(
        m.kind === "image"
          ? { image_hash: m.hash, link: input.link, name: input.headline, call_to_action: cta }
          : { video_id: m.videoId, picture: await videoThumbnail(m.videoId), link: input.link, name: input.headline, call_to_action: cta },
      );
    }
    spec = { link_data: { link: input.link, message: input.primaryText, child_attachments: cards, multi_share_end_card: false, multi_share_optimized: false } };
  }
  const res = await graph(`${c.account}/adcreatives`, {
    method: "POST",
    form: { name: input.name, object_story_spec: JSON.stringify({ page_id: id.pageId, instagram_user_id: id.igUserId, ...spec }) },
  }).catch((e) => Promise.reject(explain(e)));
  const out = str(res.body?.id);
  if (!out) throw new AppError(502, "Meta didn't return the new creative's id.", "upstream_error");
  return out;
}

export async function createAd(name: string, adsetId: string, creativeId: string): Promise<string> {
  const c = creds();
  const res = await graph(`${c.account}/ads`, {
    method: "POST",
    form: { name, adset_id: adsetId, creative: JSON.stringify({ creative_id: creativeId }), status: "PAUSED" },
  }).catch((e) => Promise.reject(explain(e)));
  const id = str(res.body?.id);
  if (!id) throw new AppError(502, "Meta didn't return the new ad's id.", "upstream_error");
  return id;
}

export interface AdInfo {
  id: string;
  adsetId: string | null;
  campaignId: string | null;
  status: string | null;
  campaignStatus: string | null;
}

export async function getAd(adId: string): Promise<AdInfo> {
  const c = creds();
  const res = await graph(`${adId}?fields=id,status,adset_id,campaign_id,account_id,campaign{status}`).catch((e) => Promise.reject(explain(e)));
  const b = res.body ?? {};
  if (str(b.account_id) !== c.accountDigits) throw new AppError(404, "Ad not found in the connected ad account.", "not_found");
  return { id: String(b.id ?? adId), adsetId: str(b.adset_id), campaignId: str(b.campaign_id), status: str(b.status), campaignStatus: str(b.campaign?.status) };
}

export async function setStatus(objectId: string, status: "ACTIVE" | "PAUSED"): Promise<void> {
  await graph(objectId, { method: "POST", form: { status } }).catch((e) => Promise.reject(explain(e)));
}

export interface LiveAd {
  id: string;
  name: string | null;
  status: string | null;
  effectiveStatus: string | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  reviewFeedback: any;
  issues: string[];
}

/** Live status + review feedback for up to 50 ads at once. */
export async function liveAds(adIds: string[]): Promise<Map<string, LiveAd>> {
  const out = new Map<string, LiveAd>();
  if (adIds.length === 0) return out;
  const res = await graph(`?ids=${adIds.slice(0, 50).join(",")}&fields=id,name,status,effective_status,ad_review_feedback,issues_info`);
  for (const [id, raw] of Object.entries((res.body ?? {}) as Record<string, unknown>)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const a = raw as any;
    out.set(id, {
      id,
      name: str(a?.name),
      status: str(a?.status),
      effectiveStatus: str(a?.effective_status),
      reviewFeedback: a?.ad_review_feedback ?? null,
      issues: (Array.isArray(a?.issues_info) ? a.issues_info : []).map((i: { error_summary?: string; error_message?: string }) => String(i?.error_summary ?? i?.error_message ?? "")).filter(Boolean),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ readiness (when the wizard opens) */

export type CheckState = "ok" | "warn" | "fail";
export interface ReadinessCheck {
  id: string;
  label: string;
  state: CheckState;
  message: string;
}
export interface Readiness {
  ready: boolean;
  account: { name: string | null; currency: string | null } | null;
  checks: ReadinessCheck[];
}

const READINESS_TTL_MS = 60_000;
let readinessCache: { key: string; at: number; value: Readiness } | null = null;

const errText = (err: unknown) => (err instanceof AppError ? err.message : "Something went wrong.");

export async function readiness(force = false): Promise<Readiness> {
  const s = metaAdsSettings();
  const ig = instagramMessagingSettings();
  const key = [s.adAccountId, s.token?.slice(-6), ig.pageId, ig.igAccountId].join("|");
  if (!force && readinessCache && readinessCache.key === key && Date.now() - readinessCache.at < READINESS_TTL_MS) return readinessCache.value;

  const checks: ReadinessCheck[] = [];
  let account: Readiness["account"] = null;
  const where = isAutomationCredentialSettingsEnabled() ? "Settings → Automation credentials (or .env)" : ".env";

  if (!s.configured) {
    checks.push({ id: "ads", label: "Meta ads connection", state: "fail", message: `Not connected: set META_ADS_ACCESS_TOKEN and META_AD_ACCOUNT_ID in ${where}.` });
    return remember(key, { ready: false, account, checks });
  }
  const idsSet = !!ig.pageId && !!ig.igAccountId;
  const c = creds();

  const [acct, perms, page, igAccounts, promotable] = await Promise.allSettled([
    graph(`${c.account}?fields=name,currency,account_status,funding_source_details`),
    graph("me/permissions"),
    idsSet ? graph(`${ig.pageId}?fields=id,name,instagram_business_account`) : Promise.reject(new Error("ids")),
    idsSet ? graph(`${c.account}/instagram_accounts?fields=id,username&limit=100`) : Promise.reject(new Error("ids")),
    idsSet ? graph(`${c.account}/promote_pages?fields=id&limit=100`) : Promise.reject(new Error("ids")),
  ]);

  // 1. ad account reachable + active, payment method
  if (acct.status === "rejected") {
    checks.push({ id: "ads", label: "Meta ads connection", state: "fail", message: errText(acct.reason) });
  } else {
    const b = acct.value.body ?? {};
    account = { name: str(b.name), currency: str(b.currency) };
    const active = b.account_status === 1;
    checks.push({
      id: "ads",
      label: "Ad account",
      state: active ? "ok" : "fail",
      message: active ? `${account.name ?? c.account} (${account.currency ?? "?"})` : `The ad account isn't active (status ${String(b.account_status)}). Fix it in Ads Manager first.`,
    });
    checks.push(
      b.funding_source_details
        ? { id: "payment", label: "Payment method", state: "ok", message: "Set" }
        : {
            id: "payment",
            label: "Payment method",
            state: "warn",
            message: "No payment method found. Ads can be created (paused), but publishing will fail until one is added in Ads Manager → Billing.",
          },
    );
  }

  // 2. token permission ads_management
  if (perms.status === "rejected") {
    checks.push({ id: "permission", label: "ads_management permission", state: "warn", message: `Couldn't read the token's permissions: ${errText(perms.reason)}` });
  } else {
    const list: Array<{ permission?: string; status?: string }> = Array.isArray(perms.value.body?.data) ? perms.value.body.data : [];
    const granted = list.some((p) => p.permission === "ads_management" && p.status === "granted");
    checks.push(
      granted
        ? { id: "permission", label: "ads_management permission", state: "ok", message: "Granted" }
        : { id: "permission", label: "ads_management permission", state: "fail", message: `The ads token doesn't have ads_management. Generate a new token with ads_read + ads_management and save it in ${where}.` },
    );
  }

  // 3. Page + Instagram account
  if (!idsSet) {
    checks.push({ id: "identity", label: "Facebook Page + Instagram account", state: "fail", message: `Set INSTAGRAM_PAGE_ID and INSTAGRAM_ACCOUNT_ID in ${where} (the same ones the DM feature uses).` });
  } else if (page.status === "rejected") {
    checks.push({ id: "identity", label: "Facebook Page", state: "fail", message: `The ads token can't read the Page ${ig.pageId}: ${errText(page.reason)} Assign the Page to the system user in Business settings.` });
  } else {
    const linked = str(page.value.body?.instagram_business_account?.id);
    checks.push(
      linked === ig.igAccountId
        ? { id: "identity", label: "Page ↔ Instagram account", state: "ok", message: `${str(page.value.body?.name) ?? ig.pageId} is linked to the Instagram account` }
        : {
            id: "identity",
            label: "Page ↔ Instagram account",
            state: "fail",
            message: linked
              ? `The Page is linked to Instagram account ${linked}, not ${ig.igAccountId}. Fix INSTAGRAM_ACCOUNT_ID.`
              : "The Page has no linked Instagram professional account. Link it in the Page's settings → Linked accounts.",
          },
    );
    // 4. ad account ↔ Instagram account, ad account ↔ Page (warnings: Meta's visibility of these varies by setup)
    if (igAccounts.status === "fulfilled") {
      const ids: string[] = (Array.isArray(igAccounts.value.body?.data) ? igAccounts.value.body.data : []).map((a: { id?: unknown }) => String(a?.id ?? ""));
      checks.push(
        ids.includes(ig.igAccountId!)
          ? { id: "ig_ad_account", label: "Instagram account ↔ ad account", state: "ok", message: "Connected" }
          : {
              id: "ig_ad_account",
              label: "Instagram account ↔ ad account",
              state: "warn",
              message: "The Instagram account isn't listed on the ad account. If creating an ad fails, connect it in Business settings → Accounts → Instagram accounts → Connected assets.",
            },
      );
    } else {
      checks.push({ id: "ig_ad_account", label: "Instagram account ↔ ad account", state: "warn", message: `Couldn't check: ${errText(igAccounts.reason)}` });
    }
    if (promotable.status === "fulfilled") {
      const ids: string[] = (Array.isArray(promotable.value.body?.data) ? promotable.value.body.data : []).map((p: { id?: unknown }) => String(p?.id ?? ""));
      checks.push(
        ids.includes(ig.pageId!)
          ? { id: "page_ad_account", label: "Page ↔ ad account", state: "ok", message: "The ad account can advertise for the Page" }
          : { id: "page_ad_account", label: "Page ↔ ad account", state: "warn", message: "The Page isn't in the ad account's promotable Pages. If creating an ad fails, add the Page to the ad account in Business settings." },
      );
    } else {
      checks.push({ id: "page_ad_account", label: "Page ↔ ad account", state: "warn", message: `Couldn't check: ${errText(promotable.reason)}` });
    }
  }

  return remember(key, { ready: checks.every((ch) => ch.state !== "fail"), account, checks });
}

function remember(key: string, value: Readiness): Readiness {
  readinessCache = { key, at: Date.now(), value };
  return value;
}

/** Tests only. */
export function resetAdCreationState(): void {
  readinessCache = null;
  for (const s of sessions.values()) void cleanup(s);
  sessions.clear();
}

/* ------------------------------------------------------------------ chunked uploads */

// The browser sends a file in pieces of at most AD_UPLOAD_CHUNK_BYTES (one request each, under nginx's 25 MB limit).
//   image: the pieces are appended to a temp file; when the last arrives it goes to /adimages and the file is deleted
//   video: the pieces are passed on to Meta's chunked upload in the ranges Meta asks for; nothing is written to disk
// A session belongs to the user who started it, is single-file, takes pieces strictly in order, and expires after
// 2 hours. Sessions live in this API process (one API process runs: see deploy/ecosystem.config.cjs).

const SESSION_TTL_MS = 2 * 60 * 60_000;
const MAX_SESSIONS_PER_USER = 12;
const MAX_VIDEO_BUFFER = 64 * 1024 * 1024;

export const IMAGE_TYPES = { "image/jpeg": "jpg", "image/png": "png" } as const;
export const VIDEO_TYPES = { "video/mp4": "mp4", "video/quicktime": "mov" } as const;

interface BaseSession {
  id: string;
  userId: string;
  fileName: string;
  size: number;
  received: number;
  createdAt: number;
  busy: boolean;
}
interface ImageSession extends BaseSession {
  kind: "image";
  mime: keyof typeof IMAGE_TYPES;
  tmpPath: string;
}
interface VideoSession extends BaseSession {
  kind: "video";
  mime: keyof typeof VIDEO_TYPES;
  metaSessionId: string;
  videoId: string;
  metaStart: number;
  metaEnd: number;
  buffer: Buffer;
  bufStart: number;
}
type Session = ImageSession | VideoSession;

const sessions = new Map<string, Session>();
const uploadDir = () => join(tmpdir(), "kagzso-ad-uploads");

async function cleanup(s: Session) {
  sessions.delete(s.id);
  if (s.kind === "image") await rm(s.tmpPath, { force: true }).catch(() => undefined);
  else s.buffer = Buffer.alloc(0);
}

function sweep() {
  const now = Date.now();
  for (const s of sessions.values()) if (now - s.createdAt > SESSION_TTL_MS) void cleanup(s);
}

function admit(userId: string) {
  sweep();
  const mine = [...sessions.values()].filter((s) => s.userId === userId).length;
  if (mine >= MAX_SESSIONS_PER_USER) throw new AppError(429, "Too many uploads in progress — finish or reload before starting more.", "rate_limited");
}

const safeName = (n: string) => n.replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "upload";

export interface StartUpload {
  fileName: string;
  fileSize: number;
  mimeType: string;
}

export async function startImageUpload(userId: string, input: StartUpload) {
  creds();
  if (!(input.mimeType in IMAGE_TYPES)) throw new AppError(400, "Images must be JPG or PNG.", "bad_request");
  if (input.fileSize > AD_IMAGE_MAX_BYTES) throw new AppError(400, "Images can be at most 30 MB.", "bad_request");
  admit(userId);
  await mkdir(uploadDir(), { recursive: true });
  const id = randomUUID();
  const s: ImageSession = {
    kind: "image",
    id,
    userId,
    fileName: safeName(input.fileName),
    size: input.fileSize,
    received: 0,
    createdAt: Date.now(),
    busy: false,
    mime: input.mimeType as keyof typeof IMAGE_TYPES,
    tmpPath: join(uploadDir(), `${id}.part`),
  };
  sessions.set(id, s);
  return { uploadId: id, chunkBytes: AD_UPLOAD_CHUNK_BYTES };
}

export async function startVideoUpload(userId: string, input: StartUpload) {
  const c = creds();
  if (!(input.mimeType in VIDEO_TYPES)) throw new AppError(400, "Videos must be MP4 or MOV.", "bad_request");
  if (input.fileSize > AD_VIDEO_MAX_BYTES) throw new AppError(400, "Videos can be at most 1 GB.", "bad_request");
  admit(userId);
  const form = new FormData();
  form.set("upload_phase", "start");
  form.set("file_size", String(input.fileSize));
  const out = await postMultipart(`https://graph-video.facebook.com/${c.version}/${c.account}/advideos`, form, 60_000);
  const metaSessionId = str(out?.upload_session_id);
  const videoId = str(out?.video_id);
  const metaStart = num(out?.start_offset);
  const metaEnd = num(out?.end_offset);
  if (!metaSessionId || !videoId || metaStart === null || metaEnd === null) throw new AppError(502, "Meta didn't start the video upload.", "upstream_error");
  const id = randomUUID();
  sessions.set(id, {
    kind: "video",
    id,
    userId,
    fileName: safeName(input.fileName),
    size: input.fileSize,
    received: 0,
    createdAt: Date.now(),
    busy: false,
    mime: input.mimeType as keyof typeof VIDEO_TYPES,
    metaSessionId,
    videoId,
    metaStart,
    metaEnd,
    buffer: Buffer.alloc(0),
    bufStart: 0,
  });
  return { uploadId: id, videoId, chunkBytes: AD_UPLOAD_CHUNK_BYTES };
}

function looksLike(kind: "image" | "video", mime: string, head: Buffer): boolean {
  if (kind === "image") {
    if (mime === "image/jpeg") return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    return head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  }
  return head.length >= 8 && head.subarray(4, 8).toString("latin1") === "ftyp";
}

export type ChunkResult =
  | { done: false; received: number }
  | { done: true; received: number; kind: "image"; hash: string; url: string | null }
  | { done: true; received: number; kind: "video"; videoId: string };

/** One piece of an upload, at `offset` (must equal the bytes received so far). The last piece completes it. */
export async function putChunk(userId: string, uploadId: string, offset: number, chunk: Buffer): Promise<ChunkResult> {
  const s = sessions.get(uploadId);
  if (!s || s.userId !== userId) throw new AppError(404, "Upload not found or expired — start it again.", "not_found");
  if (s.busy) throw new AppError(409, "The previous piece is still being uploaded.", "conflict");
  if (offset !== s.received) throw new AppError(409, `Upload out of order: expected offset ${s.received}.`, "upload_offset", { expected: s.received });
  if (chunk.length === 0 || chunk.length > AD_UPLOAD_CHUNK_BYTES) throw new AppError(400, "Each upload piece must be 1 byte to 8 MB.", "bad_request");
  if (s.received + chunk.length > s.size) throw new AppError(400, "The upload is larger than the size given at the start.", "bad_request");
  if (offset === 0 && !looksLike(s.kind, s.mime, chunk.subarray(0, 16))) {
    await cleanup(s);
    throw new AppError(400, s.kind === "image" ? "This file isn't a real JPG / PNG image." : "This file isn't a real MP4 / MOV video.", "bad_request");
  }
  s.busy = true;
  try {
    return s.kind === "image" ? await imageChunk(s, chunk) : await videoChunk(s, chunk);
  } catch (err) {
    await cleanup(s); // a failed piece ends the upload: the browser starts again (nothing half-done is kept)
    throw err;
  } finally {
    s.busy = false;
  }
}

async function imageChunk(s: ImageSession, chunk: Buffer): Promise<ChunkResult> {
  await new Promise<void>((resolve, reject) => {
    const w = createWriteStream(s.tmpPath, { flags: "a" });
    w.on("error", reject);
    w.end(chunk, () => resolve());
  });
  s.received += chunk.length;
  if (s.received < s.size) return { done: false, received: s.received };

  const c = creds();
  const bytes = await readFile(s.tmpPath);
  const form = new FormData();
  form.set("filename", new Blob([bytes], { type: s.mime }), `${s.fileName.replace(/\.[^.]*$/, "")}.${IMAGE_TYPES[s.mime]}`);
  const out = await postMultipart(`https://graph.facebook.com/${c.version}/${c.account}/adimages`, form);
  const first = Object.values((out?.images ?? {}) as Record<string, { hash?: string; url?: string }>)[0];
  await cleanup(s);
  if (!first?.hash) throw new AppError(502, "Meta didn't return the image hash.", "upstream_error");
  return { done: true, received: s.received, kind: "image", hash: first.hash, url: first.url ?? null };
}

async function videoChunk(s: VideoSession, chunk: Buffer): Promise<ChunkResult> {
  const c = creds();
  s.buffer = s.buffer.length ? Buffer.concat([s.buffer, chunk]) : Buffer.from(chunk);
  s.received += chunk.length;
  if (s.buffer.length > MAX_VIDEO_BUFFER) throw new AppError(502, "Meta asked for upload pieces larger than this server allows.", "upstream_error");

  // Send every range Meta asks for that is fully here; Meta answers with the next range (start == end: all received).
  while (s.metaStart < s.metaEnd && s.bufStart + s.buffer.length >= s.metaEnd) {
    if (s.metaStart < s.bufStart) throw new AppError(502, "The video upload got out of step with Meta — start it again.", "upstream_error");
    const form = new FormData();
    form.set("upload_phase", "transfer");
    form.set("upload_session_id", s.metaSessionId);
    form.set("start_offset", String(s.metaStart));
    form.set("video_file_chunk", new Blob([s.buffer.subarray(s.metaStart - s.bufStart, s.metaEnd - s.bufStart)]), "chunk");
    const out = await postMultipart(`https://graph-video.facebook.com/${c.version}/${c.account}/advideos`, form);
    const nextStart = num(out?.start_offset);
    const nextEnd = num(out?.end_offset);
    if (nextStart === null || nextEnd === null) throw new AppError(502, "Meta didn't say which part of the video to send next.", "upstream_error");
    s.metaStart = nextStart;
    s.metaEnd = nextEnd;
    // Drop the bytes Meta has now (everything before its next start).
    const drop = Math.max(0, Math.min(nextStart - s.bufStart, s.buffer.length));
    s.buffer = s.buffer.subarray(drop);
    s.bufStart += drop;
  }

  if (s.received < s.size) return { done: false, received: s.received };
  if (s.metaStart < s.metaEnd) throw new AppError(502, "Meta still expects more of the video than was sent.", "upstream_error");
  const form = new FormData();
  form.set("upload_phase", "finish");
  form.set("upload_session_id", s.metaSessionId);
  form.set("title", s.fileName);
  await postMultipart(`https://graph-video.facebook.com/${c.version}/${c.account}/advideos`, form, 60_000);
  await cleanup(s);
  return { done: true, received: s.received, kind: "video", videoId: s.videoId };
}

export type VideoState = "processing" | "ready" | "error";

export async function videoStatus(videoId: string): Promise<{ state: VideoState; progress: number | null; message: string | null }> {
  const res = await graph(`${videoId}?fields=status`).catch((e) => Promise.reject(explain(e)));
  const st = res.body?.status ?? {};
  const raw = String(st.video_status ?? "");
  const state: VideoState = raw === "ready" ? "ready" : raw === "error" ? "error" : "processing";
  return {
    state,
    progress: num(st.processing_progress),
    message: state === "error" ? "Meta couldn't process this video. Check its format (MP4 / MOV, H.264) and upload it again." : null,
  };
}
