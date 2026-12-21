// Interested leads — the rules, as pure functions (no database, no clock unless passed in). Unit-tested in
// test/interestedLeadsRules.test.ts. Everything that decides WHETHER a lead may be sent lives here; store.ts and
// engine.ts only read and write rows.

import { AI_CALL_LANGUAGES } from "@dispatch/shared";
import { EVIDENCE_LINE_MAX, EVIDENCE_MAX_LINES, LIMITS, type InterestedLeadsMode } from "../../config/interestedLeads.js";
import { windowState, type WindowState } from "../linkedinInbox/rules.js";
import { optOutPhraseIn } from "./optOutPhrases.js";

export { windowState, type WindowState };

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ statuses */

/**
 * analysing     waiting for the AI to read the transcript
 * new           waits for a person to click "Send template" (Review first and Shadow)
 * needs_review  no consent evidence, the analysis failed, or the analysis could not tell — a person decides
 * scheduled     a person picked a time (0063): the worker sends it then, through every check of a person's send
 * sending       handed to the WhatsApp queue
 * sent          WhatsApp accepted it (the result column follows delivered / read / replied / opted out)
 * failed        the send failed (a person may try once more)
 * not_interested  the analysis says the customer was not interested (shown only under "All")
 * dismissed     a person closed it without sending
 */
export const LEAD_STATUSES = ["analysing", "new", "needs_review", "scheduled", "sending", "sent", "failed", "not_interested", "dismissed"] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

export const RESULTS = ["queued", "sent", "delivered", "read", "replied", "failed", "opted_out"] as const;
export type SendResult = (typeof RESULTS)[number];

/** Shadow mode's verdict on one lead: sent now / sent later (sending hours, daily cap) / never sent (Needs review). */
export const SHADOW_DECISIONS = ["would_send", "would_queue", "would_review"] as const;
export type ShadowDecision = (typeof SHADOW_DECISIONS)[number];

/* ------------------------------------------------------------------ settings */

export type TemplateMap = Record<string, Record<string, string>>;

