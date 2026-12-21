// Interested leads (Interested customer → WhatsApp) — its own switches and limits, separate from everything else.
//
// Reads only its own variables, at call time, and NEVER throws.
//
//   INTERESTED_LEADS_FULL_AUTO_ENABLED=true: the server allows Full auto at all. unset, empty or anything else: off
//     (default) — the API refuses Full auto (PUT /api/interested-leads/mode answers 403) and a saved Full auto runs as
//     Review first. Phase D built Full auto sending (FULL_AUTO_BUILT); with the flag on it still needs an admin to
//     choose it (Shadow run or override, risks confirmed), test mode is ON by default (only the allowlisted numbers
//     are sent) and every industry's auto-send is OFF by default, so nothing is sent until an admin turns one on.
//
//   INTERESTED_LEADS_CONSENT_QUESTION=en,ta (a comma list of call languages, or "all"): AI Agents of those languages
//     get the fixed WhatsApp consent question in their prompt ("May I send details on WhatsApp?"), on their next
//     publish. unset / empty (default): no agent changes at all (not even its "unpublished changes" hash).
//
//   INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES=true: when a number OPTS OUT (a STOP reply to this feature's message, Meta's
//     opt-out error, or "Add to opt-out" with the reason Opted out), its WhatsApp contact is also set to Unsubscribed —
//     only an Active or Paused one (Blocked stays Blocked, no contact is ever created). Unsubscribed contacts get no
//     WhatsApp bulk or scheduled message and are on the AI-call do-not-call list. "Wrong lead" and "Do not contact"
//     never do this. unset, empty or anything else: off (default) — only this feature's own opt-out list is written.
//
//   INTERESTED_LEADS_STOP_AUTO_OPTOUT=true: when the call analysis finds the customer asked ON THE CALL not to be
//     messaged or contacted, and the line it quotes is found word for word in the transcript, the number goes on this
//     feature's opt-out list automatically (reason Opted out, the line in the note; needs a WhatsApp number) AND the
//     call's AI Call Customer is set to Do not call, which blocks AI calls and "Call again" for that customer (an admin
//     can undo it from the lead while nobody changed the customer since). unset, empty or anything else: off
//     (default) — the lead is only flagged "Asked not to be contacted" in Needs review, for a person to confirm with
//     "Add to opt-out". A plain "no" to WhatsApp never puts a number on the list either way.
//
// The feature itself is switched in the UI (Off / Review first / Shadow / Full auto; default Off, needs migration
// 0053). Off: no call is read, nothing is analysed and nothing is sent.

import { AI_CALL_LANGUAGES } from "@dispatch/shared";

const ON_VALUES = ["true", "1", "yes", "on"];

/** True only when INTERESTED_LEADS_FULL_AUTO_ENABLED says on. */
export function isFullAutoAllowed(): boolean {
  return ON_VALUES.includes((process.env.INTERESTED_LEADS_FULL_AUTO_ENABLED ?? "").trim().toLowerCase());
}

/**
 * The Shadow run Full auto needs before it can be chosen: FULL_AUTO_MIN_DAYS days OR FULL_AUTO_MIN_DECISIONS decisions
 * (defaults 7 and 50), set on the server only. A missing, non-whole or out-of-range value keeps the default. There is
 * no override: until the run is long enough, Full auto can't be chosen.
 */
export function fullAutoShadowGate(): { days: number; decisions: number } {
  const read = (name: string, def: number, max: number) => {
    const raw = (process.env[name] ?? "").trim();
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    return Number.isInteger(n) && n >= 1 && n <= max ? n : def;
  };
  return { days: read("FULL_AUTO_MIN_DAYS", 7, 90), decisions: read("FULL_AUTO_MIN_DECISIONS", 50, 1000) };
}

/** True only when INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES says on: an opt-out also unsubscribes the WhatsApp contact. */
export function optOutUnsubscribesContact(): boolean {
  return ON_VALUES.includes((process.env.INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES ?? "").trim().toLowerCase());
}

/** True only when INTERESTED_LEADS_STOP_AUTO_OPTOUT says on: a verified stop request → the opt-out list + Do not call. */
export function stopAutoOptOut(): boolean {
  return ON_VALUES.includes((process.env.INTERESTED_LEADS_STOP_AUTO_OPTOUT ?? "").trim().toLowerCase());
}

