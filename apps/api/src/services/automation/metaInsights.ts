// Meta Marketing API — Meta Ads → Insights (ENABLE_META_INSIGHTS). READ-ONLY: every request here is a GET.
//
// Reuses the existing connection (metaAdsSettings: META_ADS_ACCESS_TOKEN + META_AD_ACCOUNT_ID, ads_read is enough)
// and upstream.ts (token in the Authorization header only, timeouts, Meta rate limits → 429, a rejected token →
// "Meta rejected the access token…", every token scrubbed from error text, no bodies / URLs in logs).
//
//   account       GET /act_X?fields=name,currency,timezone_name,account_status
//   totals        GET /{act_X | object id}/insights            (no daily split: reach and frequency can't be added up)
//   daily         GET /{act_X | object id}/insights&time_increment=1
//   breakdowns    GET /{act_X | object id}/insights&breakdowns=age,gender | region | publisher_platform,platform_position | device_platform
//   entities      GET /act_X/campaigns | adsets | ads           (every one in the account, incl. ads made in Ads Manager)
//                 GET /act_X/insights&level=campaign|adset|ad
//   scope check   GET /{object id}?fields=account_id            (an object from another ad account is refused)
//
// Paging: Meta's `after` cursor only. The `paging.next` URL is never followed or stored (it can carry a token); its
// presence only says that there is another page. At most META_INSIGHTS_MAX_ROWS rows per list.
// Cache: every answer is kept in memory for META_INSIGHTS_CACHE_MS; "refresh" skips it at most once a minute per
// query; if Meta is busy / failing, the last good answer is returned marked stale. At most
// META_INSIGHTS_CONCURRENCY requests to Meta at a time. Nothing is written anywhere.

import {
  META_INSIGHTS_CACHE_MAX_ENTRIES,
  META_INSIGHTS_CACHE_MS,
  META_INSIGHTS_CONCURRENCY,
  META_INSIGHTS_MAX_ROWS,
  META_INSIGHTS_REFRESH_MIN_MS,
} from "../../config/metaInsights.js";
import { metaAdsSettings } from "../../config/automation.js";
import { reviewFeedbackLines, reviewStateOf, type ReviewState } from "../../domain/automation/adCreationRules.js";
import {
  breakdownRowOf,
  INSIGHT_FIELDS,
  META_BREAKDOWN,
  metaDateParams,
  metricsOf,
  rangeLabel,
  utcWindow,
  type BreakdownKey,
  type BreakdownRow,
  type EntityLevel,
  type Metrics,
  type RangeQuery,
} from "../../domain/automation/metaInsightsRules.js";
import { whatsappLeadsByAd, type AdLeads } from "../../domain/automation/metaInsightsWhatsApp.js";
import { AppError } from "../../http/errors.js";
import { upstream } from "./upstream.js";

const TOKEN_VAR = "META_ADS_ACCESS_TOKEN";

function creds() {
  const s = metaAdsSettings();
  if (!s.configured || !s.token || !s.adAccountId) {
    throw new AppError(409, "Meta ads aren't connected: set META_ADS_ACCESS_TOKEN and META_AD_ACCOUNT_ID, then reload.", "not_connected");
  }
  return { token: s.token, account: s.adAccountId, version: s.graphVersion };
}

/* ------------------------------------------------------------------ requests (GET only, limited concurrency) */

