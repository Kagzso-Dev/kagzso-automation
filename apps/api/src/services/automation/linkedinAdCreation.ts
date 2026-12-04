// LinkedIn Marketing API — ad creation for the LinkedIn Automation page (ENABLE_LINKEDIN_AD_CREATION).
//
// Reuses the existing connection: the token, ad account id and LinkedIn-Version (linkedinSettings). JSON requests go
// through upstream.ts (token in the header only, timeout, scrubbed errors). Upload PUTs carry raw bytes, which
// upstream.ts doesn't do, so putBytes() below follows the same rules and maps errors with toUpstreamError — nothing in
// upstream.ts or linkedinAds.ts is changed (linkedinAds.setCampaignStatus is reused as it is).
//
//   account        GET  /rest/adAccounts/{a}                         name, currency, status, servingStatuses, reference
//   your role      GET  /rest/adAccountUsers?q=authenticatedUser
//   group          POST /rest/adAccounts/{a}/adCampaignGroups          status DRAFT
//   campaign       POST /rest/adAccounts/{a}/adCampaigns               status DRAFT, targeting, daily budget, end date
//   post           POST /rest/posts                                    company-page post only for ads (feedDistribution NONE)
//   creative       POST /rest/adAccounts/{a}/creatives                 intendedStatus DRAFT, points at the post
//   publish        creative intendedStatus ACTIVE → campaign ACTIVE → group ACTIVE (only when made in this build)
//   image upload   POST /rest/images?action=initializeUpload → PUT the bytes to LinkedIn's upload URL
//   video upload   POST /rest/videos?action=initializeUpload → PUT each part LinkedIn asks for → finalizeUpload
//   targeting      GET  /rest/adTargetingEntities?q=typeahead          locations / job titles / industries
//   budget limits  GET  /rest/adBudgetPricing?q=criteriaV2             best effort: LinkedIn's minimum daily budget
//   live status    GET  /rest/adAccounts/{a}/creatives?ids=List(…)    intendedStatus, review, serving holds

import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LI_IMAGE_MAX_BYTES, LI_MIN_DAILY_BUDGET_USD, LI_UPLOAD_CHUNK_BYTES, LI_VIDEO_MAX_BYTES, LI_VIDEO_MIN_BYTES } from "../../config/linkedinAdCreation.js";
import { isAutomationCredentialSettingsEnabled, linkedinSettings } from "../../config/automation.js";
import {
  BIDDING,
  campaignLocale,
  LI_FACETS,
  summarizeTargeting,
  targetingCriteriaFor,
  type LiFacet,
  type LiSupportedObjective,
  type NewCampaignInput,
  type NewPostInput,
  type TargetingSummary,
} from "../../domain/automation/linkedinAdRules.js";
import { AppError } from "../../http/errors.js";
import { logger } from "../../logger.js";
import { setCampaignStatus } from "./linkedinAds.js";
import { toUpstreamError, upstream } from "./upstream.js";

const BASE = "https://api.linkedin.com/rest";
const TOKEN_VAR = "LINKEDIN_ACCESS_TOKEN";

function creds() {
  const s = linkedinSettings();
  if (!s.configured || !s.token || !s.adAccountId) {
    throw new AppError(409, "LinkedIn isn't connected: set LINKEDIN_ACCESS_TOKEN and LINKEDIN_AD_ACCOUNT_ID, then reload.", "not_connected");
  }
  return { token: s.token, account: s.adAccountId, accountUrn: `urn:li:sponsoredAccount:${s.adAccountId}`, version: s.apiVersion };
}

const restHeaders = (version: string, extra?: Record<string, string>) => ({ "LinkedIn-Version": version, "X-Restli-Protocol-Version": "2.0.0", ...extra });

async function li(path: string, init: { method?: "GET" | "POST"; json?: unknown; headers?: Record<string, string> } = {}) {
  const c = creds();
  return upstream({ platform: "linkedin", url: `${BASE}${path}`, token: c.token, method: init.method, json: init.json, tokenEnvVar: TOKEN_VAR, headers: restHeaders(c.version, init.headers) });
}

