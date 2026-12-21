// Interested leads — the periodic work, run by the worker every 15 s (queue/interestedLeadsTicker.ts). PHASE 1:
//
//   1. read     finished AI calls (COMPLETED, ended after the mode left Off, settled 2 min) whose outcome or insights
//               say interested → one lead each ("analysing"). Calls are only read: nothing on the call is changed.
//               0067: while Full auto runs, also the calls of the other ticked stages (scanOtherStages). A call that says
//               interested only later (its result was late) is read again within two hours (scanLateInterested).
//   2. analyse  the transcript with the AI (analysis.ts), and save the CONSENT EVIDENCE (the exact transcript lines,
//               the call id and the times). Interested with evidence → "new" (a person clicks Send template). Interested
//               without evidence, an analysis failure or an invalid answer → Needs review. Nothing is ever sent here.
//               A temporary AI error (busy, rate limit, unreachable) is tried again every 2 min for 30 min first.
//   3. shadow   in Shadow mode, the Full auto rules (rules.fullAutoGate) run on each analysed lead and their verdict is
//               LOGGED ("would send / would queue / would review" with the reason). Nothing is sent.
//   4. follow   each message a person sent: its WhatsApp result (sent / delivered / read / failed), replies, opt-outs.
//
// PHASE 2a: a number on this feature's opt-out list never becomes a lead; a lead the AI qualifies (interested + consent
// evidence + confidence ≥ threshold) is moved to WhatsApp Contacts with its "Interested: <field>" tag (contacts.ts);
// an opt-out after a message puts the number on the opt-out list.
//
// CALL FOLLOW-UPS, Phase C: the analysis also reads the topic asked (KOT, HMS, …), the place and the budget; each
// analysed lead is then matched (callFollowups/matching.ts: industry, the AI agent's client, up to 3 listings, the
// template copy) BEFORE it is tagged, and Shadow judges the matched template COPY. Settings' old template map is
// converted once into copies (callFollowups/convert.ts).
//
// PHASE D (0061): 5. Full auto (autoSend.ts) — only while the effective mode is Full auto and it is not paused: sends
// a lead without a click when every rule passes (test mode and the industry switches first), with its auto-pause. Shadow
// and Full auto decide with the SAME function (autoRules.decideForAuto: the 0.85 floor and the extended rules). Off:
// only step 4 runs. Never throws for one bad row: it is logged and the tick moves on.

import { DEFAULT_AI_CALL_LANGUAGE, isInterested, stageForCallResult, startOfTodayIn, type AiCallInterest } from "@dispatch/shared";
import type { AiCallLog, InterestedLead, InterestedLeadSettings } from "@prisma/client";
import { ANALYSE_BATCH, ANALYSIS_RETRY_FOR_MS, ANALYSIS_RETRY_MS, LATE_SCAN_BACK_MS, LATE_SCAN_EVERY_MS, RESULT_FOLLOW_MS, SCAN_BATCH, SCAN_SETTLE_MS, STAGE_SCAN_BACK_MS, STAGE_SCAN_MAX, STOP_HEARD_REASON, stopAutoOptOut } from "../../config/interestedLeads.js";
import { whatsappConfig } from "../../config/whatsapp.js";
import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import { AiError } from "../../services/dataQualityAi.js";
import { normalizeWhatsAppPhone } from "../whatsappPhone.js";
import { analyseTranscript, type Analysis } from "./analysis.js";
import { qualifyLead, suppressedAmong, suppressNumber } from "./contacts.js";
import { deps } from "./deps.js";
import { aiQualifies, evidenceTexts, hasCustomerEvidence, OPT_OUT_ERROR_CODES, resultOf, shadowDecisionOf } from "./rules.js";
import { optOutPhraseIn, type OptOutMatch } from "./optOutPhrases.js";
import { setDoNotCallFromStop } from "./doNotCall.js";
import { effectiveMode, allowedFields, getSettings, latestSend, logEvent, modeOf } from "./store.js";
import { convertTemplateMapOnce } from "../callFollowups/convert.js";
import { matchLead } from "../callFollowups/matching.js";
import { refreshPendingCopies } from "../callFollowups/catalog.js";
import { runDueFollowUps } from "../callFollowups/schedule.js";
import { emailTick } from "../emailFollowups/tick.js";
import { autoSendTick } from "./autoSend.js";
import { LATE_NOTE, LATE_TEXT, noteNotSent, noteWhatsAppPassedBy } from "./autoTimeline.js";
import { autoStagesOf, callProblem, FINISHED, isInterestedLead, leadBox, noResultYet, type AutoStage } from "./stages.js";
import { cancelPersonStopped } from "./waiting.js";
import { trackHold } from "./holds.js";
import { sweepLateDrafts } from "./draftGuard.js";
import { decideForAuto } from "./autoRules.js";

