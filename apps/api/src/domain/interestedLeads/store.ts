// Interested leads — reads and writes its own tables (migration 0053). The rules (may this be sent? is Shadow long
// enough?) are in rules.ts; the periodic work (read calls, analyse, Shadow decisions, follow results) is in engine.ts.
//
// PHASE 1: nothing is ever sent without a person's click ("Send template"). Shadow mode only LOGS what Full auto would
// do. PHASE D (0061): Full auto is built (autoSend.ts); it runs only with INTERESTED_LEADS_FULL_AUTO_ENABLED on and an
// admin choosing it, and starts with test mode ON and every industry's auto-send OFF.
//
// PHASE 2a (contacts.ts): a qualified lead is moved to WhatsApp Contacts — a contact is CREATED when its number has
// none, an existing one is never changed — with an "Interested: <field>" tag (whatsapp_contact_tags); the opt-out list
// and "Wrong lead". Still nothing is sent without a person's click.
//
// Other tables are only READ (ai_call_logs, whatsapp_templates, whatsapp_contacts apart from that create,
// whatsapp_inbound_messages, whatsapp_sends), with one exception that mirrors Hard stop exactly: "Stop all now" cancels a WhatsApp batch this
// feature itself created for one message while it still waits in the queue (batch CANCELLED, its QUEUED message
// CANCELLED with the reason). A message already being sent always finishes.

import { nameFromFull, stageForCallResult, startOfTodayIn } from "@dispatch/shared";
import type { AiCallCustomerStage, InterestedLead, InterestedLeadSend, InterestedLeadSettings, InterestedLeadShadow, Prisma, WhatsAppTemplate } from "@prisma/client";
import {
  DEFAULTS,
  FULL_AUTO_BUILT,
  FULL_AUTO_MIN_THRESHOLD,
  isFullAutoAllowed,
  fullAutoShadowGate,
  LIMITS,
  MAX_SEND_ATTEMPTS,
  MESSAGING_LIMIT_CACHE_MS,
  MODES,
  type InterestedLeadsMode,
} from "../../config/interestedLeads.js";
import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import { voicecallPickedGender } from "../genderGuess.js";
import { restoredFirstPage } from "../contactRestore.js";
import { earlierOfRows, type RowEarlier } from "../earlierMessages.js";
import { listSearchWhere, shownIndustry } from "../listSearch.js";
import { buildWhatsAppVars, missingTemplateVariables } from "../whatsappSend.js";
import { industryNames } from "../callFollowups/catalog.js";
import { skipsOf, type AutoSkip } from "./autoSkip.js";
import { currentHold, HOLD_ENDED, HOLD_STARTED, withHeld } from "./holds.js";
import { AUTO_STAGES, autoStagesOf, isInterestedLead, leadProblem, leadStage, stopHeard } from "./stages.js";
import { cancelWaitingAuto, willSendAt } from "./waiting.js";
import { measurement, qualifyLead, suppressedAmong, suppressionOf, suppressionText } from "./contacts.js";
import { deps } from "./deps.js";
import {
  evidenceTexts,
  hasCustomerEvidence,
  manualConsentProblem,
  parseMessagingTier,
  settingsProblems,
  shadowReadiness,
  SHADOW_DECISIONS,
  templateFor,
  transcriptLines,
  verifyEvidence,
  type MessagingLimit,
  type SettingsInput,
  type ShadowDecision,
  type ShadowReadiness,
  type TemplateMap,
} from "./rules.js";

export class InterestedLeadsError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "InterestedLeadsError";
  }
}
const bad = (msg: string, details?: unknown) => new InterestedLeadsError(400, msg, details);
const conflict = (msg: string, details?: unknown) => new InterestedLeadsError(409, msg, details);
const notFound = (what = "Lead") => new InterestedLeadsError(404, `${what} not found`);

export interface Actor {
  id: string;
  email: string;
}

const SETTINGS_ID = "default";

/* ================================================================== settings */

export async function getSettings(): Promise<InterestedLeadSettings> {
  const row = await prisma.interestedLeadSettings.findUnique({ where: { id: SETTINGS_ID } });
  if (row) return row;
  try {
    return await prisma.interestedLeadSettings.create({ data: { id: SETTINGS_ID } });
  } catch (err) {
    if ((err as { code?: string })?.code === "P2002") return (await prisma.interestedLeadSettings.findUnique({ where: { id: SETTINGS_ID } }))!;
    throw err;
  }
}

const isMode = (m: string): m is InterestedLeadsMode => (MODES as readonly string[]).includes(m);
export const modeOf = (s: Pick<InterestedLeadSettings, "mode">): InterestedLeadsMode => (isMode(s.mode) ? s.mode : "off");

/** Full auto can be chosen on this server: sending built (Phase 2) AND INTERESTED_LEADS_FULL_AUTO_ENABLED on. */
export const fullAutoAvailable = () => FULL_AUTO_BUILT && isFullAutoAllowed();

/** What actually runs: a saved full_auto that this server can't run is Review first. */
export function effectiveMode(s: Pick<InterestedLeadSettings, "mode">): InterestedLeadsMode {
  const m = modeOf(s);
  return m === "full_auto" && !fullAutoAvailable() ? "review_first" : m;
}

/** The interest fields saved before migration 0055 (now only a fallback: see allowedFields). */
export const fieldsOf = (s: Pick<InterestedLeadSettings, "fields">): string[] =>
  Array.isArray(s.fields) ? (s.fields as unknown[]).filter((f): f is string => typeof f === "string") : [];

/**
 * The allowed interest fields = the Call follow-ups INDUSTRIES (migration 0055 copied the old fields into them; the
 * industry list is the only list since). Without the 0055 tables: the old fields, as before.
 */
export async function allowedFields(s: Pick<InterestedLeadSettings, "fields">): Promise<string[]> {
  try {
    return await industryNames();
  } catch (err) {
    if ((err as { code?: string })?.code === "P2021") return fieldsOf(s);
    throw err;
  }
}

