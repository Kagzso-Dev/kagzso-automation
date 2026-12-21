// Interested leads (Interested customer → WhatsApp; migrations 0053 + 0054). PHASE 1 + 2a. Settings → Interested leads
// (admins): Off (default) / Review first / Shadow / Full auto (shown, not available until Phase 2b), the kill switch,
// the change log, the measured false-positive and opt-out rates. The page WhatsApp follow-ups (/whatsapp-followups and
// /<lang>/whatsapp-followups, lib/callFollowups; the old /interested-leads redirects there; admins and editors): Leads,
// Needs review, Shadow decisions, All; Approve (admins), Add to opt-out and Wrong lead (admins and editors). WhatsApp
// Contacts: "Interested: <field>" tag badges and a tag filter (components/interestedLeads/ContactTags.tsx).

import { useQuery } from "@tanstack/react-query";
import type { AiCallStage } from "@dispatch/shared";
import { labels } from "../i18n";
import { api } from "./api";
import type { Received } from "./earlierMessages";

/** The page (Call follow-ups Phase A: "WhatsApp follow-ups"; /interested-leads redirects here). */
/** How the industry was found: business name, the business named on the call (0058; "stated_conflict" = it differs
 * from the contact record), the topic asked, or a person's own choice (0063, Manual Check). */
export type MatchedBy = "business" | "topic" | "stated" | "stated_conflict" | "person";

export const INTERESTED_LEADS_PATH = "/whatsapp-followups";
export const INTERESTED_LEADS_API = "/api/interested-leads";
export const INTERESTED_LEADS_KEY = ["interested-leads"] as const;

export type Mode = "off" | "review_first" | "shadow" | "full_auto";
export type LeadStatus = "analysing" | "new" | "needs_review" | "scheduled" | "sending" | "sent" | "failed" | "not_interested" | "dismissed";
export type SendResult = "queued" | "sent" | "delivered" | "read" | "replied" | "failed" | "opted_out";
export type ShadowDecision = "would_send" | "would_queue" | "would_review";
export type PersonAction = "sent" | "dismissed" | "pending";

export const MODE_LABEL: Record<Mode, string> = labels("mode", ["off", "review_first", "shadow", "full_auto"]);
export const STATUS_LABEL: Record<LeadStatus, string> = labels("status", ["analysing", "new", "needs_review", "scheduled", "sending", "sent", "failed", "not_interested", "dismissed"]);
export const RESULT_LABEL: Record<SendResult, string> = labels("result", ["queued", "sent", "delivered", "read", "replied", "failed", "opted_out"]);
export const DECISION_LABEL: Record<ShadowDecision, string> = { would_send: "Would send", would_queue: "Would send later", would_review: "Would hold for review" };
export const ACTION_LABEL: Record<PersonAction, string> = { sent: "Sent by a person", dismissed: "Dismissed", pending: "Not decided yet" };

export interface InterestedLeadsConfig {
  mode: Mode;
  effectiveMode: Mode;
  fullAutoAvailable: boolean;
  hasLeads: boolean;
  canEdit: boolean;
  /** Phase 2a: "Add to opt-out" and "Wrong lead" (admins and editors). */
  canFlag?: boolean;
  /** INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES: an opt-out also sets the WhatsApp contact to Unsubscribed. */
  optOutUnsubscribes?: boolean;
  languages: { code: string; name: string }[];
  decisions: ShadowDecision[];
  /** Phase D (0061): Full auto is paused (its banner). Absent on an older API. */
  paused?: boolean;
  /** Auto WhatsApp is ON but held now, and why; null = nothing holds it. Absent on an older API. */
  hold?: Hold | null;
  /** 0063: for the Auto ON / OFF button and the schedule dialog. Absent on an older API. */
  testMode?: boolean;
  autoIndustries?: number;
  sendingHours?: SendingHours;
}

/** What holds automatic sending (the API: interestedLeads/holds.ts). */
export type HoldCode =
  | "quality_yellow"
  | "quality_red"
  | "opt_out_rate"
  | "failures"
  | "template_lost"
  | "paused"
  | "quality_unreadable"
  | "templates_unchecked"
  | "gap"
  | "hours"
  | "cap"
  | "no_industry"
  | "email_failures";
