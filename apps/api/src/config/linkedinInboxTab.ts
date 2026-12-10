// LinkedIn Automation → "Inbox" tab: visible or hidden. UI only.
//
// Reads only its own variable, at call time, and NEVER throws.
//
//   LINKEDIN_INBOX_TAB_VISIBLE=false (or 0, no, off): the web app hides the "Inbox" tab on /automation/linkedin and
//     sends ?tab=inbox (and the old /automation/linkedin-inbox) to the plain LinkedIn Automation page. That also hides
//     Run DM's Start/Stop and Settings → Run DM, because they live inside the Inbox tab.
//   unset, empty, true or anything else: visible (default) — nothing changes.
//
// It changes NO data, table, endpoint or Run DM logic: every /api/automation/linkedin-inbox endpoint and the local
// helper behave exactly the same either way. To switch the Inbox off completely, use ENABLE_LINKEDIN_INBOX instead.

const OFF_VALUES = ["false", "0", "no", "off"];

/** False only when LINKEDIN_INBOX_TAB_VISIBLE says off. Unset = visible. */
export function isLinkedInInboxTabVisible(): boolean {
  return !OFF_VALUES.includes((process.env.LINKEDIN_INBOX_TAB_VISIBLE ?? "").trim().toLowerCase());
}