export function templateMapOf(s: Pick<InterestedLeadSettings, "templateMap">): TemplateMap {
  const raw = s.templateMap;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: TemplateMap = {};
  for (const [field, byLang] of Object.entries(raw as Record<string, unknown>)) {
    if (!byLang || typeof byLang !== "object" || Array.isArray(byLang)) continue;
    out[field] = Object.fromEntries(Object.entries(byLang as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string" && !!e[1]));
  }
  return out;
}

/* ------------------------------------------------------------------ WhatsApp messaging limit (Meta, read only) */

export interface MessagingLimitView extends MessagingLimit {
  checkedAt: Date | null;
  /** Why it could not be read (WhatsApp not set up, Meta error) — null when it was read. */
  error: string | null;
}

let limitCache: { at: number; view: MessagingLimitView } | null = null;

/** Meta's current messaging limit, read at most every 10 minutes; never throws (unknown → perDay null + error). */
export async function messagingLimit(now = new Date(), fresh = false): Promise<MessagingLimitView> {
  if (!fresh && limitCache && now.getTime() - limitCache.at < MESSAGING_LIMIT_CACHE_MS) return limitCache.view;
  let view: MessagingLimitView;
  try {
    const tier = await deps().messagingLimitTier();
    view = { ...parseMessagingTier(tier), checkedAt: now, error: tier ? null : "Meta returned no messaging limit" };
  } catch (err) {
    view = { tier: null, perDay: null, unlimited: false, checkedAt: now, error: (err instanceof Error ? err.message : String(err)).slice(0, 200) };
  }
  limitCache = { at: now.getTime(), view };
  return view;
}

/** Tests only. */
export function resetStoreState() {
  limitCache = null;
}

/** The cap Full auto (and Shadow) actually uses: the daily cap, lowered to Meta's limit when that is smaller. */
export const effectiveCap = (cap: number, limit: Pick<MessagingLimit, "perDay">) => (limit.perDay !== null ? Math.min(cap, limit.perDay) : cap);

/* ------------------------------------------------------------------ Shadow run */

/** Decisions logged during the latest Shadow run. */
async function shadowDecisionsIn(s: InterestedLeadSettings): Promise<number> {
  if (!s.shadowStartedAt) return 0;
  return prisma.interestedLeadShadow.count({ where: { decidedAt: { gte: s.shadowStartedAt, ...(s.shadowEndedAt ? { lte: s.shadowEndedAt } : {}) } } });
}

export async function shadowProgress(s: InterestedLeadSettings, now = new Date()): Promise<ShadowReadiness & { startedAt: Date | null; endedAt: Date | null; running: boolean }> {
  const decisions = await shadowDecisionsIn(s);
  // The gate comes from the server (FULL_AUTO_MIN_DAYS / FULL_AUTO_MIN_DECISIONS), not from the saved settings.
  const gate = fullAutoShadowGate();
  const r = shadowReadiness({ startedAt: s.shadowStartedAt, endedAt: s.shadowEndedAt, decisions }, gate.days, gate.decisions, now);
  return { ...r, startedAt: s.shadowStartedAt, endedAt: s.shadowEndedAt, running: modeOf(s) === "shadow" };
}

export async function settingsView(s: InterestedLeadSettings) {
  const [needsReview, waiting, limit, shadow, comparison, measured, fields] = await Promise.all([
    prisma.interestedLead.count({ where: { status: "needs_review", deletedAt: null } }), // 0059: deleted leads not counted
    prisma.interestedLead.count({ where: { status: "new", deletedAt: null } }),
    messagingLimit(),
    shadowProgress(s),
    shadowComparison({}),
    measurement(),
    allowedFields(s),
  ]);
  return {
    mode: modeOf(s),
    effectiveMode: effectiveMode(s),
    fullAutoBuilt: FULL_AUTO_BUILT,
    fullAutoFlag: isFullAutoAllowed(),
    fullAutoAvailable: fullAutoAvailable(),
    confidenceThreshold: s.confidenceThreshold,
    dailyCap: s.dailyCap,
    effectiveDailyCap: effectiveCap(s.dailyCap, limit),
    gapMinSec: s.gapMinSec,
    gapMaxSec: s.gapMaxSec,
    startTime: s.startTime,
    endTime: s.endTime,
    timezone: s.timezone,
    fields, // the industries (read only here: edited in WhatsApp follow-ups → Templates)
    templateMap: templateMapOf(s), // read only since Phase C
    templateMapConvertedAt: s.templateMapConvertedAt ?? null,
    optOutPausePct: s.optOutPausePct,
    failurePauseCount: s.failurePauseCount,
    // Read only: set on the server (FULL_AUTO_MIN_DAYS / FULL_AUTO_MIN_DECISIONS).
    shadowMinDays: fullAutoShadowGate().days,
    shadowMinDecisions: fullAutoShadowGate().decisions,
    shadow,
    shadowComparison: comparison.comparison,
    // D: MEASURED from people's flags (Phase 2a, contacts.ts measurement): "Wrong lead" on leads the AI qualified, and
    // opt-outs after a message. The confidence itself is only a rough filter.
    falsePositive: measured.falsePositive,
    optOut: measured.optOut,
    suppressed: measured.suppressed,
    whatsappLimit: limit,
    // Phase D (0061): Full auto's own settings and state.
    fullAutoMinThreshold: FULL_AUTO_MIN_THRESHOLD,
    ...fullAutoView(s),
    hold: await currentHold("whatsapp", s),
    updatedByEmail: s.updatedByEmail,
    updatedAt: s.updatedAt,
    counts: { needsReview, waiting },
    defaults: DEFAULTS,
    limits: LIMITS,
  };
}

/** The Full auto part of the settings view (0061). The allowlist is shown to admins only (the settings are admin only). */
export function fullAutoView(s: InterestedLeadSettings) {
  const list = Array.isArray(s.testAllowlist) ? (s.testAllowlist as unknown[]).filter((n): n is string => typeof n === "string") : [];
  return {
    autoDailyCap: s.autoDailyCap,
    testMode: s.testMode,
    testAllowlist: list.map((n) => `+${n}`),
    paused: s.pausedAt ? { at: s.pausedAt, reason: s.pausedReason, byEmail: s.pausedByEmail } : null,
    autoFromAt: s.autoFromAt,
    nextAutoSendAt: s.nextAutoSendAt,
    // 0067: the call stages, with the time each box was turned ON (null = since Full auto was chosen), and the random delay
    autoStages: AUTO_STAGES.map((stage) => ({ stage, on: autoStagesOf(s).has(stage), since: autoStagesOf(s).get(stage) ?? null })),
    randomDelayEnabled: s.randomDelayEnabled,
    randomDelayMinSec: s.randomDelayMinSec,
    randomDelayMaxSec: s.randomDelayMaxSec,
  };
}

const SETTING_KEYS = [
  "confidenceThreshold",
  "dailyCap",
  "gapMinSec",
  "gapMaxSec",
  "startTime",
  "endTime",
  "timezone",
  "optOutPausePct",
  "failurePauseCount",
  "shadowMinDays",
  "shadowMinDecisions",
] as const;

export async function saveSettings(
  input: Omit<SettingsInput, "fields" | "shadowMinDays" | "shadowMinDecisions"> & { fields?: string[]; shadowMinDays?: number; shadowMinDecisions?: number },
  actor: Actor,
): Promise<InterestedLeadSettings> {
  const before = await getSettings();
  const clean: SettingsInput = {
    ...input,
    // The industries are the fields (edited in WhatsApp follow-ups → Templates); a `fields` sent here is ignored.
    fields: await allowedFields(before),
    // Phase C: the template-per-industry map is READ ONLY (it was converted once into template copies, which are the
    // only source of templates now); a templateMap sent here is ignored.
    templateMap: templateMapOf(before),
    // The Shadow run Full auto needs is set on the server (FULL_AUTO_MIN_DAYS / FULL_AUTO_MIN_DECISIONS): ignored here.
    shadowMinDays: before.shadowMinDays,
    shadowMinDecisions: before.shadowMinDecisions,
  };
  // F: the cap may never be above WhatsApp's messaging limit (read fresh, so a just-lowered limit counts).
  const limit = await messagingLimit(new Date(), true);
  const problems = settingsProblems(clean, limit.perDay);
  if (Object.keys(problems).length) throw bad(Object.values(problems)[0], problems);
  const after = await prisma.interestedLeadSettings.update({
    where: { id: SETTINGS_ID },
    data: {
      confidenceThreshold: clean.confidenceThreshold,
      dailyCap: clean.dailyCap,
      gapMinSec: clean.gapMinSec,
      gapMaxSec: clean.gapMaxSec,
      startTime: clean.startTime,
      endTime: clean.endTime,
      timezone: clean.timezone,
      optOutPausePct: clean.optOutPausePct,
      failurePauseCount: clean.failurePauseCount,
      shadowMinDays: clean.shadowMinDays,
      shadowMinDecisions: clean.shadowMinDecisions,
      updatedByEmail: actor.email,
    },
  });
  // One audit entry per changed setting: who, when, old → new.
  for (const k of SETTING_KEYS) {
    if (before[k] !== after[k]) await logEvent({ type: "setting_changed", oldValue: `${k}: ${before[k]}`, newValue: `${k}: ${after[k]}`, actor });
  }
  return after;
}

/* ================================================================== mode, kill switch */

export const MODE_LABEL: Record<InterestedLeadsMode, string> = { off: "Off", review_first: "Review first", shadow: "Shadow", full_auto: "Full auto" };

/**
 * Change the mode. Full auto needs, in this order: the server flag, a long enough Shadow run (FULL_AUTO_MIN_DAYS or
 * FULL_AUTO_MIN_DECISIONS, set on the server) or the admin's confirmation that it is not finished, the risks confirmed (and FULL_AUTO_BUILT, true since Phase D). Choosing it sends nothing by
 * itself: test mode starts ON and every industry's auto-send OFF (0061).
 */
export async function setMode(next: string, opts: { confirmRisks?: boolean; overrideShadow?: boolean }, actor: Actor): Promise<InterestedLeadSettings> {
  if (!isMode(next)) throw bad("Mode must be off, review_first, shadow or full_auto.");
  const before = await getSettings();
  if (next === "full_auto") {
    if (!isFullAutoAllowed()) throw new InterestedLeadsError(403, "Full auto is turned off on this server (INTERESTED_LEADS_FULL_AUTO_ENABLED).");
    // 2026-12-19: an unfinished Shadow run is a WARNING, no longer a block: the admin confirms it (overrideShadow), logged.
    const p = await shadowProgress(before);
    if (!p.ready && opts.overrideShadow !== true)
      throw conflict(
        `The Shadow trial is not finished: ${p.needDays} days or ${p.needDecisions} decisions are advised (so far ${p.days} days, ${p.decisions} decisions). Confirm to turn it on anyway.`,
        { shadow: p, confirm: "overrideShadow" },
      );
    if (opts.confirmRisks !== true) throw bad("Tick the box to confirm you understand the risks of Full auto.", { confirmRisks: "required" });
    if (!FULL_AUTO_BUILT) throw new InterestedLeadsError(403, "Full auto sending is not built yet (Phase 2). Use Review first or Shadow.");
  }
  const old = modeOf(before);
  if (old === next) return before;
  const now = new Date();
  const data: Prisma.InterestedLeadSettingsUpdateInput = { mode: next, updatedByEmail: actor.email };
  // Leaving Off: only calls that end from now on are read (calls made while it was off are never analysed).
  // 0063: with automatic email on, calls were being read all along: reading just goes on.
  if (old === "off" && !before.emailAutoEnabled) Object.assign(data, { scanFrom: now, scanCursor: now });
  // Phase D: Full auto picks only leads analysed from now on (never the ones already waiting for a person), and its gap
  // starts fresh. Test mode, the allowlist, the industry switches and a pause are kept as they are.
  if (next === "full_auto") Object.assign(data, { autoFromAt: now, nextAutoSendAt: null });
  // A new Shadow run starts; leaving Shadow ends it (its length and decisions decide when Full auto may be chosen).
  if (next === "shadow") Object.assign(data, { shadowStartedAt: now, shadowEndedAt: null });
  if (old === "shadow") Object.assign(data, { shadowEndedAt: now });
  const after = await prisma.interestedLeadSettings.update({ where: { id: SETTINGS_ID }, data });
  await logEvent({ type: "mode_changed", oldValue: old, newValue: next, detail: `${MODE_LABEL[old]} → ${MODE_LABEL[next]}`, actor });
  if (next === "full_auto") {
    const p = await shadowProgress(before);
    if (!p.ready) await logEvent({ type: "shadow_overridden", newValue: next, detail: `Turned on before the Shadow trial was finished (${p.days} of ${p.needDays} days, ${p.decisions} of ${p.needDecisions} decisions), confirmed by ${actor.email}`, actor });
  }
  return after;
}

/**
 * "Stop all now" (kill switch): the mode goes back to Review first (Off stays Off), every lead Full auto had waiting is
 * let go (0067), and every WhatsApp message this feature handed to the queue that has not gone out yet is cancelled. A message already being sent finishes.
 */
export async function stopAllNow(actor: Actor): Promise<{ cancelled: number; mode: InterestedLeadsMode }> {
  const before = await getSettings();
  const old = modeOf(before);
  const next: InterestedLeadsMode = old === "off" ? "off" : "review_first";
  const data: Prisma.InterestedLeadSettingsUpdateInput = { mode: next, updatedByEmail: actor.email };
  if (old === "shadow") Object.assign(data, { shadowEndedAt: new Date() });
  await prisma.interestedLeadSettings.update({ where: { id: SETTINGS_ID }, data });
  // 0067: also the leads Full auto still had waiting (the random delay, the hours, the cap): they stay for a person.
  const waiting = await cancelWaitingAuto({}, "stop_all", `Stopped with “Stop all now” by ${actor.email}`);
  const cancelled = waiting + (await cancelOpenSends("Stopped with “Stop all now”"));
  await logEvent({ type: "kill_switch", oldValue: old, newValue: next, detail: `${MODE_LABEL[old]} → ${MODE_LABEL[next]}; ${cancelled} waiting message(s) cancelled`, actor });
  logger.warn({ by: actor.email, cancelled }, "interested leads: Stop all now pressed — mode back to Review first");
  return { cancelled, mode: next };
}

/** Cancel every message of this feature still QUEUED in the WhatsApp queue, and every scheduled one; to Needs review. */
export async function cancelOpenSends(reason: string): Promise<number> {
  const r = reason.slice(0, 300);
  let stopped = 0;
  const sending = await prisma.interestedLead.findMany({ where: { status: "sending" } });
  for (const lead of sending) {
    const send = await latestSend(lead.id);
    if (await cancelSendIfWaiting(send, r)) {
      await prisma.interestedLead.updateMany({ where: { id: lead.id, status: "sending" }, data: { status: "needs_review", reason: `Not sent: ${r}`.slice(0, 300), result: null } });
      stopped++;
    }
  }
  // 0063: the ones a person scheduled for later wait here, not in the WhatsApp queue yet.
  const { count } = await prisma.interestedLead.updateMany({
    where: { status: "scheduled" },
    data: { status: "needs_review", scheduledAt: null, scheduledByEmail: null, reason: `Not sent: ${r}`.slice(0, 300) },
  });
  return stopped + count;
}

/** Cancel the one-message batch behind `send` if its message is still QUEUED. True when it was cancelled. */
export async function cancelSendIfWaiting(send: InterestedLeadSend | null, reason: string): Promise<boolean> {
  if (!send?.batchId) return false;
  const { count } = await prisma.whatsAppSend.updateMany({ where: { batchId: send.batchId, status: "QUEUED" }, data: { status: "CANCELLED", error: `Interested leads: ${reason}` } });
  if (!count) return false;
  await prisma.whatsAppSendBatch.updateMany({ where: { id: send.batchId, status: "RUNNING" }, data: { status: "CANCELLED", nextItemAt: null } });
  await prisma.interestedLeadSend.update({ where: { id: send.id }, data: { status: "cancelled", error: reason.slice(0, 500) } });
  return true;
}

/* ================================================================== events (audit log) */

export async function logEvent(e: { type: string; leadId?: string | null; oldValue?: string | null; newValue?: string | null; detail?: string | null; actor?: Actor | null }) {
  await prisma.interestedLeadEvent.create({
    data: {
      type: e.type,
      leadId: e.leadId ?? null,
      oldValue: e.oldValue ? e.oldValue.slice(0, 64) : null,
      newValue: e.newValue ? e.newValue.slice(0, 64) : null,
      detail: e.detail ? e.detail.slice(0, 500) : null,
      userId: e.actor?.id || null, // "" = the worker, sending what that person scheduled
      userEmail: e.actor?.email ?? null,
    },
  });
}

export async function listEvents(page: number, pageSize: number, settingsOnly = false) {
  const where: Prisma.InterestedLeadEventWhereInput = settingsOnly ? { type: { in: ["mode_changed", "setting_changed", "kill_switch", "shadow_overridden", "industry_changed", "auto_paused", "auto_resumed", HOLD_STARTED, HOLD_ENDED, "test_mode_changed"] } } : {};
  const [total, items] = await Promise.all([
    prisma.interestedLeadEvent.count({ where }),
    prisma.interestedLeadEvent.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * pageSize, take: pageSize }),
  ]);
  return { total, items };
}