export interface Hold {
  code: HoldCode;
  /** The figures or Meta's error, without secrets. */
  detail: string | null;
  since: string;
  /** Only a person ends it (Resume, or for email: turn it ON). */
  resume: boolean;
}

/** GET /why: the first check that keeps the automatic message from a call or lead (the API: interestedLeads/whyNotSent.ts). */
export interface WhyNot {
  code: string;
  /** The API's English, for a code this version doesn't know. */
  text: string;
  fix:
    | "nothing" | "wait" | "by_hand" | "turn_on" | "server" | "stage" | "industry" | "resume_green" | "resume" | "meta"
    | "email_on" | "hours" | "cap" | "test_mode" | "choose_industry" | "template" | "address" | "domain";
  detail: string | null;
  industry: string | null;
  stage: string | null;
  hold: HoldCode | null;
  at: string | null;
}
/** null = it was sent, or is on its way. */
export interface WhyView {
  callLogId: string;
  leadId: string | null;
  whatsapp: WhyNot | null;
  email: WhyNot | null;
}
export function useWhyNotSent({ callLogId, leadId }: { callLogId?: string; leadId?: string }) {
  const by = leadId ? `leadId=${encodeURIComponent(leadId)}` : `callLogId=${encodeURIComponent(callLogId ?? "")}`;
  return useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "why", by],
    queryFn: () => api<WhyView>(`${INTERESTED_LEADS_API}/why?${by}`, { notify: false }),
    enabled: !!(leadId || callLogId),
    retry: false,
  });
}

/** Automatic and scheduled messages go out only between these times (in this time zone). */
export interface SendingHours {
  startTime: string;
  endTime: string;
  timezone: string;
}

export function useInterestedLeadsConfig(enabled = true) {
  return useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "config"],
    queryFn: () => api<InterestedLeadsConfig>(`${INTERESTED_LEADS_API}/config`),
    enabled,
    retry: false,
    staleTime: 60_000,
    refetchInterval: 60_000, // the hold banner comes and goes by itself
  });
}


export interface ShadowProgress {
  ready: boolean;
  days: number;
  decisions: number;
  needDays: number;
  needDecisions: number;
  startedAt: string | null;
  endedAt: string | null;
  running: boolean;
}

export interface Settings {
  mode: Mode;
  effectiveMode: Mode;
  fullAutoBuilt: boolean;
  fullAutoFlag: boolean;
  fullAutoAvailable: boolean;
  confidenceThreshold: number;
  dailyCap: number;
  effectiveDailyCap: number;
  gapMinSec: number;
  gapMaxSec: number;
  startTime: string;
  endTime: string;
  timezone: string;
  fields: string[];
  /** Read only since Call follow-ups Phase C: converted once into template copies (templateMapConvertedAt). */
  templateMap: Record<string, Record<string, string>>;
  templateMapConvertedAt?: string | null;
  optOutPausePct: number;
  failurePauseCount: number;
  shadowMinDays: number;
  shadowMinDecisions: number;
  shadow: ShadowProgress;
  shadowComparison: { agree: number; disagree: number; pending: number; wouldSendDismissed: number; wouldReviewSent: number };
  /** Phase 2a: "Wrong lead" flags on leads the AI qualified (wrongLeadAll: every flag, a person's approvals included). */
  falsePositive: { rate: number | null; wrongLead: number; qualified: number; wrongLeadAll: number; measured: boolean };
  /** Phase 2a: leads a message went to whose number then opted out. */
  optOut: { rate: number | null; optedOut: number; sent: number; measured: boolean };
  suppressed: { total: number } & Record<SuppressionReason, number>;
  whatsappLimit: { tier: string | null; perDay: number | null; unlimited: boolean; checkedAt: string | null; error: string | null };
  updatedByEmail: string | null;
  updatedAt: string;
  counts: { needsReview: number; waiting: number };
  // Phase D (0061) — absent on an older API: the Full auto panel is then not shown.
  fullAutoMinThreshold?: number;
  autoDailyCap?: number;
  testMode?: boolean;
  testAllowlist?: string[];
  paused?: { at: string; reason: string | null; byEmail: string | null } | null;
  hold?: Hold | null;
  autoFromAt?: string | null;
  nextAutoSendAt?: string | null;
  // Migration 0067 (absent on an older API): one box per call stage, and the random delay before an automatic send.
  autoStages?: { stage: AiCallStage; on: boolean; since: string | null }[];
  randomDelayEnabled?: boolean;
  randomDelayMinSec?: number;
  randomDelayMaxSec?: number;
  limits: {
    threshold: { min: number; max: number };
    dailyCap: { min: number; max: number };
    gap: { min: number; max: number };
    optOutPausePct: { min: number; max: number };
    failurePauseCount: { min: number; max: number };
    shadowMinDays: { min: number; max: number };
    shadowMinDecisions: { min: number; max: number };
    fields: { max: number; nameMax: number };
  };
}