export interface SettingsInput {
  confidenceThreshold: number;
  dailyCap: number;
  gapMinSec: number;
  gapMaxSec: number;
  startTime: string;
  endTime: string;
  timezone: string;
  fields: string[];
  templateMap: TemplateMap;
  optOutPausePct: number;
  failurePauseCount: number;
  shadowMinDays: number;
  shadowMinDecisions: number;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const LANGS = new Set<string>(AI_CALL_LANGUAGES);
const intIn = (n: number, r: { min: number; max: number }) => Number.isInteger(n) && n >= r.min && n <= r.max;

/**
 * Problems with a settings save, by field (empty = fine). `messagingLimit`: Meta's messages-per-day limit for the
 * number when known (the daily cap may never be above it), null when unknown or unlimited.
 */
export function settingsProblems(s: SettingsInput, messagingLimit: number | null = null): Record<string, string> {
  const p: Record<string, string> = {};
  const t = s.confidenceThreshold;
  if (!Number.isFinite(t) || t < LIMITS.threshold.min || t > LIMITS.threshold.max)
    p.confidenceThreshold = `Confidence threshold must be between ${LIMITS.threshold.min} and ${LIMITS.threshold.max}.`;
  if (!intIn(s.dailyCap, LIMITS.dailyCap)) p.dailyCap = `Daily send cap must be a whole number from ${LIMITS.dailyCap.min} to ${LIMITS.dailyCap.max}.`;
  else if (messagingLimit !== null && s.dailyCap > messagingLimit)
    p.dailyCap = `Daily send cap can't be above WhatsApp's current messaging limit (${messagingLimit} a day).`;
  if (!intIn(s.gapMinSec, LIMITS.gap) || !intIn(s.gapMaxSec, LIMITS.gap)) p.gap = `Gap must be whole seconds from ${LIMITS.gap.min} to ${LIMITS.gap.max}.`;
  else if (s.gapMinSec > s.gapMaxSec) p.gap = "The shortest gap can't be longer than the longest gap.";
  if (!HHMM.test(s.startTime)) p.startTime = "Start time must be HH:MM.";
  if (!HHMM.test(s.endTime)) p.endTime = "End time must be HH:MM.";
  if (!p.startTime && !p.endTime && s.startTime === s.endTime) p.endTime = "End time must differ from the start time.";
  if (!s.timezone || !isValidTimezone(s.timezone)) p.timezone = "Unknown time zone.";
  if (!Number.isFinite(s.optOutPausePct) || s.optOutPausePct < LIMITS.optOutPausePct.min || s.optOutPausePct > LIMITS.optOutPausePct.max)
    p.optOutPausePct = `Opt-out pause must be ${LIMITS.optOutPausePct.min}–${LIMITS.optOutPausePct.max}%.`;
  if (!intIn(s.failurePauseCount, LIMITS.failurePauseCount))
    p.failurePauseCount = `Consecutive failures must be ${LIMITS.failurePauseCount.min}–${LIMITS.failurePauseCount.max}.`;
  if (!intIn(s.shadowMinDays, LIMITS.shadowMinDays)) p.shadowMinDays = `Shadow days must be ${LIMITS.shadowMinDays.min}–${LIMITS.shadowMinDays.max}.`;
  if (!intIn(s.shadowMinDecisions, LIMITS.shadowMinDecisions))
    p.shadowMinDecisions = `Shadow decisions must be ${LIMITS.shadowMinDecisions.min}–${LIMITS.shadowMinDecisions.max}.`;

  const seen = new Set<string>();
  if (s.fields.length > LIMITS.fields.max) p.fields = `At most ${LIMITS.fields.max} interest fields.`;
  for (const f of s.fields) {
    const k = f.trim().toLowerCase();
    if (!k || f.trim().length > LIMITS.fields.nameMax) p.fields = `Each interest field needs 1–${LIMITS.fields.nameMax} characters.`;
    else if (seen.has(k)) p.fields = `"${f.trim()}" is listed twice.`;
    seen.add(k);
  }
  for (const [field, byLang] of Object.entries(s.templateMap)) {
    if (!seen.has(field.trim().toLowerCase())) {
      p.templateMap = `A template is set for "${field}", which is not an allowed field.`;
      continue;
    }
    for (const [lang, id] of Object.entries(byLang)) {
      if (!LANGS.has(lang)) p.templateMap = `Unknown language "${lang}".`;
      else if (typeof id !== "string" || !id.trim()) p.templateMap = `Pick a template for "${field}" (${lang}), or clear it.`;
    }
  }
  return p;
}

/** The template set for a field (matched case-insensitively) in a language, or null. */
export function templateFor(map: TemplateMap, field: string | null, language: string): string | null {
  if (!field) return null;
  const key = Object.keys(map).find((k) => k.trim().toLowerCase() === field.trim().toLowerCase());
  const id = key ? map[key]?.[language] : undefined;
  return id && id.trim() ? id : null;
}

/** The allowed field matching `raw` (case-insensitive), as the admin wrote it; null when it is not allowed. */
export function allowedField(fields: readonly string[], raw: string | null | undefined): string | null {
  if (!raw) return null;
  const k = raw.trim().toLowerCase();
  return fields.find((f) => f.trim().toLowerCase() === k) ?? null;
}

/* ------------------------------------------------------------------ WhatsApp messaging limit (Meta) */

export interface MessagingLimit {
  /** Meta's value as read, e.g. "TIER_250", "TIER_2K", "TIER_UNLIMITED"; null when it could not be read. */
  tier: string | null;
  /** Business-initiated conversations (unique customers) per 24 hours; null when unknown or unlimited. */
  perDay: number | null;
  unlimited: boolean;
}

/** "TIER_250" → 250, "TIER_2K" → 2000, "TIER_UNLIMITED" → unlimited; anything else (TIER_NOT_SET, null) → unknown. */
export function parseMessagingTier(tier: string | null | undefined): MessagingLimit {
  const t = (tier ?? "").trim().toUpperCase();
  if (!t) return { tier: null, perDay: null, unlimited: false };
  if (t === "TIER_UNLIMITED" || t === "UNLIMITED") return { tier: t, perDay: null, unlimited: true };
  const m = /^TIER_(\d+)(K)?$/.exec(t);
  if (!m) return { tier: t, perDay: null, unlimited: false };
  return { tier: t, perDay: Number(m[1]) * (m[2] ? 1000 : 1), unlimited: false };
}

/* ------------------------------------------------------------------ consent evidence */

export interface TranscriptLine {
  /** 0-based position in the transcript. */
  index: number;
  speaker: "customer" | "agent" | "other";
  text: string;
}

const SPEAKER_RE = /^\s*(customer|user|caller|agent|ai|assistant|bot)\s*:\s*/i;

/** "Customer: …" / "Agent: …" lines (aiCalls.formatTranscript), each with its position and speaker. Empty lines skipped. */
export function transcriptLines(transcript: string | null | undefined): TranscriptLine[] {
  const out: TranscriptLine[] = [];
  (transcript ?? "").split(/\r?\n/).forEach((raw, index) => {
    const text = raw.trim();
    if (!text) return;
    const m = SPEAKER_RE.exec(text);
    const who = m?.[1]?.toLowerCase();
    const speaker = !who ? "other" : ["customer", "user", "caller"].includes(who) ? "customer" : "agent";
    out.push({ index, speaker, text: text.slice(0, 2000) });
  });
  return out;
}

const norm = (s: string) =>
  s
    .normalize("NFC")
    .replace(/[“”"‘’'`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/**
 * The transcript lines the AI quoted as consent evidence, found WORD FOR WORD in the transcript (a quote may leave out
 * the "Customer:" prefix; spacing and quote marks are ignored). Anything the AI quoted that is not in the transcript is
 * dropped. Returned in transcript order, cut to EVIDENCE_MAX_LINES.
 */
export function verifyEvidence(transcript: string | null | undefined, quoted: readonly string[]): TranscriptLine[] {
  const lines = transcriptLines(transcript);
  const hit = new Map<number, TranscriptLine>();
  for (const q of quoted) {
    const nq = norm(q);
    const bare = norm(q.replace(SPEAKER_RE, ""));
    if (bare.length < 2) continue;
    for (const l of lines) {
      const nl = norm(l.text);
      const nlBare = norm(l.text.replace(SPEAKER_RE, ""));
      if (nl === nq || nlBare === bare || (bare.length >= 8 && nlBare.includes(bare))) {
        hit.set(l.index, l);
        break;
      }
    }
  }
  return [...hit.values()].sort((a, b) => a.index - b.index).slice(0, EVIDENCE_MAX_LINES);
}

/** Evidence counts only when at least one line is the CUSTOMER's own words. */
export const hasCustomerEvidence = (lines: readonly Pick<TranscriptLine, "speaker">[]) => lines.some((l) => l.speaker === "customer");

/**
 * "WhatsApp" as a transcript writes it: in English letters (also "whats app", "what's app", "watsapp"), or in the
 * script of an AI call language (the fixed consent question of each language says it this way).
 */
const WHATSAPP_RE = /what'?s\s*-?\s*app|whatsap|watsap|வாட்ஸ|வாட்ச|व्हाट्स|वॉट्स|व्हॉट्स|वाट्स|ವಾಟ್ಸ|వాట్స|വാട്സ|વૉટ્સ|વોટ્સ|হোয়াটস|ਵਟਸ|ਵ੍ਹਟਸ|ହ୍ୱାଟସ/i;
export const mentionsWhatsApp = (text: string) => WHATSAPP_RE.test(text.normalize("NFC"));

/**
 * Does the AI's consent evidence show a yes TO WHATSAPP? A customer line counts only when it names WhatsApp itself, or
 * when the agent's last line before it (the question that customer turn answers) does. A "yes" to any other question
 * (a demo, a meeting, "shall I explain") is never WhatsApp consent, whatever the AI answered.
 */
export function consentAnswersWhatsApp(transcript: string | null | undefined, evidence: readonly TranscriptLine[]): boolean {
  const lines = transcriptLines(transcript);
  return evidence.some((e) => {
    if (e.speaker !== "customer") return false;
    if (mentionsWhatsApp(e.text)) return true;
    for (let i = lines.findIndex((l) => l.index === e.index) - 1; i >= 0; i--) {
      if (lines[i]!.speaker === "agent") return mentionsWhatsApp(lines[i]!.text);
    }
    return false;
  });
}

/** The lines as stored with the lead: exact transcript text, each cut to EVIDENCE_LINE_MAX. */
export const evidenceTexts = (lines: readonly TranscriptLine[]) => lines.map((l) => l.text.slice(0, EVIDENCE_LINE_MAX));

/* ------------------------------------------------------------------ Full auto rules (Shadow runs them in Phase 1) */

export interface GateInput {
  now: Date;
  /** mode = full_auto, the server flag on, and not paused. Shadow passes true: it evaluates as if Full auto ran. */
  fullAutoActive: boolean;
  lead: {
    analysisError: string | null;
    interested: boolean | null;
    whatsappConsent: boolean | null;
    confidence: number | null;
    field: string | null;
    waPhone: string | null;
  };
  /** The lead has saved consent evidence (exact transcript lines with at least one of the customer's). */
  consentEvidence: boolean;
  threshold: number;
  allowedFields: readonly string[];
  /** 0065: the default message goes because the industry is unclear: the interest field need not be one of the industries. */
  anyField?: boolean;
  /** The template set for the lead's field + call language (null = none). */
  templateId: string | null;
  /** Why there is none (0065: "… Default message is OFF", "… No default message set"). */
  noTemplateReason?: string | null;
  /** Meta says that template is APPROVED (name + language match). */
  templateApproved: boolean;
  /** e.g. "the template needs {{business_name}}, which is empty" — null when it can be filled. */
  templateProblem: string | null;
  /** Why the number may not be contacted (opt-out, do-not-contact) — null when it may. */
  blockedReason: string | null;
  /** The number already received (or is being sent) this template, from any feature. */
  alreadyReceived: boolean;
  window: WindowState;
  sentToday: number;
  /** The daily cap, already lowered to Meta's messaging limit when that is smaller. */
  dailyCap: number;
  /** The random gap after the previous auto-send ends here (Shadow: null, it does not simulate the gap). */
  nextSendAt: Date | null;
  /**
   * Phase D: the first of Full auto's extended rules this lead breaks (autoRules.extendedReview: the industry's
   * auto-send switch, an industry conflict, a stop request, a wrong lead, an ambiguous listing, the mapping guard, a
   * header template), or null. Checked right after the lead's own rules (consent, evidence, confidence, number, field).
   */
  extraReview?: { code: GateCode; reason: string } | null;
  /** 0067: false = a lead of another call stage than Interested: consent and its evidence are enough. */
  needInterest?: boolean;
  /** Phase D: every message this feature queued today (manual + auto) against the daily cap lowered to Meta's limit. */
  totalSentToday?: number;
  totalCap?: number;
}

export type GateCode =
  | "not_active"
  | "analysis_failed"
  | "not_interested"
  | "no_consent"
  | "no_consent_evidence"
  | "low_confidence"
  | "no_phone"
  | "field_not_allowed"
  | "opted_out"
  | "no_template"
  | "template_not_approved"
  | "template_variables"
  | "duplicate_template"
  | "outside_window"
  | "cap_reached"
  | "gap"
  // Phase D (Full auto's extended rules; Shadow runs the same)
  | "no_industry"
  | "industry_auto_off"
  | "industry_conflict"
  | "industry_unconfirmed" // 0063: Manual Check
  | "stop_requested"
  | "wrong_lead"
  | "listing_ambiguous"
  | "mapping_guard"
  | "header_template"
  // 0067: per call stage
  | "stage_off" // the box of its stage is OFF: the lead stays as it is
  | "nobody_spoke"
  | "hung_up"
  | "wrong_person"
  | "added_by_hand"
  | "person_stopped" // a person set Not interested, Rejected or Do not call
  | "random_delay"
  | "followup_approved" // a person approved the call's own WhatsApp draft first (draftGuard.ts)
  | "send_blocked";

export type Gate =
  | { action: "send" }
  /** Never sent by Full auto: goes to Needs review with this reason. */
  | { action: "review"; code: GateCode; reason: string }
  /** Stays queued: sent later (next sending window, tomorrow's cap, after the gap). */
  | { action: "wait"; code: GateCode; reason: string; until: Date | null };

const review = (code: GateCode, reason: string): Gate => ({ action: "review", code, reason });

/**
 * Every rule must pass for Full auto to send. The first one that fails decides: a rule about the lead (consent and its
 * evidence, confidence, opt-out, template, duplicate…) → Needs review, never sent; a rule about timing (sending hours,
 * daily cap, gap) → it waits in the queue. Consent and its evidence are checked before anything else that could let
 * it through, and there is no input that skips them.
 */
export function fullAutoGate(i: GateInput): Gate {
  if (!i.fullAutoActive) return review("not_active", "Full auto is off or paused");
  const l = i.lead;
  if (l.analysisError) return review("analysis_failed", `Analysis failed: ${l.analysisError}`);
  if (i.needInterest !== false && l.interested !== true) return review("not_interested", "The analysis did not find clear interest");
  if (l.whatsappConsent !== true) return review("no_consent", "No clear WhatsApp consent on the call");
  if (!i.consentEvidence) return review("no_consent_evidence", "No consent evidence (no transcript line of the customer agreeing)");
  const conf = l.confidence;
  if (typeof conf !== "number" || !Number.isFinite(conf) || conf < i.threshold)
    return review("low_confidence", `Confidence ${typeof conf === "number" ? conf.toFixed(2) : "unknown"} is below ${i.threshold.toFixed(2)}`);
  if (!l.waPhone) return review("no_phone", "No valid WhatsApp number");
  if (!i.anyField && !allowedField(i.allowedFields, l.field)) return review("field_not_allowed", l.field ? `Field "${l.field}" is not an allowed field` : "No interest field detected");
  if (i.extraReview) return review(i.extraReview.code, i.extraReview.reason);
  if (i.blockedReason) return review("opted_out", i.blockedReason);
  if (!i.templateId) return review("no_template", i.noTemplateReason ?? "no template");
  if (!i.templateApproved) return review("template_not_approved", "The template is not approved in Meta (or Meta could not be checked)");
  if (i.templateProblem) return review("template_variables", i.templateProblem);
  if (i.alreadyReceived) return review("duplicate_template", "Already received this template");
  if (!i.window.open) return { action: "wait", code: "outside_window", reason: "Outside sending hours — queued for the next window", until: i.window.opensAt };
  if (i.sentToday >= i.dailyCap) return { action: "wait", code: "cap_reached", reason: `Daily cap reached (${i.dailyCap}) — queued for tomorrow`, until: null };
  if (i.totalCap !== undefined && (i.totalSentToday ?? 0) >= i.totalCap)
    return { action: "wait", code: "cap_reached", reason: `Today's total cap reached (${i.totalCap}, manual and auto) — queued for tomorrow`, until: null };
  if (i.nextSendAt && i.nextSendAt > i.now) return { action: "wait", code: "gap", reason: "Waiting for the gap between sends", until: i.nextSendAt };
  return { action: "send" };
}

/** Shadow mode: Full auto's verdict, as a decision to log (nothing is ever sent from it). */
export function shadowDecisionOf(g: Gate): { decision: ShadowDecision; code: GateCode | null; reason: string } {
  if (g.action === "send") return { decision: "would_send", code: null, reason: "Every rule passed: Full auto would send it now" };
  if (g.action === "wait") return { decision: "would_queue", code: g.code, reason: g.reason };
  return { decision: "would_review", code: g.code, reason: g.reason };
}

/* ------------------------------------------------------------------ Shadow → Full auto */

export interface ShadowRun {
  startedAt: Date | null;
  /** null while Shadow is still running. */
  endedAt: Date | null;
  /** Decisions logged during that run. */
  decisions: number;
}

export interface ShadowReadiness {
  ready: boolean;
  days: number;
  decisions: number;
  needDays: number;
  needDecisions: number;
}

/** Full auto may be chosen once the latest Shadow run lasted `minDays` days OR logged `minDecisions` decisions. */
export function shadowReadiness(run: ShadowRun, minDays: number, minDecisions: number, now: Date): ShadowReadiness {
  const days = run.startedAt ? Math.max(0, ((run.endedAt ?? now).getTime() - run.startedAt.getTime()) / 86_400_000) : 0;
  const rounded = Math.floor(days * 10) / 10;
  return { ready: !!run.startedAt && (days >= minDays || run.decisions >= minDecisions), days: rounded, decisions: run.decisions, needDays: minDays, needDecisions: minDecisions };
}

/* ------------------------------------------------------------------ manual sends */

/**
 * "Send template": consent must be shown by evidence — the AI's verified lines, or transcript lines a person ticks.
 * When the AI found no consent, a person can override it ONLY when WhatsApp was offered on the call and the customer
 * neither said no nor asked not to be contacted (`override.declined === false`), with transcript lines they tick that
 * are verified word for word (`override.pickedVerified`) — or such lines already saved by an earlier override. Said no,
 * a stop request, never offered, or a lead read before 0058 (declined null): never overridden.
 */
export function manualConsentProblem(
  whatsappConsent: boolean | null,
  savedEvidence: boolean,
  pickedEvidence: boolean,
  override: { declined?: boolean | null; stopRequested?: boolean | null; pickedVerified?: boolean } = {},
): string | null {
  if (override.stopRequested === true) return "The customer asked on the call not to be messaged or contacted. Consent can't be overridden.";
  if (whatsappConsent === false) {
    if (override.declined === true) return "The customer said no to WhatsApp on the call. Consent can't be overridden.";
    if (override.declined !== false)
      return "The analysis found the customer did not agree to WhatsApp messages on the call. Consent can't be overridden.";
    if (savedEvidence || (pickedEvidence && override.pickedVerified === true)) return null;
    return "No clear WhatsApp consent on the call: tick the transcript line(s) where the customer agreed to WhatsApp messages.";
  }
  if (savedEvidence || pickedEvidence) return null;
  return "No consent evidence: tick the transcript line(s) where the customer agreed to receive WhatsApp messages.";
}

/* ------------------------------------------------------------------ results */

/**
 * A STOP-type reply: English as before (Meta's "Stop promotions" button included), plus the Tamil, Hindi and Kannada
 * phrases in optOutPhrases.ts. Short replies only; a bare "no" never counts.
 */
export function isOptOutText(text: string | null | undefined): boolean {
  return optOutPhraseIn(text) !== null;
}

/** Meta error codes that mean the person stopped / can't get marketing messages. */
export const OPT_OUT_ERROR_CODES = new Set(["131050"]);

/** One label for a send: opted out > replied > read > delivered > sent > failed. */
export function resultOf(s: { status: string; repliedAt?: Date | null; optedOutAt?: Date | null }): SendResult {
  if (s.optedOutAt) return "opted_out";
  if (s.repliedAt) return "replied";
  const st = s.status.toUpperCase();
  if (st === "READ") return "read";
  if (st === "DELIVERED") return "delivered";
  if (st === "SENT") return "sent";
  if (st === "FAILED" || st === "SKIPPED" || st === "CANCELLED") return "failed";
  return "queued";
}

/** Is this mode one where finished calls are read and analysed? */
export const modeReadsCalls = (m: InterestedLeadsMode) => m !== "off";

/* ------------------------------------------------------------------ Phase 2a: contacts, tag, opt-out list, rates */

/** Why a number is on this feature's opt-out / suppression list. */
export const SUPPRESSION_REASONS = ["opted_out", "wrong_lead", "do_not_contact"] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];
export const SUPPRESSION_LABEL: Record<SuppressionReason, string> = { opted_out: "Opted out", wrong_lead: "Wrong lead", do_not_contact: "Do not contact" };

/** The tag written on the WhatsApp contact: "Interested: <field>" ("Interested: Other" when no allowed field fits). */
export function interestTagLabel(field: string | null | undefined): string {
  const f = (field ?? "").trim().replace(/\s+/g, " ");
  return `Interested: ${f || "Other"}`.slice(0, 80);
}

/**
 * Does the AI's reading alone make this a real interested lead (moved to WhatsApp Contacts without a person)?
 * Interested = yes, WhatsApp consent = yes, consent evidence verified in the transcript, and the confidence at or above
 * the threshold. Anything less waits for a person's Approve (or Send).
 */
export function aiQualifies(a: { interested: boolean | null; whatsappConsent: boolean | null; hasEvidence: boolean; confidence: number | null }, threshold: number): boolean {
  return a.interested === true && a.whatsappConsent === true && a.hasEvidence && a.confidence !== null && Number.isFinite(a.confidence) && a.confidence >= threshold;
}

/** n of d as a fraction (0–1); null when there is nothing to measure yet. */
export const rateOf = (n: number, d: number): number | null => (d > 0 ? n / d : null);