/* ================================================================== the checks a send needs */

export async function latestSend(leadId: string): Promise<InterestedLeadSend | null> {
  return prisma.interestedLeadSend.findFirst({ where: { leadId }, orderBy: { attempt: "desc" } });
}

/**
 * Why this number may not be messaged, or null: a WhatsApp contact that unsubscribed, blocked or is paused, and the
 * existing do-not-call lists (calls, email contacts, saved customers). `dnc` is passed in so a tick loads it once.
 */
export async function blockedReason(lead: Pick<InterestedLead, "waPhone" | "phone">, dnc?: Set<string>): Promise<string | null> {
  if (!lead.waPhone) return "No valid WhatsApp number";
  const sup = await suppressionOf(lead.waPhone); // Phase 2a: this feature's opt-out list, before anything else
  if (sup) return suppressionText(sup.reason);
  const wa = await prisma.whatsAppContact.findUnique({ where: { phone: lead.waPhone }, select: { status: true } });
  if (wa && wa.status !== "ACTIVE") return `WhatsApp contact is ${wa.status.toLowerCase()}`;
  const set = dnc ?? (await deps().doNotCallPhones());
  if (set.has(`+${lead.waPhone}`) || set.has(lead.phone)) return "On a do-not-contact / opt-out list";
  return null;
}