/** Phase D: Full auto sending and its auto-pause are built (domain/interestedLeads/autoSend.ts). */
export const FULL_AUTO_BUILT = true;

/**
 * Full auto (and Shadow, which predicts it) never sends below this confidence, whatever the saved threshold says. Manual
 * sending keeps the saved threshold (minimum LIMITS.threshold.min, 0.7).
 */
export const FULL_AUTO_MIN_THRESHOLD = 0.85;
/** The confidence Full auto and Shadow use: the saved threshold, never below FULL_AUTO_MIN_THRESHOLD. */
export const fullAutoThreshold = (saved: number) => Math.max(Number.isFinite(saved) ? saved : 1, FULL_AUTO_MIN_THRESHOLD);
/** The opt-out-rate pause only judges once Full auto sent at least this many messages in the last 24 hours. */
export const OPT_OUT_PAUSE_MIN_SENDS = 30;
/** A claim older than this (the worker stopped mid-send) is never sent again: the lead goes to Needs review. */
export const AUTO_CLAIM_STALE_MS = 10 * 60_000;
/** Leads analysed longer ago than this are never picked up by Full auto for the first time. */
export const AUTO_MAX_AGE_MS = 24 * 3_600_000;
/** A waiting claim (hours, cap, gap) whose lead was analysed longer ago than this is never sent: a person decides. */
export const AUTO_WAIT_MAX_MS = 36 * 3_600_000;
/** Leads Full auto looks at per tick (it sends at most one per tick: the gap). */
export const AUTO_SCAN = 10;
/** A queue refusal is retried once, this long after. A Meta failure is never retried. */
export const AUTO_RETRY_MS = 60_000;
/** Meta's quality rating is read at most this often; the approved copies of the auto industries are re-checked this often. */
export const QUALITY_CACHE_MS = 5 * 60_000;
export const TEMPLATE_RECHECK_MS = 15 * 60_000;
/** Follow-ups by industry (0063): below this the AI's industry is unclear → Manual Check (the same floor as Full auto). */
export const INDUSTRY_MIN_CONFIDENCE = FULL_AUTO_MIN_THRESHOLD;
/** Room for the AI's answer (the consent lines, the industry and the short summary of the call). */
export const ANALYSIS_MAX_TOKENS = 800;
/** One "Send selected" / "Schedule selected" takes at most this many leads. */
export const BULK_SEND_MAX = 200;
/** A follow-up can be scheduled at most this far ahead. */
export const SCHEDULE_MAX_AHEAD_MS = 60 * 24 * 3_600_000;
/** A scheduled follow-up that could not go out this long after its time is never sent late: a person decides. */
export const SCHEDULE_LATE_MS = 36 * 3_600_000;
/** Scheduled leads looked at per tick (at most one WhatsApp message goes out per tick: the gap). */
export const SCHEDULE_SCAN = 10;
/** Template copies Meta has not approved yet are asked about again this often, so an approval shows up by itself. */
export const PENDING_TEMPLATE_RECHECK_MS = 15 * 60_000;
/** Email follow-ups: rows prepared per pass, emails handed over per tick, failures in a row that turn the switch off. */
export const EMAIL_PREPARE_BATCH = 200;
export const EMAIL_DUE_BATCH = 100;
export const EMAIL_FAILURE_PAUSE = 3;
export const EMAIL_MAX_ATTEMPTS = 3;
/** Test mode's allowlist: at most this many numbers. */
export const ALLOWLIST_MAX = 20;
/** Meta's quality ratings that pause Full auto. GREEN sends; anything else (unknown, unreadable) waits. */
export const QUALITY_PAUSE = ["YELLOW", "RED"] as const;

/** The call languages whose AI Agents get the fixed WhatsApp consent question (INTERESTED_LEADS_CONSENT_QUESTION). */
export function consentQuestionLanguages(): Set<string> {
  const raw = (process.env.INTERESTED_LEADS_CONSENT_QUESTION ?? "").trim().toLowerCase();
  if (!raw || ["false", "0", "no", "off"].includes(raw)) return new Set();
  if (raw === "all") return new Set(AI_CALL_LANGUAGES);
  const known = new Set<string>(AI_CALL_LANGUAGES);
  return new Set(raw.split(/[\s,]+/).filter((c) => known.has(c)));
}

