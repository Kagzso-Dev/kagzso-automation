// "Not sent because: …" (GET /api/interested-leads/why): for one call or lead, the FIRST check that keeps the automatic
// WhatsApp and the automatic email from it, and the setting or action that fixes it. READ ONLY: it runs the same rules as
// the worker (autoRules.decideForAuto with Meta's cached answers, emailFollowups evaluateEmail) and sends, claims and saves
// nothing.
//
// The order is the worker's: the call is read → the AI's reading → Auto and the lead's own switches → what holds the whole
// channel → the lead's rules → test mode. A hold is named only for a lead that waits for it (as its Timeline note,
// holds.ts): one that would not go anyway ("read before Auto was turned ON") says that instead.
//
// null = it was sent, or is on its way. The page translates by code; `text` and `fixText` are the English.

import { stageForCallResult } from "@dispatch/shared";
import type { AiCallLog, InterestedLead, InterestedLeadSettings } from "@prisma/client";
import { AUTO_MAX_AGE_MS, SCAN_SETTLE_MS, STAGE_SCAN_BACK_MS } from "../../config/interestedLeads.js";
import { whatsappConfig } from "../../config/whatsapp.js";
import { prisma } from "../../prisma.js";
import { waitsForDefault } from "../callFollowups/defaults.js";
import { stringList } from "../callFollowups/rules.js";
import { autoEmailsToday, evaluateEmail } from "../emailFollowups/service.js";
import { normalizeWhatsAppPhone } from "../whatsappPhone.js";
import { autoSentTodayCount } from "./autoSend.js";
import { decideForAuto } from "./autoRules.js";
import { emailTestSkip } from "./autoTimeline.js";
import type { AutoChannel } from "./autoSkip.js";
import { suppressedAmong } from "./contacts.js";
import { deps } from "./deps.js";
import { lateFrom, looksInterested } from "./engine.js";
import { currentHold, safeReason, type HoldCode } from "./holds.js";
import { windowState } from "./rules.js";
import { autoStagesOf, callProblem, FINISHED, isAutoStage, isInterestedLead, leadBox, noResultYet, stageLabel, type AutoStage } from "./stages.js";
import { effectiveMode, getSettings, InterestedLeadsError, modeOf } from "./store.js";
import { CANCEL_CODES, willSendAt } from "./waiting.js";

const HOLD_TEXT: Record<HoldCode, string> = {
  quality_yellow: "Auto sending is held: Meta quality rating is YELLOW",
  quality_red: "Auto sending is held: Meta quality rating is RED",
  opt_out_rate: "Auto sending is held: too many customers opted out",
  failures: "Auto sending is held: the last messages all failed",
  template_lost: "Auto sending is held: a template is no longer approved in Meta",
  paused: "Auto sending is paused",
  quality_unreadable: "Auto sending is held: the Meta quality rating could not be read",
  templates_unchecked: "Auto sending is held: Meta could not be asked about the templates",
  gap: "It waits for the gap between messages",
  hours: "It waits for the sending hours",
  cap: "Today's limit is reached",
  no_industry: "No industry is switched ON",
  email_failures: "Auto Email turned itself OFF: the last emails all failed",
};

/** What fixes it; {channel}, {stage} and {industry} are filled in. */
const FIX_TEXT = {
  nothing: "Nothing to change: this customer must not get an automatic message",
  wait: "Nothing to do: it goes on by itself",
  by_hand: "Check the call and send it by hand",
  turn_on: "Turn Auto {channel} ON; it counts for calls read from then on",
  server: "Set INTERESTED_LEADS_FULL_AUTO_ENABLED=true on the server",
  stage: "Tick {stage} in Settings → Full auto",
  industry: "Turn {industry} ON in Templates, or send this one by hand",
  resume_green: "When the rating is GREEN again, an admin must press Resume in Settings → Full auto",
  resume: "Fix the cause, then an admin must press Resume in Settings → Full auto",
  meta: "Check the WhatsApp token and permissions; it goes on by itself",
  email_on: "Check the email settings, then turn Auto Email ON again",
  hours: "It goes when the sending hours open (change them in Settings)",
  cap: "It goes tomorrow, or raise the daily limit in Settings",
  test_mode: "Add it to the test list or turn test mode OFF in Settings; send this one by hand",
  choose_industry: "Choose the industry in Manual Check, then send it",
  template: "Add an approved template in Templates, or turn on the default message there",
  address: "Add a valid email address, then send it",
  domain: "Allow the domain in Settings, sending domains",
} as const;
export type FixCode = keyof typeof FIX_TEXT;

