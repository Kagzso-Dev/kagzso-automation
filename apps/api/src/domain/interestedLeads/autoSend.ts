// Interested leads, Phase D — FULL AUTO: the worker sends a qualified lead's follow-up WITHOUT a person's click, only
// when every rule passes. Runs inside the 15 s tick (engine.ts), only while the EFFECTIVE mode is Full auto (the
// server flag INTERESTED_LEADS_FULL_AUTO_ENABLED on, an admin chose it) and Full auto is not paused.
//
// Safe by default (migration 0061): test mode ON (only the allowlisted numbers are sent; any other lead that passes
// every rule is logged "test skipped" and stays New for a person), every industry's auto-send OFF (nothing is picked at
// all), the auto daily cap 20.
//
//   0067     only leads of a ticked call stage (stages.ts), read after its box was turned ON; and an optional random delay:
//            a lead that is ready gets ONE random time (sendNotBefore), waits for it as a row (nothing sleeps, a restart
//            changes nothing), and every rule is checked again when it comes.
//
//   pick     leads in status New, not deleted, never sent, of an industry whose auto-send is on, analysed after Full
//            auto was chosen (and within 24 h). One CLAIM per lead (interested_leads_auto, unique per lead and per
//            call): a lead is never sent twice by Full auto, even with two workers or after a restart. A claim older
//            than 10 minutes (the worker stopped mid-way) is never sent again: the lead goes to Needs review.
//   decide   autoRules.decideForAuto — the same function Shadow runs: consent + its evidence first, the 0.85 floor,
//            the extended rules, every check of a person's send, the sending hours, both daily caps and the random gap.
//            First with Meta's cached answer; a lead that would be sent is checked again with Meta asked NOW.
//   act      review → Needs review with the rule's reason (never sent by Full auto); wait → stays queued (next window,
//            tomorrow, after the gap); send → test mode / allowlist → ONE message through the same separate sender as
//            a person's send (callFollowups/sender.ts → the existing WhatsApp queue), logged via "auto".
//   retry    a queue refusal is retried ONCE, a minute later. A Meta failure (the message reached Meta) never is.
//
// AUTO-PAUSE (checked every tick before anything is sent): the opt-out rate of Full auto's messages over 24 h above the
// setting (judged only once at least 30 were sent), the last N auto messages all failed, a template of an auto industry
// no longer approved in Meta, or Meta's quality rating YELLOW or RED. Quality unreadable → nothing is sent this tick
// (no pause). A pause cancels only Full auto's messages still waiting in the queue (a message being sent finishes),
// shows a banner and is logged; only an admin resumes it. "Stop all now" (store.ts) is unchanged.
//
// Manual sending (callFollowups/send.ts sendFollowUp), bulk send, AI call follow-ups and the Inbox are not touched: this
// file only calls the same sender a person's send uses, for this feature's own leads.

import { maskPhone, startOfTodayIn } from "@dispatch/shared";
import type { InterestedLead, InterestedLeadAuto, InterestedLeadSettings, Prisma } from "@prisma/client";
import {
  ALLOWLIST_MAX,
  AUTO_CLAIM_STALE_MS,
  AUTO_MAX_AGE_MS,
  AUTO_RETRY_MS,
  AUTO_SCAN,
  AUTO_WAIT_MAX_MS,
  fullAutoThreshold,
  LIMITS,
  OPT_OUT_PAUSE_MIN_SENDS,
  QUALITY_CACHE_MS,
  QUALITY_PAUSE,
  TEMPLATE_RECHECK_MS,
} from "../../config/interestedLeads.js";
import { whatsappConfig } from "../../config/whatsapp.js";
import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import { normalizeWhatsAppPhone } from "../whatsappPhone.js";
import { templateCheck } from "../callFollowups/catalog.js";
import { defaultOnSince, waDefault, waDefaultIds, waitsForDefault } from "../callFollowups/defaults.js";
import { followUpDeps } from "../callFollowups/deps.js";
import { stringList } from "../callFollowups/rules.js";
import type { Evaluation } from "../callFollowups/send.js";
import { decideForAuto } from "./autoRules.js";
import { qualifyLead } from "./contacts.js";
import { noteEarlier } from "./autoTimeline.js";
import { deps } from "./deps.js";
import { noteHeld, pauseHold, resetHoldState, safeReason, trackHold, type Hold, type HoldCode } from "./holds.js";
import { AUTO_STAGES, autoStagesOf, isAutoStage, isInterestedLead, leadStage, nextAutoStages, stageLabel, type AutoStage } from "./stages.js";
import { cancelWaitingAuto } from "./waiting.js";
import { DRAFT_APPROVED, holdDrafts, noteHeldDrafts, releaseDrafts } from "./draftGuard.js";
import type { Gate } from "./rules.js";
import { cancelSendIfWaiting, effectiveMode, getSettings, InterestedLeadsError, latestSend, logEvent, messagingLimit, type Actor } from "./store.js";

export const AUTO_STATES = ["waiting", "claimed", "sent", "review", "test_skipped", "failed", "interrupted"] as const;
export type AutoState = (typeof AUTO_STATES)[number];

const SETTINGS_ID = "default";
const numberOf = (lead: Pick<InterestedLead, "waPhone" | "phone">) => maskPhone(lead.waPhone ? `+${lead.waPhone}` : lead.phone);

export interface AutoTickResult {
  sent: number;
  decided: number;
  /** Why nothing was sent this tick (paused, quality unreadable, Meta unreachable), or null. */
  held: string | null;
}

/* ================================================================== caches (per process) */

let quality: { at: number; rating: string | null; error: string | null } | null = null;
let lastTemplateSweep = 0;