let active = 0;
const waiting: Array<() => void> = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= META_INSIGHTS_CONCURRENCY) await new Promise<void>((r) => waiting.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function get(path: string, params: Record<string, string>): Promise<any> {
  const c = creds();
  const url = `https://graph.facebook.com/${c.version}/${path}?${new URLSearchParams(params).toString()}`;
  const res = await slot(() => upstream({ platform: "meta", url, token: c.token, method: "GET", tokenEnvVar: TOKEN_VAR }));
  return res.body;
}

/** Every row of a Meta list, following the `after` cursor (never the `next` URL), up to META_INSIGHTS_MAX_ROWS. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getAll(path: string, params: Record<string, string>): Promise<{ rows: any[]; truncated: boolean }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows: any[] = [];
  let after: string | null = null;
  for (;;) {
    const body = await get(path, after ? { ...params, after } : params);
    if (Array.isArray(body?.data)) rows.push(...body.data);
    const cursor = body?.paging?.cursors?.after;
    const more = !!body?.paging?.next && typeof cursor === "string" && cursor.length > 0 && cursor !== after;
    if (!more) return { rows, truncated: false };
    if (rows.length >= META_INSIGHTS_MAX_ROWS) return { rows: rows.slice(0, META_INSIGHTS_MAX_ROWS), truncated: true };
    after = cursor;
  }
}

/* ------------------------------------------------------------------ cache */

interface Entry {
  at: number;
  value: unknown;
}
const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();
/** Error codes for which the last good answer is shown instead (Meta busy / down) — never for a rejected token. */
const STALE_OK = new Set(["rate_limited", "upstream_error", "upstream_timeout", "upstream_unreachable"]);

export interface Freshness {
  /** When this answer was read from Meta (ISO). */
  cachedAt: string;
  /** True when Meta couldn't be reached and an older answer is shown. */
  stale: boolean;
  staleReason: string | null;
}

async function cached<T>(key: string, refresh: boolean, load: () => Promise<T>): Promise<T & Freshness> {
  const full = `${metaAdsSettings().adAccountId ?? "-"}|${key}`;
  const hit = cache.get(full);
  const now = Date.now();
  const fresh = hit && now - hit.at < META_INSIGHTS_CACHE_MS;
  const refreshAllowed = !hit || now - hit.at >= META_INSIGHTS_REFRESH_MIN_MS;
  if (hit && (fresh && !(refresh && refreshAllowed))) {
    return { ...(hit.value as T), cachedAt: new Date(hit.at).toISOString(), stale: false, staleReason: null };
  }
  let p = inflight.get(full) as Promise<T> | undefined;
  if (!p) {
    p = load();
    inflight.set(full, p);
    void p.then(
      () => inflight.delete(full),
      () => inflight.delete(full),
    );
  }
  try {
    const value = await p;
    const at = Date.now();
    cache.delete(full);
    cache.set(full, { at, value });
    while (cache.size > META_INSIGHTS_CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
    return { ...value, cachedAt: new Date(at).toISOString(), stale: false, staleReason: null };
  } catch (err) {
    if (hit && err instanceof AppError && STALE_OK.has(err.code ?? "")) {
      return { ...(hit.value as T), cachedAt: new Date(hit.at).toISOString(), stale: true, staleReason: err.message };
    }
    throw err;
  }
}

/** Tests only: forget every cached answer. */
export function resetMetaInsightsState(): void {
  cache.clear();
  inflight.clear();
}

/* ------------------------------------------------------------------ account + scope */

export interface InsightsAccount {
  id: string;
  name: string | null;
  currency: string | null;
  timezone: string | null;
  status: number | null;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null);

async function loadAccount(): Promise<InsightsAccount> {
  const c = creds();
  const b = await get(c.account, { fields: "name,currency,timezone_name,account_status" });
  return { id: c.account, name: str(b?.name), currency: str(b?.currency), timezone: str(b?.timezone_name), status: typeof b?.account_status === "number" ? b.account_status : null };
}

export async function account(refresh = false): Promise<InsightsAccount & Freshness> {
  return cached("account", refresh, loadAccount);
}

/** The object to read insights from: the ad account, or a campaign / ad set / ad that belongs to it. */
async function scope(id: string | undefined): Promise<string> {
  const c = creds();
  if (!id) return c.account;
  const owner = await cached(`owner:${id}`, false, async () => {
    const b = await get(id, { fields: "account_id" });
    return { accountId: str(b?.account_id) };
  });
  if (owner.accountId !== c.account.replace(/^act_/, "")) throw new AppError(404, "That campaign, ad set or ad isn't in this ad account.", "not_in_account");
  return id;
}

/* ------------------------------------------------------------------ overview: totals + daily */

export interface DailyPoint {
  date: string;
  metrics: Metrics;
}
export interface Overview {
  account: InsightsAccount;
  range: { key: RangeQuery["range"]; label: string; since: string | null; until: string | null };
  scopeId: string | null;
  totals: Metrics | null;
  daily: DailyPoint[];
}

const DAY_MS = 24 * 3_600_000;
function fillDays(points: DailyPoint[], since: string | null, until: string | null): DailyPoint[] {
  if (!since || !until) return points;
  const byDate = new Map(points.map((p) => [p.date, p]));
  const out: DailyPoint[] = [];
  for (let t = Date.parse(`${since}T00:00:00Z`), end = Date.parse(`${until}T00:00:00Z`); t <= end && out.length < 400; t += DAY_MS) {
    const d = new Date(t).toISOString().slice(0, 10);
    out.push(byDate.get(d) ?? { date: d, metrics: metricsOf({}) });
  }
  return out;
}

export async function overview(q: RangeQuery & { id?: string; refresh?: string }): Promise<Overview & Freshness> {
  const refresh = q.refresh === "1";
  const acct = await account(refresh);
  const object = await scope(q.id);
  const dates = metaDateParams(q);
  return cached(`overview:${object}:${JSON.stringify(dates)}`, refresh, async () => {
    const fields = INSIGHT_FIELDS.join(",");
    const [total, daily] = await Promise.all([
      get(`${object}/insights`, { fields: `${fields},date_start,date_stop`, ...dates }),
      getAll(`${object}/insights`, { fields: `${fields},date_start`, time_increment: "1", limit: "100", ...dates }),
    ]);
    const t = Array.isArray(total?.data) ? total.data[0] : undefined;
    const since = str(t?.date_start) ?? (q.range === "custom" ? q.since! : null);
    const until = str(t?.date_stop) ?? (q.range === "custom" ? q.until! : null);
    const points = daily.rows
      .map((r) => ({ date: str(r?.date_start) ?? "", metrics: metricsOf(r) }))
      .filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.date))
      .sort((a, b) => a.date.localeCompare(b.date));
    const { cachedAt: _a, stale: _s, staleReason: _r, ...accountOnly } = acct;
    return {
      account: accountOnly,
      range: { key: q.range, label: rangeLabel(q), since, until },
      scopeId: q.id ?? null,
      totals: t ? metricsOf(t) : null,
      daily: points.length ? fillDays(points, since, until) : [],
    };
  });
}

