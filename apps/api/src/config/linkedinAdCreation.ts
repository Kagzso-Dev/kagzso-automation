// Ad creation on the LinkedIn Automation page — its own switch, separate from src/env.ts, config/automation.ts and the
// Instagram switch (config/adCreation.ts).
//
// Reads only its own variable, at call time, and NEVER throws.
//
//   ENABLE_LINKEDIN_AD_CREATION=true   (and ENABLE_AUTOMATION=true) the LinkedIn Automation page gets "Create ad",
//                                      "Add ad" on each campaign row and an Ads section; /api/automation/linkedin/ads
//                                      answers (ADMIN only)
//   unset, empty or anything else      off (default): the page is exactly as before and EVERY
//                                      /api/automation/linkedin/ads endpoint answers 404
//
// No new credentials: the LinkedIn token, ad account id and API version (linkedinSettings) are reused from
// config/automation.ts. Creating company-page posts additionally needs the token to carry w_organization_social.

const ON_VALUES = ["true", "1", "yes", "on"];

/** True only when ENABLE_LINKEDIN_AD_CREATION says on. (The routes also need ENABLE_AUTOMATION.) */
export function isLinkedInAdCreationEnabled(): boolean {
  return ON_VALUES.includes((process.env.ENABLE_LINKEDIN_AD_CREATION ?? "").trim().toLowerCase());
}

const KB = 1024;
const MB = 1024 * KB;
/** LinkedIn's limit for single-image ads (JPG / PNG). */
export const LI_IMAGE_MAX_BYTES = 5 * MB;
/** LinkedIn's limits for video ads (MP4). */
export const LI_VIDEO_MIN_BYTES = 75 * KB;
export const LI_VIDEO_MAX_BYTES = 200 * MB;
/** Each upload request from the browser carries at most this much: under nginx's 25 MB body limit for /api/. */
export const LI_UPLOAD_CHUNK_BYTES = 8 * MB;

/** LinkedIn's documented minimum daily budget is 10 USD (or the equivalent in the account's currency). */
export const LI_MIN_DAILY_BUDGET_USD = 10;
/** The wizard warns above this daily budget (USD; for other currencies: 5 × LinkedIn's minimum when it is known). */
export const LI_DAILY_BUDGET_WARN_USD = 50;