export { alreadyReceived } from "../earlierMessages.js";

export async function recipientFor(lead: InterestedLead) {
  const { firstName, lastName } = nameFromFull(lead.customerName);
  const businessName = await deps()
    .businessFor(lead.callLogId, lead.phone, lead.language)
    .catch(() => null);
  const wa = lead.waPhone ? await prisma.whatsAppContact.findUnique({ where: { phone: lead.waPhone }, select: { id: true, status: true, gender: true } }) : null;
  return { phone: lead.waPhone, firstName, lastName, businessName, gender: wa?.gender ?? (await voicecallPickedGender(lead.phone, lead.language)), whatsappContactId: wa?.id ?? null, status: wa?.status ?? null };
}

/** "The template needs {{business_name}}, which is empty for this customer" — null when every variable has a value. */
export async function templateProblem(lead: InterestedLead, template: Pick<WhatsAppTemplate, "variables" | "providerTemplateName">): Promise<string | null> {
  if (!template.providerTemplateName) return "The template has no Meta template name";
  const r = await recipientFor(lead);
  const missing = missingTemplateVariables(template, buildWhatsAppVars({ ...r, phone: lead.waPhone }));
  return missing.length ? `The template needs ${missing.map((m) => `{{${m}}}`).join(", ")}, which is empty for this customer` : null;
}

export const consentLinesOf = (l: Pick<InterestedLead, "consentLines">): string[] =>
  Array.isArray(l.consentLines) ? (l.consentLines as unknown[]).filter((x): x is string => typeof x === "string") : [];

/* ================================================================== sending (a person's click) */

// Phase C: a person's send is callFollowups/send.ts (sendFollowUp): template COPIES only, through the separate sender.
// The old Settings template-per-industry map is never used to send.

/** The call's transcript as numbered lines, for ticking the consent evidence by hand. Admin only (route). */
export async function leadTranscript(leadId: string) {
  const lead = await prisma.interestedLead.findUnique({ where: { id: leadId } });
  if (!lead) throw notFound();
  const log = await prisma.aiCallLog.findUnique({ where: { id: lead.callLogId }, select: { transcript: true } });
  return { leadId, lines: transcriptLines(log?.transcript) };
}

/**
 * The consent a person confirms: the lead's saved evidence, or transcript lines ticked now (`consentLines`, positions
 * from leadTranscript; at least one of them the customer's), returned as the columns to save (source person).
 * No evidence → refused. The AI's "no consent" is overridden only as rules.manualConsentProblem allows (WhatsApp
 * offered, no "no", no stop request, ticked lines verified word for word); `override` says it happened (log it on use).
 */
/** The words a person ticks to confirm the lines they picked (shown on screen and saved in the log). */
export const CONSENT_CONFIRM_TEXT = "I confirm this line shows the customer agreed to WhatsApp";

/** 0067: no consent on a call of another stage than Interested. */
export const STAGE_CONSENT_TEXT = "No clear WhatsApp consent on the call. Only an Interested call can be confirmed by hand.";

export async function consentFromPerson(lead: InterestedLead, consentLines: number[] | undefined, actor: Actor, consentConfirmed?: boolean) {
  const saved = consentLinesOf(lead).length > 0;
  // 0067: only an Interested call can be confirmed by hand. Any other stage needs the AI's own verified evidence.
  if (!isInterestedLead(lead) && lead.stopRequested !== true && !(saved && lead.whatsappConsent === true))
    throw bad(leadProblem(lead)?.reason ?? STAGE_CONSENT_TEXT, { consent: "required" });
  let picked: ReturnType<typeof transcriptLines> = [];
  let pickedVerified = false;
  if (!saved && consentLines?.length) {
    const log = await prisma.aiCallLog.findUnique({ where: { id: lead.callLogId }, select: { transcript: true } });
    const wanted = new Set(consentLines);
    picked = transcriptLines(log?.transcript).filter((l) => wanted.has(l.index));
    if (picked.length !== wanted.size) throw bad("A ticked line is not in this call's transcript. Reload and tick it again.", { consentLines: "unknown line" });
    if (!hasCustomerEvidence(picked)) throw bad("Tick at least one line where the CUSTOMER agreed (a “Customer:” line).", { consentLines: "no customer line" });
    // Every ticked line found again, word for word, in the stored transcript (0058: the condition for an override).
    pickedVerified = picked.every((l) => verifyEvidence(log?.transcript, [l.text]).length === 1);
  }
  const consent = manualConsentProblem(lead.whatsappConsent, saved, picked.length > 0, {
    declined: lead.whatsappDeclined,
    stopRequested: lead.stopRequested,
    pickedVerified,
  });
  if (consent) throw bad(consent, { consent: "required" });
  // Ticked lines need the person's explicit confirmation, in both cases: consent found but its lines not in the
  // transcript, and the "no consent found" override. A screen from before this rule sends no answer at all: say so.
  if (picked.length && consentConfirmed !== true) {
    if (consentConfirmed === undefined)
      throw bad(`This page is out of date: reload it, tick the line(s) again and tick “${CONSENT_CONFIRM_TEXT}”.`, { consentConfirmed: "missing" });
    throw bad(`Tick “${CONSENT_CONFIRM_TEXT}” to use the ticked line(s).`, { consentConfirmed: "required" });
  }
  // A person's lines stand in for the AI's "no consent" (WhatsApp was offered without a clear yes or no).
  const override = lead.whatsappConsent === false && picked.length > 0;
  let extra: Prisma.InterestedLeadUpdateManyMutationInput = {};
  if (picked.length) {
    const log = await prisma.aiCallLog.findUnique({ where: { id: lead.callLogId }, select: { providerCallId: true, voiceCallId: true, endedAt: true } });
    extra = {
      consentLines: evidenceTexts(picked),
      consentCallId: log?.providerCallId ?? log?.voiceCallId ?? lead.callLogId,
      consentAt: log?.endedAt ?? lead.callDate,
      consentSavedAt: new Date(),
      consentSource: "person",
      consentByEmail: actor.email,
    };
  }
  return { picked, extra, override };
}