/** Every reason: its English text and what fixes it. */
const REASONS = {
  // the call was not read
  call_running: ["The call is not finished yet", "wait"],
  no_result: ["The call has no result yet", "wait"],
  reading_off: ["Auto was OFF, so calls were not read", "turn_on"],
  before_reading: ["The call ended before calls were being read", "by_hand"],
  reading_soon: ["The call is read about 2 minutes after it ends", "wait"],
  late_waiting: ["The result came late; the call is read again within a minute", "wait"],
  late_missed: ["The result came too late to be read again", "by_hand"],
  missed: ["The call was not read in time", "by_hand"],
  do_not_call: ["The call ended in Do not call", "nothing"],
  email_interested_only: ["Automatic email only goes to Interested calls", "nothing"],
  // the AI's reading
  reading: ["The AI is still reading the call", "wait"],
  ai_busy: ["The AI could not be reached; it is tried again in 2 minutes", "wait"],
  analysis_failed: ["The AI could not read the call", "by_hand"],
  not_interested: ["The AI did not find clear interest on the call", "nothing"],
  no_consent: ["No clear yes to WhatsApp on the call", "by_hand"],
  no_consent_evidence: ["The customer's yes was not found in the transcript", "by_hand"],
  low_confidence: ["The AI is not sure enough", "by_hand"],
  stop_requested: ["The customer asked not to be contacted", "nothing"],
  nobody_spoke: ["Nobody spoke on this call", "nothing"],
  hung_up: ["The customer hung up without speaking", "nothing"],
  wrong_person: ["Someone else answered the call", "nothing"],
  // a person
  deleted: ["A person deleted this lead", "nothing"],
  person_closed: ["A person closed this lead", "nothing"],
  person_stopped: ["A person closed this customer after the call", "nothing"],
  person_decides: ["A person must check this one", "by_hand"],
  person_industry: ["A person chose the industry, so a person sends it", "by_hand"],
  added_by_hand: ["A person added this lead, so a person sends it", "by_hand"],
  wrong_lead: ["Marked as a wrong lead", "nothing"],
  scheduled: ["A person scheduled it", "wait"],
  followup_approved: ["A person approved this call's own WhatsApp message", "nothing"],
  // the switches
  auto_off: ["Auto {channel} is OFF", "turn_on"],
  server_off: ["Auto WhatsApp is turned off on this server", "server"],
  stage_off: ["Auto for {stage} is OFF", "stage"],
  industry_off: ["{industry} auto-send is OFF", "industry"],
  before_on: ["The call was read before Auto {channel} was last turned ON", "by_hand"],
  before_box: ["The call was read before {stage} was ticked", "by_hand"],
  too_old: ["The call was read more than 24 hours ago", "by_hand"],
  held: ["", "wait"],
  // the lead's rules
  no_phone: ["No valid WhatsApp number", "by_hand"],
  field_not_allowed: ["The industry is not in the list", "choose_industry"],
  no_industry: ["No industry was matched", "choose_industry"],
  industry_conflict: ["The call names a different industry than the contact", "choose_industry"],
  industry_unconfirmed: ["The industry is unclear", "choose_industry"],
  opted_out: ["The number is on an opt-out list", "nothing"],
  do_not_contact: ["The customer is on a do-not-contact list", "nothing"],
  no_template: ["No approved template for this industry and language", "template"],
  template_not_approved: ["The template is not approved in Meta", "template"],
  template_variables: ["The template can't be filled for this customer", "by_hand"],
  header_template: ["The template's header can't be sent automatically", "template"],
  listing_ambiguous: ["More than one listing could fit", "by_hand"],
  duplicate_template: ["The customer already received this message", "nothing"],
  no_address: ["No email address is saved", "address"],
  bad_address: ["The email address is not valid", "address"],
  unsubscribed: ["This address unsubscribed, bounced or complained", "nothing"],
  domain_not_allowed: ["Email to this domain is not allowed", "domain"],
  // waiting, stopped
  random_delay: ["It waits for the random delay", "wait"],
  meta_retry: ["Meta could not be asked about the template; it is tried again", "wait"],
  queue_refused: ["The WhatsApp queue refused the message", "by_hand"],
  expired: ["It waited too long", "by_hand"],
  cancelled: ["The waiting message was cancelled", "by_hand"],
  stopped: ["Sending was stopped before it went out", "by_hand"],
  interrupted: ["The send was interrupted", "by_hand"],
  send_failed: ["It was tried, but it failed", "by_hand"],
  test_mode: ["Test mode: not in the test list", "test_mode"],
  next_check: ["Every check passed: it goes at the next check", "wait"],
} as const satisfies Record<string, readonly [string, FixCode]>;
export type WhyCode = keyof typeof REASONS;
export const WHY_CODES = Object.keys(REASONS) as WhyCode[];
export const FIX_CODES = Object.keys(FIX_TEXT) as FixCode[];