const DECLINED = new Set(["not_interested", "do_not_call", "wrong_person"]);

export interface TickSummary {
  mode: string;
  scanned: number;
  created: number;
  analysed: number;
  shadowDecisions: number;
  synced: number;
  /** Phase D: messages Full auto handed to the queue this tick (0 or 1), and why it held back (paused, quality…). */
  autoSent: number;
  autoHeld: string | null;
  /** 0063: scheduled WhatsApp follow-ups handed over this tick (0 or 1), and emails (scheduled and automatic). */
  scheduledSent: number;
  emailSent: number;
}

export async function interestedLeadsTick(now = new Date()): Promise<TickSummary> {
  const sum: TickSummary = { mode: "off", scanned: 0, created: 0, analysed: 0, shadowDecisions: 0, synced: 0, autoSent: 0, autoHeld: null, scheduledSent: 0, emailSent: 0 };
  const s = await getSettings();
  sum.mode = effectiveMode(s);
  if (!s.templateMapConvertedAt) await convertTemplateMapOnce(); // Phase C, once; never throws
  // 0063: with WhatsApp Off, calls are still read while automatic EMAIL is on (it needs the industry of each call).
  if (modeOf(s) !== "off" || s.emailAutoEnabled) {
    Object.assign(sum, await scanCalls(s, now));
    Object.assign(sum, await analysePending(now));
  }
  sum.synced = await syncResults(now);
  if (modeOf(s) !== "off") await step("the templates waiting for approval could not be checked", () => refreshPendingCopies(now));
  // 0067: before anything goes out: a customer a person closed since the call gets no waiting message.
  if (modeOf(s) !== "off") await step("waiting messages of closed customers could not be cancelled", () => cancelPersonStopped(now));
  // 0063: what a person scheduled goes first, then Full auto (they share the gap between messages).
  await step("scheduled follow-ups failed this tick", async () => void (sum.scheduledSent = (await runDueFollowUps(now)).sent));
  if (effectiveMode(s) === "full_auto") {
    await step("WhatsApp drafts of calls already answered automatically could not be cancelled", () => sweepLateDrafts(now));
    try {
      const r = await autoSendTick(now);
      sum.autoSent = r.sent;
      sum.autoHeld = r.held;
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, "interested leads: Full auto step failed — nothing more sent this tick");
    }
  } else await trackHold("whatsapp", null);
  await step("email follow-ups failed this tick", async () => void (sum.emailSent = (await emailTick(now)).sent));
  return sum;
}

/** One part of the tick on its own: its failure is logged and never stops the others. */
async function step(what: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, `interested leads: ${what}`);
  }
}

/* ------------------------------------------------------------------ 1. read finished calls */

export async function callLanguage(runId: string): Promise<string> {
  const pinned = await prisma.aiCallRunFlow.findUnique({ where: { runId }, select: { flowVersion: { select: { flow: { select: { language: true } } } } } }).catch(() => null);
  return pinned?.flowVersion?.flow?.language ?? DEFAULT_AI_CALL_LANGUAGE;
}

export function looksInterested(outcome: string | null, insights: unknown): boolean {
  if (outcome && DECLINED.has(outcome)) return false;
  if (outcome === "interested") return true;
  const interest = insights && typeof insights === "object" && !Array.isArray(insights) ? (insights as { interest?: AiCallInterest }).interest : undefined;
  return isInterested(interest);
}

async function scanCalls(s: InterestedLeadSettings, now: Date): Promise<{ scanned: number; created: number }> {
  const from = [s.scanFrom, s.scanCursor].filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0];
  if (!from) {
    await prisma.interestedLeadSettings.update({ where: { id: s.id }, data: { scanFrom: now, scanCursor: now } });
    return { scanned: 0, created: 0 };
  }
  const logs = await prisma.aiCallLog.findMany({
    where: { status: "COMPLETED", endedAt: { gt: from, lte: new Date(now.getTime() - SCAN_SETTLE_MS) } },
    orderBy: { endedAt: "asc" },
    take: SCAN_BATCH,
    select: { id: true, runId: true, phone: true, customerName: true, outcome: true, insights: true, startedAt: true, endedAt: true },
  });
  let created = (await addInterested(logs, now)).length;
  const last = logs[logs.length - 1]?.endedAt;
  if (last) await prisma.interestedLeadSettings.update({ where: { id: s.id }, data: { scanCursor: last } });
  await step("late results could not be read again", async () => void (created += await scanLateInterested(s, now)));
  if (effectiveMode(s) === "full_auto") await step("the calls of the other ticked stages could not be read", async () => void (created += await scanOtherStages(s, now)));
  return { scanned: logs.length, created };
}