/* ------------------------------------------------------------------ breakdowns */

export interface Breakdown {
  by: BreakdownKey;
  rows: BreakdownRow[];
  truncated: boolean;
}

export async function breakdown(q: RangeQuery & { by: BreakdownKey; id?: string; refresh?: string }): Promise<Breakdown & Freshness> {
  const object = await scope(q.id);
  const dates = metaDateParams(q);
  return cached(`breakdown:${q.by}:${object}:${JSON.stringify(dates)}`, q.refresh === "1", async () => {
    const { rows, truncated } = await getAll(`${object}/insights`, { fields: INSIGHT_FIELDS.join(","), breakdowns: META_BREAKDOWN[q.by], limit: "500", ...dates });
    const out = rows.map((r) => breakdownRowOf(q.by, r)).sort((a, b) => b.metrics.impressions - a.metrics.impressions);
    return { by: q.by, rows: out, truncated };
  });
}

/* ------------------------------------------------------------------ campaigns / ad sets / ads */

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
  /** Numbers for the chosen range; null = no delivery in it. */
  metrics: Metrics | null;
}
export interface EntityList {
  level: EntityLevel;
  entities: Entity[];
  truncated: boolean;
  /** Set when the list loaded but its numbers didn't (the list still shows). */
  metricsError: string | null;
}