/** Who ticked the confirmation, for which lines (logged when the lead is approved or sent); the full lines stay on the lead. */
export async function logConsentConfirmed(lead: Pick<InterestedLead, "id" | "whatsappConsent">, lines: string[], actor: Actor) {
  await logEvent({
    type: "consent_confirmed",
    leadId: lead.id,
    oldValue: lead.whatsappConsent === false ? "no_consent" : "lines_not_found",
    newValue: "person",
    detail: `${actor.email} ticked “${CONSENT_CONFIRM_TEXT}” for: ${lines.map((l) => `“${l}”`).join(" / ")}`.slice(0, 500),
    actor,
  });
}

/** 0058: who overrode the AI's "no consent" with ticked transcript lines (logged when the lead is approved or sent). */
export async function logConsentOverride(leadId: string, lines: number, actor: Actor) {
  await logEvent({ type: "consent_override", leadId, oldValue: "no_consent", newValue: "person", detail: `The AI found no clear WhatsApp consent; ${actor.email} confirmed it with ${lines} transcript line(s), verified word for word`.slice(0, 500), actor });
}

/**
 * "Approve" (Phase 2a, ADMIN): a person confirms a Needs-review lead — or a new one the AI did not qualify (confidence
 * below the threshold) — as a real interested lead with consent. Needs consent evidence like "Send template". It goes to
 * the Leads tab, counts as qualified by a person and is moved to WhatsApp Contacts. Nothing is sent.
 */
export async function approveLead(leadId: string, body: { consentLines?: number[]; consentConfirmed?: boolean }, actor: Actor) {
  const s = await getSettings();
  if (modeOf(s) === "off") throw conflict("Interested leads is Off. Choose Review first in Settings to approve leads.");
  const lead = await prisma.interestedLead.findUnique({ where: { id: leadId } });
  if (!lead) throw notFound();
  if (!["needs_review", "new"].includes(lead.status)) throw conflict(`This lead is ${lead.status.replace("_", " ")} — it can't be approved.`);
  if (lead.qualifiedAt) throw conflict("This lead is already approved.");
  if (lead.wrongLeadAt) throw conflict("This lead is marked as a wrong lead.");
  if (!isInterestedLead(lead)) throw conflict("Only an Interested call can be approved.");
  if (stopHeard(lead)) throw conflict(`Not approved: ${lead.reason}`.slice(0, 300));
  const blocked = await blockedReason(lead);
  if (blocked) throw conflict(`Not approved: ${blocked}.`);
  const { picked, extra, override } = await consentFromPerson(lead, body.consentLines, actor, body.consentConfirmed);
  const { count } = await prisma.interestedLead.updateMany({
    where: { id: leadId, status: lead.status, qualifiedAt: null },
    data: { ...extra, status: "new", reason: null, qualifiedAt: new Date(), qualifiedBy: "person" },
  });
  if (!count) throw conflict("This lead changed meanwhile — reload and try again.");
  if (picked.length) await logEvent({ type: "consent_evidence", leadId, newValue: "person", detail: `${picked.length} transcript line(s) ticked`, actor });
  if (picked.length) await logConsentConfirmed(lead, evidenceTexts(picked), actor);
  if (override) await logConsentOverride(leadId, picked.length, actor);
  await logEvent({ type: "approved", leadId, oldValue: lead.status, newValue: "new", actor });
  await qualifyLead(leadId, "person", actor);
  return leadView((await prisma.interestedLead.findUnique({ where: { id: leadId } }))!, new Map());
}

export async function dismissLead(leadId: string, actor: Actor) {
  const lead = await prisma.interestedLead.findUnique({ where: { id: leadId } });
  if (!lead) throw notFound();
  const { count } = await prisma.interestedLead.updateMany({ where: { id: leadId, status: { in: ["new", "needs_review", "failed", "not_interested"] } }, data: { status: "dismissed", reason: `Dismissed by ${actor.email}` } });
  if (!count) throw conflict(`This lead is ${lead.status.replace("_", " ")} — it can't be dismissed.`);
  await logEvent({ type: "dismissed", leadId, oldValue: lead.status, newValue: "dismissed", actor });
}

/* ================================================================== lists */

type TemplateLite = Pick<WhatsAppTemplate, "id" | "name" | "languageCode">;