/** Tests only. */
export function resetAutoState() {
  quality = null;
  lastTemplateSweep = 0;
  resetHoldState();
}

/** Meta's quality rating, read at most every 5 minutes. `error` set when it could not be read. */
export async function qualityNow(now: Date): Promise<{ rating: string | null; error: string | null }> {
  if (quality && now.getTime() - quality.at < QUALITY_CACHE_MS) return quality;
  try {
    const r = await deps().qualityRating();
    quality = { at: now.getTime(), rating: r ? r.trim().toUpperCase() : null, error: r ? null : "Meta returned no quality rating" };
  } catch (err) {
    quality = { at: now.getTime(), rating: null, error: (err instanceof Error ? err.message : String(err)).slice(0, 200) };
  }
  return quality;
}

/* ================================================================== the tick */

export async function autoSendTick(now = new Date()): Promise<AutoTickResult> {
  const out: AutoTickResult = { sent: 0, decided: 0, held: null };
  let s = await getSettings();
  if (effectiveMode(s) !== "full_auto") return out;
  await recoverStaleClaims(now);
  const autoIndustryIds = (await prisma.followUpIndustry.findMany({ where: { autoSend: true }, select: { id: true } })).map((i) => i.id);
  // Held: said once in the log and once on each lead that waits (holds.ts); nothing is picked.
  const held = async (hold: Hold | null, why: string): Promise<AutoTickResult> => {
    if (hold) await noteHeld("whatsapp", hold, await waitingLeads(s, now, autoIndustryIds));
    return { ...out, held: why };
  };
  if (s.pausedAt) {
    await trackHold("whatsapp", null); // a pause has its own entries (auto_paused, auto_resumed)
    return held(pauseHold(s), `Paused: ${s.pausedReason ?? ""}`);
  }
  // No industry switched on, and no default message for an unclear one (0065): nothing can be sent, so Meta is not asked
  // anything either.
  if (!autoIndustryIds.length && !defaultOnSince(s, "whatsapp", "unclear")) {
    await trackHold("whatsapp", null);
    return out;
  }
  const check = await pauseCheck(s, now, autoIndustryIds);
  if (check.pause) {
    await pauseFullAuto(check.pause, null, now);
    await trackHold("whatsapp", null);
    return held(pauseHold({ pausedAt: now, pausedReason: check.pause }), `Paused: ${check.pause}`);
  }
  if (check.wait) return held(await trackHold("whatsapp", { code: check.code ?? "quality_unreadable", detail: safeReason(check.detail) }, s.autoFromAt), check.wait);
  await trackHold("whatsapp", null);

  for (const c of await candidates(s, now, autoIndustryIds)) {
    s = await getSettings(); // fresh: a pause, Stop all now or a mode change applies to the next lead at once
    if (effectiveMode(s) !== "full_auto" || s.pausedAt) break;
    try {
      const r = await processLead(c.lead, c.row, s, now);
      if (r) out.decided++;
      if (r === "sent") {
        out.sent++;
        break; // at most one send per tick: the next one waits for the gap
      }
    } catch (err) {
      logger.warn({ leadId: c.lead.id, err: err instanceof Error ? err.message : String(err) }, "interested leads: Full auto could not handle a lead — it stays as it is");
    }
  }
  return out;
}

/** Leads looked at per page while the ones Full auto has already decided are passed over. */
const FRESH_PAGE = 100;

/**
 * The oldest `need` leads that Full auto has not claimed yet. Page by page: a lead it already decided about can stay New
 * (test mode, a cancelled message), and any number of those must not hide the newer ones behind them.
 */
async function unclaimed(where: Prisma.InterestedLeadWhereInput, need: number, keep: (l: InterestedLead) => boolean = () => true): Promise<InterestedLead[]> {
  const out: InterestedLead[] = [];
  for (let skip = 0; out.length < need; skip += FRESH_PAGE) {
    const leads = await prisma.interestedLead.findMany({ where, orderBy: [{ analysedAt: "asc" }, { id: "asc" }], skip, take: FRESH_PAGE });
    if (!leads.length) break;
    const claimed = new Set((await prisma.interestedLeadAuto.findMany({ where: { leadId: { in: leads.map((l) => l.id) } }, select: { leadId: true } })).map((r) => r.leadId));
    out.push(...leads.filter((l) => !claimed.has(l.id) && keep(l)));
    if (leads.length < FRESH_PAGE) break;
  }
  return out.slice(0, need);
}

/** The leads Full auto may pick for the first time, oldest first. */
async function freshLeads(s: InterestedLeadSettings, now: Date, autoIndustryIds: string[], need: number): Promise<InterestedLead[]> {
  if (!s.autoFromAt) return [];
  const from = new Date(Math.max(s.autoFromAt.getTime(), now.getTime() - AUTO_MAX_AGE_MS));
  const stages = tickedStages(s, from);
  if (!stages.length) return [];
  const leads = await unclaimed(
    // 0063: a lead whose industry a person chose (Manual Check) waits for that person's Send, never sent automatically.
    { status: "new", deletedAt: null, sentVia: null, industryId: { in: autoIndustryIds }, industryConfirmedByEmail: null, addedByEmail: null, AND: [{ OR: stages }] },
    need,
  );
  // 0065: Manual Check leads where only the industry is unclear, while the default message is ON for them.
  const unclearFrom = defaultOnSince(s, "whatsapp", "unclear");
  if (unclearFrom) {
    const unclear = await unclaimed(
      { status: "needs_review", deletedAt: null, sentVia: null, whatsappConsent: true, industryConfirmed: false, industryConfirmedByEmail: null, addedByEmail: null, analysedAt: { gte: unclearFrom > from ? unclearFrom : from }, AND: [{ OR: stages }, { OR: [{ interested: true }, { stage: { not: null } }] }] },
      need,
      (l) => waitsForDefault(l, s),
    );
    leads.push(...unclear);
    leads.sort((a, b) => a.analysedAt!.getTime() - b.analysedAt!.getTime());
  }
  return leads.slice(0, need);
}

