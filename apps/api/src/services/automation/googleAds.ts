// Google Ads API (REST) — the Google Ads page (ENABLE_GOOGLE_ADS). Search campaigns only.
//
// Requests follow the same rules as services/automation/upstream.ts (which only knows LinkedIn and Meta, and is not
// changed): the access token and developer token go in headers only, every request has a timeout, any text that
// comes back is scrubbed of every secret (redactSecrets() plus the Google secrets and the current access token), and
// errors become AppErrors with what to do — never a 401 (that would sign the user out of this app).
// Logging: status, Google's error kind / value and request id only; never bodies, URLs with secrets, or headers.
//
//   access token   POST oauth2.googleapis.com/token                      refresh token → 1-hour access token (cached)
//   accounts       GET  /{v}/customers:listAccessibleCustomers
//   account        POST /{v}/customers/{cid}/googleAds:search            customer (name, currency, time zone, status…)
//   billing        POST …googleAds:search                                billing_setup.status
//   campaigns      POST …googleAds:search                                campaigns + last-30-day metrics
//   locations      POST /{v}/geoTargetConstants:suggest
//   create         POST /{v}/customers/{cid}/googleAds:mutate            ONE atomic request (validateOnly first):
//                  budget → campaign (PAUSED, Search, Maximize clicks, end date) → locations / languages / negative
//                  keywords → ad group (PAUSED) → responsive search ad (PAUSED) → keywords
//   add ad group   POST …googleAds:mutate                                the same for one ad group in a campaign that
//                  exists (validateOnly first): ad group + ad PAUSED, keywords. The campaign is not touched
//   publish        POST …googleAds:mutate                                ad + ad group ENABLED, atomically; NEVER the
//                  campaign (only Resume turns a campaign on)
//   pause/resume   POST …googleAds:mutate                                campaign status (update mask "status")
//   review         POST …googleAds:search                                ad_group_ad.policy_summary

import { googleAdsSecrets, googleAdsSettings, isGoogleAdsCredentialSettingsEnabled } from "../../config/googleAds.js";
import {
  adGroupBlock,
  campaignStateOf,
  endDateOf,
  endDateTime,
  fromMicros,
  networkOf,
  objectiveOf,
  startDateTime,
  toMicros,
  type GoogleAdGroupInput,
  type GoogleBuildInput,
  type GoogleCampaignState,
} from "../../domain/automation/googleAdsRules.js";
import { todayIn } from "../../domain/automation/googleAdsInsightsRules.js";
import { AppError } from "../../http/errors.js";
import { logger } from "../../logger.js";
import { redactSecrets } from "./upstream.js";

const OAUTH_URL = "https://oauth2.googleapis.com/token";
const API = "https://googleads.googleapis.com";
const TIMEOUT_MS = 20_000;

const where = () => (isGoogleAdsCredentialSettingsEnabled() ? "Settings → Google Ads credentials (or .env)" : ".env");

function creds() {
  const s = googleAdsSettings();
  if (!s.configured) {
    throw new AppError(409, `Google Ads isn't connected: set ${s.missing.join(", ")} in ${where()}.`, "not_connected");
  }
  return s as Required<Pick<typeof s, "developerToken" | "clientId" | "clientSecret" | "refreshToken" | "customerId" | "apiVersion">> & typeof s;
}

/* ------------------------------------------------------------------ secrets */

let token: { key: string; value: string; expiresAt: number } | null = null;

