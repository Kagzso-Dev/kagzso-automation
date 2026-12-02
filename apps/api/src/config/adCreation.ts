// Ad creation on the Instagram Automation page — its own switch, separate from src/env.ts and config/automation.ts.
//
// Reads only its own variable, at call time, and NEVER throws.
//
//   ENABLE_AD_CREATION=true          (and ENABLE_AUTOMATION=true) the Instagram Automation page gets "Create ad",
//                                    "Add ad" on each campaign row and an Ads section; /api/automation/instagram/ads
//                                    answers (ADMIN only)
//   unset, empty or anything else    off (default): the page is exactly as before and EVERY
//                                    /api/automation/instagram/ads endpoint answers 404
//
// No new credentials: the Meta ads token, ad account id and Graph version (metaAdsSettings) and the Facebook Page id
// and Instagram account id (instagramMessagingSettings) are reused from config/automation.ts.

const ON_VALUES = ["true", "1", "yes", "on"];

/** True only when ENABLE_AD_CREATION says on. (The routes also need ENABLE_AUTOMATION.) */
export function isAdCreationEnabled(): boolean {
  return ON_VALUES.includes((process.env.ENABLE_AD_CREATION ?? "").trim().toLowerCase());
}

const MB = 1024 * 1024;
/** Meta's limit for ad images. */
export const AD_IMAGE_MAX_BYTES = 30 * MB;
/** This page's limit for ad videos (Meta allows more; 1 GB keeps uploads practical). */
export const AD_VIDEO_MAX_BYTES = 1024 * MB;
/** Each upload request carries at most this much: stays under nginx's 25 MB body limit for /api/. */
export const AD_UPLOAD_CHUNK_BYTES = 8 * MB;