export interface WhyNot {
  code: WhyCode;
  text: string;
  fix: FixCode;
  fixText: string;
  /** The rule's own words or figures (English), when they say more than the text. */
  detail: string | null;
  industry: string | null;
  stage: string | null;
  hold: HoldCode | null;
  /** When it can go at the earliest, or its scheduled time. */
  at: Date | null;
}
export interface WhyView {
  callLogId: string;
  leadId: string | null;
  whatsapp: WhyNot | null;
  email: WhyNot | null;
}

type More = Partial<Pick<WhyNot, "detail" | "industry" | "stage" | "hold" | "at" | "fix">>;
const CHANNEL: Record<AutoChannel, string> = { whatsapp: "WhatsApp", email: "Email" };

function say(channel: AutoChannel, code: WhyCode, more: More = {}): WhyNot {
  const [text, fix] = REASONS[code];
  const use = more.fix ?? fix;
  const fill = (t: string) => t.replace("{channel}", CHANNEL[channel]).replace("{stage}", more.stage ? stageLabel(more.stage) : "this call stage").replace("{industry}", more.industry ?? "the industry");
  return {
    code,
    text: more.hold ? HOLD_TEXT[more.hold] : fill(text),
    fix: use,
    fixText: fill(FIX_TEXT[use]),
    detail: safeReason(more.detail),
    industry: more.industry ?? null,
    stage: more.stage ?? null,
    hold: more.hold ?? null,
    at: more.at ?? null,
  };
}

const HOLD_FIX: Record<HoldCode, FixCode> = {
  quality_yellow: "resume_green",
  quality_red: "resume_green",
  opt_out_rate: "resume",
  failures: "resume",
  template_lost: "resume",
  paused: "resume",
  quality_unreadable: "meta",
  templates_unchecked: "meta",
  gap: "wait",
  hours: "hours",
  cap: "cap",
  no_industry: "industry",
  email_failures: "email_on",
};
const held = (channel: AutoChannel, hold: HoldCode, detail: string | null = null, at: Date | null = null) => say(channel, "held", { hold, detail, at, fix: HOLD_FIX[hold] });