/** While sending is held: the leads that wait for it (ids), for their note. */
const HELD_NOTE_MAX = 500;
async function waitingLeads(s: InterestedLeadSettings, now: Date, autoIndustryIds: string[]): Promise<string[]> {
  const rows = await prisma.interestedLeadAuto.findMany({ where: { state: "waiting" }, orderBy: { claimedAt: "asc" }, take: HELD_NOTE_MAX, select: { leadId: true } });
  return [...rows.map((r) => r.leadId), ...(await freshLeads(s, now, autoIndustryIds, HELD_NOTE_MAX)).map((l) => l.id)];
}

/** Waiting claims whose time came first (oldest first), then new leads Full auto has not claimed yet. */
async function candidates(s: InterestedLeadSettings, now: Date, autoIndustryIds: string[]) {
  const out: { lead: InterestedLead; row: InterestedLeadAuto | null }[] = [];
  const waiting = await prisma.interestedLeadAuto.findMany({
    where: { state: "waiting", OR: [{ waitUntil: null }, { waitUntil: { lte: now } }] },
    orderBy: { claimedAt: "asc" },
    take: AUTO_SCAN,
  });
  for (const row of waiting) {
    const lead = await prisma.interestedLead.findUnique({ where: { id: row.leadId } });
    if (lead) out.push({ lead, row });
  }
  if (out.length < AUTO_SCAN) for (const lead of await freshLeads(s, now, autoIndustryIds, AUTO_SCAN - out.length)) out.push({ lead, row: null });
  return out;
}

/** 0067: the leads of each ticked stage, analysed since its box was turned ON. */
function tickedStages(s: InterestedLeadSettings, from: Date): Prisma.InterestedLeadWhereInput[] {
  return [...autoStagesOf(s)].map(([stage, since]) => {
    const analysedAt = { gte: since && since > from ? since : from };
    return stage === "INTERESTED" ? { analysedAt, OR: [{ stage: null }, { stage }] } : { analysedAt, stage };
  });
}

/** Claim the lead: a new row (unique per lead and per call), or a waiting row taken back atomically. Null = not ours. */
async function claim(lead: InterestedLead, row: InterestedLeadAuto | null, s: InterestedLeadSettings, now: Date): Promise<InterestedLeadAuto | null> {
  if (row) {
    const { count } = await prisma.interestedLeadAuto.updateMany({ where: { id: row.id, state: "waiting" }, data: { state: "claimed", claimedAt: now } });
    return count ? { ...row, state: "claimed", claimedAt: now } : null;
  }
  try {
    return await prisma.interestedLeadAuto.create({
      data: {
        leadId: lead.id,
        callLogId: lead.callLogId,
        state: "claimed",
        language: lead.language,
        confidence: lead.confidence,
        threshold: fullAutoThreshold(s.confidenceThreshold),
        testMode: s.testMode,
        industryId: lead.industryId,
        claimedAt: now,
      },
    });
  } catch (err) {
    if ((err as { code?: string })?.code === "P2002") return null; // another worker claimed it first
    throw err;
  }
}

const finish = (id: string, data: Partial<InterestedLeadAuto>) => prisma.interestedLeadAuto.update({ where: { id }, data });

async function processLead(picked: InterestedLead, existing: InterestedLeadAuto | null, s: InterestedLeadSettings, now: Date): Promise<AutoState | null> {
  const row = await claim(picked, existing, s, now);
  if (!row) return null;
  // Read again after the claim: what a person did meanwhile counts.
  const lead = await prisma.interestedLead.findUnique({ where: { id: picked.id } });
  // A person sent, dismissed, deleted or reviewed it meanwhile: Full auto leaves it alone.
  // 0065: an unclear lead waits in Manual Check (needs_review) for the default message. Once a person chose the industry,
  // it is that person's to send.
  const open = lead && (lead.status === "new" || (lead.status === "needs_review" && lead.industryConfirmed === false));
  if (!lead || lead.deletedAt || !open || lead.sentVia || lead.industryConfirmedByEmail) {
    await finish(row.id, { state: "review", code: null, reason: "A person handled this lead meanwhile", finishedAt: now });
    return "review";
  }
  // A claim that waited from before Full auto was (last) chosen, or far too long: never sent late. It stays New.
  const analysed = lead.analysedAt?.getTime() ?? 0;
  if ((s.autoFromAt && analysed < s.autoFromAt.getTime()) || analysed < now.getTime() - AUTO_WAIT_MAX_MS) {
    await finish(row.id, { state: "review", code: "expired", reason: "Waited too long (or from before Full auto was chosen again): a person decides; the lead stays New", finishedAt: now });
    return "review";
  }
  const autoSentToday = await autoSentTodayCount(s, now);
  const dnc = await deps().doNotCallPhones();
  const base = { autoSentToday, nextSendAt: s.nextAutoSendAt, dnc };

  // First look with Meta's cached answer; a lead that would be sent is checked again with Meta asked NOW.
  let d = await decideForAuto(lead, s, now, { ...base, fresh: false });
  // Test mode: only the allowlisted numbers. Any other lead stays New for a person.
  const testSkipped = s.testMode && !allowlistOf(s).includes(lead.waPhone ?? "");
  // 0067: ready, and the random delay is ON: one random time, picked once. The rules are all checked again then.
  if (d.gate.action === "send" && s.randomDelayEnabled && !row.sendNotBefore && !testSkipped) {
    const seconds = s.randomDelayMinSec + deps().rand() * Math.max(0, s.randomDelayMaxSec - s.randomDelayMinSec);
    const at = new Date(now.getTime() + Math.round(seconds * 1000));
    await finish(row.id, { threshold: d.threshold, copyId: d.evaluation?.copy?.id ?? null, defaultUsed: d.defaultUsed, state: "waiting", code: "random_delay", reason: "Waiting for the random delay", waitUntil: at, sendNotBefore: at });
    return "waiting";
  }
  const fresh = d.gate.action === "send";
  if (fresh) d = await decideForAuto(lead, s, now, { ...base, fresh: true });
  const facts = { threshold: d.threshold, confidence: lead.confidence, copyId: d.evaluation?.copy?.id ?? null, listingId: d.listingId, industryId: lead.industryId, testMode: s.testMode, defaultUsed: d.defaultUsed };

  if (d.gate.action !== "send") {
    // Meta could not be asked right before sending: wait, never a "not approved".
    if (d.gate.action === "review" && d.gate.code === "template_not_approved" && d.evaluation && !d.evaluation.approval.checked) {
      await finish(row.id, { ...facts, state: "waiting", code: "template_unchecked", reason: "Meta could not be asked about the template: retried later", waitUntil: new Date(now.getTime() + 5 * 60_000) });
      return "waiting";
    }
    return settle(lead, row, d.gate, facts, now, fresh);
  }

  if (testSkipped) {
    await finish(row.id, { ...facts, state: "test_skipped", code: null, reason: "Test mode: the number is not on the allowlist (the lead stays New for a person)", finishedAt: now });
    return "test_skipped";
  }
  return queueAuto(lead, d.evaluation!, row, facts, s, now);
}

