// Meta Ads → Insights (read-only charts, breakdowns, every campaign / ad set / ad) — its own switch, separate from
// src/env.ts, config/automation.ts and the Meta Ads page switch (config/metaAdsPage.ts).
//
// Reads only its own variable, at call time, and NEVER throws.
//
//   ENABLE_META_INSIGHTS=true        (with ENABLE_AUTOMATION=true and ENABLE_META_ADS_PAGE=true) admins get an
//                                    "Insights" button on the Meta Ads page → /automation/meta-ads/insights;
//                                    /api/automation/meta-insights answers (ADMIN only, GET only)
//   unset, empty or anything else    off (default): no button, the address goes to the Dashboard, and EVERY
//                                    /api/automation/meta-insights endpoint answers 404
//
// No new credentials: META_ADS_ACCESS_TOKEN + META_AD_ACCOUNT_ID (metaAdsSettings) are reused, needing only ads_read.
// Nothing is ever written to Meta, and nothing is written to the database.

const ON_VALUES = ["true", "1", "yes", "on"];

/** True only when ENABLE_META_INSIGHTS says on. (The routes also need ENABLE_AUTOMATION + ENABLE_META_ADS_PAGE.) */
export function isMetaInsightsEnabled(): boolean {
  return ON_VALUES.includes((process.env.ENABLE_META_INSIGHTS ?? "").trim().toLowerCase());
}

/** Answers from Meta are kept this long on the server. */
export const META_INSIGHTS_CACHE_MS = 10 * 60_000;
/** "Refresh" skips the cache at most this often per query. */
export const META_INSIGHTS_REFRESH_MIN_MS = 60_000;
/** A custom date range is at most this many days. */
export const META_INSIGHTS_MAX_RANGE_DAYS = 90;
/** Safety cap on rows read from one Meta list (cursor paging stops here). */
export const META_INSIGHTS_MAX_ROWS = 2_000;
/** At most this many requests to Meta at the same time. */
export const META_INSIGHTS_CONCURRENCY = 2;
/** Cache entries kept at most (oldest dropped first). */
export const META_INSIGHTS_CACHE_MAX_ENTRIES = 300;