/** The worker's own codes that are said another way here. */
const SAME: Record<string, WhyCode> = {
  mapping_guard: "template_variables",
  template_problem: "template_variables",
  industry_auto_off: "industry_off",
  default_off: "no_template",
  stop_heard: "stop_requested",
  dismissed: "person_closed",
  followup_approved: "followup_approved",
  template_unchecked: "meta_retry",
};
const codeOf = (code: string | null | undefined): WhyCode => {
  const c = SAME[code ?? ""] ?? code ?? "";
  return c in REASONS ? (c as WhyCode) : "person_decides";
};
/** Codes whose stored words add something (figures, a name, Meta's answer). */
const SAYS_MORE = new Set<WhyCode>(["analysis_failed", "low_confidence", "person_decides", "no_template", "template_not_approved", "template_variables", "header_template", "queue_refused", "cancelled", "stopped", "send_failed", "person_stopped", "field_not_allowed"]);
const ruled = (channel: AutoChannel, code: string | null | undefined, reason: string | null, more: More = {}) => {
  const c = codeOf(code);
  return say(channel, c, { ...more, detail: SAYS_MORE.has(c) ? reason : null });
};

/** Nothing is written: every read is of saved data, or Meta's cached answers. */
export async function whyNotSent(q: { callLogId?: string; leadId?: string }, now = new Date()): Promise<WhyView> {
  const lead = await prisma.interestedLead.findUnique({ where: q.leadId ? { id: q.leadId } : { callLogId: q.callLogId! } });
  if (q.leadId && !lead) throw new InterestedLeadsError(404, "Lead not found");
  const s = await getSettings();
  if (lead) return { callLogId: lead.callLogId, leadId: lead.id, whatsapp: await whatsappOf(lead, s, now), email: await emailOf(lead, s, now) };
  const log = await prisma.aiCallLog.findUnique({ where: { id: q.callLogId! } });
  if (!log) throw new InterestedLeadsError(404, "Call not found");
  return { callLogId: log.id, leadId: null, whatsapp: await notRead("whatsapp", log, s, now), email: await notRead("email", log, s, now) };
}

/* ================================================================== a call without a lead */

async function notRead(channel: AutoChannel, log: AiCallLog, s: InterestedLeadSettings, now: Date): Promise<WhyNot> {
  if (!(FINISHED as readonly string[]).includes(log.status) || !log.endedAt) return say(channel, "call_running");
  const ended = log.endedAt;
  const interested = log.status === "COMPLETED" && looksInterested(log.outcome, log.insights);
  const stage = interested ? "INTERESTED" : stageForCallResult(log.status, log.outcome);
  if (!interested) {
    if (noResultYet(log)) return say(channel, "no_result");
    if (channel === "email") return say(channel, "email_interested_only");
    const off = whatsappOff(s);
    if (off) return off;
    if (!isAutoStage(stage)) return say(channel, "do_not_call");
    const boxes = autoStagesOf(s);
    const problem = callProblem(stage, log.outcome);
    if (problem) return say(channel, problem.code);
    if (!boxes.has(stage)) return say(channel, "stage_off", { stage });
    if (s.autoFromAt && ended <= s.autoFromAt) return say(channel, "before_on");
    const since = boxes.get(stage);
    if (since && ended <= since) return say(channel, "before_box", { stage });
  } else {
    if (modeOf(s) === "off" && !s.emailAutoEnabled) return say(channel, "reading_off");
    if (!s.scanFrom || ended <= s.scanFrom) return say(channel, "before_reading");
  }
  const wa = normalizeWhatsAppPhone(log.phone, whatsappConfig.defaultCountryCode);
  if (wa && (await suppressedAmong([wa])).has(wa)) return say(channel, "opted_out");
  const dnc = await deps().doNotCallPhones();
  if (dnc.has(log.phone) || (wa && dnc.has(`+${wa}`))) return say(channel, "do_not_contact");
  if (ended.getTime() > now.getTime() - SCAN_SETTLE_MS) return say(channel, "reading_soon");
  if (!interested) return say(channel, ended.getTime() > now.getTime() - STAGE_SCAN_BACK_MS ? "reading_soon" : "missed");
  if (!s.scanCursor || ended > s.scanCursor) return say(channel, "reading_soon");
  const from = lateFrom(s, now);
  return say(channel, from && ended > from ? "late_waiting" : "late_missed");
}

function whatsappOff(s: InterestedLeadSettings): WhyNot | null {
  if (effectiveMode(s) === "full_auto") return null;
  return say("whatsapp", modeOf(s) === "full_auto" ? "server_off" : "auto_off");
}