/** A review or wait verdict: Needs review with the rule's reason (never sent by Full auto), or back to waiting. */
async function settle(lead: InterestedLead, row: InterestedLeadAuto, gate: Exclude<Gate, { action: "send" }>, facts: Partial<InterestedLeadAuto>, now: Date, fresh: boolean): Promise<AutoState> {
  if (gate.action === "wait") {
    const tz = (await getSettings()).timezone;
    // The cap: tomorrow (midnight in the settings' time zone); the window and the gap: when they open / end.
    const until = gate.until ?? (gate.code === "cap_reached" ? new Date(startOfTodayIn(tz, new Date(now.getTime() + 24 * 3_600_000)).getTime()) : null);
    await finish(row.id, { ...facts, state: "waiting", code: gate.code, reason: gate.reason.slice(0, 300), waitUntil: until });
    return "waiting";
  }
  // The industry's switch or the stage's box is off (turned off while it waited): not Full auto's lead any more — it stays
  // New for a person.
  if (gate.code !== "industry_auto_off" && gate.code !== "stage_off")
    await prisma.interestedLead.updateMany({ where: { id: lead.id, status: lead.status, industryConfirmedByEmail: null }, data: { status: "needs_review", reason: `Full auto: ${gate.reason}`.slice(0, 300) } });
  await finish(row.id, { ...facts, state: "review", code: gate.code, reason: gate.reason.slice(0, 300), finishedAt: now });
  // A template that is no longer approved pauses Full auto (when Meta was asked now, right before sending).
  if (fresh && gate.code === "template_not_approved") await pauseFullAuto(`A template is no longer approved in Meta (${gate.reason})`.slice(0, 300), null, now);
  return "review";
}

/** Why Full auto must not queue anything now (stopped, mode changed, paused), read fresh; null = it may. */
async function haltReason(): Promise<string | null> {
  const s = await prisma.interestedLeadSettings.findUnique({ where: { id: SETTINGS_ID } });
  if (!s || effectiveMode(s) !== "full_auto") return "Full auto was stopped (Stop all now or a mode change)";
  if (s.pausedAt) return `Full auto is paused (${s.pausedReason ?? "no reason given"})`;
  return null;
}

/**
 * Hand ONE message to the existing WhatsApp queue, through the same separate sender as a person's send. The lead is
 * claimed first (status New → sending), so a person's click meanwhile can't send it twice.
 */