export const MODES = ["off", "review_first", "shadow", "full_auto"] as const;
export type InterestedLeadsMode = (typeof MODES)[number];

/** Safe defaults for a new settings row (also the migration's column defaults). */
export const DEFAULTS = {
  mode: "off" as InterestedLeadsMode,
  confidenceThreshold: 0.85,
  dailyCap: 50,
  gapMinSec: 20,
  gapMaxSec: 60,
  startTime: "09:00",
  endTime: "21:00",
  timezone: "Asia/Kolkata",
  optOutPausePct: 3,
  failurePauseCount: 3,
  shadowMinDays: 7,
  shadowMinDecisions: 50,
  autoDailyCap: 20, // 0061
  testMode: true, // 0061
  randomDelayMinSec: 30, // 0067
  randomDelayMaxSec: 180, // 0067
} as const;

/** What a settings save may hold. The daily cap is also never above Meta's messaging limit when that is known. */
export const LIMITS = {
  threshold: { min: 0.7, max: 1 },
  dailyCap: { min: 1, max: 200 },
  gap: { min: 5, max: 3600 },
  optOutPausePct: { min: 0.1, max: 50 },
  failurePauseCount: { min: 1, max: 20 },
  shadowMinDays: { min: 1, max: 90 },
  shadowMinDecisions: { min: 1, max: 1000 },
  autoDailyCap: { min: 1, max: 200 }, // 0061: also never above Meta's messaging limit
  randomDelay: { min: 0, max: 900 }, // 0067: seconds
  fields: { max: 30, nameMax: 60 }, // the industries (Call follow-ups, 0055) — the same limits
} as const;

/** A finished call is read this long after it ended, so its transcript and insights have settled. */
export const SCAN_SETTLE_MS = 2 * 60_000;
/**
 * 0067: the ticked stages other than Interested are read from the calls of the last STAGE_SCAN_BACK_MS (a call without a
 * result yet is looked at again every tick until then), at most STAGE_SCAN_MAX of them.
 */
export const STAGE_SCAN_BACK_MS = 2 * 3_600_000;
export const STAGE_SCAN_MAX = 1000;
/**
 * An Interested call is read once, SCAN_SETTLE_MS after it ended. One whose result came later is looked for this often,
 * among the calls of the last LATE_SCAN_BACK_MS that ended after automatic sending was last turned ON.
 */
export const LATE_SCAN_EVERY_MS = 60_000;
export const LATE_SCAN_BACK_MS = 2 * 3_600_000;
/** "Add to follow-ups" takes at most this many customers at a time. */
export const ADD_LEADS_MAX = 200;
/** Calls read per tick, and leads analysed per tick (each analysis is one AI request). */
export const SCAN_BATCH = 100;
export const ANALYSE_BATCH = 5;
/**
 * A temporary AI error (the AI busy, e.g. "Gemini 503", a rate limit, or unreachable): the lead stays "analysing" and
 * is tried again after ANALYSIS_RETRY_MS, for ANALYSIS_RETRY_FOR_MS after the lead was made; then Needs review as before.
 */
export const ANALYSIS_RETRY_MS = 2 * 60_000;
export const ANALYSIS_RETRY_FOR_MS = 30 * 60_000;
/** One send plus at most one retry (a person's "Send template" again on a failed lead), never more. */
export const MAX_SEND_ATTEMPTS = 2;
/** Delivery results are followed for this long after a send. */
export const RESULT_FOLLOW_MS = 14 * 24 * 3_600_000;
/** Transcript characters sent to the AI (the end of the call, where interest and consent are said). */
export const TRANSCRIPT_MAX_CHARS = 8000;
export const SNIPPET_MAX = 300;
/** Consent evidence: at most this many transcript lines are kept, each cut to EVIDENCE_LINE_MAX characters. */
export const EVIDENCE_MAX_LINES = 6;
export const EVIDENCE_LINE_MAX = 300;
/** The reason of a lead whose "do not contact me" the AI heard but could not quote (engine.ts): never anything automatic. */
export const STOP_HEARD_REASON = "The AI heard a request not to be contacted";
/** Meta's messaging limit is read at most this often (one GET, cached). */
export const MESSAGING_LIMIT_CACHE_MS = 10 * 60_000;
