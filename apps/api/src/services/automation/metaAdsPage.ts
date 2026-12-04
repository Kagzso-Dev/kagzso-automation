// Meta Marketing API — the "Meta Ads" page (Facebook + Instagram placements, ENABLE_META_ADS_PAGE).
//
// Reuses the existing connection (metaAdsSettings, the Page id + Instagram account id) and, unchanged:
//   - metaAds.ts:          listCampaigns (spend / results), setCampaignStatus (Pause / Resume), getAccount
//   - metaAdCreation.ts:   getCampaign, createAd (PAUSED), getAd, setStatus, liveAds, explain, and the chunked
//                          image / video uploads (the same upload sessions)
// New here (the Instagram versions are Instagram-only): a campaign without a budget, an ad set with Facebook and / or
// Instagram placements and a required end time, a creative whose Instagram identity is optional, and readiness checks
// where the Instagram link is needed only for Instagram placements. Requests go through upstream.ts.
//
//   campaign   POST /{act}/campaigns    status PAUSED, no campaign budget (the ad set carries it, with an end time)
//   ad set     POST /{act}/adsets       status PAUSED, the chosen placements only, end_time
//   creative   POST /{act}/adcreatives  object_story_spec: page_id (+ instagram_user_id with Instagram placements)

import { instagramMessagingSettings, isAutomationCredentialSettingsEnabled, metaAdsSettings } from "../../config/automation.js";
import { budgetOffset, goalRule, type CreativeInput, type SupportedObjective } from "../../domain/automation/adCreationRules.js";
import { metaTargetingFor, needsInstagram, type MetaAdsetInput } from "../../domain/automation/metaAdsPageRules.js";
import { AppError } from "../../http/errors.js";
import { explain } from "./metaAdCreation.js";
import { upstream } from "./upstream.js";

const TOKEN_VAR = "META_ADS_ACCESS_TOKEN";

function creds() {
  const s = metaAdsSettings();
  if (!s.configured || !s.token || !s.adAccountId) {
    throw new AppError(409, "Meta ads aren't connected: set META_ADS_ACCESS_TOKEN and META_AD_ACCOUNT_ID, then reload.", "not_connected");
  }
  return { token: s.token, account: s.adAccountId, accountDigits: s.adAccountId.replace(/^act_/, ""), version: s.graphVersion };
}

async function graph(path: string, init: { method?: "GET" | "POST"; form?: Record<string, string> } = {}) {
  const c = creds();
  return upstream({ platform: "meta", url: `https://graph.facebook.com/${c.version}/${path}`, token: c.token, method: init.method, form: init.form, tokenEnvVar: TOKEN_VAR });
}
const rethrow = (e: unknown) => Promise.reject(explain(e));

const str = (v: unknown) => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null);

/** The Facebook Page every ad runs as (INSTAGRAM_PAGE_ID), and the Instagram account when Instagram placements are used. */
export function identity(withInstagram: boolean): { pageId: string; igUserId: string | null } {
  const ig = instagramMessagingSettings();
  if (!ig.pageId) throw new AppError(409, "Ads need the Facebook Page: set INSTAGRAM_PAGE_ID (the Page the Instagram DM feature uses).", "identity_missing");
  if (withInstagram && !ig.igAccountId)
    throw new AppError(409, "Instagram placements need the Instagram account: set INSTAGRAM_ACCOUNT_ID, or use Facebook placements only.", "identity_missing");
  return { pageId: ig.pageId, igUserId: withInstagram ? (ig.igAccountId ?? null) : null };
}

export async function accountCurrency(): Promise<string | null> {
  const c = creds();
  const res = await graph(`${c.account}?fields=currency`).catch(rethrow);
  return str(res.body?.currency);
}

/* ------------------------------------------------------------------ campaign / ad set / creative */

/** A new campaign, PAUSED, without a campaign budget: the ad set carries the daily budget and the end date. */
export async function createCampaign(name: string, objective: SupportedObjective): Promise<string> {
  const c = creds();
  const res = await graph(`${c.account}/campaigns`, {
    method: "POST",
    form: { name, objective, status: "PAUSED", special_ad_categories: "[]", is_adset_budget_sharing_enabled: "false" },
  }).catch(rethrow);
  const id = str(res.body?.id);
  if (!id) throw new AppError(502, "Meta didn't return the new campaign's id.", "upstream_error");
  return id;
}