type CallRow = Pick<AiCallLog, "id" | "runId" | "phone" | "customerName" | "outcome" | "insights" | "startedAt" | "endedAt">;

/** A lead for each of these calls that is Interested, unless it has one (deleted ones too) or its number opted out. */
async function addInterested(logs: CallRow[], now: Date): Promise<string[]> {
  const created: string[] = [];
  const waOf = (phone: string) => normalizeWhatsAppPhone(phone, whatsappConfig.defaultCountryCode);
  const suppressed = await suppressedAmong(logs.map((l) => waOf(l.phone)));
  const dnc = logs.length ? await doNotCallSet(now) : new Set<string>();
  for (const log of logs) {
    if (!looksInterested(log.outcome, log.insights)) continue;
    const wa = waOf(log.phone);
    if (wa && suppressed.has(wa)) continue; // on the opt-out list: never a lead
    if (dnc.has(log.phone) || (wa && dnc.has(`+${wa}`))) continue; // on the do-not-contact / unsubscribe lists: never a lead
    try {
      // A lead for this call exists — deleted ones too (0059 soft delete: the row stays), so a call is never re-added.
      const exists = await prisma.interestedLead.findUnique({ where: { callLogId: log.id }, select: { id: true } });
      if (exists) continue;
      const lead = await prisma.interestedLead.create({
        data: {
          callLogId: log.id,
          phone: log.phone,
          waPhone: wa,
          customerName: log.customerName?.slice(0, 160) ?? null,
          language: await callLanguage(log.runId),
          callDate: log.startedAt ?? log.endedAt ?? now,
          callOutcome: log.outcome,
          status: "analysing",
        },
      });
      created.push(lead.id);
    } catch (err) {
      if ((err as { code?: string })?.code !== "P2002") logger.warn({ logId: log.id, err: err instanceof Error ? err.message : String(err) }, "interested leads: could not add a lead");
    }
  }
  return created;
}

/**
 * From when an Interested call may still be read late: the last LATE_SCAN_BACK_MS, and only calls that ended after every
 * switch that could send them was turned ON (Auto WhatsApp with its Interested box and default message, Auto Email with
 * its default message). So a late lead gets nothing it would not have got had its result been there at the first reading.
 * Null while neither channel sends automatically.
 */
export function lateFrom(s: InterestedLeadSettings, now: Date): Date | null {
  const whatsapp = effectiveMode(s) === "full_auto" && s.autoFromAt ? [s.autoFromAt, autoStagesOf(s).get("INTERESTED"), s.waDefaultMissingFromAt, s.waDefaultUnclearFromAt] : null;
  const email = s.emailAutoEnabled && s.emailAutoFromAt ? [s.emailAutoFromAt, s.emailDefaultMissingFromAt, s.emailDefaultUnclearFromAt] : null;
  if (!whatsapp && !email) return null;
  return new Date(Math.max(now.getTime() - LATE_SCAN_BACK_MS, ...[s.scanFrom, ...(whatsapp ?? []), ...(email ?? [])].map((d) => d?.getTime() ?? 0)));
}

/** The call's row changed after the moment its first reading starts. */
export const cameLate = (log: Pick<AiCallLog, "endedAt" | "updatedAt">) => !!log.endedAt && log.updatedAt.getTime() > log.endedAt.getTime() + SCAN_SETTLE_MS;

let lastLateScan = 0;

/**
 * The calls the first reading already passed, without a lead, that say Interested only now (their result or insights came
 * late). A call whose lead a person deleted keeps its row, so it is never added again. The new lead is read and checked
 * like any other.
 */
async function scanLateInterested(s: InterestedLeadSettings, now: Date): Promise<number> {
  const from = lateFrom(s, now);
  if (!from || !s.scanCursor || now.getTime() - lastLateScan < LATE_SCAN_EVERY_MS) return 0;
  lastLateScan = now.getTime();
  const logs = (
    await prisma.aiCallLog.findMany({
      where: { status: "COMPLETED", endedAt: { gt: from, lte: s.scanCursor } },
      orderBy: { endedAt: "desc" },
      take: STAGE_SCAN_MAX,
      select: { id: true, runId: true, phone: true, customerName: true, outcome: true, insights: true, startedAt: true, endedAt: true, updatedAt: true },
    })
    // Written after the first reading could have seen it. A call that said Interested then was left out for a reason (the
    // opt-out lists): it stays out, also when its number is taken off the list since.
  ).filter((l) => looksInterested(l.outcome, l.insights) && cameLate(l));
  if (!logs.length) return 0;
  const have = new Set((await prisma.interestedLead.findMany({ where: { callLogId: { in: logs.map((l) => l.id) } }, select: { callLogId: true } })).map((l) => l.callLogId));
  const ids = await addInterested(logs.filter((l) => !have.has(l.id)).slice(0, SCAN_BATCH), now);
  for (const leadId of ids) await logEvent({ type: LATE_NOTE, leadId, detail: LATE_TEXT });
  return ids.length;
}