/* ================================================================== WhatsApp */

async function whatsappOf(lead: InterestedLead, s: InterestedLeadSettings, now: Date): Promise<WhyNot | null> {
  const no = (code: WhyCode, more?: More) => say("whatsapp", code, more);
  if (lead.deletedAt) return no("deleted");
  if (lead.status === "sending" || lead.status === "sent") return null;
  if (lead.status === "scheduled") return no("scheduled", { at: lead.scheduledAt });
  if (lead.status === "failed") return no("send_failed", { detail: lead.reason });
  if (lead.status === "analysing") return no(lead.analysisError ? "ai_busy" : "reading");

  const row = await prisma.interestedLeadAuto.findUnique({ where: { leadId: lead.id } });
  const industry = lead.industryId ? await prisma.followUpIndustry.findUnique({ where: { id: lead.industryId }, select: { name: true, autoSend: true } }) : null;
  const about: More = { industry: industry?.name ?? lead.field, stage: leadBox(lead) };
  const decide = async () =>
    decideForAuto(lead, s, now, { fresh: false, autoSentToday: await autoSentTodayCount(s, now), nextSendAt: s.nextAutoSendAt, dnc: await deps().doNotCallPhones() });

  // 1. What was decided about it for good, by Full auto, by the AI's reading or by a person.
  if (row && !["waiting", "claimed"].includes(row.state)) {
    if (row.state === "test_skipped") return no("test_mode");
    if (row.state === "interrupted") return no("interrupted");
    if (row.state === "failed") return no("queue_refused", { detail: row.reason });
    if (row.code !== "person_stopped" && (CANCEL_CODES as readonly string[]).includes(row.code ?? "")) return no("cancelled", { detail: row.reason });
    return ruled("whatsapp", row.code, row.reason, about);
  }
  const waits = lead.status === "new" || (row && lead.status === "needs_review") || waitsForDefault(lead, s);
  if (!waits) {
    if (/^Dismissed by /.test(lead.reason ?? "")) return no("person_closed");
    if (/^Not sent: /.test(lead.reason ?? "")) return no("stopped", { detail: lead.reason!.slice("Not sent: ".length) });
    const { gate } = await decide();
    // Only a rule about the lead itself explains why it is no longer New; a switch or a waiting time does not.
    if (gate.action === "review" && !["industry_auto_off", "stage_off", "send_blocked"].includes(gate.code)) return ruled("whatsapp", gate.code, gate.reason, about);
    // The industry was clear, but it had no template of its own when the call was read.
    const own = lead.copyId ? await prisma.followUpTemplateCopy.findUnique({ where: { id: lead.copyId }, select: { kind: true } }) : null;
    return no(lead.industryId && lead.industryConfirmed && own?.kind !== "industry" ? "no_template" : "person_decides", { ...about, detail: lead.reason });
  }

  // 2. The switches and since when they are ON.
  const off = whatsappOff(s);
  if (off) return off;
  if (lead.addedByEmail) return no("added_by_hand");
  if (lead.industryConfirmedByEmail) return no("person_industry");
  if (!waitsForDefault(lead, s)) {
    if (!lead.industryId) return no("no_industry");
    if (!industry?.autoSend) return no("industry_off", about);
  }
  const box = leadBox(lead);
  const boxes = autoStagesOf(s);
  if (!boxes.has(box as AutoStage)) return no("stage_off", about);
  const read = lead.analysedAt?.getTime() ?? 0;
  if (!s.autoFromAt || read < s.autoFromAt.getTime()) return no("before_on");
  if (read < (boxes.get(box as AutoStage)?.getTime() ?? 0)) return no("before_box", about);
  if (!row && read < now.getTime() - AUTO_MAX_AGE_MS) return no("too_old");

  // 3. What holds every message now.
  const hold = await currentHold("whatsapp", s);
  if (hold) return held("whatsapp", hold.code, hold.detail);

  // 4. The lead's rules, then its waiting time, then test mode.
  const at = row ? willSendAt(row, s, now) : null;
  if (row?.waitUntil && row.waitUntil > now && ["random_delay", "template_unchecked", "queue_refused"].includes(row.code ?? "")) return ruled("whatsapp", row.code, row.reason, { at, ...(row.code === "queue_refused" ? { fix: "wait" } : {}) });
  const { gate, evaluation } = await decide();
  if (gate.action === "review" && gate.code === "template_not_approved" && evaluation && !evaluation.approval.checked) return no("meta_retry");
  if (gate.action === "review") return ruled("whatsapp", gate.code, gate.reason, about);
  if (gate.action === "wait") return held("whatsapp", gate.code === "outside_window" ? "hours" : gate.code === "cap_reached" ? "cap" : "gap", null, gate.until ?? at);
  if (s.testMode && !stringList(s.testAllowlist).includes(lead.waPhone ?? "")) return no("test_mode");
  return no("next_check");
}

