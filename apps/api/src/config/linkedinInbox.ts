// Automation → LinkedIn Inbox — its own switches, separate from src/env.ts and config/automation.ts.
//
// Reads only its own variables, at call time, and NEVER throws.
//
//   ENABLE_LINKEDIN_INBOX=true       (and ENABLE_AUTOMATION=true) admins and editors get "LinkedIn Inbox" in the
//                                    Automation menu (below LinkedIn Automation), a "LinkedIn Inbox" button on the
//                                    LinkedIn Automation page, and /api/automation/linkedin-inbox answers.
//   unset, empty or anything else    off (default): no menu item, no button, the address goes to the Dashboard, and
//                                    EVERY /api/automation/linkedin-inbox endpoint answers 404. Needs migration 0049.
//
//   LINKEDIN_FULL_AUTO_ENABLED=true  admins may switch the page to "Full auto" (after a written warning and a confirm
//                                    checkbox; who did it is logged) and create a runner key for the local runner
//                                    (tools/linkedin-inbox-runner). Off (default): Full auto is hidden, the mode can't
//                                    be set to full_auto, and every runner endpoint answers 404. Assisted mode never
//                                    touches LinkedIn.
//
//   LINKEDIN_INBOX_MEDIA_DIR         where template images / videos are kept (private, never served statically).
//                                    Optional; default ".linkedin-inbox-media", relative to the API's working folder.
//
// No LinkedIn password, cookie or token is ever read, stored or logged by the API.

import { isAbsolute, join } from "node:path";

const ON_VALUES = ["true", "1", "yes", "on"];
const on = (v: string | undefined) => ON_VALUES.includes((v ?? "").trim().toLowerCase());

/** True only when ENABLE_LINKEDIN_INBOX says on. (The routes also need ENABLE_AUTOMATION.) */
export function isLinkedInInboxEnabled(): boolean {
  return on(process.env.ENABLE_LINKEDIN_INBOX);
}

/** True only when LINKEDIN_FULL_AUTO_ENABLED says on. Default false. */
export function isLinkedInFullAutoEnabled(): boolean {
  return on(process.env.LINKEDIN_FULL_AUTO_ENABLED);
}

export function linkedInInboxMediaDir(): string {
  const raw = (process.env.LINKEDIN_INBOX_MEDIA_DIR ?? "").trim() || ".linkedin-inbox-media";
  return isAbsolute(raw) ? raw : join(process.cwd(), raw);
}

/** Defaults and the highest values Settings accepts. Hard-coded on purpose: safety limits are not env-tunable. */
export const LIMITS = {
  dailyDmCap: { default: 20, min: 1, max: 50 },
  dailyRequestCap: { default: 10, min: 1, max: 25 },
  weeklyRequestCap: { default: 60, min: 1, max: 100 },
  gapMinSeconds: { default: 60, min: 60, max: 600 },
  gapMaxSeconds: { default: 180, min: 60, max: 900 },
} as const;

export const DEFAULT_WINDOW = { startTime: "10:00", endTime: "18:00", timezone: "Asia/Kolkata" } as const;

/**
 * Run DM's own caps and gap (Settings → Run DM, migration 0051), separate from the Assisted settings above. Same
 * defaults; the weekly request maximum is lower (60). Hard-coded on purpose, like LIMITS.
 */
export const RUN_DM_LIMITS = {
  dailyDmCap: { default: 20, min: 1, max: 50 },
  dailyRequestCap: { default: 10, min: 1, max: 25 },
  weeklyRequestCap: { default: 60, min: 1, max: 60 },
  gapMinSeconds: { default: 60, min: 60, max: 600 },
  gapMaxSeconds: { default: 180, min: 60, max: 900 },
} as const;
/** Longest helper address and fallback company / position Settings → Run DM accepts. */
export const RUN_DM_URL_MAX = 200;
export const RUN_DM_FALLBACK_MAX = 100;

/** LinkedIn's limit for the note on a connection request (shared with the page). */
export { LINKEDIN_NOTE_MAX as CONNECTION_NOTE_MAX } from "@dispatch/shared";
export const TEMPLATE_NAME_MAX = 120;
export const TEMPLATE_BODY_MAX = 8000;
export const MAX_MEDIA_PER_TEMPLATE = 5;

/** After this many failed actions in a row the run is paused (never retried in a loop). */
export const MAX_CONSECUTIVE_FAILURES = 3;
/** A card handed out but not finished is offered again after this long. */
export const CLAIM_STALE_MS = 15 * 60_000;
/** A runner key lasts this long. */
export const RUNNER_KEY_TTL_MS = 12 * 60 * 60_000;
/** Contacts per import (first rows of the file), and per "Add to queue". */
export const IMPORT_MAX_ROWS = 5000;
export const QUEUE_MAX_CONTACTS = 1000;

export const FULL_AUTO_WARNING =
  "LinkedIn's terms prohibit automated messaging. Your account can be restricted or banned. Use at your own risk.";

/* Run DM (Full auto) */
/** Selectors not found this many times in a row pause the run (LinkedIn changed its page, or something is wrong). */
export const MAX_SELECTOR_MISSES = 3;
/** A run whose helper hasn't reported for this long is paused ("the helper on your PC stopped responding"). */
export const RUN_HELPER_LOST_MS = 3 * 60_000;
/** A run nobody's helper picked up after this long ends (the helper was never started). */
export const RUN_HELPER_START_MS = 30 * 60_000;
/** Most contacts in one run. */
export const RUN_MAX_CONTACTS = 200;