/** Removes every Google secret, the current access token, and anything token-like from `text`. */
export function redactGoogle(text: string): string {
  let out = redactSecrets(text);
  const extra = [...googleAdsSecrets(), ...(token ? [token.value] : [])];
  for (const s of extra) out = out.split(s).join("[redacted]");
  return out.replace(/ya29\.[A-Za-z0-9._-]+/g, "[redacted]").replace(/1\/\/[A-Za-z0-9._-]{20,}/g, "[redacted]");
}
/** Google puts account numbers (1234567890 or 123-456-7890) into some messages: not for the page or the log table. */
const hideAccountIds = (s: string) => s.replace(/\b\d{3}-?\d{3}-?\d{4}\b/g, "[account]");
const clip = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n)}…` : s);

async function timed(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    const timedOut = name === "TimeoutError" || name === "AbortError";
    logger.warn({ platform: "google", timedOut }, "google ads unreachable");
    throw timedOut
      ? new AppError(504, "Google Ads didn't answer in time — try again.", "upstream_timeout")
      : new AppError(502, "Couldn't reach Google Ads — check the server's internet connection.", "upstream_unreachable");
  }
}

async function readJson(res: Response): Promise<any> {
  const text = await res.text().catch(() => "");
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ OAuth access token */

const TOKEN_HELP =
  "If the OAuth consent screen is still in “Testing”, Google expires refresh tokens after 7 days: set it to “In production” and create a new refresh token.";

export async function accessToken(): Promise<string> {
  const c = creds();
  const key = `${c.clientId}|${c.refreshToken.slice(-8)}`;
  if (token && token.key === key && Date.now() < token.expiresAt - 60_000) return token.value;
  const res = await timed(OAUTH_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, refresh_token: c.refreshToken, grant_type: "refresh_token" }).toString(),
  });
  const body = await readJson(res);
  if (!res.ok || typeof body?.access_token !== "string") {
    const code = typeof body?.error === "string" ? body.error : "error";
    logger.warn({ platform: "google", status: res.status, oauthError: code }, "google ads oauth refused");
    if (res.status === 429) throw new AppError(429, "Google sign-in rate limit reached — try again in a minute.", "rate_limited", { retryAfterSec: 60 });
    throw new AppError(
      502,
      code === "invalid_client" || code === "unauthorized_client"
        ? `Google refused the OAuth client (GOOGLE_ADS_CLIENT_ID / GOOGLE_ADS_CLIENT_SECRET). Check both in ${where()}.`
        : `Google refused the refresh token (expired or revoked). Create a new one and save it as GOOGLE_ADS_REFRESH_TOKEN in ${where()}. ${TOKEN_HELP}`,
      "token_invalid",
    );
  }
  token = { key, value: body.access_token, expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000 };
  return token.value;
}

/* ------------------------------------------------------------------ requests + errors */

/** Google's error body → an AppError with what to do. Exported for tests. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toGoogleError(status: number, body: any): AppError {
  const err = body?.error ?? {};
  const details: unknown[] = Array.isArray(err.details) ? err.details : [];
  const failure = details.find((d) => Array.isArray((d as { errors?: unknown })?.errors)) as { errors: any[]; requestId?: string } | undefined;
  const first = failure?.errors?.[0];
  const [kind, value] = (Object.entries(first?.errorCode ?? {})[0] ?? []) as [string | undefined, string | undefined];
  const fieldPath = Array.isArray(first?.location?.fieldPathElements)
    ? first.location.fieldPathElements.map((e: { fieldName?: string }) => e?.fieldName).filter(Boolean).join(".")
    : "";
  const raw = String(first?.message ?? err.message ?? "").trim();
  const detail = raw ? clip(hideAccountIds(redactGoogle(raw))) + (fieldPath ? ` (field: ${fieldPath})` : "") : "";
  logger.warn({ platform: "google", status, errorKind: kind, errorValue: value, requestId: failure?.requestId }, "google ads error");

  if (status === 429 || kind === "quotaError") return new AppError(429, "Google Ads rate limit reached — try again in a minute.", "rate_limited", { retryAfterSec: 60 });
  // Access is approved per Google Cloud project (the one that owns the OAuth client), not only per developer token.
  if (value === "CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION")
    return new AppError(
      502,
      "The Google Cloud project behind GOOGLE_ADS_CLIENT_ID is approved for Google Ads test accounts only. Apply for production access (Explorer) at https://console.cloud.google.com/google/ads-apis/overview, or point GOOGLE_ADS_CUSTOMER_ID at a test account.",
      "developer_token_test_only",
    );
  if (status === 401 || kind === "authenticationError")
    return new AppError(502, `Google Ads rejected the sign-in${value ? ` (${value})` : ""}. Check GOOGLE_ADS_REFRESH_TOKEN and the OAuth client in ${where()}. ${TOKEN_HELP}`, "token_invalid");
  if (kind === "authorizationError") {
    if (value === "DEVELOPER_TOKEN_NOT_APPROVED")
      return new AppError(
        502,
        "The developer token is test-only: it works with Google Ads test accounts only. Apply for Basic access in the manager account's API Center, or point GOOGLE_ADS_CUSTOMER_ID at a test account.",
        "developer_token_test_only",
      );
    if (value === "USER_PERMISSION_DENIED")
      return new AppError(
        502,
        "The connected Google user has no access to this Google Ads account. If access goes through a manager account, set GOOGLE_ADS_LOGIN_CUSTOMER_ID to it.",
        "permission_denied",
      );
    if (value === "CUSTOMER_NOT_ENABLED") return new AppError(409, "The Google Ads account isn't enabled (not set up, or cancelled). Fix it in Google Ads first.", "account_not_enabled");
    return new AppError(502, `Google Ads refused: the developer token or user isn't allowed to do this${value ? ` (${value})` : ""}.`, "permission_denied");
  }
  if (kind === "policyFindingError" || kind === "policyViolationError")
    return new AppError(400, `Google's ad policies flagged this ad${detail ? `: ${detail}` : "."} Change the text, keywords or final URL and try again.`, "policy");
  if (status === 404) return new AppError(404, `Google Ads: not found.${detail ? ` (${detail})` : ""}`, "upstream_not_found");
  if (status >= 400 && status < 500) {
    const hint =
      kind === "campaignBudgetError" || /budget/i.test(raw)
        ? "Google didn't accept the budget. "
        : kind === "dateError" || kind === "dateRangeError" || /date/i.test(fieldPath)
          ? "Google didn't accept the dates (they are in the account's time zone). "
          : /url/i.test(fieldPath) || kind === "urlFieldError"
            ? "Google didn't accept the final URL. "
            : "";
    return new AppError(400, `${hint}Google Ads rejected the request${detail ? `: ${detail}` : "."}`, "upstream_rejected", value ? { googleError: `${kind}.${value}` } : undefined);
  }
  return new AppError(502, `Google Ads had a problem (HTTP ${status}) — try again shortly.`, "upstream_error");
}

