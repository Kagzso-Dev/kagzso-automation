// Automation → LinkedIn Outreach (a manual assistant) — its own switch and limits, separate from everything else.
//
// Reads only its own variable, at call time, and NEVER throws.
//
//   LINKEDIN_OUTREACH_ASSISTANT_ENABLED=true (and ENABLE_AUTOMATION=true): admins get "LinkedIn Outreach" in the
//     Automation menu (/automation/linkedin-assistant) and /api/automation/linkedin-assistant answers. Needs migration 0052.
//   unset, empty or anything else: off (default). No menu item, the address goes to the Dashboard, and EVERY
//     /api/automation/linkedin-assistant endpoint answers 404, signed in or not.
//
// Independent of LinkedIn Inbox, Run DM and its Full auto switch: it neither reads nor changes them.
//
// The assistant prepares text and keeps a to-do list. It never sends anything and never contacts LinkedIn: the admin
// copies the text and sends it on LinkedIn themselves. No LinkedIn password, cookie or token is read, stored or used.

const ON_VALUES = ["true", "1", "yes", "on"];

/** True only when LINKEDIN_OUTREACH_ASSISTANT_ENABLED says on. (The routes also need ENABLE_AUTOMATION.) */
export function isLinkedInAssistantEnabled(): boolean {
  return ON_VALUES.includes((process.env.LINKEDIN_OUTREACH_ASSISTANT_ENABLED ?? "").trim().toLowerCase());
}

/** The connection note once filled in: refused above NOTE_MAX characters, a warning above NOTE_WARN. */
export const ASSISTANT_NOTE_MAX = 300;
export const ASSISTANT_NOTE_WARN = 200;
/** A template's note as written (with {{variables}}), and its follow-up messages. */
export const ASSISTANT_NOTE_RAW_MAX = 1000;
export const ASSISTANT_MESSAGE_MAX = 8000;
export const ASSISTANT_TEMPLATE_NAME_MAX = 120;
export const ASSISTANT_NOTES_MAX = 1000;

/** Daily goal (people to contact a day): default and range. */
export const ASSISTANT_GOAL = { default: 15, min: 1, max: 100 } as const;

/** A follow-up is suggested from FOLLOW_UP_MIN_DAYS after the last touch, and overdue after FOLLOW_UP_MAX_DAYS. */
export const FOLLOW_UP_MIN_DAYS = 5;
export const FOLLOW_UP_MAX_DAYS = 7;
/** No more follow-ups are suggested after this many. */
export const MAX_FOLLOW_UPS = 2;

/** WhatsApp handoff defaults (Settings may change them). */
export const DEFAULT_WHATSAPP_NUMBER = "919092490661";
export const DEFAULT_WHATSAPP_TEXT = "Hi, I'm {{first_name}} from {{company}}. Continuing our LinkedIn conversation here.";
export const WHATSAPP_TEXT_MAX = 500;
export const DEFAULT_TIMEZONE = "Asia/Kolkata";

/** Contacts per import or per "Add from LinkedIn Inbox". */
export const ASSISTANT_ADD_MAX = 1000;
