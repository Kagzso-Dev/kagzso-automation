// Google Ads → Insights (read-only numbers on the Google Ads page) — its own switch, like config/metaInsights.ts.
//
// Reads only its own variable, at call time, and NEVER throws.
//
//   ENABLE_GOOGLE_ADS_INSIGHTS=true  (with ENABLE_AUTOMATION=true and ENABLE_GOOGLE_ADS=true) admins get an "Insights"
//                                    section above Campaigns on the Google Ads page;
//                                    /api/automation/google-ads/insights answers (ADMIN only, GET only)
//   unset, empty or anything else    off (default): the page is exactly as before and the endpoints answer 404
//
// No new credentials and no second sign-in: the GOOGLE_ADS_* keys (config/googleAds.ts) are reused.
// Nothing is ever changed on Google, and nothing is written to the database.

const ON_VALUES = ["true", "1", "yes", "on"];

/** True only when ENABLE_GOOGLE_ADS_INSIGHTS says on. (The routes also need ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS.) */
export function isGoogleAdsInsightsEnabled(): boolean {
  return ON_VALUES.includes((process.env.ENABLE_GOOGLE_ADS_INSIGHTS ?? "").trim().toLowerCase());
}

/** Answers from Google are kept this long on the server. */
export const GOOGLE_INSIGHTS_CACHE_MS = 10 * 60_000;
/** "Refresh" skips the cache at most this often per query. */
export const GOOGLE_INSIGHTS_REFRESH_MIN_MS = 60_000;
/** A custom date range is at most this many days. */
export const GOOGLE_INSIGHTS_MAX_RANGE_DAYS = 90;
/** At most this many campaigns / ad groups / ads in one table. */
export const GOOGLE_INSIGHTS_MAX_ROWS = 2_000;
/** Cache entries kept at most (oldest dropped first). */
export const GOOGLE_INSIGHTS_CACHE_MAX_ENTRIES = 300;