async function gads(path: string, init: { method?: "GET" | "POST"; json?: unknown } = {}): Promise<any> {
  const c = creds();
  const headers: Record<string, string> = { Authorization: `Bearer ${await accessToken()}`, "developer-token": c.developerToken };
  if (c.loginCustomerId) headers["login-customer-id"] = c.loginCustomerId;
  if (init.json !== undefined) headers["Content-Type"] = "application/json";
  const res = await timed(`${API}/${c.apiVersion}/${path}`, { method: init.method ?? "GET", headers, body: init.json === undefined ? undefined : JSON.stringify(init.json) });
  const body = await readJson(res);
  if (!res.ok) throw toGoogleError(res.status, body);
  return body;
}

/**
 * GAQL search, all pages (up to 10). When Google refuses a query, the person reading the page can't fix it, so they get
 * one plain sentence; Google's error kind and request id are in the log (toGoogleError).
 */
export async function search(query: string): Promise<any[]> {
  try {
    return await searchPages(query);
  } catch (err) {
    if (err instanceof AppError && err.code === "upstream_rejected")
      throw new AppError(400, "Google Ads couldn't answer this request. Try again; if it keeps happening, the app's Google Ads connection needs an update.", "upstream_rejected");
    throw err;
  }
}

async function searchPages(query: string): Promise<any[]> {
  const c = creds();
  const out: any[] = [];
  let pageToken: string | undefined;
  for (let i = 0; i < 10; i++) {
    const body = await gads(`customers/${c.customerId}/googleAds:search`, { method: "POST", json: { query, ...(pageToken ? { pageToken } : {}) } });
    if (Array.isArray(body?.results)) out.push(...body.results);
    pageToken = typeof body?.nextPageToken === "string" && body.nextPageToken ? body.nextPageToken : undefined;
    if (!pageToken) break;
  }
  return out;
}

