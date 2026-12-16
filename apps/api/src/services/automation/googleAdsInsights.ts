// Google Ads API — Google Ads → Insights (ENABLE_GOOGLE_ADS_INSIGHTS). READ-ONLY.
//
// The only two things used from services/automation/googleAds.ts are getAccount() and search() (GAQL SELECT through
// googleAds:search): the same sign-in, headers, timeouts, secret scrubbing and error messages as the rest of the page.
// Nothing here can create, enable, pause or change anything.
//
//   account     customer (name, currency, time zone, status)
//   overview    FROM customer | campaign   totals for the range + one row per day
//   entities    FROM campaign | ad_group | ad_group_ad   the list + its numbers
//   breakdown   FROM customer | campaign (device), geographic_view (+ geo_target_constant for names), keyword_view
//
// Cache (the same rules as services/automation/metaInsights.ts): every answer is kept in memory for
// GOOGLE_INSIGHTS_CACHE_MS; "refresh" skips it at most once a minute per query; if Google is busy / failing, the last
// good answer is returned marked stale. Errors are never cached.

import {
  GOOGLE_INSIGHTS_CACHE_MAX_ENTRIES,
  GOOGLE_INSIGHTS_CACHE_MS,
  GOOGLE_INSIGHTS_MAX_ROWS,
  GOOGLE_INSIGHTS_REFRESH_MIN_MS,
} from "../../config/googleAdsInsights.js";
import { googleAdsSettings } from "../../config/googleAds.js";
import {
  breakdownGaql,
  breakdownRows,
  dailyGaql,
  dailyPoints,
  dateWindow,
  entityListGaql,
  entityMetricsGaql,
  isEmpty,
  locationNamesGaql,
  mergeEntities,
  metricsOf,
  rangeLabel,
  todayIn,
  totalsGaql,
  type BreakdownKey,
  type BreakdownQuery,
  type BreakdownRow,
  type DailyPoint,
  type Entity,
  type EntityLevel,
  type InsightsQuery,
  type RangeQuery,
  type Metrics,
} from "../../domain/automation/googleAdsInsightsRules.js";
import { AppError } from "../../http/errors.js";
import { getAccount, search } from "./googleAds.js";

/* ------------------------------------------------------------------ cache */

const cache = new Map<string, { at: number; value: unknown }>();
const inflight = new Map<string, Promise<unknown>>();
/** Error codes for which the last good answer is shown instead (Google busy / down) — never for a sign-in or account problem. */
const STALE_OK = new Set(["rate_limited", "upstream_error", "upstream_timeout", "upstream_unreachable"]);

export interface Freshness {
  /** When this answer was read from Google (ISO). */
  cachedAt: string;
  /** True when Google couldn't be reached and an older answer is shown. */
  stale: boolean;
  staleReason: string | null;
}