/**
 * 0067: calls that ended in another ticked stage (Follow-up needed, Callback requested, …), only while Full auto runs and
 * only those that ended after the box was turned ON. The AI reads them like an Interested call. A call nobody spoke on, a
 * customer who hung up without speaking and a wrong person are closed at once with that reason, without asking the AI. A
 * call without a result yet is looked at again next tick.
 */
async function scanOtherStages(s: InterestedLeadSettings, now: Date): Promise<number> {
  const on = new Map([...autoStagesOf(s)].filter((x): x is [AutoStage, Date] => x[0] !== "INTERESTED" && !!x[1]));
  if (!on.size || !s.autoFromAt) return 0;
  const from = Math.max(Math.min(...[...on.values()].map((d) => d.getTime())), s.autoFromAt.getTime(), now.getTime() - STAGE_SCAN_BACK_MS);
  const logs = (
    await prisma.aiCallLog.findMany({
      where: { status: { in: [...FINISHED] }, endedAt: { gt: new Date(from), lte: new Date(now.getTime() - SCAN_SETTLE_MS) } },
      orderBy: { endedAt: "asc" },
      take: STAGE_SCAN_MAX,
      select: { id: true, runId: true, phone: true, customerName: true, status: true, outcome: true, insights: true, startedAt: true, endedAt: true },
    })
  )
    .map((log) => ({ ...log, stage: stageForCallResult(log.status, log.outcome) }))
    // An interested call is step 1's, whatever its stage.
    .filter((log) => !noResultYet(log) && !(log.status === "COMPLETED" && looksInterested(log.outcome, log.insights)) && log.endedAt! > (on.get(log.stage as AutoStage) ?? now));
  if (!logs.length) return 0;
  const have = new Set((await prisma.interestedLead.findMany({ where: { callLogId: { in: logs.map((l) => l.id) } }, select: { callLogId: true } })).map((l) => l.callLogId));
  const fresh = logs.filter((l) => !have.has(l.id)).slice(0, SCAN_BATCH);
  if (!fresh.length) return 0;
  const waOf = (phone: string) => normalizeWhatsAppPhone(phone, whatsappConfig.defaultCountryCode);
  const suppressed = await suppressedAmong(fresh.map((l) => waOf(l.phone)));
  const dnc = await doNotCallSet(now);
  let created = 0;
  for (const log of fresh) {
    const wa = waOf(log.phone);
    if ((wa && (suppressed.has(wa) || dnc.has(`+${wa}`))) || dnc.has(log.phone)) continue; // never a lead, as in step 1
    const problem = callProblem(log.stage, log.outcome);
    try {
      const lead = await prisma.interestedLead.create({
        data: {
          callLogId: log.id,
          phone: log.phone,
          waPhone: wa,
          customerName: log.customerName?.slice(0, 160) ?? null,
          language: await callLanguage(log.runId),
          callDate: log.startedAt ?? log.endedAt ?? now,
          callOutcome: log.outcome,
          stage: log.stage,
          ...(problem ? { status: "dismissed", reason: problem.reason } : { status: "analysing" }),
        },
      });
      created++;
      if (problem) await noteNotSent("whatsapp", lead.id, problem.reason);
    } catch (err) {
      if ((err as { code?: string })?.code !== "P2002") logger.warn({ logId: log.id, err: err instanceof Error ? err.message : String(err) }, "interested leads: could not add a lead of another stage");
    }
  }
  return created;
}

/* ------------------------------------------------------------------ 2. analyse (+ consent evidence) */

/**
 * 0058: log the stop request. With INTERESTED_LEADS_STOP_AUTO_OPTOUT on: the number goes on the opt-out list (only with a
 * WhatsApp number) AND the call's AI Call Customer is set to Do not call (doNotCall.ts), which blocks AI calls and
 * "Call again". Off: only flagged for a person. Each write is tried on its own; a failure is logged as what it is and the
 * lead stays in Needs review, flagged (it already is: nextStatus put it there), so a person can do it by hand.
 */