const ENTITY_FIELDS: Record<EntityLevel, string> = {
  campaign: "id,name,status,effective_status,created_time,start_time,stop_time",
  adset: "id,name,status,effective_status,created_time,start_time,end_time,campaign_id,campaign{name}",
  ad: "id,name,status,effective_status,created_time,campaign_id,adset_id,campaign{name},adset{name,end_time},ad_review_feedback,issues_info",
};
const EDGE: Record<EntityLevel, string> = { campaign: "campaigns", adset: "adsets", ad: "ads" };
const ID_FIELD: Record<EntityLevel, string> = { campaign: "campaign_id", adset: "adset_id", ad: "ad_id" };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function entityOf(level: EntityLevel, r: any, metrics: Metrics | null): Entity {
  const effective = str(r?.effective_status);
  const issues: string[] = Array.isArray(r?.issues_info)
    ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
      r.issues_info.map((i: any) => str(i?.error_message) ?? str(i?.error_summary)).filter((s: string | null): s is string => !!s).slice(0, 5)
    : [];
  return {
    id: str(r?.id) ?? "",
    level,
    name: str(r?.name) ?? "(no name)",
    status: str(r?.status),
    effectiveStatus: effective,
    reviewState: reviewStateOf(effective),
    feedback: level === "ad" ? reviewFeedbackLines(r?.ad_review_feedback) : [],
    issues,
    createdTime: str(r?.created_time),
    endTime: level === "campaign" ? str(r?.stop_time) : level === "adset" ? str(r?.end_time) : str(r?.adset?.end_time),
    campaignId: level === "campaign" ? null : str(r?.campaign_id),
    campaignName: level === "campaign" ? null : str(r?.campaign?.name),
    adsetId: level === "ad" ? str(r?.adset_id) : null,
    adsetName: level === "ad" ? str(r?.adset?.name) : null,
    metrics,
  };
}

export async function entities(q: RangeQuery & { level: EntityLevel; refresh?: string }): Promise<EntityList & Freshness> {
  const c = creds();
  const dates = metaDateParams(q);
  return cached(`entities:${q.level}:${JSON.stringify(dates)}`, q.refresh === "1", async () => {
    const list = await getAll(`${c.account}/${EDGE[q.level]}`, { fields: ENTITY_FIELDS[q.level], limit: "200" });
    let byId = new Map<string, Metrics>();
    let metricsError: string | null = null;
    try {
      const ins = await getAll(`${c.account}/insights`, { level: q.level, fields: `${ID_FIELD[q.level]},${INSIGHT_FIELDS.join(",")}`, limit: "500", ...dates });
      byId = new Map(ins.rows.map((r) => [str(r?.[ID_FIELD[q.level]]) ?? "", metricsOf(r)]));
    } catch (err) {
      if (err instanceof AppError && err.code === "token_invalid") throw err;
      metricsError = err instanceof AppError ? err.message : "Meta didn't return the numbers.";
    }
    const out = list.rows
      .map((r) => entityOf(q.level, r, byId.get(str(r?.id) ?? "") ?? null))
      .filter((e) => e.id)
      .sort((a, b) => (b.metrics?.spend ?? -1) - (a.metrics?.spend ?? -1) || (b.createdTime ?? "").localeCompare(a.createdTime ?? ""));
    return { level: q.level, entities: out, truncated: list.truncated, metricsError };
  });
}

/* ------------------------------------------------------------------ WhatsApp conversations per ad (our database, read-only) */

export async function whatsappLeads(q: RangeQuery & { refresh?: string }): Promise<AdLeads & Freshness & { window: { from: string; to: string } }> {
  const w = utcWindow(q);
  return cached(`leads:${w.from.toISOString()}:${w.to.toISOString()}`, q.refresh === "1", async () => {
    const leads = await whatsappLeadsByAd(w.from, w.to);
    if (!leads.available) throw new AppError(503, leads.note ?? "WhatsApp conversations couldn't be counted right now.", "upstream_error");
    return { ...leads, window: { from: w.from.toISOString(), to: w.to.toISOString() } };
  }).catch((err) => {
    if (err instanceof AppError && err.status === 503) return { available: false, note: err.message, ads: [], window: { from: w.from.toISOString(), to: w.to.toISOString() }, cachedAt: new Date().toISOString(), stale: false, staleReason: null };
    throw err;
  });
}