export function leadView(
  l: InterestedLead,
  templates: Map<string, TemplateLite>,
  mapped: string | null = null,
  suppressed: string | null = null,
  extra: { businessName?: string | null; sentBy?: string | null; sentByAt?: Date | null; copyName?: string | null; defaultUsed?: string | null; autoSkip?: AutoSkip | null; autoWait?: Date | null; earlier?: RowEarlier; marks?: LeadMarks; runTotal?: number | null; industryName?: string | null } = {},
) {
  return {
    id: l.id,
    callLogId: l.callLogId,
    customerName: l.customerName,
    phone: l.phone,
    waPhone: l.waPhone,
    language: l.language,
    callDate: l.callDate,
    callOutcome: l.callOutcome,
    status: l.status,
    reason: l.reason,
    interested: l.interested,
    whatsappConsent: l.whatsappConsent,
    confidence: l.confidence,
    field: l.field,
    snippet: l.snippet,
    analysisError: l.analysisError,
    consent: {
      lines: consentLinesOf(l),
      callId: l.consentCallId,
      at: l.consentAt,
      savedAt: l.consentSavedAt,
      source: l.consentSource,
      byEmail: l.consentByEmail,
    },
    templateId: l.templateId,
    templateName: l.templateId ? (templates.get(l.templateId)?.name ?? null) : null,
    mappedTemplateId: mapped,
    mappedTemplateName: mapped ? (templates.get(mapped)?.name ?? null) : null,
    sentVia: l.sentVia,
    sendAttempts: l.sendAttempts,
    canRetry: l.sendAttempts < MAX_SEND_ATTEMPTS,
    sentAt: l.sentAt,
    result: l.result,
    // Phase 2a
    qualifiedAt: l.qualifiedAt,
    qualifiedBy: l.qualifiedBy,
    contact: { id: l.contactId, result: l.contactResult, note: l.contactNote, at: l.contactAt },
    wrongLead: l.wrongLeadAt ? { at: l.wrongLeadAt, byEmail: l.wrongLeadByEmail } : null,
    suppressed,
    // Call follow-ups (Phase A): the customer's business, and who or what sent it and when.
    businessName: extra.businessName ?? null,
    // Call follow-ups (Phase C): the topic asked (KOT, HMS, …), place and budget heard; the match (industry id, how,
    // the call's AI agent and its client), the listing suggestions, and the template copy (pre-selected, then sent).
    topic: l.topic,
    locationHint: l.locationHint,
    budgetHint: l.budgetHint,
    industryId: l.industryId,
    matchedBy: l.matchedBy,
    // 0058: a plain "no", a stop request on the call (its line), the business named on the call, and whether a person may
    // confirm consent with ticked lines (WhatsApp offered, no "no", no stop request).
    whatsappDeclined: l.whatsappDeclined,
    stopRequested: l.stopRequested,
    stopLine: l.stopLine,
    statedBusiness: l.statedBusiness,
    canOverrideConsent: l.whatsappConsent === false && l.whatsappDeclined === false && l.stopRequested !== true && isInterestedLead(l) && !stopHeard(l),
    // 0067: the stage the call ended in, whether it is an Interested lead, who added it by hand, whether the AI heard "don't
    // contact me", and when Full auto will send it (null = it is not waiting for that).
    stage: leadStage(l),
    interestedLead: isInterestedLead(l),
    addedByEmail: l.addedByEmail ?? null,
    stopHeard: stopHeard(l),
    willSendAt: extra.autoWait ?? null,
    // Who ticked "I confirm this line shows the customer agreed to WhatsApp" (the lines are consent.lines), and what a
    // stop request did to the call's AI Call Customer (INTERESTED_LEADS_STOP_AUTO_OPTOUT on): set, undone or not set.
    consentConfirmed: extra.marks?.consentConfirmed ?? null,
    doNotCall: extra.marks?.doNotCall ?? null,
    agentId: l.agentId,
    clientId: l.clientId,
    suggestedListingIds: Array.isArray(l.suggestedListingIds) ? (l.suggestedListingIds as unknown[]).filter((x): x is string => typeof x === "string") : [],
    copyId: l.copyId,
    copyName: extra.copyName ?? null,
    defaultUsed: extra.defaultUsed ?? null, // 0065: missing | unclear: Full auto used the default message
    autoSkip: extra.autoSkip ?? null, // the switch that keeps automatic WhatsApp from it (autoSkip.ts), until it is sent
    received: extra.earlier?.received ?? null, // the last message this customer already received (earlierMessages.ts)
    earlierNote: extra.earlier?.earlierNote ?? null, // it went out automatically after an earlier message, of this date
    listingId: l.listingId,
    sentBy: extra.sentBy ?? null,
    sentByAt: extra.sentByAt ?? null,
    // 0063: the industry verdict (false = Manual Check), who chose it, both comments, the schedule, and how many
    // numbers the call run had.
    industryName: extra.industryName ?? null,
    industryConfirmed: l.industryConfirmed ?? null,
    industryConfidence: l.industryConfidence ?? null,
    industryConfirmedByEmail: l.industryConfirmedByEmail ?? null,
    industryConfirmedAt: l.industryConfirmedAt ?? null,
    manualCheck: l.industryConfirmed === false,
    aiComment: l.aiComment ?? null,
    transcriptComment: l.transcriptComment ?? null,
    scheduledAt: l.scheduledAt ?? null,
    scheduledByEmail: l.scheduledByEmail ?? null,
    runTotal: extra.runTotal ?? null,
    // 0059: a soft delete (admins' Deleted tab only)
    deletedAt: l.deletedAt ?? null,
    deletedByEmail: l.deletedByEmail ?? null,
    createdAt: l.createdAt,
    restoredAt: l.restoredAt ?? null,
  };
}

async function templatesById(ids: (string | null | undefined)[]): Promise<Map<string, TemplateLite>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  if (!unique.length) return new Map();
  const rows = await prisma.whatsAppTemplate.findMany({ where: { id: { in: unique } }, select: { id: true, name: true, languageCode: true } });
  return new Map(rows.map((r) => [r.id, r]));
}

// "deleted" (migration 0059, ADMIN only — the route checks): the soft-deleted leads, any status. Every other tab leaves
// deleted leads out.
export const LEAD_TABS = { leads: ["new", "scheduled", "sending", "sent", "failed"], needs_review: ["needs_review"], all: null, deleted: null } as const;
export type LeadTab = keyof typeof LEAD_TABS;

/** Most Voicecall contacts a business search looks at (their numbers then pick the leads). */
const BUSINESS_SEARCH_MAX = 2000;

/**
 * The search box on the lead tabs, Auto sent and Shadow (listSearch.ts): the customer's name or phone (with or without
 * +91), or the business saved on their Voicecall contact (a lead keeps no business of its own). Undefined = no search.
 */
export async function leadSearchWhere(search: string | undefined, language?: string): Promise<Prisma.InterestedLeadWhereInput | undefined> {
  const own = listSearchWhere<Prisma.InterestedLeadWhereInput>(search, { text: ["customerName"], phone: ["phone", "waPhone"] });
  if (!own) return undefined;
  const business = listSearchWhere<Prisma.AiCallCustomerWhereInput>(search, { text: [shownIndustry()] })!;
  const customers = await prisma.aiCallCustomer.findMany({
    where: { AND: [business], ...(language ? { language } : {}) },
    select: { phone: true },
    distinct: ["phone"],
    take: BUSINESS_SEARCH_MAX,
  });
  return customers.length ? { OR: [own, { phone: { in: customers.map((c) => c.phone) } }] } : own;
}

/** The ids of the leads a search finds (for the Auto sent / Shadow lists, which only keep the lead's id). */
export async function leadIdsForSearch(search: string | undefined, language?: string): Promise<string[] | undefined> {
  const where = await leadSearchWhere(search, language);
  if (!where) return undefined;
  return (await prisma.interestedLead.findMany({ where, select: { id: true }, take: 5000 })).map((l) => l.id);
}

/** 0067: the call outcomes that mean this stage, for the leads that keep no stage of their own (Interested leads). */
function outcomeWhere(stage: string): Prisma.InterestedLeadWhereInput {
  const known = ["interested", "not_interested", "callback_requested", "no_answer", "busy", "voicemail", "call_failed", "voice_error", "do_not_call"];
  if (stage === "FOLLOW_UP_NEEDED") return { OR: [{ callOutcome: null }, { callOutcome: { notIn: known } }] };
  return { callOutcome: { in: known.filter((o) => stageForCallResult("COMPLETED", o) === stage) } };
}

/** The leads of a call stage; for a stage that is not a call result, those of the customers who have it now. */
async function stageWhere(stage: string, language?: string): Promise<Prisma.InterestedLeadWhereInput> {
  if ((AUTO_STAGES as readonly string[]).includes(stage) || stage === "DO_NOT_CALL") return { OR: [{ stage }, { AND: [{ stage: null }, outcomeWhere(stage)] }] };
  const customers = await prisma.aiCallCustomer.findMany({
    where: { deletedAt: null, ...(language ? { language } : {}), ...(stage === "ARCHIVED" ? { archivedAt: { not: null } } : { archivedAt: null, stage: stage as AiCallCustomerStage }) },
    select: { phone: true },
    distinct: ["phone"],
    take: BUSINESS_SEARCH_MAX,
  });
  return { phone: { in: customers.map((c) => c.phone) } };
}