async function queueAuto(lead: InterestedLead, e: Evaluation, row: InterestedLeadAuto, facts: Partial<InterestedLeadAuto>, s: InterestedLeadSettings, now: Date): Promise<AutoState> {
  const copy = e.copy!;
  const attempt = lead.sendAttempts + 1;
  const { count } = await prisma.interestedLead.updateMany({
    // The status it was read with, and no industry chosen by a person meanwhile.
    where: { id: lead.id, status: lead.status, deletedAt: null, industryConfirmedByEmail: null },
    data: { ...(e.consent?.extra ?? {}), status: "sending", templateId: copy.sourceTemplateId, copyId: copy.id, listingId: e.listing?.id ?? null, sentVia: "auto", sendAttempts: attempt, reason: null, result: "queued" },
  });
  if (!count) {
    await finish(row.id, { ...facts, state: "review", code: null, reason: "A person handled this lead meanwhile", finishedAt: now });
    return "review";
  }
  const send = await prisma.interestedLeadSend.create({
    data: { leadId: lead.id, attempt, via: "auto", templateId: copy.sourceTemplateId, copyId: copy.id, listingId: e.listing?.id ?? null, status: "queued", createdByEmail: null },
  });
  // One message per call: the call's own WhatsApp drafts in Send Queue can't be approved from here on; one a person
  // already approved stops this message (draftGuard.ts).
  const held = await holdDrafts(lead);
  // Kill switch: Stop all now, a mode change or a pause since this tick began → nothing is queued (read fresh, right
  // before the queue). The lead is a person's again, with its attempt not used.
  const halt = (await haltReason()) ?? (held.approved ? DRAFT_APPROVED : null);
  if (halt) {
    await releaseDrafts(held);
    const why = `Not sent: ${halt}`.slice(0, 300);
    await prisma.interestedLeadSend.update({ where: { id: send.id }, data: { status: "cancelled", error: halt.slice(0, 500) } });
    await prisma.interestedLead.updateMany({ where: { id: lead.id, status: "sending" }, data: { status: "needs_review", sentVia: null, sendAttempts: lead.sendAttempts, reason: why, result: null } });
    await finish(row.id, { ...facts, state: "review", code: halt === DRAFT_APPROVED ? "followup_approved" : "stopped", reason: why, finishedAt: now });
    return "review";
  }
  let batchId: string;
  try {
    const name = [e.recipient.firstName, e.recipient.lastName].filter(Boolean).join(" ") || null;
    batchId = await followUpDeps().createBatch({
      templateId: copy.sourceTemplateId,
      phone: lead.waPhone!,
      whatsappContactId: e.recipient.whatsappContactId,
      name,
      businessName: e.recipient.businessName,
      body: e.body ?? "",
      placeholders: stringList(copy.placeholders),
      values: e.values,
    });
    const item = await prisma.whatsAppSend.findFirst({ where: { batchId }, select: { id: true } });
    await prisma.interestedLeadSend.update({ where: { id: send.id }, data: { batchId, whatsappSendId: item?.id ?? null } });
    await prisma.interestedLead.update({ where: { id: lead.id }, data: { whatsappSendId: item?.id ?? null } });
    // Stopped while the message was being queued (Stop all now's own cancel may have run before it existed): cancelled
    // here while it still waits in the queue. A message the worker already took finishes, as with Stop all now.
    const late = await haltReason();
    if (late && (await cancelSendIfWaiting(await latestSend(lead.id), late))) {
      await releaseDrafts(held);
      const why = `Not sent: ${late}`.slice(0, 300);
      await prisma.interestedLead.updateMany({ where: { id: lead.id, status: "sending" }, data: { status: "needs_review", reason: why, result: null } });
      await finish(row.id, { ...facts, state: "review", code: "stopped", reason: why, sendId: send.id, finishedAt: now });
      return "review";
    }
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 250);
    await prisma.interestedLeadSend.update({ where: { id: send.id }, data: { status: "failed", error: msg } });
    await releaseDrafts(held);
    logger.warn({ leadId: lead.id, err: msg }, "interested leads: Full auto — the WhatsApp queue refused the message");
    if (row.attempts < 1) {
      // The queue refused (nothing reached Meta): ONE retry, a minute later.
      await prisma.interestedLead.updateMany({ where: { id: lead.id, status: "sending" }, data: { status: lead.status, sentVia: null, result: null, reason: `Full auto: the WhatsApp queue refused the message (${msg}); retried once`.slice(0, 300) } });
      await finish(row.id, { ...facts, state: "waiting", attempts: row.attempts + 1, code: "queue_refused", reason: `The WhatsApp queue refused the message: ${msg}`.slice(0, 300), waitUntil: new Date(now.getTime() + AUTO_RETRY_MS) });
      return "waiting";
    }
    await prisma.interestedLead.updateMany({ where: { id: lead.id, status: "sending" }, data: { status: "failed", reason: `Could not queue the message: ${msg}`.slice(0, 300), result: "failed" } });
    await finish(row.id, { ...facts, state: "failed", attempts: row.attempts + 1, code: "queue_refused", reason: `The WhatsApp queue refused the message twice: ${msg}`.slice(0, 300), finishedAt: now });
    await logEvent({ type: "auto_failed", leadId: lead.id, newValue: copy.name.slice(0, 64), detail: `${numberOf(lead)}: the WhatsApp queue refused the message twice: ${msg}` });
    return "failed";
  }
  await noteHeldDrafts(held).catch((err) => logger.warn({ leadId: lead.id, err: err instanceof Error ? err.message : String(err) }, "interested leads: the cancelled drafts could not be noted on the timeline"));
  const gap = s.gapMinSec + deps().rand() * Math.max(0, s.gapMaxSec - s.gapMinSec);
  await prisma.interestedLeadSettings.update({ where: { id: SETTINGS_ID }, data: { nextAutoSendAt: new Date(now.getTime() + gap * 1000) } });
  await finish(row.id, { ...facts, state: "sent", code: null, reason: null, sendId: send.id, finishedAt: now });
  await logEvent({
    type: "auto_sent",
    leadId: lead.id,
    newValue: copy.name.slice(0, 64),
    detail: `${numberOf(lead)} — attempt ${attempt}; confidence ${lead.confidence?.toFixed(2) ?? "?"} ≥ ${String(facts.threshold)}${e.listing ? `; listing ${e.listing.title}` : ""}${facts.defaultUsed ? `; default message (${facts.defaultUsed})` : ""}${isInterestedLead(lead) ? "" : `; ${stageLabel(leadStage(lead))}`}${s.testMode ? "; test mode (allowlisted)" : ""}`,
  });
  await noteEarlier("whatsapp", lead, batchId);
  // As with a person's send: the lead is qualified (by the AI) and in WhatsApp Contacts, tagged. Not when the call and the
  // contact record name different industries (0058): the tag would be a guess.
  // 0067: a lead of another call stage is not an interested one: no "Interested" tag.
  if (lead.matchedBy !== "stated_conflict" && isInterestedLead(lead)) await qualifyLead(lead.id, "ai", null, now).catch((err) => logger.warn({ leadId: lead.id, err: err instanceof Error ? err.message : String(err) }, "interested leads: Full auto — move to WhatsApp Contacts failed"));
  return "sent";
}