async function cached<T>(key: string, refresh: boolean, load: () => Promise<T>): Promise<T & Freshness> {
  const s = googleAdsSettings();
  const full = `${s.customerId ?? "-"}|${s.loginCustomerId ?? "-"}|${key}`;
  const hit = cache.get(full);
  const age = hit ? Date.now() - hit.at : Infinity;
  if (hit && age < GOOGLE_INSIGHTS_CACHE_MS && !(refresh && age >= GOOGLE_INSIGHTS_REFRESH_MIN_MS)) {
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
    while (cache.size > GOOGLE_INSIGHTS_CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
    return { ...value, cachedAt: new Date(at).toISOString(), stale: false, staleReason: null };
  } catch (err) {
    if (hit && err instanceof AppError && STALE_OK.has(err.code)) {
      return { ...(hit.value as T), cachedAt: new Date(hit.at).toISOString(), stale: true, staleReason: err.message };
    }
    throw err;
  }
}

/** Tests only: forget every cached answer. */
export function resetGoogleInsightsState(): void {
  cache.clear();
  inflight.clear();
}

/* ------------------------------------------------------------------ account */

export interface InsightsAccount {
  id: string;
  name: string | null;
  currency: string | null;
  timezone: string | null;
  status: string | null;
  testAccount: boolean;
}

async function loadAccount(): Promise<InsightsAccount> {
  const a = await getAccount();
  if (a.manager) {
    throw new AppError(
      409,
      "GOOGLE_ADS_CUSTOMER_ID is a manager account, which has no campaigns or numbers of its own. Set it to the advertising account, and GOOGLE_ADS_LOGIN_CUSTOMER_ID to this manager.",
      "manager_account",
    );
  }
  return { id: a.id, name: a.name, currency: a.currency, timezone: a.timeZone, status: a.status, testAccount: a.testAccount };
}

async function context(q: RangeQuery & { refresh?: "0" | "1" }) {
  const refresh = q.refresh === "1";
  const { cachedAt: _a, stale: _s, staleReason: _r, ...account } = await cached("account", refresh, loadAccount);
  return { refresh, account, window: dateWindow(q, todayIn(account.timezone)) };
}

/* ------------------------------------------------------------------ overview: totals + daily */

export interface Overview {
  account: InsightsAccount;
  range: { key: InsightsQuery["range"]; label: string; since: string; until: string };
  scopeId: string | null;
  /** null = no delivery in the range. */
  totals: Metrics | null;
  daily: DailyPoint[];
}

export async function overview(q: InsightsQuery): Promise<Overview & Freshness> {
  const { refresh, account, window } = await context(q);
  return cached(`overview:${q.campaignId ?? ""}:${q.range}:${window.since}:${window.until}`, refresh, async () => {
    const [total, daily] = await Promise.all([search(totalsGaql(window, q.campaignId)), search(dailyGaql(window, q.campaignId))]);
    const t = metricsOf(total[0]?.metrics);
    const totals = isEmpty(t) ? null : t;
    return {
      account,
      range: { key: q.range, label: rangeLabel(q), ...window },
      scopeId: q.campaignId ?? null,
      totals,
      daily: totals ? dailyPoints(daily, window) : [],
    };
  });
}

/* ------------------------------------------------------------------ device / location / keyword */

export interface Breakdown {
  by: BreakdownKey;
  rows: BreakdownRow[];
  truncated: boolean;
}

export async function breakdown(q: BreakdownQuery): Promise<Breakdown & Freshness> {
  const { refresh, window } = await context(q);
  return cached(`breakdown:${q.by}:${q.campaignId ?? ""}:${window.since}:${window.until}`, refresh, async () => {
    const found = await search(breakdownGaql(q.by, window, q.campaignId));
    const names = new Map<string, string>();
    if (q.by === "location") {
      const lookup = locationNamesGaql(found.map((r) => String(r?.segments?.geoTargetRegion ?? "")));
      for (const r of lookup ? await search(lookup) : []) if (r?.geoTargetConstant?.name) names.set(r.geoTargetConstant.resourceName, r.geoTargetConstant.name);
    }
    return { by: q.by, rows: breakdownRows(q.by, found, names), truncated: found.length > GOOGLE_INSIGHTS_MAX_ROWS };
  });
}

/* ------------------------------------------------------------------ campaigns / ad groups / ads */

export interface EntityList {
  level: EntityLevel;
  entities: Entity[];
  truncated: boolean;
  /** Set when the list loaded but its numbers didn't (the list still shows). */
  metricsError: string | null;
}

export async function entities(q: InsightsQuery & { level: EntityLevel }): Promise<EntityList & Freshness> {
  const { refresh, window } = await context(q);
  return cached(`entities:${q.level}:${q.campaignId ?? ""}:${window.since}:${window.until}`, refresh, async () => {
    const list = await search(entityListGaql(q.level, q.campaignId));
    let numbers: unknown[] = [];
    let metricsError: string | null = null;
    try {
      numbers = await search(entityMetricsGaql(q.level, window, q.campaignId));
    } catch (err) {
      if (!(err instanceof AppError) || err.code === "token_invalid") throw err;
      metricsError = err.message;
    }
    return { level: q.level, ...mergeEntities(q.level, list, numbers), metricsError };
  });
}