export interface AuditEvent {
  id: string;
  type: string;
  oldValue: string | null;
  newValue: string | null;
  detail: string | null;
  userEmail: string | null;
  createdAt: string;
}

export interface TemplateOption {
  id: string;
  name: string;
  languageCode: string;
  providerTemplateName: string | null;
  approved: boolean;
  approvalDetail: string;
}

export interface ConsentEvidence {
  lines: string[];
  callId: string | null;
  at: string | null;
  savedAt: string | null;
  source: "ai" | "person" | null;
  byEmail: string | null;
}

/** Why automatic sending passed a call by: the first switch that is off (the API: interestedLeads/autoSkip.ts). */
export interface AutoSkip {
  code: "auto_off" | "stage_off" | "industry_off" | "test_mode" | "held";
  /** held: nothing is off, but automatic sending waits for this. */
  hold?: HoldCode;
  /** industry_off: the industry whose switch is off. */
  industry: string | null;
  /** stage_off: the call stage whose box is off (0067). */
  stage?: string;
}

export interface Lead {
  id: string;
  /** The AI call it came from (its recording, admins only). */
  callLogId?: string | null;
  customerName: string | null;
  phone: string;
  waPhone: string | null;
  language: string;
  callDate: string;
  callOutcome: string | null;
  status: LeadStatus;
  reason: string | null;
  interested: boolean | null;
  whatsappConsent: boolean | null;
  confidence: number | null;
  field: string | null;
  snippet: string | null;
  analysisError: string | null;
  consent: ConsentEvidence;
  templateId: string | null;
  templateName: string | null;
  mappedTemplateId: string | null;
  mappedTemplateName: string | null;
  sentVia: "manual" | null;
  sendAttempts: number;
  canRetry: boolean;
  sentAt: string | null;
  result: SendResult | null;
  // Phase 2a
  qualifiedAt: string | null;
  qualifiedBy: "ai" | "person" | null;
  contact: { id: string | null; result: "created" | "existing" | "skipped" | null; note: string | null; at: string | null };
  wrongLead: { at: string; byEmail: string | null } | null;
  /** On the opt-out list, and why (null = not listed). */
  suppressed: SuppressionReason | null;
  // Call follow-ups Phase A
  businessName?: string | null;
  /** The topic asked (KOT, HMS, …), from Phase C's analysis; null when none was heard. */
  topic?: string | null;
  // Call follow-ups Phase C: the place and budget heard, the match, the listing suggestions and the template copy.
  locationHint?: string | null;
  budgetHint?: string | null;
  industryId?: string | null;
  matchedBy?: MatchedBy | null;
  // 0058: a plain "no" (true = said no, false = offered without a clear yes or no, null = never offered / read before),
  // a stop request on the call and its line, the business named on the call, and whether a person may confirm consent
  // with ticked transcript lines.
  whatsappDeclined?: boolean | null;
  stopRequested?: boolean | null;
  stopLine?: string | null;
  statedBusiness?: string | null;
  canOverrideConsent?: boolean;
  /** Who ticked "I confirm this line shows the customer agreed to WhatsApp" for the lines in consent.lines. */
  consentConfirmed?: { byEmail: string | null; at: string } | null;
  /**
   * What a verified stop request did to the call's AI Call Customer (INTERESTED_LEADS_STOP_AUTO_OPTOUT on): Do not call
   * set, undone by an admin, or not set (no record / already Do not call; `detail` says which). null: nothing happened.
   */
  doNotCall?: { state: "set" | "undone" | "not_set"; at: string; byEmail: string | null; detail: string | null } | null;
  clientId?: string | null;
  suggestedListingIds?: string[];
  copyId?: string | null;
  copyName?: string | null;
  /** 0065: Full auto sent (or tried to send) the default message, and why. */
  defaultUsed?: "missing" | "unclear" | null;
  /** The switch that kept automatic WhatsApp from it, until it is sent. */
  autoSkip?: AutoSkip | null;
  /** The last message this customer already received, on any channel, other than this lead's own WhatsApp message. */
  received?: Received | null;
  /** Full auto sent it although the customer had an earlier message, of this date. */
  earlierNote?: string | null;
  listingId?: string | null;
  /** "Full auto" or the person's email, for the last send. */
  sentBy?: string | null;
  sentByAt?: string | null;
  /** Migration 0059: a soft delete (admins' Deleted tab only). */
  deletedAt?: string | null;
  deletedByEmail?: string | null;
  /** When it was last restored (0064); the lists put it first. */
  restoredAt?: string | null;
  // Migration 0063 (absent on an older API). industryConfirmed: true = the AI is sure or a person chose it, false = Manual
  // Check, null = a call from before 0063. The industry and both comments are shared by WhatsApp and Email.
  industryName?: string | null;
  industryConfirmed?: boolean | null;
  industryConfirmedByEmail?: string | null;
  industryConfirmedAt?: string | null;
  manualCheck?: boolean;
  aiComment?: string | null;
  transcriptComment?: string | null;
  scheduledAt?: string | null;
  scheduledByEmail?: string | null;
  // Migration 0067 (absent on an older API): the stage the call ended in; whether it is an Interested lead (only those can
  // be approved or confirmed by hand); who added it from the Voicecall customers (then never sent automatically); the AI
  // heard "don't contact me" without a quote (never sent); when Full auto will send it (null = it is not waiting).
  stage?: AiCallStage;
  interestedLead?: boolean;
  addedByEmail?: string | null;
  stopHeard?: boolean;
  willSendAt?: string | null;
  /** How many numbers were in the call run this call belongs to. */
  runTotal?: number | null;
  createdAt: string;
}