/** Full auto's messages today (in the settings' time zone), cancelled ones not counted. */
export async function autoSentTodayCount(s: InterestedLeadSettings, now: Date): Promise<number> {
  return prisma.interestedLeadSend.count({ where: { via: "auto", createdAt: { gte: startOfTodayIn(s.timezone, now) }, status: { not: "cancelled" } } });
}

/** A claim older than 10 minutes: the worker stopped mid-way. Never sent again: the lead goes to Needs review. */
async function recoverStaleClaims(now: Date) {
  const stale = await prisma.interestedLeadAuto.findMany({ where: { state: "claimed", claimedAt: { lt: new Date(now.getTime() - AUTO_CLAIM_STALE_MS) } }, take: 50 });
  for (const row of stale) {
    const lead = await prisma.interestedLead.findUnique({ where: { id: row.leadId } });
    // It reached the queue before the stop: it is followed like any sent message.
    if (lead?.sentVia === "auto" && lead.status !== "new") {
      const send = await latestSend(lead.id);
      await prisma.interestedLeadAuto.updateMany({ where: { id: row.id, state: "claimed" }, data: { state: "sent", sendId: send?.id ?? null, finishedAt: now } });
      continue;
    }
    const { count } = await prisma.interestedLeadAuto.updateMany({
      where: { id: row.id, state: "claimed" },
      data: { state: "interrupted", reason: "Auto-send interrupted: check before sending", finishedAt: now },
    });
    if (count && lead) {
      await prisma.interestedLead.updateMany({ where: { id: lead.id, status: { in: ["new", "needs_review"] } }, data: { status: "needs_review", reason: "Auto-send interrupted: check before sending" } });
      logger.warn({ leadId: lead.id }, "interested leads: Full auto claim interrupted — lead moved to Needs review, never resent");
    }
  }
}

/* ================================================================== auto-pause */