export async function listLeads(q: { tab: LeadTab; search?: string; language?: string; stage?: string; page: number; pageSize: number }) {
  const statuses = LEAD_TABS[q.tab];
  const search = await leadSearchWhere(q.search, q.language);
  const and = [search, q.stage ? await stageWhere(q.stage, q.language) : undefined].filter((w): w is Prisma.InterestedLeadWhereInput => !!w);
  const where: Prisma.InterestedLeadWhereInput = {
    deletedAt: q.tab === "deleted" ? { not: null } : null,
    ...(statuses ? { status: { in: [...statuses] } } : {}),
    ...(q.language ? { language: q.language } : {}),
    ...(and.length ? { AND: and } : {}),
  };
  const slice = { skip: (q.page - 1) * q.pageSize, take: q.pageSize };
  const [total, rows, s] = await Promise.all([
    prisma.interestedLead.count({ where }),
    q.tab === "deleted"
      ? prisma.interestedLead.findMany({ where, orderBy: [{ deletedAt: "desc" }, { id: "desc" }], ...slice })
      : restoredFirstPage(slice, ({ where: w, ...page }) => prisma.interestedLead.findMany({ where: { ...where, ...w }, ...page })),
    getSettings(),
  ]);
  const map = templateMapOf(s);
  const mappedOf = (l: InterestedLead) => templateFor(map, l.field, l.language);
  const templates = await templatesById(rows.flatMap((l) => [l.templateId, mappedOf(l)]));
  const suppressed = await suppressedAmong(rows.map((l) => l.waPhone));
  const sends = rows.length
    ? await prisma.interestedLeadSend.findMany({ where: { leadId: { in: rows.map((l) => l.id) } }, orderBy: [{ attempt: "desc" }, { createdAt: "desc" }] })
    : [];
  const lastSend = new Map<string, InterestedLeadSend>();
  for (const s of sends) if (!lastSend.has(s.leadId)) lastSend.set(s.leadId, s);
  // The customer's business as saved on their Voicecall contact (never throws; null when unknown).
  const business = await Promise.all(rows.map((l) => deps().businessFor(l.callLogId, l.phone, l.language).catch(() => null)));
  const marks = await leadMarks(rows.map((l) => l.id));
  const copyIds = [...new Set(rows.map((l) => l.copyId).filter((x): x is string => !!x))];
  const copyNames = new Map(
    copyIds.length ? (await prisma.followUpTemplateCopy.findMany({ where: { id: { in: copyIds } }, select: { id: true, name: true } })).map((c) => [c.id, c.name]) : [],
  );
  // 0065: the default message Full auto sent (or tried to send) it with, and why.
  const autoIds = rows.filter((l) => l.sentVia === "auto").map((l) => l.id);
  const defaultUsed = new Map(autoIds.length ? (await prisma.interestedLeadAuto.findMany({ where: { leadId: { in: autoIds } }, select: { leadId: true, defaultUsed: true } })).map((a) => [a.leadId, a.defaultUsed]) : []);
  const unsent = rows.filter((l) => !l.sentVia && ["new", "needs_review"].includes(l.status));
  const skips = await withHeld("whatsapp", s, unsent.map((l) => l.id), await skipsOf("whatsapp", unsent));
  // 0067: when Full auto sends the ones it has waiting (nothing is said while it is off or paused).
  const auto = effectiveMode(s) === "full_auto" && !s.pausedAt ? rows.filter((l) => ["new", "needs_review"].includes(l.status)).map((l) => l.id) : [];
  const waits = new Map((auto.length ? await prisma.interestedLeadAuto.findMany({ where: { leadId: { in: auto }, state: "waiting" } }) : []).map((a) => [a.leadId, willSendAt(a, s, new Date())]));
  const earlier = await earlierOfRows("whatsapp", rows, (id) => sends.filter((x) => x.leadId === id).map((x) => x.batchId));
  const runTotals = await runTotalsOf(rows);
  const industryNameOf = await industryNamesOf(rows);
  return {
    total,
    items: rows.map((l, i) => {
      const s = lastSend.get(l.id);
      const sentBy = s ? (s.via === "auto" ? "Full auto" : (s.createdByEmail ?? "a person")) : null;
      return leadView(l, templates, mappedOf(l), (l.waPhone && suppressed.get(l.waPhone)) || null, {
        businessName: business[i],
        sentBy,
        sentByAt: s ? (s.sentAt ?? s.createdAt) : null,
        copyName: (l.copyId && copyNames.get(l.copyId)) || null,
        defaultUsed: defaultUsed.get(l.id) ?? null,
        autoSkip: skips.get(l.id) ?? null,
        autoWait: waits.get(l.id) ?? null,
        earlier: earlier.get(l.id),
        marks: marks.get(l.id),
        runTotal: runTotals.get(l.callLogId) ?? null,
        industryName: (l.industryId && industryNameOf.get(l.industryId)) || null,
      });
    }),
  };
}

/** How many numbers the call run of each lead had (call log id → total). Never fails the list. */
export async function runTotalsOf(rows: Pick<InterestedLead, "callLogId">[]): Promise<Map<string, number>> {
  if (!rows.length) return new Map();
  try {
    const logs = await prisma.aiCallLog.findMany({ where: { id: { in: rows.map((l) => l.callLogId) } }, select: { id: true, runId: true } });
    const runs = await prisma.aiCallRun.findMany({ where: { id: { in: [...new Set(logs.map((l) => l.runId))] } }, select: { id: true, total: true } });
    const total = new Map(runs.map((r) => [r.id, r.total]));
    return new Map(logs.filter((l) => total.has(l.runId)).map((l) => [l.id, total.get(l.runId)!]));
  } catch (err) {
    logger.debug({ err: err instanceof Error ? err.message : String(err) }, "interested leads: the call runs' totals could not be read");
    return new Map();
  }
}

export async function industryNamesOf(rows: Pick<InterestedLead, "industryId">[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.map((l) => l.industryId).filter((x): x is string => !!x))];
  if (!ids.length) return new Map();
  return new Map((await prisma.followUpIndustry.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((i) => [i.id, i.name]));
}

export interface LeadMarks {
  consentConfirmed?: { byEmail: string | null; at: Date } | null;
  doNotCall?: { state: "set" | "undone" | "not_set"; at: Date; byEmail: string | null; detail: string | null } | null;
}

const MARK_EVENTS = ["consent_confirmed", "do_not_call_set", "do_not_call_undone", "do_not_call_skipped"];

/** The latest confirmation tick and Do not call event per lead, read from this feature's own event log. */
export async function leadMarks(leadIds: string[]): Promise<Map<string, LeadMarks>> {
  const out = new Map<string, LeadMarks>();
  if (!leadIds.length) return out;
  const events = await prisma.interestedLeadEvent.findMany({ where: { leadId: { in: leadIds }, type: { in: MARK_EVENTS } }, orderBy: { createdAt: "asc" } });
  for (const e of events) {
    if (!e.leadId) continue;
    const m = out.get(e.leadId) ?? {};
    if (e.type === "consent_confirmed") m.consentConfirmed = { byEmail: e.userEmail, at: e.createdAt };
    else m.doNotCall = { state: e.type === "do_not_call_set" ? "set" : e.type === "do_not_call_undone" ? "undone" : "not_set", at: e.createdAt, byEmail: e.userEmail, detail: e.detail };
    out.set(e.leadId, m);
  }
  return out;
}