/** POST /leads/:id/undo-do-not-call (admins). */
export interface UndoDoNotCallResult {
  restoredStage: string;
  stillOnDoNotCallList: boolean;
}

export type SuppressionReason = "opted_out" | "wrong_lead" | "do_not_contact";
/** POST /leads/:id/remove-opt-out (admins). contactNote: the WhatsApp contact stays Unsubscribed — set it back by hand. */
export interface RemoveOptOutResult {
  removed: true;
  phone: string;
  reason: SuppressionReason;
  contactNote: string | null;
}
export const SUPPRESSION_LABEL: Record<SuppressionReason, string> = labels("suppression", ["opted_out", "wrong_lead", "do_not_contact"]);

/* ------------------------------------------------------------------ migration 0059: delete (soft) + the Opt-outs tab */

/** The most leads one "Delete selected" takes (the API refuses more). */
export const BULK_DELETE_MAX = 50;

/** POST /leads/bulk-delete (admins). */
export interface BulkDeleteResult {
  deleted: number;
  refused: number;
  results: { id: string; ok: boolean; error?: string; code?: string }[];
}
/** POST /leads/:id/restore (admins). warning: the number is on the opt-out list (the lead stays Dismissed). */
export interface RestoreResult {
  restored: true;
  warning: string | null;
  onOptOutList: boolean;
  lead: Lead;
}
/** GET /opt-outs (admins): the number is masked. addedByEmail null = added automatically. */
export interface OptOutRow {
  id: string;
  phone: string;
  reason: SuppressionReason;
  reasonLabel: string;
  addedByEmail: string | null;
  automatic: boolean;
  addedAt: string;
}
/** GET /opt-outs/:id (admins): the full number. */
export interface OptOutDetail extends OptOutRow {
  maskedPhone: string;
  note: string | null;
  leadId: string | null;
  leads: number;
}