async function stopRequestOnCall(lead: InterestedLead, line: string | null, now: Date) {
  const on = stopAutoOptOut();
  const auto = on && !!lead.waPhone;
  await logEvent({
    type: "stop_request",
    leadId: lead.id,
    newValue: auto ? "opted_out" : "flagged",
    detail: `${auto ? "Put on the opt-out list automatically" : "Flagged for a person to confirm"}: “${line ?? ""}”`.slice(0, 500),
  });
  const failed = async (what: "optout_failed" | "dnc_failed", message: string, err: unknown) => {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 250);
    logger.warn({ leadId: lead.id, err: msg }, message);
    await logEvent({ type: "stop_request", leadId: lead.id, newValue: what, detail: `${message}: ${msg}`.slice(0, 500) }).catch(() => undefined);
  };
  if (auto) {
    try {
      await suppressNumber(
        { phone: lead.waPhone!, reason: "opted_out", leadId: lead.id, note: `Asked on the call not to be contacted: “${line ?? ""}”`, actor: null, source: "stop request on the call" },
        now,
      );
    } catch (err) {
      await failed("optout_failed", "interested leads: stop request on the call — opt-out write failed; lead stays in Needs review (flagged), a person must use Add to opt-out", err);
    }
  }
  if (on) {
    try {
      await setDoNotCallFromStop(lead, line, now);
    } catch (err) {
      await failed("dnc_failed", "interested leads: stop request on the call — Do not call not set; lead stays in Needs review (flagged), a person must use Mark Do not call", err);
    }
  }
}

export const DECLINED_REASON = "Declined WhatsApp on the call";
export const CONSENT_UNTIED_REASON = "The customer's yes is not an answer to a WhatsApp question: check the call";
export const stopFlagReason = (line: string | null) =>
  `Asked not to be contacted on the call${line ? `: “${line}”` : ""}. Confirm it with “Add to opt-out”.`;

/**
 * Where an analysed lead goes. Interested needs consent AND its evidence to wait for a click; else Needs review.
 * 0058: a verified stop request on the call → Needs review, flagged for a person (INTERESTED_LEADS_STOP_AUTO_OPTOUT on:
 * the opt-out list right after, which dismisses it); a plain "no" to WhatsApp → Dismissed, and NEVER the opt-out list
 * (a later call where the customer agrees makes a new lead).
 * 0067: on a call of another stage consent and its evidence decide, not the interest. Without them nobody can send it (no
 * person may confirm consent there), so one the worker read is closed with its reason instead of filling Needs review;
 * one a person added stays in Needs review, where they look for it.
 */
function nextStatus(a: Analysis, lead: Pick<InterestedLead, "stage" | "addedByEmail">): { status: string; reason: string | null } {
  const interestedLead = isInterestedLead(lead);
  const held = interestedLead || lead.addedByEmail ? "needs_review" : "dismissed";
  if (a.stopRequested) return { status: "needs_review", reason: stopFlagReason(a.stopLine).slice(0, 300) };
  if (interestedLead && !a.interested) return { status: "not_interested", reason: "The analysis did not find clear interest" };
  if (a.stopUnverified)
    return { status: "needs_review", reason: `${STOP_HEARD_REASON}, but its quoted line is not in the transcript: check the call` };
  if (a.whatsappDeclined === true && !a.whatsappConsent) return { status: "dismissed", reason: DECLINED_REASON };
  if (!a.whatsappConsent) return { status: held, reason: "No clear WhatsApp consent on the call" };
  if (a.consentUntied) return { status: held, reason: CONSENT_UNTIED_REASON };
  if (!hasCustomerEvidence(a.evidence)) return { status: held, reason: "No consent evidence: the AI's quoted consent lines were not found in the transcript" };
  return { status: "new", reason: null };
}