export async function createAdset(input: MetaAdsetInput, campaign: { id: string; objective: SupportedObjective; hasBudget: boolean }, currency: string | null): Promise<string> {
  const c = creds();
  const goal = goalRule(campaign.objective, input.optimizationGoal)!;
  const form: Record<string, string> = {
    name: input.name,
    campaign_id: campaign.id,
    status: "PAUSED",
    billing_event: input.billingEvent,
    optimization_goal: input.optimizationGoal,
    targeting: JSON.stringify(metaTargetingFor(input)),
    end_time: input.endTime,
  };
  if (goal.destinationType) form.destination_type = goal.destinationType;
  if (input.startTime) form.start_time = input.startTime;
  if (!campaign.hasBudget && input.dailyBudget) {
    form.daily_budget = String(Math.round(input.dailyBudget * budgetOffset(currency)));
    form.bid_strategy = "LOWEST_COST_WITHOUT_CAP";
  }
  const res = await graph(`${c.account}/adsets`, { method: "POST", form }).catch(rethrow);
  const id = str(res.body?.id);
  if (!id) throw new AppError(502, "Meta didn't return the new ad set's id.", "upstream_error");
  return id;
}

/** A video's cover image (video ads and video carousel cards need one). */
async function videoThumbnail(videoId: string): Promise<string> {
  const res = await graph(`${videoId}/thumbnails?fields=uri,is_preferred`).catch(rethrow);
  const list: Array<{ uri?: string; is_preferred?: boolean }> = Array.isArray(res.body?.data) ? res.body.data : [];
  const pick = list.find((t) => t.is_preferred && t.uri) ?? list.find((t) => t.uri);
  if (!pick?.uri) throw new AppError(409, "The video is still being processed by Meta (no cover image yet). Wait until it shows Ready, then try again.", "video_not_ready");
  return pick.uri;
}

/** The creative: runs as the Facebook Page; the Instagram account is added only when Instagram placements are used. */
export async function createCreative(input: CreativeInput, adset: Pick<MetaAdsetInput, "instagramPositions">): Promise<string> {
  const c = creds();
  const id = identity(needsInstagram(adset));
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
    form: { name: input.name, object_story_spec: JSON.stringify({ page_id: id.pageId, ...(id.igUserId ? { instagram_user_id: id.igUserId } : {}), ...spec }) },
  }).catch(rethrow);
  const out = str(res.body?.id);
  if (!out) throw new AppError(502, "Meta didn't return the new creative's id.", "upstream_error");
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
export interface MetaReadiness {
  ready: boolean;
  /** Instagram placements can be used (account id set; a missing link on Meta's side is only a warning). */
  instagramAvailable: boolean;
  account: { name: string | null; currency: string | null } | null;
  checks: ReadinessCheck[];
}

const READINESS_TTL_MS = 60_000;
let cache: { key: string; at: number; value: MetaReadiness } | null = null;
const errText = (err: unknown) => (err instanceof AppError ? err.message : "Something went wrong.");

