// The "Meta Ads" page (Facebook + Instagram placements) — its own switch, separate from src/env.ts,
// config/automation.ts and the Instagram ad creation switch (config/adCreation.ts).
//
// Reads only its own variable, at call time, and NEVER throws.
//
//   ENABLE_META_ADS_PAGE=true        (and ENABLE_AUTOMATION=true) admins get a "Meta Ads" page in the Automation menu:
//                                    campaigns (all placements), Create ad, Add ad, Pause / Resume, an Ads section;
//                                    /api/automation/meta-ads answers (ADMIN only)
//   unset, empty or anything else    off (default): no menu item, the address goes to the Dashboard, and EVERY
//                                    /api/automation/meta-ads endpoint answers 404
//
// No new credentials: the Meta ads token, ad account id and Graph version (metaAdsSettings) and the Facebook Page id
// (INSTAGRAM_PAGE_ID) + Instagram account id (INSTAGRAM_ACCOUNT_ID) from instagramMessagingSettings are reused.

const ON_VALUES = ["true", "1", "yes", "on"];

/** True only when ENABLE_META_ADS_PAGE says on. (The routes also need ENABLE_AUTOMATION.) */
export function isMetaAdsPageEnabled(): boolean {
  return ON_VALUES.includes((process.env.ENABLE_META_ADS_PAGE ?? "").trim().toLowerCase());
}

/** The Review step warns above these daily amounts (account currency). Other currencies: no comparison. */
export const META_ADS_WARN_DAILY: Readonly<Record<string, number>> = { USD: 50, INR: 4000 };