async function analysePending(now: Date): Promise<{ analysed: number; shadowDecisions: number }> {
  // 0059: a deleted lead is never analysed (restored, it is picked up again). A lead whose analysis hit a temporary AI
  // error (analysedAt = that try) waits ANALYSIS_RETRY_MS before the next try.
  const pending = await prisma.interestedLead.findMany({
    where: { status: "analysing", deletedAt: null, OR: [{ analysedAt: null }, { analysedAt: { lte: new Date(now.getTime() - ANALYSIS_RETRY_MS) } }] },
    // 0067: the Interested calls first, then the other stages, then what a person added (NULL sorts first).
    orderBy: [{ addedByEmail: "asc" }, { stage: "asc" }, { createdAt: "asc" }],
    take: ANALYSE_BATCH,
  });
  let analysed = 0;
  let shadowDecisions = 0;
  for (const lead of pending) {
    const s = await getSettings(); // fresh: a mode change or Stop all now applies to the next lead at once
    const fields = await allowedFields(s);
    try {
      const log = await prisma.aiCallLog.findUnique({ where: { id: lead.callLogId }, select: { transcript: true, providerCallId: true, voiceCallId: true, endedAt: true } });
      const a = await analyseTranscript((p) => deps().generate(p), log?.transcript ?? null, fields, lead.language, isInterestedLead(lead));
      const evidence = hasCustomerEvidence(a.evidence)
        ? {
            consentLines: evidenceTexts(a.evidence),
            consentCallId: log?.providerCallId ?? log?.voiceCallId ?? lead.callLogId,
            consentAt: log?.endedAt ?? lead.callDate,
            consentSavedAt: now,
            consentSource: "ai",
          }
        : {};
      const next = nextStatus(a, lead);
      // Only an Interested call makes an interested lead: tagged and counted as qualified by the AI.
      const qualified = isInterestedLead(lead) && next.status === "new" && aiQualifies({ ...a, hasEvidence: hasCustomerEvidence(a.evidence) }, s.confidenceThreshold);
      const data = {
        interested: a.interested,
        whatsappConsent: a.whatsappConsent,
        confidence: a.confidence,
        field: a.field,
        snippet: a.snippet,
        topic: a.topic,
        locationHint: a.location,
        budgetHint: a.budget,
        whatsappDeclined: a.whatsappDeclined,
        stopRequested: a.stopRequested,
        stopLine: a.stopLine,
        statedBusiness: a.statedBusiness,
        industryConfidence: a.industryConfidence,
        transcriptComment: a.summary,
        analysisError: null,
        analysedAt: now,
        ...evidence,
        ...next,
        ...(qualified ? { qualifiedAt: now, qualifiedBy: "ai" } : {}),
      };
      const { count } = await prisma.interestedLead.updateMany({ where: { id: lead.id, status: "analysing" }, data });
      // 0058: a stop request on the call — flagged for a person, or (switch on) straight onto the opt-out list.
      if (count && a.stopRequested) await stopRequestOnCall(lead, a.stopLine, now);
      // Phase C: industry, client, listing suggestions and template copy — before the tag, which carries the industry.
      // 0063: also for an interested customer who said no to WhatsApp (dismissed here): Email follow-ups needs the industry.
      const matched = count && (isInterestedLead(lead) ? a.interested : next.status !== "dismissed") ? await matchLead(lead.id, now) : null;
      // 0058: the call names a different industry than the contact record: a person checks first — not tagged, not
      // counted as qualified by the AI.
      if (count && qualified && matched?.conflict) {
        await prisma.interestedLead.updateMany({ where: { id: lead.id, qualifiedBy: "ai" }, data: { qualifiedAt: null, qualifiedBy: null } });
      }
      // Phase 2a: a real interested lead goes to WhatsApp Contacts (tagged). Its failure never stops the analysis.
      if (count && qualified && !matched?.conflict) {
        await qualifyLead(lead.id, "ai", null, now, await doNotCallSet(now)).catch((err) =>
          logger.warn({ leadId: lead.id, err: err instanceof Error ? err.message : String(err) }, "interested leads: move to WhatsApp Contacts failed"),
        );
      }
    } catch (err) {
      // The AI failed, was unreachable or answered something invalid: never sent, a person decides.
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 250);
      // A temporary AI error (busy, rate limit, unreachable): the lead stays "analysing" and is tried again shortly, for
      // ANALYSIS_RETRY_FOR_MS after it was made. Nothing else is saved; Shadow skips a lead that is still analysing.
      if (isTemporaryAiError(err) && now.getTime() - lead.createdAt.getTime() < ANALYSIS_RETRY_FOR_MS) {
        const { count } = await prisma.interestedLead.updateMany({ where: { id: lead.id, status: "analysing" }, data: { analysisError: msg, analysedAt: now } });
        if (count) {
          logger.warn({ leadId: lead.id, err: msg }, "interested leads: the AI is busy or unreachable — the analysis is tried again in 2 minutes");
          continue;
        }
      }
      const { count } = await prisma.interestedLead.updateMany({
        where: { id: lead.id, status: "analysing" },
        data: { status: "needs_review", analysisError: msg, analysedAt: now, reason: `Analysis failed: ${msg}`.slice(0, 300) },
      });
      // The lead had already left "analysing" (its result was saved): a later step failed, and the lead kept its status.
      if (count) logger.warn({ leadId: lead.id, err: msg }, "interested leads: analysis failed — lead moved to Needs review");
      else logger.warn({ leadId: lead.id, err: msg }, "interested leads: a step after the analysis failed — the lead kept the status the analysis gave it");
    }
    analysed++;
    await step("why Full auto passes a lead by could not be logged", () => noteWhatsAppPassedBy(lead.id));
    if (effectiveMode(s) === "shadow") {
      try {
        if (await shadowDecide(lead.id, s, now)) shadowDecisions++;
      } catch (err) {
        logger.warn({ leadId: lead.id, err: err instanceof Error ? err.message : String(err) }, "interested leads: shadow decision failed");
      }
    }
  }
  return { analysed, shadowDecisions };
}