/** WhatsApp templates that can be picked (they have a Meta name), with Meta's approval. */
export async function templateOptions() {
  const rows = await prisma.whatsAppTemplate.findMany({ where: { providerTemplateName: { not: null } }, orderBy: { name: "asc" }, select: { id: true, name: true, languageCode: true, providerTemplateName: true } });
  const out = [];
  for (const t of rows) {
    const st = await deps()
      .templateStatus(t.id)
      .catch((err: unknown) => ({ approved: false, detail: err instanceof Error ? err.message : "Meta could not be checked" }));
    out.push({ ...t, approved: st.approved, approvalDetail: st.detail });
  }
  return out;
}

/* ================================================================== Shadow decisions (review screen) */

export interface ShadowFilters {
  from?: string; // YYYY-MM-DD in the settings' time zone
  to?: string;
  decision?: ShadowDecision;
  field?: string;
  language?: string;
  /** The search box: the lead's name, phone or business (leadSearchWhere). The list only; the summary ignores it. */
  search?: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function shadowWhere(f: ShadowFilters, tz: string): Prisma.InterestedLeadShadowWhereInput {
  const where: Prisma.InterestedLeadShadowWhereInput = {};
  const decided: Prisma.DateTimeFilter = {};
  const dayStart = (d: string) => startOfTodayIn(tz, new Date(`${d}T12:00:00Z`));
  if (f.from && DATE_RE.test(f.from)) decided.gte = dayStart(f.from);
  if (f.to && DATE_RE.test(f.to)) decided.lt = new Date(dayStart(f.to).getTime() + 24 * 3_600_000);
  if (decided.gte || decided.lt) where.decidedAt = decided;
  if (f.decision) where.decision = f.decision;
  if (f.field) where.field = f.field;
  if (f.language) where.language = f.language;
  return where;
}

/** What a person did with the lead: sent it ("Send template"), dismissed it, or not yet. */
export type PersonAction = "sent" | "dismissed" | "pending";
const personActionOf = (status: string | undefined): PersonAction =>
  status === "sent" || status === "sending" || status === "failed" ? "sent" : status === "dismissed" ? "dismissed" : "pending";

/** Shadow said send (now or later) and the person sent → agree; dismissed → disagree. Shadow said review: the reverse. */
export function agreementOf(decision: string, action: PersonAction): "agree" | "disagree" | "pending" {
  if (action === "pending") return "pending";
  const shadowSends = decision === "would_send" || decision === "would_queue";
  return shadowSends === (action === "sent") ? "agree" : "disagree";
}

function shadowRow(r: InterestedLeadShadow, lead: InterestedLead | undefined, templates: Map<string, TemplateLite>) {
  const action = personActionOf(lead?.status);
  return {
    id: r.id,
    leadId: r.leadId,
    decidedAt: r.decidedAt,
    decision: r.decision,
    code: r.code,
    reason: r.reason,
    customerName: r.customerName,
    phone: lead?.phone ?? (r.waPhone ? `+${r.waPhone}` : null),
    field: r.field,
    language: r.language,
    templateId: r.templateId,
    templateName: r.templateId ? (templates.get(r.templateId)?.name ?? null) : null,
    confidence: r.confidence,
    threshold: r.threshold,
    consentLines: lead ? consentLinesOf(lead) : [],
    personAction: action,
    personTemplateName: lead?.templateId ? (templates.get(lead.templateId)?.name ?? null) : null,
    agreement: agreementOf(r.decision, action),
  };
}

/**
 * 0059: the decisions of deleted leads are left out of the Shadow decisions list and its summary. (The readiness count,
 * shadowDecisionsIn, and the Shadow daily cap still count them: those decisions were made.)
 */
async function withoutDeleted(where: Prisma.InterestedLeadShadowWhereInput): Promise<Prisma.InterestedLeadShadowWhereInput> {
  const deleted = await prisma.interestedLead.findMany({ where: { deletedAt: { not: null } }, select: { id: true } });
  return deleted.length ? { ...where, leadId: { notIn: deleted.map((l) => l.id) } } : where;
}

async function shadowComparison(f: ShadowFilters, tz: string = DEFAULTS.timezone) {
  const rows = await prisma.interestedLeadShadow.findMany({ where: await withoutDeleted(shadowWhere(f, tz)), select: { leadId: true, decision: true }, take: 20_000 });
  const leads = rows.length ? await prisma.interestedLead.findMany({ where: { id: { in: rows.map((r) => r.leadId) } }, select: { id: true, status: true } }) : [];
  const statusOf = new Map(leads.map((l) => [l.id, l.status]));
  const byDecision = Object.fromEntries(SHADOW_DECISIONS.map((d) => [d, 0])) as Record<ShadowDecision, number>;
  const comparison = { agree: 0, disagree: 0, pending: 0, wouldSendDismissed: 0, wouldReviewSent: 0 };
  for (const r of rows) {
    if (r.decision in byDecision) byDecision[r.decision as ShadowDecision]++;
    const action = personActionOf(statusOf.get(r.leadId));
    const a = agreementOf(r.decision, action);
    comparison[a]++;
    if (a === "disagree" && action === "dismissed") comparison.wouldSendDismissed++;
    if (a === "disagree" && action === "sent") comparison.wouldReviewSent++;
  }
  return { total: rows.length, byDecision, comparison };
}

export async function shadowList(f: ShadowFilters, page: number, pageSize: number) {
  const s = await getSettings();
  const filtered = await withoutDeleted(shadowWhere(f, s.timezone));
  const found = await leadIdsForSearch(f.search, f.language);
  const where: Prisma.InterestedLeadShadowWhereInput = found ? { AND: [filtered, { leadId: { in: found } }] } : filtered;
  const [total, rows, summary] = await Promise.all([
    prisma.interestedLeadShadow.count({ where }),
    prisma.interestedLeadShadow.findMany({ where, orderBy: [{ decidedAt: "desc" }, { id: "desc" }], skip: (page - 1) * pageSize, take: pageSize }),
    shadowComparison(f, s.timezone),
  ]);
  const leads = rows.length ? await prisma.interestedLead.findMany({ where: { id: { in: rows.map((r) => r.leadId) } } }) : [];
  const byId = new Map(leads.map((l) => [l.id, l]));
  const templates = await templatesById([...rows.map((r) => r.templateId), ...leads.map((l) => l.templateId)]);
  return { total, items: rows.map((r) => shadowRow(r, byId.get(r.leadId), templates)), summary: { ...summary, progress: await shadowProgress(s) } };
}

/** For the Interested leads page header and the menu: mode and whether there is anything to show. Any signed-in user. */
export async function publicConfig() {
  const s = await getSettings();
  const any = await prisma.interestedLead.count({ where: { deletedAt: null } });
  return {
    mode: modeOf(s),
    effectiveMode: effectiveMode(s),
    fullAutoAvailable: fullAutoAvailable(),
    hasLeads: any > 0,
    paused: !!s.pausedAt, // Phase D: Full auto's auto-pause (the page's banner)
    hold: await currentHold("whatsapp", s), // what holds automatic WhatsApp now, and why (holds.ts); a pause too
    // 0063: what the pages' Auto ON / OFF buttons and the schedule dialog need.
    testMode: s.testMode,
    autoIndustries: await prisma.followUpIndustry.count({ where: { autoSend: true } }).catch(() => 0),
    sendingHours: { startTime: s.startTime, endTime: s.endTime, timezone: s.timezone },
  };
}