/** A tag on a WhatsApp contact (Interested leads, migration 0054). */
export interface ContactTag {
  label: string;
  field: string | null;
  callDate: string | null;
  callLanguage: string | null;
  sourceCallId: string | null;
}

/** The tag labels in use, for the WhatsApp Contacts filter. Empty when none (or the feature's tables are missing). */
export function useContactTagLabels() {
  return useQuery({
    queryKey: [...INTERESTED_LEADS_KEY, "contact-tags"],
    queryFn: () => api<{ items: { label: string; count: number }[] }>(`${INTERESTED_LEADS_API}/contact-tags`),
    retry: false,
    staleTime: 60_000,
  });
}

export interface TranscriptLine {
  index: number;
  speaker: "customer" | "agent" | "other";
  text: string;
}

export interface ShadowRow {
  id: string;
  leadId: string;
  decidedAt: string;
  decision: ShadowDecision;
  code: string | null;
  reason: string;
  customerName: string | null;
  phone: string | null;
  field: string | null;
  language: string;
  templateName: string | null;
  confidence: number | null;
  threshold: number;
  consentLines: string[];
  personAction: PersonAction;
  personTemplateName: string | null;
  agreement: "agree" | "disagree" | "pending";
}

export interface ShadowSummary {
  total: number;
  byDecision: Record<ShadowDecision, number>;
  comparison: { agree: number; disagree: number; pending: number; wouldSendDismissed: number; wouldReviewSent: number };
  progress: ShadowProgress;
}

export interface ShadowFilters {
  from: string;
  to: string;
  decision: string;
  field: string;
  language: string;
}

export const filterQuery = (f: ShadowFilters) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v) p.set(k, v);
  return p.toString();
};

export const pct = (r: number | null) => (r === null ? "—" : `${(r * 100).toFixed(1)}%`);

/* ------------------------------------------------------------------ Full auto (Phase D, 0061) */

export type AutoState = "waiting" | "claimed" | "sent" | "review" | "test_skipped" | "failed" | "interrupted";
export type AutoFeedback = "good" | "wrong_lead" | "opted_out";
export const AUTO_STATE_LABEL: Record<AutoState, string> = {
  waiting: "Waiting",
  claimed: "Being sent",
  sent: "Sent",
  review: "Held for review",
  test_skipped: "Test mode: not sent",
  failed: "Failed",
  interrupted: "Interrupted",
};
export const AUTO_FEEDBACK_LABEL: Record<AutoFeedback, string> = { good: "Good", wrong_lead: "Wrong lead", opted_out: "Opted out" };

export interface AutoRow {
  id: string;
  leadId: string;
  claimedAt: string;
  finishedAt: string | null;
  state: AutoState;
  code: string | null;
  reason: string | null;
  waitUntil: string | null;
  testMode: boolean;
  customerName: string | null;
  /** Masked unless the reader is an admin. */
  phone: string | null;
  language: string;
  industry: string | null;
  template: string | null;
  listing: string | null;
  confidence: number | null;
  threshold: number;
  sendStatus: string | null;
  result: string | null;
  leadStatus: string | null;
  wrongLead: boolean;
  feedback: AutoFeedback | null;
  feedbackByEmail: string | null;
  feedbackAt: string | null;
}

export interface AutoSummary {
  today: { sent: number; testSkipped: number; review: number; failed: number };
  waiting: number;
  interrupted: number;
  autoDailyCap: number;
  testMode: boolean;
  paused: { at: string; reason: string | null; byEmail: string | null } | null;
  falsePositive: { pct: number; wrongLead: number; sent: number };
  optOut24h: { pct: number; optedOut: number; sent: number };
  warnings: string[];
}