/** The AI service was busy (5xx), limited the rate or could not be reached: worth trying the same lead again. */
function isTemporaryAiError(err: unknown): boolean {
  if (!(err instanceof AiError) || err.denied) return false;
  return err.retryAfterMs !== null || / (?:unreachable|5\d\d): /.test(err.message);
}

/* ------------------------------------------------------------------ 3. Shadow: what Full auto would do (no send) */

let dncCache: { at: number; set: Set<string> } | null = null;
const DNC_CACHE_MS = 2 * 60_000;
export async function doNotCallSet(now: Date): Promise<Set<string>> {
  if (!dncCache || now.getTime() - dncCache.at >= DNC_CACHE_MS) dncCache = { at: now.getTime(), set: await deps().doNotCallPhones() };
  return dncCache.set;
}

/**
 * Run Full auto's decision on one freshly analysed lead and log the verdict. A not-interested lead gets no decision
 * (Full auto never looks at it). Phase D: the SAME function Full auto decides with (autoRules.decideForAuto: the 0.85
 * floor, the extended rules, the auto daily cap and the total cap), with Meta's cached answer; the daily cap counts
 * today's "would send" decisions and the gap is not simulated. Test mode and the auto-pause are not part of a lead's
 * verdict: a "would send" is what Full auto sends with test mode off. NEVER sends: the only write is the decision row.
 */
async function shadowDecide(leadId: string, s: InterestedLeadSettings, now: Date): Promise<boolean> {
  const lead = await prisma.interestedLead.findUnique({ where: { id: leadId } });
  if (!lead || lead.deletedAt || lead.status === "not_interested" || lead.status === "analysing") return false;
  if (lead.addedByEmail || !autoStagesOf(s).has(leadBox(lead) as AutoStage)) return false; // 0067: Full auto never looks at it
  if (await prisma.interestedLeadShadow.findUnique({ where: { leadId }, select: { id: true } })) return false;
  const sentToday = await prisma.interestedLeadShadow.count({ where: { decision: "would_send", decidedAt: { gte: startOfTodayIn(s.timezone, now) } } });
  const { gate, evaluation: e, threshold } = await decideForAuto(lead, s, now, { fresh: false, autoSentToday: sentToday, nextSendAt: null, dnc: await doNotCallSet(now) });
  const d = shadowDecisionOf(gate);
  try {
    await prisma.interestedLeadShadow.create({
      data: {
        leadId,
        decision: d.decision,
        code: d.code,
        reason: d.reason.slice(0, 300),
        waPhone: lead.waPhone,
        customerName: lead.customerName,
        field: lead.field,
        language: lead.language,
        templateId: e?.copy?.sourceTemplateId ?? null,
        confidence: lead.confidence,
        threshold,
        decidedAt: now,
      },
    });
  } catch (err) {
    if ((err as { code?: string })?.code === "P2002") return false;
    throw err;
  }
  return true;
}

/* ------------------------------------------------------------------ 4. follow results */

let lastFullSync = 0;
const FULL_SYNC_MS = 5 * 60_000;

/** Tests only. */
export function resetEngineState() {
  lastFullSync = 0;
  lastLateScan = 0;
  dncCache = null;
}

const SEND_STATUS: Record<string, string> = { QUEUED: "queued", SENDING: "queued", SENT: "sent", DELIVERED: "delivered", READ: "read", FAILED: "failed", SKIPPED: "skipped", CANCELLED: "cancelled" };

async function syncResults(now: Date): Promise<number> {
  const full = now.getTime() - lastFullSync >= FULL_SYNC_MS;
  if (full) lastFullSync = now.getTime();
  const leads = await prisma.interestedLead.findMany({
    where: full
      ? { OR: [{ status: "sending" }, { status: "sent", sentAt: { gte: new Date(now.getTime() - RESULT_FOLLOW_MS) } }] }
      : { status: "sending" },
    take: 500,
  });
  let n = 0;
  for (const lead of leads) {
    try {
      if (await syncLead(lead, now)) n++;
    } catch (err) {
      logger.warn({ leadId: lead.id, err: err instanceof Error ? err.message : String(err) }, "interested leads: result sync failed");
    }
  }
  return n;
}