const enc = encodeURIComponent;
const str = (v: unknown) => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null);
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number.parseFloat(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const lastPart = (urn: string | null) => (urn ? (urn.split(":").pop() ?? urn) : null);
/** The id LinkedIn puts in x-restli-id (sometimes URL-encoded) after a create. */
const createdId = (headers: Headers) => {
  const raw = headers.get("x-restli-id") ?? headers.get("x-linkedin-id");
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

/**
 * LinkedIn's own words are already in the error (scrubbed); for the common ad-creation refusals, say what to do first.
 * Only messages change — status and code stay (except a refused post, which gets the code post_permission).
 */
export function explain(err: unknown, step?: "post" | "upload"): unknown {
  if (!(err instanceof AppError)) return err;
  const m = err.message.toLowerCase();
  if ((step === "post" || step === "upload") && err.code === "permission_denied") {
    return new AppError(
      err.status,
      step === "post"
        ? "LinkedIn refused to create the company-page post: the token needs the w_organization_social permission, and you need to be an admin (or sponsored-content poster) of the company page. Re-issue the token with w_organization_social, or use an existing post instead."
        : "LinkedIn refused the upload for the company page: the token needs w_organization_social, and you need to be an admin of the page. Re-issue the token with it, or use an existing post instead.",
      "post_permission",
      err.details,
    );
  }
  if (err.code !== "upstream_rejected") return err;
  const hint =
    m.includes("unitcost") || m.includes("unit cost") || m.includes("bid")
      ? "LinkedIn wants a bid amount for this objective. Enter one under “Bid (optional)” and try again."
      : m.includes("budget") && (m.includes("minimum") || m.includes("less than") || m.includes("too low") || m.includes("at least"))
        ? "The daily budget is below LinkedIn's minimum for this currency (10 USD a day or the equivalent). Raise it and try again."
        : m.includes("audience") || m.includes("targeting")
          ? "LinkedIn didn't accept the audience (it needs at least 300 members). Add locations, or remove job titles / industries, and try again."
          : m.includes("landing page") || m.includes("url")
            ? "LinkedIn didn't accept the destination link. Check that it opens and starts with https://."
            : m.includes("billing") || m.includes("payment") || m.includes("credit card")
              ? "The ad account has a billing problem. Fix it in Campaign Manager → Billing center, then try again."
              : null;
  return hint ? new AppError(err.status, `${hint} (${err.message})`, err.code, err.details) : err;
}
const rethrow = (step?: "post" | "upload") => (e: unknown) => Promise.reject(explain(e, step));

/* ------------------------------------------------------------------ account + campaign + group */

export interface LiAccountInfo {
  id: string;
  name: string | null;
  currency: string | null;
  status: string | null;
  servingStatuses: string[];
  /** The company page the account advertises for (urn:li:organization:…), or null. */
  organizationUrn: string | null;
}

export async function accountInfo(): Promise<LiAccountInfo> {
  const c = creds();
  const res = await li(`/adAccounts/${c.account}`).catch(rethrow());
  const b = res.body ?? {};
  const ref = str(b.reference);
  return {
    id: c.account,
    name: str(b.name),
    currency: str(b.currency),
    status: str(b.status),
    servingStatuses: Array.isArray(b.servingStatuses) ? b.servingStatuses.map(String) : [],
    organizationUrn: ref && /^urn:li:organization:\d+$/.test(ref) ? ref : null,
  };
}

export interface LiCampaignInfo {
  id: string;
  name: string;
  objective: string | null;
  status: string | null;
  dailyBudget: number | null;
  currency: string | null;
  groupId: string | null;
  targeting: TargetingSummary;
  start: number | null;
  end: number | null;
}

export async function getCampaign(campaignId: string): Promise<LiCampaignInfo> {
  const c = creds();
  let res;
  try {
    res = await li(`/adAccounts/${c.account}/adCampaigns/${campaignId}`);
  } catch (err) {
    if (err instanceof AppError && err.code === "upstream_not_found") throw new AppError(404, "Campaign not found in the connected ad account.", "not_found");
    throw explain(err);
  }
  const b = res.body ?? {};
  if (b.account && b.account !== c.accountUrn) throw new AppError(404, "Campaign not found in the connected ad account.", "not_found");
  return {
    id: String(b.id ?? campaignId),
    name: str(b.name) ?? "(no name)",
    objective: str(b.objectiveType),
    status: str(b.status),
    dailyBudget: num(b.dailyBudget?.amount),
    currency: str(b.dailyBudget?.currencyCode),
    groupId: lastPart(str(b.campaignGroup)),
    targeting: summarizeTargeting(b.targetingCriteria),
    start: num(b.runSchedule?.start),
    end: num(b.runSchedule?.end),
  };
}

export async function getGroup(groupId: string): Promise<{ id: string; name: string | null; status: string | null }> {
  const c = creds();
  let res;
  try {
    res = await li(`/adAccounts/${c.account}/adCampaignGroups/${groupId}`);
  } catch (err) {
    if (err instanceof AppError && err.code === "upstream_not_found") throw new AppError(404, "Campaign group not found in the connected ad account.", "not_found");
    throw explain(err);
  }
  const b = res.body ?? {};
  if (b.account && b.account !== c.accountUrn) throw new AppError(404, "Campaign group not found in the connected ad account.", "not_found");
  return { id: String(b.id ?? groupId), name: str(b.name), status: str(b.status) };
}

const DEFAULT_START_DELAY_MS = 60 * 60_000;
/** When the campaign starts: the chosen time, or an hour from now (as "Create campaign" does). */
export const startOf = (input: Pick<NewCampaignInput, "startTime">) => (input.startTime ? Date.parse(input.startTime) : Date.now() + DEFAULT_START_DELAY_MS);

export async function createGroup(name: string, start: number, end: number): Promise<string> {
  const c = creds();
  const res = await li(`/adAccounts/${c.account}/adCampaignGroups`, {
    method: "POST",
    json: { account: c.accountUrn, name, status: "DRAFT", runSchedule: { start, end } },
  }).catch(rethrow());
  const id = lastPart(createdId(res.headers));
  if (!id) throw new AppError(502, "LinkedIn didn't return the new campaign group's id.", "upstream_error");
  return id;
}

/** Creates the campaign as a DRAFT with its targeting, daily budget and schedule: nothing runs or spends. */
export async function createCampaign(input: NewCampaignInput, groupId: string, currency: string, format: "image" | "video" | null): Promise<string> {
  const c = creds();
  const objective = input.objective as LiSupportedObjective;
  const bid = BIDDING[objective];
  const bidding = input.bidAmount
    ? { costType: bid.manualCostType, unitCost: { amount: input.bidAmount.toFixed(2), currencyCode: currency }, optimizationTargetType: "NONE" }
    : { costType: bid.costType, optimizationTargetType: bid.optimizationTargetType };
  const res = await li(`/adAccounts/${c.account}/adCampaigns`, {
    method: "POST",
    json: {
      account: c.accountUrn,
      campaignGroup: `urn:li:sponsoredCampaignGroup:${groupId}`,
      name: input.name,
      objectiveType: objective,
      type: "SPONSORED_UPDATES",
      ...(format ? { format: format === "video" ? "SINGLE_VIDEO" : "STANDARD_UPDATE" } : {}),
      ...bidding,
      dailyBudget: { amount: input.dailyBudget.toFixed(2), currencyCode: currency },
      locale: campaignLocale(input.targeting.language),
      offsiteDeliveryEnabled: false,
      audienceExpansionEnabled: false,
      politicalIntent: "NOT_POLITICAL",
      runSchedule: { start: startOf(input), end: Date.parse(input.endTime) },
      targetingCriteria: targetingCriteriaFor(input.targeting),
      status: "DRAFT",
    },
  }).catch(rethrow());
  const id = lastPart(createdId(res.headers));
  if (!id) throw new AppError(502, "LinkedIn didn't return the new campaign's id.", "upstream_error");
  return id;
}

/* ------------------------------------------------------------------ post + creative */

/** A company-page post made only for ads (feedDistribution NONE: it never shows on the page's feed). */
export async function createPost(input: NewPostInput, adName: string, organizationUrn: string): Promise<string> {
  const c = creds();
  const res = await li("/posts", {
    method: "POST",
    json: {
      author: organizationUrn,
      commentary: input.commentary,
      visibility: "PUBLIC",
      distribution: { feedDistribution: "NONE", targetEntities: [], thirdPartyDistributionChannels: [] },
      content: { media: { title: input.headline, id: input.media.urn } },
      contentLandingPage: input.link,
      contentCallToActionLabel: input.callToAction,
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false,
      adContext: { dscAdAccount: c.accountUrn, dscAdType: input.media.kind === "video" ? "VIDEO" : "STANDARD", dscName: adName, dscStatus: "ACTIVE" },
    },
  }).catch((e) => {
    const out = explain(e, "post");
    if (out instanceof AppError && out.code === "post_permission") postRefusedAt = Date.now();
    return Promise.reject(out);
  });
  const urn = createdId(res.headers);
  if (!urn || !/^urn:li:(share|ugcPost):\d+$/.test(urn)) throw new AppError(502, "LinkedIn didn't return the new post's id.", "upstream_error");
  postRefusedAt = null;
  return urn;
}

export async function createCreative(campaignId: string, postUrn: string, name: string): Promise<string> {
  const c = creds();
  const res = await li(`/adAccounts/${c.account}/creatives`, {
    method: "POST",
    json: { campaign: `urn:li:sponsoredCampaign:${campaignId}`, content: { reference: postUrn }, intendedStatus: "DRAFT", name },
  }).catch(rethrow());
  const id = lastPart(createdId(res.headers));
  if (!id || !/^\d+$/.test(id)) throw new AppError(502, "LinkedIn didn't return the new creative's id.", "upstream_error");
  return id;
}

const partialUpdate = { "X-RestLi-Method": "PARTIAL_UPDATE" };

export async function setCreativeStatus(creativeId: string, status: "ACTIVE" | "PAUSED"): Promise<void> {
  const c = creds();
  await li(`/adAccounts/${c.account}/creatives/${enc(`urn:li:sponsoredCreative:${creativeId}`)}`, {
    method: "POST",
    headers: partialUpdate,
    json: { patch: { $set: { intendedStatus: status } } },
  }).catch(rethrow());
}

/** The existing "Resume" call (linkedinAds.ts), unchanged. */
export async function setCampaignActive(campaignId: string): Promise<void> {
  await setCampaignStatus(campaignId, "ACTIVE").catch(rethrow());
}

export async function setGroupStatus(groupId: string, status: "ACTIVE" | "PAUSED"): Promise<void> {
  const c = creds();
  await li(`/adAccounts/${c.account}/adCampaignGroups/${groupId}`, {
    method: "POST",
    headers: partialUpdate,
    json: { patch: { $set: { status } } },
  }).catch(rethrow());
}

export interface LiLiveCreative {
  id: string;
  intendedStatus: string | null;
  reviewStatus: string | null;
  rejectionReasons: unknown;
  isServing: boolean | null;
  holdReasons: string[];
}

/** Live state + review for up to 50 creatives at once. */
export async function liveCreatives(ids: string[]): Promise<Map<string, LiLiveCreative>> {
  const out = new Map<string, LiLiveCreative>();
  if (ids.length === 0) return out;
  const c = creds();
  const list = ids
    .slice(0, 50)
    .map((id) => enc(`urn:li:sponsoredCreative:${id}`))
    .join(",");
  const res = await li(`/adAccounts/${c.account}/creatives?ids=List(${list})`);
  const results = (res.body?.results ?? {}) as Record<string, unknown>;
  for (const [key, raw] of Object.entries(results)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = raw as any;
    let urn = key;
    try {
      urn = decodeURIComponent(key);
    } catch {
      /* keep */
    }
    const id = lastPart(urn) ?? key;
    out.set(id, {
      id,
      intendedStatus: str(r?.intendedStatus),
      reviewStatus: str(r?.review?.status),
      rejectionReasons: r?.review?.rejectionReasons ?? [],
      isServing: typeof r?.isServing === "boolean" ? r.isServing : null,
      holdReasons: Array.isArray(r?.servingHoldReasons) ? r.servingHoldReasons.map(String) : [],
    });
  }
  return out;
}

/* ------------------------------------------------------------------ targeting search + budget limits */

export async function searchTargeting(facet: LiFacet, query: string): Promise<Array<{ urn: string; name: string }>> {
  const res = await li(`/adTargetingEntities?q=typeahead&facet=${enc(LI_FACETS[facet].facet)}&query=${enc(query)}&queryVersion=QUERY_USES_URNS`).catch(rethrow());
  const elements: unknown[] = Array.isArray(res.body?.elements) ? res.body.elements : [];
  return (
    elements
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((e: any) => ({ urn: String(e?.urn ?? ""), name: String(e?.name ?? "") }))
      .filter((e) => LI_FACETS[facet].urn.test(e.urn) && e.name)
      .slice(0, 20)
  );
}

export interface BudgetHints {
  currency: string | null;
  /** LinkedIn's minimum daily budget in the account currency, or null when unknown. */
  minDaily: number | null;
  source: "linkedin" | "usd_rule" | "unknown";
}

/**
 * LinkedIn's minimum daily budget. Asks LinkedIn (adBudgetPricing, for the chosen locations) first; when that fails,
 * a USD account uses the documented 10 USD; any other currency is "unknown" (the wizard then says what to enter).
 */
export async function budgetHints(locations: string[]): Promise<BudgetHints> {
  const c = creds();
  const acct = await accountInfo();
  const currency = acct.currency;
  if (locations.length > 0) {
    try {
      const geo = locations
        .slice(0, 20)
        .map((u) => enc(u))
        .join(",");
      const target = `(include:(and:List((or:(${enc(LI_FACETS.locations.facet)}:List(${geo}))))))`;
      const res = await li(`/adBudgetPricing?account=${enc(c.accountUrn)}&bidType=CPM&campaignType=SPONSORED_UPDATES&matchType=EXACT&q=criteriaV2&target=${target}`);
      const el = Array.isArray(res.body?.elements) ? res.body.elements[0] : null;
      const min = num(el?.dailyBudgetLimits?.min?.amount);
      if (min !== null && min > 0) return { currency: str(el?.dailyBudgetLimits?.min?.currencyCode) ?? currency, minDaily: min, source: "linkedin" };
    } catch (err) {
      logger.info({ platform: "linkedin", code: err instanceof AppError ? err.code : "error" }, "linkedin budget pricing unavailable");
    }
  }
  if (!currency || currency === "USD") return { currency: currency ?? "USD", minDaily: LI_MIN_DAILY_BUDGET_USD, source: "usd_rule" };
  return { currency, minDaily: null, source: "unknown" };
}

/* ------------------------------------------------------------------ readiness (when the wizard opens) */

export type CheckState = "ok" | "warn" | "fail" | "untested";
export interface ReadinessCheck {
  id: string;
  label: string;
  state: CheckState;
  message: string;
}
export interface LiReadiness {
  ready: boolean;
  /** New posts and uploads are possible (company page linked, post permission not known to be refused). */
  canCreatePosts: boolean;
  account: { name: string | null; currency: string | null; organizationUrn: string | null } | null;
  checks: ReadinessCheck[];
}

const READINESS_TTL_MS = 60_000;
let readinessCache: { key: string; at: number; value: LiReadiness } | null = null;
/** Set when LinkedIn refused a post (missing w_organization_social / page role); cleared by the next successful post. */
let postRefusedAt: number | null = null;

const errText = (err: unknown) => (err instanceof AppError ? err.message : "Something went wrong.");
const CAN_CREATE = ["ACCOUNT_BILLING_ADMIN", "ACCOUNT_MANAGER", "CAMPAIGN_MANAGER"];

export async function readiness(force = false): Promise<LiReadiness> {
  const s = linkedinSettings();
  const key = [s.adAccountId, s.token?.slice(-6), postRefusedAt].join("|");
  if (!force && readinessCache && readinessCache.key === key && Date.now() - readinessCache.at < READINESS_TTL_MS) return readinessCache.value;

  const checks: ReadinessCheck[] = [];
  const where = isAutomationCredentialSettingsEnabled() ? "Settings → Automation credentials (or .env)" : ".env";
  if (!s.configured) {
    checks.push({ id: "ads", label: "LinkedIn ads connection", state: "fail", message: `Not connected: set LINKEDIN_ACCESS_TOKEN and LINKEDIN_AD_ACCOUNT_ID in ${where}.` });
    return remember(key, { ready: false, canCreatePosts: false, account: null, checks });
  }
  const c = creds();
  const [acct, users] = await Promise.allSettled([accountInfo(), li("/adAccountUsers?q=authenticatedUser")]);

  let account: LiReadiness["account"] = null;
  let orgOk = false;
  // 1. ad account reachable, active, not on a billing hold
  if (acct.status === "rejected") {
    checks.push({ id: "ads", label: "LinkedIn ad account", state: "fail", message: errText(acct.reason) });
  } else {
    const a = acct.value;
    account = { name: a.name, currency: a.currency, organizationUrn: a.organizationUrn };
    const active = a.status === "ACTIVE";
    checks.push({
      id: "ads",
      label: "Ad account",
      state: active ? "ok" : "fail",
      message: active ? `${a.name ?? c.account} (${a.currency ?? "?"})` : `The ad account isn't active (status ${a.status ?? "unknown"}). Fix it in Campaign Manager first.`,
    });
    const holds = a.servingStatuses.filter((x) => x !== "RUNNABLE");
    checks.push(
      holds.length === 0
        ? { id: "billing", label: "Billing", state: "ok", message: "No serving holds" }
        : {
            id: "billing",
            label: "Billing",
            state: "warn",
            message: `The account has serving holds (${holds.join(", ")}). Ads can be created as drafts, but they won't deliver until this is fixed in Campaign Manager → Billing center.`,
          },
    );
    // 3. company page linked to the ad account (owner of uploads and posts)
    orgOk = !!a.organizationUrn;
    checks.push(
      orgOk
        ? { id: "page", label: "Company page", state: "ok", message: `Linked (${a.organizationUrn})` }
        : {
            id: "page",
            label: "Company page",
            state: "warn",
            message: "The ad account isn't linked to a company page, so images, videos and new posts can't be made here. You can still use an existing post (its URN).",
          },
    );
  }

  // 2. your role on the ad account
  if (users.status === "rejected") {
    checks.push({ id: "role", label: "Your role on the ad account", state: "warn", message: `Couldn't check: ${errText(users.reason)}` });
  } else {
    const list: Array<{ account?: string; role?: string }> = Array.isArray(users.value.body?.elements) ? users.value.body.elements : [];
    const role = list.find((u) => u.account === c.accountUrn)?.role ?? null;
    checks.push(
      !role
        ? { id: "role", label: "Your role on the ad account", state: "warn", message: "The token's user isn't listed on this ad account. If creating fails, add them in Campaign Manager → Manage access." }
        : CAN_CREATE.includes(role)
          ? { id: "role", label: "Your role on the ad account", state: "ok", message: role }
          : role === "CREATIVE_MANAGER"
            ? { id: "role", label: "Your role on the ad account", state: "warn", message: "Creative manager: ads can be added to existing campaigns, but new campaigns need Campaign manager or higher." }
            : { id: "role", label: "Your role on the ad account", state: "fail", message: `${role}: this role can't create ads. Ask an account manager for Campaign manager access.` },
    );
  }

  // 4. w_organization_social — LinkedIn only says when a post is made
  checks.push(
    postRefusedAt
      ? {
          id: "post_permission",
          label: "Company-page posts (w_organization_social)",
          state: "warn",
          message: "LinkedIn refused the last post: the token is missing w_organization_social or your page role. Use an existing post, or re-issue the token with w_organization_social.",
        }
      : {
          id: "post_permission",
          label: "Company-page posts (w_organization_social)",
          state: "untested",
          message: "Untested: LinkedIn only says whether the token can create company-page posts when one is made. If it can't, you can use an existing post instead.",
        },
  );

  const ready = checks.every((ch) => ch.state !== "fail");
  return remember(key, { ready, canCreatePosts: orgOk && !postRefusedAt, account, checks });
}

function remember(key: string, value: LiReadiness): LiReadiness {
  readinessCache = { key, at: Date.now(), value };
  return value;
}

/** Tests only. */
export function resetLinkedInAdCreationState(): void {
  readinessCache = null;
  postRefusedAt = null;
  for (const s of sessions.values()) void cleanup(s);
  sessions.clear();
}

/* ------------------------------------------------------------------ chunked uploads */

// The browser sends a file in pieces of at most LI_UPLOAD_CHUNK_BYTES (one request each, under nginx's 25 MB limit).
//   image: the pieces are appended to a temp file; when the last arrives it is registered (initializeUpload) and PUT to
//          LinkedIn's upload URL, then the file is deleted
//   video: registered when the upload starts (LinkedIn needs the size); pieces are PUT to LinkedIn in the byte ranges it
//          asked for, as soon as each range is here; the last piece finalizes the upload with every part's ETag
// A session belongs to the user who started it, is single-file, takes pieces strictly in order, and expires after
// 2 hours. Sessions live in this API process (one API process runs: see deploy/ecosystem.config.cjs).

const SESSION_TTL_MS = 2 * 60 * 60_000;
const MAX_SESSIONS_PER_USER = 12;
const MAX_VIDEO_BUFFER = 64 * 1024 * 1024;

export const LI_IMAGE_TYPES = { "image/jpeg": "jpg", "image/png": "png" } as const;
export const LI_VIDEO_TYPES = { "video/mp4": "mp4" } as const;

interface BaseSession {
  id: string;
  userId: string;
  size: number;
  received: number;
  createdAt: number;
  busy: boolean;
}
interface ImageSession extends BaseSession {
  kind: "image";
  mime: keyof typeof LI_IMAGE_TYPES;
  tmpPath: string;
  owner: string;
}
interface Part {
  url: string;
  first: number;
  last: number;
}
interface VideoSession extends BaseSession {
  kind: "video";
  mime: keyof typeof LI_VIDEO_TYPES;
  videoUrn: string;
  uploadToken: string;
  parts: Part[];
  nextPart: number;
  etags: string[];
  buffer: Buffer;
  bufStart: number;
}
type Session = ImageSession | VideoSession;

const sessions = new Map<string, Session>();
const uploadDir = () => join(tmpdir(), "kagzso-li-ad-uploads");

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

/** Uploads need the company page as owner. */
async function owner(): Promise<string> {
  const a = await accountInfo();
  if (!a.organizationUrn)
    throw new AppError(409, "The ad account isn't linked to a company page, so media can't be uploaded here. Use an existing post instead.", "no_company_page");
  return a.organizationUrn;
}

/** PUT raw bytes to a LinkedIn upload URL, with upstream()'s rules: header token, timeout, mapped + scrubbed errors. */
async function putBytes(url: string, bytes: Buffer, contentType: string, timeoutMs = 120_000): Promise<Headers> {
  const c = creds();
  if (!/^https:\/\/([a-z0-9-]+\.)*linkedin\.com\//i.test(url)) throw new AppError(502, "LinkedIn returned an unexpected upload address.", "upstream_error");
  let res: Response;
  try {
    res = await fetch(url, {
      method: "PUT",
      headers: { Authorization: `Bearer ${c.token}`, "Content-Type": contentType },
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    const timedOut = name === "TimeoutError" || name === "AbortError";
    logger.warn({ platform: "linkedin", timedOut }, "ad upload unreachable");
    throw timedOut
      ? new AppError(504, "LinkedIn didn't answer in time — try the upload again.", "upstream_timeout")
      : new AppError(502, "Couldn't reach LinkedIn — check the server's internet connection.", "upstream_unreachable");
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    throw explain(toUpstreamError({ platform: "linkedin", tokenEnvVar: TOKEN_VAR }, res.status, body, res.headers), "upload");
  }
  await res.arrayBuffer().catch(() => undefined);
  return res.headers;
}

export interface StartUpload {
  fileName: string;
  fileSize: number;
  mimeType: string;
}

export async function startImageUpload(userId: string, input: StartUpload) {
  creds();
  if (!(input.mimeType in LI_IMAGE_TYPES)) throw new AppError(400, "Images must be JPG or PNG.", "bad_request");
  if (input.fileSize > LI_IMAGE_MAX_BYTES) throw new AppError(400, "LinkedIn ad images can be at most 5 MB.", "bad_request");
  admit(userId);
  const org = await owner();
  await mkdir(uploadDir(), { recursive: true });
  const id = randomUUID();
  sessions.set(id, {
    kind: "image",
    id,
    userId,
    size: input.fileSize,
    received: 0,
    createdAt: Date.now(),
    busy: false,
    mime: input.mimeType as keyof typeof LI_IMAGE_TYPES,
    tmpPath: join(uploadDir(), `${id}.part`),
    owner: org,
  });
  return { uploadId: id, chunkBytes: LI_UPLOAD_CHUNK_BYTES };
}

export async function startVideoUpload(userId: string, input: StartUpload) {
  creds();
  if (!(input.mimeType in LI_VIDEO_TYPES)) throw new AppError(400, "LinkedIn ad videos must be MP4.", "bad_request");
  if (input.fileSize < LI_VIDEO_MIN_BYTES) throw new AppError(400, "LinkedIn ad videos must be at least 75 KB.", "bad_request");
  if (input.fileSize > LI_VIDEO_MAX_BYTES) throw new AppError(400, "LinkedIn ad videos can be at most 200 MB.", "bad_request");
  admit(userId);
  const org = await owner();
  const res = await li("/videos?action=initializeUpload", {
    method: "POST",
    json: { initializeUploadRequest: { owner: org, fileSizeBytes: input.fileSize, uploadCaptions: false, uploadThumbnail: false } },
  }).catch(rethrow("upload"));
  const v = res.body?.value ?? {};
  const videoUrn = str(v.video);
  const parts: Part[] = (Array.isArray(v.uploadInstructions) ? v.uploadInstructions : [])
    .map((p: { uploadUrl?: unknown; firstByte?: unknown; lastByte?: unknown }) => ({ url: String(p?.uploadUrl ?? ""), first: num(p?.firstByte) ?? -1, last: num(p?.lastByte) ?? -1 }))
    .sort((a: Part, b: Part) => a.first - b.first);
  const contiguous = parts.length > 0 && parts[0]!.first === 0 && parts.every((p, i) => p.url && p.last >= p.first && (i === 0 || p.first === parts[i - 1]!.last + 1));
  if (!videoUrn || !contiguous || parts.at(-1)!.last !== input.fileSize - 1) throw new AppError(502, "LinkedIn didn't start the video upload.", "upstream_error");
  const id = randomUUID();
  sessions.set(id, {
    kind: "video",
    id,
    userId,
    size: input.fileSize,
    received: 0,
    createdAt: Date.now(),
    busy: false,
    mime: input.mimeType as keyof typeof LI_VIDEO_TYPES,
    videoUrn,
    uploadToken: str(v.uploadToken) ?? "",
    parts,
    nextPart: 0,
    etags: [],
    buffer: Buffer.alloc(0),
    bufStart: 0,
  });
  return { uploadId: id, urn: videoUrn, chunkBytes: LI_UPLOAD_CHUNK_BYTES };
}

function looksLike(kind: "image" | "video", mime: string, head: Buffer): boolean {
  if (kind === "image") {
    if (mime === "image/jpeg") return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    return head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  }
  return head.length >= 8 && head.subarray(4, 8).toString("latin1") === "ftyp";
}

export type ChunkResult = { done: false; received: number } | { done: true; received: number; kind: "image" | "video"; urn: string };

/** One piece of an upload, at `offset` (must equal the bytes received so far). The last piece completes it. */
export async function putChunk(userId: string, uploadId: string, offset: number, chunk: Buffer): Promise<ChunkResult> {
  const s = sessions.get(uploadId);
  if (!s || s.userId !== userId) throw new AppError(404, "Upload not found or expired — start it again.", "not_found");
  if (s.busy) throw new AppError(409, "The previous piece is still being uploaded.", "conflict");
  if (offset !== s.received) throw new AppError(409, `Upload out of order: expected offset ${s.received}.`, "upload_offset", { expected: s.received });
  if (chunk.length === 0 || chunk.length > LI_UPLOAD_CHUNK_BYTES) throw new AppError(400, "Each upload piece must be 1 byte to 8 MB.", "bad_request");
  if (s.received + chunk.length > s.size) throw new AppError(400, "The upload is larger than the size given at the start.", "bad_request");
  if (offset === 0 && !looksLike(s.kind, s.mime, chunk.subarray(0, 16))) {
    await cleanup(s);
    throw new AppError(400, s.kind === "image" ? "This file isn't a real JPG / PNG image." : "This file isn't a real MP4 video.", "bad_request");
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

  const res = await li("/images?action=initializeUpload", { method: "POST", json: { initializeUploadRequest: { owner: s.owner } } }).catch(rethrow("upload"));
  const uploadUrl = str(res.body?.value?.uploadUrl);
  const urn = str(res.body?.value?.image);
  if (!uploadUrl || !urn) throw new AppError(502, "LinkedIn didn't start the image upload.", "upstream_error");
  const bytes = await readFile(s.tmpPath);
  await putBytes(uploadUrl, bytes, s.mime);
  await cleanup(s);
  return { done: true, received: s.received, kind: "image", urn };
}

async function videoChunk(s: VideoSession, chunk: Buffer): Promise<ChunkResult> {
  s.buffer = s.buffer.length ? Buffer.concat([s.buffer, chunk]) : Buffer.from(chunk);
  s.received += chunk.length;
  if (s.buffer.length > MAX_VIDEO_BUFFER) throw new AppError(502, "LinkedIn asked for upload parts larger than this server allows.", "upstream_error");

  // PUT every part LinkedIn asked for that is fully here, in order; keep each part's ETag for finalizeUpload.
  while (s.nextPart < s.parts.length && s.bufStart + s.buffer.length > s.parts[s.nextPart]!.last) {
    const p = s.parts[s.nextPart]!;
    const headers = await putBytes(p.url, s.buffer.subarray(p.first - s.bufStart, p.last + 1 - s.bufStart), "application/octet-stream");
    const etag = headers.get("etag");
    if (!etag) throw new AppError(502, "LinkedIn didn't confirm a video part.", "upstream_error");
    s.etags.push(etag);
    s.nextPart++;
    const drop = p.last + 1 - s.bufStart;
    s.buffer = s.buffer.subarray(drop);
    s.bufStart += drop;
  }

  if (s.received < s.size) return { done: false, received: s.received };
  if (s.nextPart < s.parts.length) throw new AppError(502, "LinkedIn still expects more of the video than was sent.", "upstream_error");
  await li("/videos?action=finalizeUpload", {
    method: "POST",
    json: { finalizeUploadRequest: { video: s.videoUrn, uploadToken: s.uploadToken, uploadedPartIds: s.etags } },
  }).catch(rethrow("upload"));
  const urn = s.videoUrn;
  await cleanup(s);
  return { done: true, received: s.received, kind: "video", urn };
}

export type MediaState = "processing" | "ready" | "error";

/** LinkedIn processes images and videos after upload: AVAILABLE = ready. */
export async function mediaStatus(urn: string): Promise<{ state: MediaState; message: string | null }> {
  const path = urn.startsWith("urn:li:video:") ? "videos" : "images";
  const res = await li(`/${path}/${enc(urn)}`).catch(rethrow());
  const raw = String(res.body?.status ?? "");
  const state: MediaState = raw === "AVAILABLE" ? "ready" : raw === "PROCESSING_FAILED" ? "error" : "processing";
  return { state, message: state === "error" ? "LinkedIn couldn't process this file. Check its format (MP4 / H.264 for video) and upload it again." : null };
}