export async function readiness(force = false): Promise<MetaReadiness> {
  const s = metaAdsSettings();
  const ig = instagramMessagingSettings();
  const key = [s.adAccountId, s.token?.slice(-6), ig.pageId, ig.igAccountId].join("|");
  if (!force && cache && cache.key === key && Date.now() - cache.at < READINESS_TTL_MS) return cache.value;

  const checks: ReadinessCheck[] = [];
  const where = isAutomationCredentialSettingsEnabled() ? "Settings → Automation credentials (or .env)" : ".env";
  if (!s.configured) {
    checks.push({ id: "ads", label: "Meta ads connection", state: "fail", message: `Not connected: set META_ADS_ACCESS_TOKEN and META_AD_ACCOUNT_ID in ${where}.` });
    return remember(key, { ready: false, instagramAvailable: false, account: null, checks });
  }
  const c = creds();
  const pageSet = !!ig.pageId;
  const igSet = !!ig.igAccountId;
  const [acct, perms, page, promotable, igAccounts] = await Promise.allSettled([
    graph(`${c.account}?fields=name,currency,account_status,funding_source_details`),
    graph("me/permissions"),
    pageSet ? graph(`${ig.pageId}?fields=id,name,instagram_business_account`) : Promise.reject(new Error("no page")),
    pageSet ? graph(`${c.account}/promote_pages?fields=id&limit=100`) : Promise.reject(new Error("no page")),
    igSet ? graph(`${c.account}/instagram_accounts?fields=id,username&limit=100`) : Promise.reject(new Error("no ig")),
  ]);

  let account: MetaReadiness["account"] = null;
  // 1. ad account active, payment method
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
        : { id: "payment", label: "Payment method", state: "warn", message: "No payment method found. Ads can be created (paused), but publishing will fail until one is added in Ads Manager → Billing." },
    );
  }

  // 2. token permission ads_management
  if (perms.status === "rejected") {
    checks.push({ id: "permission", label: "ads_management permission", state: "warn", message: `Couldn't read the token's permissions: ${errText(perms.reason)}` });
  } else {
    const list: Array<{ permission?: string; status?: string }> = Array.isArray(perms.value.body?.data) ? perms.value.body.data : [];
    checks.push(
      list.some((p) => p.permission === "ads_management" && p.status === "granted")
        ? { id: "permission", label: "ads_management permission", state: "ok", message: "Granted" }
        : { id: "permission", label: "ads_management permission", state: "fail", message: `The ads token doesn't have ads_management. Generate a new token with ads_read + ads_management and save it in ${where}.` },
    );
  }

  // 3. the Facebook Page (required) and the ad account's right to advertise for it
  if (!pageSet) {
    checks.push({ id: "page", label: "Facebook Page", state: "fail", message: `Set INSTAGRAM_PAGE_ID in ${where} (the Facebook Page the ads run as).` });
  } else if (page.status === "rejected") {
    checks.push({ id: "page", label: "Facebook Page", state: "fail", message: `The ads token can't read the Page ${ig.pageId}: ${errText(page.reason)} Assign the Page to the system user in Business settings.` });
  } else {
    checks.push({ id: "page", label: "Facebook Page", state: "ok", message: str(page.value.body?.name) ?? ig.pageId! });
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

  // 4. Instagram (only for Instagram placements: warnings, never a blocker)
  if (!igSet) {
    checks.push({ id: "instagram", label: "Instagram placements", state: "warn", message: `INSTAGRAM_ACCOUNT_ID isn't set, so only Facebook placements can be used. Set it in ${where} for Instagram placements.` });
  } else {
    const linked = page.status === "fulfilled" ? str(page.value.body?.instagram_business_account?.id) : null;
    const listed = igAccounts.status === "fulfilled" ? (Array.isArray(igAccounts.value.body?.data) ? igAccounts.value.body.data : []).some((a: { id?: unknown }) => String(a?.id ?? "") === ig.igAccountId) : false;
    checks.push(
      linked === ig.igAccountId && listed
        ? { id: "instagram", label: "Instagram placements", state: "ok", message: "The Instagram account is linked to the Page and the ad account" }
        : {
            id: "instagram",
            label: "Instagram placements",
            state: "warn",
            message:
              linked !== ig.igAccountId
                ? "The Page isn't linked to this Instagram account. Instagram placements may fail: link it in the Page's settings, or use Facebook placements only."
                : "The Instagram account isn't listed on the ad account. If an Instagram placement fails, connect it in Business settings → Accounts → Instagram accounts.",
          },
    );
  }

  return remember(key, { ready: checks.every((ch) => ch.state !== "fail"), instagramAvailable: igSet, account, checks });
}

function remember(key: string, value: MetaReadiness): MetaReadiness {
  cache = { key, at: Date.now(), value };
  return value;
}

/** Tests only. */
export function resetMetaAdsPageState(): void {
  cache = null;
}