async function mutate(operations: unknown[], validateOnly = false): Promise<any[]> {
  const c = creds();
  const body = await gads(`customers/${c.customerId}/googleAds:mutate`, { method: "POST", json: { mutateOperations: operations, ...(validateOnly ? { validateOnly: true } : {}) } });
  return Array.isArray(body?.mutateOperationResponses) ? body.mutateOperationResponses : [];
}

const str = (v: unknown) => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null);
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const lastId = (resourceName: unknown) => {
  const s = str(resourceName);
  return s ? (s.split("/").pop() ?? null) : null;
};

/* ------------------------------------------------------------------ account */

export interface GoogleAccount {
  id: string;
  name: string | null;
  currency: string | null;
  timeZone: string | null;
  status: string | null;
  manager: boolean;
  testAccount: boolean;
}

export async function getAccount(): Promise<GoogleAccount> {
  const c = creds();
  const rows = await search("SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone, customer.status, customer.manager, customer.test_account FROM customer");
  const cu = rows[0]?.customer ?? {};
  return {
    id: str(cu.id) ?? c.customerId,
    name: str(cu.descriptiveName),
    currency: str(cu.currencyCode),
    timeZone: str(cu.timeZone),
    status: str(cu.status),
    manager: cu.manager === true,
    testAccount: cu.testAccount === true,
  };
}

/* ------------------------------------------------------------------ campaigns */

