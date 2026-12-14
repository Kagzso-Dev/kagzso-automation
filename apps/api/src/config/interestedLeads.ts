// Interested leads (Interested customer → WhatsApp) — its own switches and limits, separate from everything else.
//
// Reads only its own variables, at call time, and NEVER throws.
//
//   INTERESTED_LEADS_FULL_AUTO_ENABLED=true: the server allows Full auto at all. unset, empty or anything else: off
//     (default) — the API refuses Full auto (PUT /api/interested-leads/mode answers 403). PHASE 1: Full auto sending is
//     not built yet (FULL_AUTO_BUILT), so it is refused either way; the option is shown disabled.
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

/** True only when INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES says on: an opt-out also unsubscribes the WhatsApp contact. */
export function optOutUnsubscribesContact(): boolean {
  return ON_VALUES.includes((process.env.INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES ?? "").trim().toLowerCase());
}

/** True only when INTERESTED_LEADS_STOP_AUTO_OPTOUT says on: a verified stop request → the opt-out list + Do not call. */
export function stopAutoOptOut(): boolean {
  return ON_VALUES.includes((process.env.INTERESTED_LEADS_STOP_AUTO_OPTOUT ?? "").trim().toLowerCase());
}

/** Phase 1: Full auto sending (and its auto-pause) is not built. Phase 2 turns this on. */
export const FULL_AUTO_BUILT = false;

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
  fields: { max: 30, nameMax: 60 }, // the industries (Call follow-ups, 0055) — the same limits
} as const;

/** A finished call is read this long after it ended, so its transcript and insights have settled. */
export const SCAN_SETTLE_MS = 2 * 60_000;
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
/** Meta's messaging limit is read at most this often (one GET, cached). */
export const MESSAGING_LIMIT_CACHE_MS = 10 * 60_000;