/** The latest admin resume (or the moment Full auto was chosen): pause counts start from there. */
async function countFrom(s: InterestedLeadSettings, now: Date): Promise<Date> {
  const resumed = await prisma.interestedLeadEvent.findFirst({ where: { type: "auto_resumed" }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  return new Date(Math.max(now.getTime() - 24 * 3_600_000, s.autoFromAt?.getTime() ?? 0, resumed?.createdAt.getTime() ?? 0));
}

/**
 * Whether Full auto must pause (a reason) or send nothing this tick (wait), checked before any send:
 *   opt-outs   ≥ 30 auto messages in the last 24 h (since the last resume) and the share opted out above the setting
 *   failures   the last N auto messages (N = failurePauseCount) all failed
 *   templates  every 15 minutes, Meta asked now about each approved copy of an auto industry: one not approved → pause,
 *              unless the default message goes instead (0065). The default messages are asked about too: one that lost
 *              its approval is marked (Templates tab) and counts as no default message, without a pause
 *   quality    Meta's quality rating YELLOW or RED → pause; unreadable / unknown → wait (nothing sent, no pause)
 */
export async function pauseCheck(s: InterestedLeadSettings, now: Date, autoIndustryIds: string[]): Promise<{ pause?: string; wait?: string; code?: HoldCode; detail?: string }> {
  const since = await countFrom(s, now);
  const sends = await prisma.interestedLeadSend.findMany({
    where: { via: "auto", createdAt: { gte: since }, status: { not: "cancelled" } },
    orderBy: { createdAt: "desc" },
    select: { leadId: true, status: true, optedOutAt: true },
  });
  if (sends.length >= OPT_OUT_PAUSE_MIN_SENDS) {
    const flagged = new Set(
      (await prisma.interestedLeadAuto.findMany({ where: { feedback: "opted_out", leadId: { in: sends.map((x) => x.leadId) } }, select: { leadId: true } })).map((r) => r.leadId),
    );
    const opted = sends.filter((x) => x.optedOutAt || flagged.has(x.leadId)).length;
    const pct = (opted / sends.length) * 100;
    if (pct > s.optOutPausePct)
      return { pause: `Opt-out rate ${pct.toFixed(1)}% (${opted} of ${sends.length} auto messages since ${since.toISOString()}) is above ${s.optOutPausePct}%` };
  }
  const finished = sends.filter((x) => ["sent", "delivered", "read", "failed", "skipped"].includes(x.status)).slice(0, s.failurePauseCount);
  if (finished.length >= s.failurePauseCount && finished.every((x) => x.status === "failed" || x.status === "skipped"))
    return { pause: `The last ${s.failurePauseCount} auto messages all failed` };

  const missingOn = !!defaultOnSince(s, "whatsapp", "missing");
  const defaultIds = missingOn || defaultOnSince(s, "whatsapp", "unclear") ? Object.values(waDefaultIds(s)) : [];
  if ((autoIndustryIds.length || defaultIds.length) && now.getTime() - lastTemplateSweep >= TEMPLATE_RECHECK_MS) {
    const defaults = defaultIds.length ? await prisma.followUpTemplateCopy.findMany({ where: { id: { in: defaultIds }, approvalStatus: "approved" } }) : [];
    const own = autoIndustryIds.length ? await prisma.followUpTemplateCopy.findMany({ where: { industryId: { in: autoIndustryIds }, approvalStatus: "approved" } }) : [];
    let refreshed = false;
    // The defaults first: whether one can stand in for an industry's template is known by then.
    for (const c of [...defaults, ...own]) {
      const check = await templateCheck(c.sourceTemplateId, !refreshed);
      refreshed = true;
      if (!check.checked) return { wait: `Meta could not be asked whether the templates are still approved (${check.detail}): nothing sent, retried next tick`, code: "templates_unchecked", detail: check.detail };
      if (!check.approved) {
        await prisma.followUpTemplateCopy.update({ where: { id: c.id }, data: { approvalStatus: "not_approved", approvalDetail: check.detail.slice(0, 300) || null, approvalCheckedAt: now } });
        if (c.kind === "company" || (missingOn && (await waDefault(s, c.language)).copy)) {
          const then = c.kind === "company" ? "the default message" : "its industry gets the default message";
          await logEvent({ type: "catalog_changed", oldValue: "approved", newValue: "not_approved", detail: `“${c.name}” (${then}) is no longer approved in Meta: ${check.detail}` });
          continue;
        }
        return { pause: `Template “${c.name}” is no longer approved in Meta (${check.detail})`.slice(0, 300) };
      }
    }
    lastTemplateSweep = now.getTime();
  }

  const q = await qualityNow(now);
  if (q.rating && (QUALITY_PAUSE as readonly string[]).includes(q.rating)) return { pause: `WhatsApp quality rating is ${q.rating}` };
  if (q.rating !== "GREEN") return { wait: `WhatsApp quality rating can't be read (${q.error ?? q.rating ?? "unknown"}): nothing sent until it reads GREEN`, code: "quality_unreadable", detail: q.error ?? `Meta says ${q.rating ?? "nothing"}` };
  return {};
}

/** Pause Full auto (automatically: actor null; or an admin). Cancels only Full auto's messages still waiting. */
export async function pauseFullAuto(reason: string, actor: Actor | null, now = new Date()): Promise<{ paused: boolean; cancelled: number }> {
  const why = reason.slice(0, 300);
  const { count } = await prisma.interestedLeadSettings.updateMany({ where: { id: SETTINGS_ID, pausedAt: null }, data: { pausedAt: now, pausedReason: why, pausedByEmail: actor?.email ?? null } });
  if (!count) return { paused: false, cancelled: 0 };
  const cancelled = await cancelAutoSends(`Full auto paused: ${why}`);
  await logEvent({ type: "auto_paused", newValue: actor ? "admin" : "automatic", detail: `${why}; ${cancelled} waiting auto message(s) cancelled`, actor });
  logger.warn({ reason: why, cancelled, by: actor?.email ?? "automatic" }, "interested leads: Full auto PAUSED");
  return { paused: true, cancelled };
}

/** Admin only (route): Full auto sends again. Logged with the reason it was paused for. */
export async function resumeFullAuto(actor: Actor) {
  const before = await getSettings();
  if (!before.pausedAt) throw new InterestedLeadsError(409, "Full auto is not paused.");
  await prisma.interestedLeadSettings.updateMany({ where: { id: SETTINGS_ID }, data: { pausedAt: null, pausedReason: null, pausedByEmail: null } });
  lastTemplateSweep = 0; // the templates are asked again before the next send
  quality = null;
  await logEvent({ type: "auto_resumed", oldValue: "paused", newValue: "running", detail: `Resumed; it was paused: ${before.pausedReason ?? ""}`, actor });
  return getSettings();
}

/** Cancel Full auto's messages still QUEUED in the WhatsApp queue; their lead goes to Needs review. Manual ones stay. */
export async function cancelAutoSends(reason: string): Promise<number> {
  const r = reason.slice(0, 300);
  let n = 0;
  for (const lead of await prisma.interestedLead.findMany({ where: { status: "sending", sentVia: "auto" } })) {
    if (await cancelSendIfWaiting(await latestSend(lead.id), r)) {
      await prisma.interestedLead.updateMany({ where: { id: lead.id, status: "sending" }, data: { status: "needs_review", reason: `Not sent: ${r}`.slice(0, 300), result: null } });
      await prisma.interestedLeadAuto.updateMany({ where: { leadId: lead.id, state: "sent" }, data: { state: "review", reason: `Cancelled before sending: ${r}`.slice(0, 300) } });
      n++;
    }
  }
  return n;
}

/** 0067, an admin's "Cancel" on a waiting lead: Full auto never sends it; the lead stays for a person. */
export async function cancelAutoLead(leadId: string, actor: Actor, now = new Date()): Promise<{ cancelled: true }> {
  const n = await cancelWaitingAuto({ leadId }, "cancelled", `Cancelled by ${actor.email}`, now);
  if (!n) throw new InterestedLeadsError(409, "This lead is not waiting for an automatic send any more: reload the page.");
  await logEvent({ type: "auto_cancelled", leadId, oldValue: "waiting", newValue: "cancelled", detail: `Waiting automatic WhatsApp cancelled by ${actor.email}`, actor });
  return { cancelled: true };
}

/* ================================================================== Full auto settings (admin) */

export const allowlistOf = (s: Pick<InterestedLeadSettings, "testAllowlist">): string[] => stringList(s.testAllowlist);

export interface AutoSettingsInput {
  autoDailyCap?: number;
  testMode?: boolean;
  /** Turning test mode OFF needs this (the UI's confirmation). */
  confirmTestModeOff?: boolean;
  testAllowlist?: string[];
  /** 0067: the ticked call stages, all of them. Turning one ON needs confirmStages (the UI's confirmation). */
  stages?: string[];
  confirmStages?: boolean;
  /** 0067: the random delay before an automatic send, in seconds. */
  randomDelayEnabled?: boolean;
  randomDelayMinSec?: number;
  randomDelayMaxSec?: number;
}

/** The allowlist as WhatsApp numbers (digits, country code first), or the first problem. */
export function cleanAllowlist(raw: string[]): { numbers: string[]; problem: string | null } {
  const numbers: string[] = [];
  for (const x of raw) {
    if (!x.trim()) continue;
    const n = normalizeWhatsAppPhone(x.trim(), whatsappConfig.defaultCountryCode || "91");
    if (!n || !/^\d{8,15}$/.test(n)) return { numbers: [], problem: `“${maskPhone(x.trim())}” is not a valid WhatsApp number (E.164, e.g. +91…).` };
    if (!numbers.includes(n)) numbers.push(n);
  }
  if (numbers.length > ALLOWLIST_MAX) return { numbers: [], problem: `At most ${ALLOWLIST_MAX} numbers on the allowlist.` };
  return { numbers, problem: null };
}

export async function saveAutoSettings(input: AutoSettingsInput, actor: Actor): Promise<InterestedLeadSettings> {
  const before = await getSettings();
  const data: Record<string, unknown> = { updatedByEmail: actor.email };
  const events: { type: string; oldValue: string; newValue: string; detail?: string }[] = [];
  if (input.autoDailyCap !== undefined) {
    const cap = input.autoDailyCap;
    const { min, max } = LIMITS.autoDailyCap;
    if (!Number.isInteger(cap) || cap < min || cap > max) throw new InterestedLeadsError(400, `The auto daily cap must be a whole number from ${min} to ${max}.`, { autoDailyCap: "range" });
    const limit = await messagingLimit(new Date(), true);
    if (limit.perDay !== null && cap > limit.perDay) throw new InterestedLeadsError(400, `The auto daily cap can't be above WhatsApp's messaging limit (${limit.perDay} a day).`, { autoDailyCap: "above_limit" });
    if (cap !== before.autoDailyCap) {
      data.autoDailyCap = cap;
      events.push({ type: "setting_changed", oldValue: `autoDailyCap: ${before.autoDailyCap}`, newValue: `autoDailyCap: ${cap}` });
    }
  }
  if (input.testAllowlist !== undefined) {
    const a = cleanAllowlist(input.testAllowlist);
    if (a.problem) throw new InterestedLeadsError(400, a.problem, { testAllowlist: "invalid" });
    const old = allowlistOf(before);
    if (JSON.stringify(old) !== JSON.stringify(a.numbers)) {
      data.testAllowlist = a.numbers;
      // Never the numbers themselves in the log: how many, and masked.
      events.push({ type: "setting_changed", oldValue: `allowlist: ${old.length} number(s)`, newValue: `allowlist: ${a.numbers.length} number(s)`, detail: a.numbers.map((n) => maskPhone(`+${n}`)).join(", ") });
    }
  }
  if (input.testMode !== undefined && input.testMode !== before.testMode) {
    if (!input.testMode && input.confirmTestModeOff !== true)
      throw new InterestedLeadsError(400, "Confirm turning test mode off: Full auto will then send to every qualified lead of the auto industries, not only the allowlist.", { confirmTestModeOff: "required" });
    data.testMode = input.testMode;
    events.push({ type: "test_mode_changed", oldValue: before.testMode ? "on" : "off", newValue: input.testMode ? "on" : "off", detail: input.testMode ? "Test mode on: only the allowlisted numbers are sent" : "Test mode OFF (confirmed): every qualified lead of the auto industries can be sent" });
  }
  if (input.stages !== undefined) {
    const wrong = input.stages.find((x) => !isAutoStage(x));
    if (wrong) throw new InterestedLeadsError(400, `“${stageLabel(wrong)}” can't be ticked: it is not a call result that may get a message.`, { stages: "locked" });
    const { value, turnedOn, turnedOff } = nextAutoStages(before, input.stages as AutoStage[], new Date());
    if (turnedOn.length && input.confirmStages !== true)
      throw new InterestedLeadsError(400, `Confirm turning on automatic WhatsApp for ${turnedOn.map(stageLabel).join(", ")}: only calls read from now on are sent, and only with a clear yes to WhatsApp on the call.`, { confirmStages: "required" });
    if (turnedOn.length || turnedOff.length) {
      data.autoStages = value;
      for (const stage of AUTO_STAGES) {
        const on = turnedOn.includes(stage);
        if (!on && !turnedOff.includes(stage)) continue;
        const name = `auto ${stageLabel(stage)}`;
        events.push({ type: "setting_changed", oldValue: `${name}: ${on ? "off" : "on"}`, newValue: `${name}: ${on ? "on" : "off"}`, detail: on ? `Only calls read from now on; test mode is ${before.testMode ? "on" : "OFF"}` : undefined });
      }
    }
  }
  const min = input.randomDelayMinSec ?? before.randomDelayMinSec;
  const max = input.randomDelayMaxSec ?? before.randomDelayMaxSec;
  if (input.randomDelayMinSec !== undefined || input.randomDelayMaxSec !== undefined) {
    const lim = LIMITS.randomDelay;
    if (![min, max].every((x) => Number.isInteger(x) && x >= lim.min && x <= lim.max)) throw new InterestedLeadsError(400, `The random delay must be whole seconds from ${lim.min} to ${lim.max}.`, { randomDelay: "range" });
    if (min > max) throw new InterestedLeadsError(400, "The shortest random delay can't be longer than the longest one.", { randomDelay: "order" });
  }
  for (const [key, to] of [["randomDelayEnabled", input.randomDelayEnabled], ["randomDelayMinSec", input.randomDelayMinSec], ["randomDelayMaxSec", input.randomDelayMaxSec]] as const) {
    if (to === undefined || to === before[key]) continue;
    data[key] = to;
    events.push({ type: "setting_changed", oldValue: `${key}: ${before[key]}`, newValue: `${key}: ${to}` });
  }
  const after = await prisma.interestedLeadSettings.update({ where: { id: SETTINGS_ID }, data });
  for (const ev of events) await logEvent({ ...ev, actor });
  return after;
}