async function syncLead(lead: InterestedLead, now: Date): Promise<boolean> {
  const send = await latestSend(lead.id);
  if (!send?.whatsappSendId || send.status === "cancelled") return false;
  const ws = await prisma.whatsAppSend.findUnique({
    where: { id: send.whatsappSendId },
    select: { status: true, sentAt: true, deliveredAt: true, readAt: true, error: true, errorCode: true },
  });
  if (!ws) return false;
  const status = SEND_STATUS[ws.status] ?? "queued";
  const data: Record<string, unknown> = {};
  if (status !== send.status) data.status = status;
  if (ws.sentAt && !send.sentAt) data.sentAt = ws.sentAt;
  if (ws.deliveredAt && !send.deliveredAt) data.deliveredAt = ws.deliveredAt;
  if (ws.readAt && !send.readAt) data.readAt = ws.readAt;
  if (ws.error && ws.error !== send.error) data.error = ws.error.slice(0, 500);
  if (ws.errorCode && ws.errorCode !== send.errorCode) data.errorCode = ws.errorCode;

  const sentAt = (data.sentAt as Date | undefined) ?? send.sentAt;
  let stopPhrase: OptOutMatch | null = null;
  if (lead.waPhone && sentAt) {
    if (!send.repliedAt || !send.optedOutAt) {
      const replies = await prisma.whatsAppInboundMessage.findMany({ where: { phone: lead.waPhone, sentAt: { gt: sentAt } }, orderBy: { sentAt: "asc" }, take: 20, select: { sentAt: true, body: true, replyPayload: true } });
      if (replies.length && !send.repliedAt) data.repliedAt = replies[0].sentAt;
      // A STOP-type reply (English, Tamil, Hindi, Kannada; optOutPhrases.ts). A bare "no" is only a reply.
      for (const m of replies) {
        stopPhrase = optOutPhraseIn(m.body) ?? optOutPhraseIn(m.replyPayload);
        if (stopPhrase) {
          if (!send.optedOutAt) data.optedOutAt = m.sentAt;
          break;
        }
      }
    }
    if (!send.optedOutAt && !data.optedOutAt) {
      const wa = await prisma.whatsAppContact.findUnique({ where: { phone: lead.waPhone }, select: { status: true } });
      if (wa && (wa.status === "UNSUBSCRIBED" || wa.status === "BLOCKED")) data.optedOutAt = now;
    }
  }
  if (!send.optedOutAt && !data.optedOutAt && ws.errorCode && OPT_OUT_ERROR_CODES.has(ws.errorCode)) data.optedOutAt = now;

  const merged = { ...send, ...data } as typeof send;
  const result = resultOf(merged);
  const failedNow = (status === "failed" || status === "skipped") && send.status !== "failed" && send.status !== "skipped";
  const okNow = ["sent", "delivered", "read"].includes(status) && send.status === "queued";
  if (Object.keys(data).length) await prisma.interestedLeadSend.update({ where: { id: send.id }, data });

  if (okNow) {
    await prisma.interestedLead.updateMany({ where: { id: lead.id, status: "sending" }, data: { status: "sent", sentAt: merged.sentAt ?? now, result, resultAt: now, reason: null } });
  } else if (failedNow) {
    // Never retried automatically: a person may click "Send template" once more (at most two attempts in all).
    const why = merged.error ?? "WhatsApp send failed";
    await prisma.interestedLead.update({ where: { id: lead.id }, data: { status: "failed", reason: why.slice(0, 300), result: merged.optedOutAt ? "opted_out" : "failed", resultAt: now } });
  } else if (result !== lead.result) {
    await prisma.interestedLead.update({ where: { id: lead.id }, data: { result, resultAt: now } });
  }
  // Phase 2a: an opt-out after the message (STOP reply, unsubscribed contact, Meta's opt-out error) → the opt-out list.
  if (data.optedOutAt && lead.waPhone) {
    const note = stopPhrase ? `Opted out after the message: replied “${stopPhrase.phrase}” (${stopPhrase.language}${stopPhrase.romanised ? ", romanised" : ""})` : "Opted out after the message";
    await suppressNumber({ phone: lead.waPhone, reason: "opted_out", leadId: lead.id, note: note.slice(0, 300), actor: null }, now);
  }
  return Object.keys(data).length > 0 || okNow || failedNow;
}