export interface GoogleCampaign {
  id: string;
  name: string;
  status: string;
  state: GoogleCampaignState;
  /** From the bidding type ("Other" when it can't be told). */
  objective: string;
  /** "Google Search", "Google Search + Search partners", "Performance Max"… null = unknown. */
  network: string | null;
  dailyBudget: number | null;
  currency: string | null;
  /** YYYY-MM-DD in the account's time zone; null = runs forever. */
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

const CAMPAIGN_SELECT =
  "SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.bidding_strategy_type, campaign.network_settings.target_google_search, campaign.network_settings.target_search_network, campaign.network_settings.target_content_network, campaign.end_date_time, campaign_budget.amount_micros FROM campaign";

function campaignOf(r: any, account: GoogleAccount): GoogleCampaign {
  const status = str(r?.campaign?.status) ?? "";
  const channel = str(r?.campaign?.advertisingChannelType);
  const endDate = endDateOf(r?.campaign?.endDateTime);
  const state = campaignStateOf(status, endDate, todayIn(account.timeZone));
  return {
    id: str(r?.campaign?.id) ?? "",
    name: str(r?.campaign?.name) ?? "(no name)",
    status,
    state,
    objective: objectiveOf(str(r?.campaign?.biddingStrategyType)),
    network: networkOf(channel, r?.campaign?.networkSettings),
    dailyBudget: fromMicros(r?.campaignBudget?.amountMicros),
    currency: account.currency,
    endDate,
    spend: null,
    impressions: null,
    clicks: null,
    conversions: null,
    canPause: state === "active",
    canResume: state === "paused",
    addAdGroupBlocked: adGroupBlock({ channel, state, endDate }),
  };
}

/** One campaign as Google has it right now (null = not in this account). */
export async function getCampaign(campaignId: string, account: GoogleAccount): Promise<GoogleCampaign | null> {
  const rows = await search(`${CAMPAIGN_SELECT} WHERE campaign.id = ${campaignId}`);
  return rows[0] ? campaignOf(rows[0], account) : null;
}

export interface CampaignList {
  campaigns: GoogleCampaign[];
  metricsError: string | null;
  currency: string | null;
  account: { name: string | null; currency: string | null; status: string | null };
}

export async function listCampaigns(): Promise<CampaignList> {
  const [account, rows] = await Promise.all([getAccount(), search(`${CAMPAIGN_SELECT} WHERE campaign.status != 'REMOVED' ORDER BY campaign.id DESC LIMIT 200`)]);
  const campaigns = rows.map((r) => campaignOf(r, account));
  let metricsError: string | null = null;
  try {
    const m = await search(
      "SELECT campaign.id, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM campaign WHERE segments.date DURING LAST_30_DAYS AND campaign.status != 'REMOVED'",
    );
    const byId = new Map(m.map((r) => [str(r?.campaign?.id), r?.metrics ?? {}]));
    for (const c of campaigns) {
      const x = byId.get(c.id) ?? {};
      c.spend = fromMicros(x.costMicros) ?? 0;
      c.impressions = num(x.impressions) ?? 0;
      c.clicks = num(x.clicks) ?? 0;
      c.conversions = num(x.conversions) ?? 0;
    }
  } catch (err) {
    if (err instanceof AppError && err.code === "rate_limited") throw err;
    metricsError = err instanceof AppError ? err.message : "Spend and results couldn't be loaded.";
  }
  return { campaigns, metricsError, currency: account.currency, account: { name: account.name, currency: account.currency, status: account.status } };
}

export async function setCampaignStatus(campaignId: string, status: "PAUSED" | "ENABLED"): Promise<void> {
  const c = creds();
  await mutate([{ campaignOperation: { update: { resourceName: `customers/${c.customerId}/campaigns/${campaignId}`, status }, updateMask: "status" } }]);
}

/* ------------------------------------------------------------------ locations */

export async function suggestLocations(query: string): Promise<Array<{ resourceName: string; name: string; type: string | null; countryCode: string | null }>> {
  const body = await gads("geoTargetConstants:suggest", { method: "POST", json: { locale: "en", locationNames: { names: [query] } } });
  const list: any[] = Array.isArray(body?.geoTargetConstantSuggestions) ? body.geoTargetConstantSuggestions : [];
  return list
    .map((s) => ({
      resourceName: str(s?.geoTargetConstant?.resourceName) ?? "",
      name: str(s?.geoTargetConstant?.canonicalName) ?? str(s?.geoTargetConstant?.name) ?? "",
      type: str(s?.geoTargetConstant?.targetType),
      countryCode: str(s?.geoTargetConstant?.countryCode),
    }))
    .filter((s) => /^geoTargetConstants\/\d+$/.test(s.resourceName) && s.name)
    .slice(0, 20);
}

/* ------------------------------------------------------------------ create (one atomic request) */

const NEW_AD_GROUP = "adGroups/-3";

/** One ad group with its responsive search ad and keywords: ad group and ad PAUSED. */
function adGroupOperations(input: GoogleAdGroupInput, cu: string, campaign: string): unknown[] {
  const adGroup = `${cu}/${NEW_AD_GROUP}`;
  return [
    { adGroupOperation: { create: { resourceName: adGroup, campaign, name: input.adGroupName, status: "PAUSED", type: "SEARCH_STANDARD" } } },
    {
      adGroupAdOperation: {
        create: {
          adGroup,
          status: "PAUSED",
          ad: {
            finalUrls: [input.ad.finalUrl],
            responsiveSearchAd: {
              headlines: input.ad.headlines.map((text) => ({ text })),
              descriptions: input.ad.descriptions.map((text) => ({ text })),
              ...(input.ad.path1 ? { path1: input.ad.path1 } : {}),
              ...(input.ad.path2 ? { path2: input.ad.path2 } : {}),
            },
          },
        },
      },
    },
    ...input.keywords.map((k) => ({ adGroupCriterionOperation: { create: { adGroup, status: "ENABLED", keyword: { text: k.text, matchType: k.matchType } } } })),
  ];
}

/** "Add ad group": the operations for a campaign that exists. Negative keywords count for this ad group only. */
export function buildAdGroupOperations(input: GoogleAdGroupInput, customerId: string, campaignId: string): unknown[] {
  const cu = `customers/${customerId}`;
  return [
    ...adGroupOperations(input, cu, `${cu}/campaigns/${campaignId}`),
    ...input.negativeKeywords.map((k) => ({ adGroupCriterionOperation: { create: { adGroup: `${cu}/${NEW_AD_GROUP}`, negative: true, keyword: { text: k.text, matchType: k.matchType } } } })),
  ];
}

/** Every operation of a new Search campaign, with temporary ids (-1 budget, -2 campaign, -3 ad group). */
export function buildOperations(input: GoogleBuildInput, customerId: string, startDate: string) {
  const cu = `customers/${customerId}`;
  const budget = `${cu}/campaignBudgets/-1`;
  const campaign = `${cu}/campaigns/-2`;
  const c = input.campaign;
  const ops: unknown[] = [
    { campaignBudgetOperation: { create: { resourceName: budget, name: `${c.name} · budget · ${Date.now()}`, amountMicros: toMicros(c.dailyBudget), deliveryMethod: "STANDARD", explicitlyShared: false } } },
    {
      campaignOperation: {
        create: {
          resourceName: campaign,
          name: c.name,
          status: "PAUSED",
          advertisingChannelType: "SEARCH",
          campaignBudget: budget,
          targetSpend: c.maxCpc ? { cpcBidCeilingMicros: toMicros(c.maxCpc) } : {},
          networkSettings: { targetGoogleSearch: true, targetSearchNetwork: false, targetPartnerSearchNetwork: false, targetContentNetwork: false },
          startDateTime: startDateTime(startDate),
          endDateTime: endDateTime(c.endDate),
          containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
        },
      },
    },
    ...c.locations.map((geo) => ({ campaignCriterionOperation: { create: { campaign, location: { geoTargetConstant: geo } } } })),
    ...c.languages.map((lang) => ({ campaignCriterionOperation: { create: { campaign, language: { languageConstant: lang } } } })),
    ...input.negativeKeywords.map((k) => ({ campaignCriterionOperation: { create: { campaign, negative: true, keyword: { text: k.text, matchType: k.matchType } } } })),
    ...adGroupOperations(input, cu, campaign),
  ];
  return ops;
}

export interface CreatedIds {
  budgetId: string | null;
  campaignId: string | null;
  adGroupId: string | null;
  adId: string | null;
}

type OnStep = (s: "check" | "create") => void;

export async function createSearchCampaign(input: GoogleBuildInput, startDate: string, step: OnStep): Promise<CreatedIds> {
  return checkThenCreate(buildOperations(input, creds().customerId, startDate), step);
}

/** "Add ad group" to a campaign that exists (the caller has checked it). Budget id: none is made. */
export async function createAdGroup(input: GoogleAdGroupInput, campaignId: string, step: OnStep): Promise<CreatedIds> {
  return { ...(await checkThenCreate(buildAdGroupOperations(input, creds().customerId, campaignId), step)), campaignId };
}

/** Checks (validateOnly), then creates everything in one atomic request: all of it exists afterwards, or none. */
async function checkThenCreate(ops: unknown[], step: OnStep): Promise<CreatedIds> {
  step("check");
  await mutate(ops, true);
  step("create");
  const res = await mutate(ops);
  const find = (key: string) => res.map((r) => r?.[key]?.resourceName).find(Boolean);
  const adGroupAd = str(find("adGroupAdResult")); // customers/{cid}/adGroupAds/{adGroupId}~{adId}
  return {
    budgetId: lastId(find("campaignBudgetResult")),
    campaignId: lastId(find("campaignResult")),
    adGroupId: lastId(find("adGroupResult")),
    adId: adGroupAd ? (adGroupAd.split("~").pop() ?? null) : null,
  };
}

/** Turns on the ad and its ad group — one atomic request: both, or nothing. NEVER the campaign: only Resume does that. */
export async function publish(ids: { adGroupId: string; adId: string }): Promise<void> {
  const cu = `customers/${creds().customerId}`;
  await mutate([
    { adGroupAdOperation: { update: { resourceName: `${cu}/adGroupAds/${ids.adGroupId}~${ids.adId}`, status: "ENABLED" }, updateMask: "status" } },
    { adGroupOperation: { update: { resourceName: `${cu}/adGroups/${ids.adGroupId}`, status: "ENABLED" }, updateMask: "status" } },
  ]);
}

export interface GoogleLiveAd {
  adId: string;
  adStatus: string | null;
  approvalStatus: string | null;
  reviewStatus: string | null;
  policyTopics: unknown;
  campaignStatus: string | null;
}

/** Live status + policy review for up to 50 ads. */
export async function liveAds(adIds: string[]): Promise<Map<string, GoogleLiveAd>> {
  const out = new Map<string, GoogleLiveAd>();
  const ids = adIds.filter((x) => /^\d+$/.test(x)).slice(0, 50);
  if (ids.length === 0) return out;
  const rows = await search(
    `SELECT ad_group_ad.ad.id, ad_group_ad.status, ad_group_ad.policy_summary.approval_status, ad_group_ad.policy_summary.review_status, ad_group_ad.policy_summary.policy_topic_entries, campaign.status FROM ad_group_ad WHERE ad_group_ad.ad.id IN (${ids.join(",")})`,
  );
  for (const r of rows) {
    const id = str(r?.adGroupAd?.ad?.id);
    if (!id) continue;
    out.set(id, {
      adId: id,
      adStatus: str(r?.adGroupAd?.status),
      approvalStatus: str(r?.adGroupAd?.policySummary?.approvalStatus),
      reviewStatus: str(r?.adGroupAd?.policySummary?.reviewStatus),
      policyTopics: r?.adGroupAd?.policySummary?.policyTopicEntries ?? [],
      campaignStatus: str(r?.campaign?.status),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ readiness (when the wizard opens) */

export type CheckState = "ok" | "warn" | "fail" | "untested";
export interface ReadinessCheck {
  id: string;
  label: string;
  state: CheckState;
  message: string;
}
export interface GoogleReadiness {
  ready: boolean;
  account: { name: string | null; currency: string | null; timeZone: string | null; testAccount: boolean } | null;
  checks: ReadinessCheck[];
}

const READINESS_TTL_MS = 60_000;
let cache: { key: string; at: number; value: GoogleReadiness } | null = null;
const errText = (err: unknown) => (err instanceof AppError ? err.message : "Something went wrong.");

export async function readiness(force = false): Promise<GoogleReadiness> {
  const s = googleAdsSettings();
  const key = [s.customerId, s.loginCustomerId, s.clientId, s.refreshToken?.slice(-6), s.developerToken?.slice(-4)].join("|");
  if (!force && cache && cache.key === key && Date.now() - cache.at < READINESS_TTL_MS) return cache.value;
  const checks: ReadinessCheck[] = [];
  const policy: ReadinessCheck = { id: "policy", label: "Policy review", state: "untested", message: "Google reviews ads after they're published; the Ads section shows the result." };

  if (!s.configured) {
    checks.push({ id: "connection", label: "Google Ads connection", state: "fail", message: `Not connected: set ${s.missing.join(", ")} in ${where()}.` });
    return remember(key, { ready: false, account: null, checks: [...checks, policy] });
  }
  // 1. the OAuth refresh token works
  try {
    await accessToken();
    checks.push({ id: "oauth", label: "Google sign-in (refresh token)", state: "ok", message: "Valid" });
  } catch (err) {
    checks.push({ id: "oauth", label: "Google sign-in (refresh token)", state: "fail", message: errText(err) });
    return remember(key, { ready: false, account: null, checks: [...checks, policy] });
  }

  const [acct, billing, accessible] = await Promise.allSettled([
    getAccount(),
    search("SELECT billing_setup.id, billing_setup.status FROM billing_setup"),
    gads("customers:listAccessibleCustomers"),
  ]);
  let account: GoogleReadiness["account"] = null;

  // 2. developer token + account: enabled, not a manager
  if (acct.status === "rejected") {
    const e = acct.reason;
    checks.push({
      id: "account",
      label: e instanceof AppError && e.code === "developer_token_test_only" ? "Developer token" : "Google Ads account",
      state: "fail",
      message: errText(e),
    });
  } else {
    const a = acct.value;
    account = { name: a.name, currency: a.currency, timeZone: a.timeZone, testAccount: a.testAccount };
    checks.push({ id: "developer_token", label: "Developer token", state: "ok", message: a.testAccount ? "Accepted (test account: ads never serve)" : "Accepted" });
    checks.push(
      a.manager
        ? {
            id: "account",
            label: "Google Ads account",
            state: "fail",
            message: "This is a manager account, which can't hold campaigns. Set GOOGLE_ADS_CUSTOMER_ID to the advertising account and GOOGLE_ADS_LOGIN_CUSTOMER_ID to this manager.",
          }
        : a.status === "ENABLED"
          ? { id: "account", label: "Google Ads account", state: "ok", message: `${a.name ?? "Unnamed account"} (${a.currency ?? "?"}, ${a.timeZone ?? "time zone ?"})${a.testAccount ? " · test account" : ""}` }
          : { id: "account", label: "Google Ads account", state: "fail", message: `The account isn't enabled (status ${a.status ?? "unknown"}). Fix it in Google Ads first.` },
    );
  }

  // 3. billing
  if (billing.status === "rejected") {
    checks.push({ id: "billing", label: "Billing", state: "warn", message: `Couldn't check: ${errText(billing.reason)}` });
  } else {
    const approved = billing.value.some((r) => r?.billingSetup?.status === "APPROVED");
    checks.push(
      approved
        ? { id: "billing", label: "Billing", state: "ok", message: "Approved billing setup" }
        : { id: "billing", label: "Billing", state: "warn", message: "No approved billing setup. Campaigns can be created (paused), but they won't deliver until billing is set up in Google Ads." },
    );
  }

  // 4. access: directly, or through the manager account
  if (accessible.status === "fulfilled") {
    const names: string[] = Array.isArray(accessible.value?.resourceNames) ? accessible.value.resourceNames : [];
    const direct = names.includes(`customers/${s.customerId}`);
    checks.push(
      direct
        ? { id: "access", label: "Access", state: "ok", message: "The Google user has direct access to the account" }
        : s.loginCustomerId
          ? { id: "access", label: "Access", state: "ok", message: "Through the manager account" }
          : { id: "access", label: "Access", state: "warn", message: "The Google user isn't listed on this account directly. If requests fail, set GOOGLE_ADS_LOGIN_CUSTOMER_ID to the manager account." },
    );
  } else {
    checks.push({ id: "access", label: "Access", state: "warn", message: `Couldn't check: ${errText(accessible.reason)}` });
  }

  checks.push(policy);
  return remember(key, { ready: checks.every((c) => c.state !== "fail"), account, checks });
}

function remember(key: string, value: GoogleReadiness): GoogleReadiness {
  cache = { key, at: Date.now(), value };
  return value;
}

/** Tests only. */
export function resetGoogleAdsState(): void {
  cache = null;
  token = null;
}