/* ================================================================== Email */

async function emailOf(lead: InterestedLead, s: InterestedLeadSettings, now: Date): Promise<WhyNot | null> {
  const no = (code: WhyCode, more?: More) => say("email", code, more);
  if (lead.deletedAt) return no("deleted");
  if (!isInterestedLead(lead) || lead.stage) return no("email_interested_only");
  if (lead.status === "analysing") return no(lead.analysisError ? "ai_busy" : "reading");
  const row = await prisma.interestedLeadEmail.findUnique({ where: { leadId: lead.id } });
  if (!row) return lead.analysisError ? no("analysis_failed", { detail: lead.analysisError }) : lead.interested !== true ? no("not_interested") : no("reading");
  if (row.status === "sending" || row.status === "sent") return null;
  if (row.status === "scheduled") return no("scheduled", { at: row.scheduledAt });
  if (row.status === "failed") return no("send_failed", { detail: row.reason });
  if (row.status === "dismissed") return no("person_closed");

  // 1. Its own problem: a row the rules sent to Manual Check.
  const judge = async () => {
    const e = await evaluateEmail(lead, row, s, { from: [row.status], auto: true });
    const problem = e.blocks[0] ?? e.warnings[0];
    return { e, problem: problem ? ruled("email", problem.code, problem.reason, { industry: lead.field }) : null };
  };
  if (row.result === "test_skipped") return no("test_mode");
  if (row.status === "manual_check" && row.defaultUsed !== "unclear") return (await judge()).problem ?? no("person_decides", { detail: row.reason });

  // 2. The switches and since when they are ON.
  if (!s.emailAutoEnabled || !s.emailAutoFromAt) {
    const off = await currentHold("email", s); // it turned itself OFF
    return off ? held("email", off.code) : no("auto_off");
  }
  const read = lead.analysedAt?.getTime() ?? 0;
  if (read < s.emailAutoFromAt.getTime()) return no("before_on");
  if (read < now.getTime() - AUTO_MAX_AGE_MS) return no("too_old");
  if (lead.industryConfirmedByEmail) return no("person_industry");
  if (lead.industryConfirmed) {
    const industry = lead.industryId ? await prisma.followUpIndustry.findUnique({ where: { id: lead.industryId }, select: { name: true, emailAutoSend: true } }) : null;
    if (!industry) return no("no_industry");
    if (!industry.emailAutoSend) return no("industry_off", { industry: industry.name });
  }

  // 3. What holds every email now.
  if (s.emailNextAutoSendAt && s.emailNextAutoSendAt > now) return held("email", "gap", null, s.emailNextAutoSendAt);
  const w = windowState({ startTime: s.startTime, endTime: s.endTime, timezone: s.timezone, startDate: null, endDate: null }, now);
  if (!w.open) return held("email", "hours", null, w.opensAt);
  if ((await autoEmailsToday(s, now)) >= s.emailAutoDailyCap) return held("email", "cap");

  // 4. The lead's rules, then test mode.
  const { e, problem } = await judge();
  if (problem) return problem;
  return no(emailTestSkip(s, e.email) ? "test_mode" : "next_check");
}
