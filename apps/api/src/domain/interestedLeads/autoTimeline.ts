// Interested leads — what automatic sending did with a customer's calls, for the Timeline of the Call detail
// (domain/aiCallCustomers.ts customerDetail). READ ONLY for the Timeline: nothing is copied into the customer's own events,
// so an entry always shows the message's latest result. The sources:
//   WhatsApp sent / queued / failed   interested_leads_auto + interested_leads_sends
//   Email sent / queued               interested_leads_emails (sent via "auto")
//   not sent, and why                 the event log: noteNotSent() below, written when the automatic step passes a lead by
//   held, and why                     the event log: one note per lead and hold (holds.ts)
// The log keeps the reason as it was then: a person who sends the lead later does not change what Auto did.

import type { InterestedLead, InterestedLeadSettings } from "@prisma/client";
import { AUTO_MAX_AGE_MS } from "../../config/interestedLeads.js";
import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import { waitsForDefault, type DefaultWhy } from "../callFollowups/defaults.js";
import { stringList } from "../callFollowups/rules.js";
import { EARLIER_NOTE, earlierMessages, lastReceived, whoAreLeads } from "../earlierMessages.js";
import { stageForCallResult, type AiCallStage } from "@dispatch/shared";
import { AUTO_OFF, autoRowSkip, industryOff, NOT_SENT, readSkip, skipDetail, skipStage, stageOff, TEST_MODE, type AutoChannel, type AutoSkip } from "./autoSkip.js";
import { heldSkip, HOLD_NOTE, type HoldCode } from "./holds.js";
import { autoStagesOf, callProblem, FINISHED, isAutoStage, isInterestedLead, leadBox, leadStage, noResultYet, type AutoStage } from "./stages.js";
import { effectiveMode, getSettings, logEvent } from "./store.js";
import { CANCEL_CODES, WAITING_CANCELLED, willSendAt } from "./waiting.js";

export interface AutoResult {
  at: string;
  type: `auto_${AutoChannel}_${"sent" | "queued" | "not_sent"}` | "auto_whatsapp_waiting" | "auto_whatsapp_cancelled" | `auto_${AutoChannel}_held` | "auto_late_result";
  stage: null;
  detail: string | null;
  actor: null;
  /** 0065: the default message was used (or was about to be), and why. The page says it in the reader's language. */
  defaultUsed: DefaultWhy | null;
  /** The switch that kept it from being sent (autoSkip.ts); said in the reader's language too. `detail` is then the lead's own problem. */
  skip: AutoSkip | null;
  /** It was sent although the customer already had an earlier message: that one's date (noteEarlier). */
  earlier?: string;
  /** 0067, WhatsApp: the stage the call ended in. */
  callStage?: AiCallStage;
  /** 0067: waiting: when it can go out at the earliest. */
  sendAt?: string | null;
}
/** On a lead made from a call whose result came late (engine.scanLateInterested). */
export const LATE_NOTE = "late_result";
export const LATE_TEXT = "Result arrived after the first reading; read again";

const whyOf = (v: string | null | undefined): DefaultWhy | null => (v === "missing" || v === "unclear" ? v : null);

/**
 * Log why automatic sending did not send this lead: its own problem, the switch that is off, or both (`used`: it was the
 * default message). Never throws: the log must not stop a tick.
 */
export async function noteNotSent(channel: AutoChannel, leadId: string, own: string | null, used?: string | null, skip: AutoSkip | null = null): Promise<void> {
  await logEvent({ type: NOT_SENT[channel], leadId, oldValue: skip?.code, newValue: skip?.stage ?? skip?.industry ?? whyOf(used), detail: skipDetail(channel, own, skip) }).catch((err: unknown) =>
    logger.warn({ leadId, err: err instanceof Error ? err.message : String(err) }, "interested leads: an automatic result could not be logged"),
  );
}

/**
 * After an automatic send (`batchId`: its own batch): when the customer already received another message, say so in the
 * row and on the Timeline. Information only, written once the message is queued: it can't change what is sent. Never throws.
 */
export async function noteEarlier(channel: AutoChannel, lead: Pick<InterestedLead, "id" | "phone" | "waPhone">, batchId: string | null): Promise<void> {
  try {
    const messages = (await earlierMessages(await whoAreLeads([lead]))).get(lead.id)?.filter((m) => !m.batchId || m.batchId !== batchId);
    const last = lastReceived(messages);
    if (last) await logEvent({ type: EARLIER_NOTE, leadId: lead.id, oldValue: last.at.toISOString(), newValue: channel, detail: `Already received an earlier message (${last.channel === "email" ? "email" : "WhatsApp"}, ${last.at.toISOString().slice(0, 10)})` });
  } catch (err) {
    logger.warn({ leadId: lead.id, err: err instanceof Error ? err.message : String(err) }, "interested leads: the earlier message could not be noted");
  }
}

/** The clear industry of this lead when its switch for the channel is off. An unclear one is Manual Check, not a switch. */
async function industrySwitchOff(lead: InterestedLead, channel: AutoChannel): Promise<AutoSkip | null> {
  if (!lead.industryId || lead.industryConfirmed === false) return null;
  const i = await prisma.followUpIndustry.findUnique({ where: { id: lead.industryId }, select: { name: true, autoSend: true, emailAutoSend: true } });
  return i && !(channel === "email" ? i.emailAutoSend : i.autoSend) ? industryOff(i.name) : null;
}

/**
 * Full auto only runs while it is on, and only picks leads in status New whose industry is switched on. A lead it will
 * never look at gets its reason logged here, once, right after the analysis (engine.ts): the lead's own problem and the
 * first switch that is off. A New lead that only test mode stops is Full auto's own decision (interested_leads_auto).
 */
export async function noteWhatsAppPassedBy(leadId: string): Promise<void> {
  const lead = await prisma.interestedLead.findUnique({ where: { id: leadId } });
  if (!lead || (lead.interested === false && isInterestedLead(lead)) || lead.status === "analysing" || lead.addedByEmail) return;
  const s = await getSettings();
  const on = effectiveMode(s) === "full_auto";
  if (on && waitsForDefault(lead, s)) return; // Full auto looks at it next, for the default message
  const own = lead.status === "new" ? null : (lead.reason ?? "A person decides");
  const testStops = s.testMode && !!lead.waPhone && !stringList(s.testAllowlist).includes(lead.waPhone);
  const box = leadBox(lead) as AutoStage;
  const skip = !on ? AUTO_OFF : !autoStagesOf(s).has(box) ? stageOff(box) : ((await industrySwitchOff(lead, "whatsapp")) ?? (own && testStops ? TEST_MODE : null));
  if (own || skip) await noteNotSent("whatsapp", leadId, own, null, skip);
}

/** The same for a new email row (`email`: the address it would go to). Old calls that only now get a row say nothing. */
export async function noteEmailPassedBy(
  lead: InterestedLead,
  s: InterestedLeadSettings,
  verdict: { status: string; reason: string | null; defaultUsed?: string | null },
  email: string | null,
): Promise<void> {
  if (!lead.analysedAt) return;
  const on = s.emailAutoEnabled && !!s.emailAutoFromAt;
  if (on ? lead.analysedAt < s.emailAutoFromAt! : lead.analysedAt.getTime() < Date.now() - AUTO_MAX_AGE_MS) return;
  if (on && verdict.defaultUsed) return; // it waits for the default message
  const own = verdict.status === "new" ? null : (verdict.reason ?? "Manual Check");
  const skip = !on ? AUTO_OFF : ((await industrySwitchOff(lead, "email")) ?? (own ? emailTestSkip(s, email) : null));
  if (own || skip) await noteNotSent("email", lead.id, own, null, skip);
}

/** Test mode keeps this address from getting automatic email. */
export const emailTestSkip = (s: InterestedLeadSettings, email: string | null): AutoSkip | null => (s.emailTestMode && email && !stringList(s.emailTestAllowlist).includes(email) ? TEST_MODE : null);

const WENT = ["sent", "delivered", "read"];

/** The automatic results of these calls, unsorted. Never throws: without them the Timeline still shows the rest. */
export async function automaticResults(callLogIds: string[]): Promise<AutoResult[]> {
  if (!callLogIds.length) return [];
  try {
    const leads = await prisma.interestedLead.findMany({ where: { callLogId: { in: callLogIds } }, select: { id: true, callLogId: true, field: true, stage: true, callOutcome: true } });
    const notRead = await passedStages(callLogIds.filter((id) => !leads.some((l) => l.callLogId === id)));
    if (!leads.length) return notRead;
    const leadOf = new Map(leads.map((l) => [l.id, l]));
    const ids = leads.map((l) => l.id);
    const fieldOf = new Map(leads.map((l) => [l.id, l.field]));
    const [autos, emails, events] = await Promise.all([
      prisma.interestedLeadAuto.findMany({ where: { leadId: { in: ids }, state: { not: "claimed" } } }),
      prisma.interestedLeadEmail.findMany({ where: { leadId: { in: ids }, sentVia: "auto", status: { in: ["sending", "sent"] } } }),
      prisma.interestedLeadEvent.findMany({ where: { leadId: { in: ids }, type: { in: [...Object.values(NOT_SENT), "email_auto_sent", EARLIER_NOTE, WAITING_CANCELLED, HOLD_NOTE, LATE_NOTE] } }, orderBy: { createdAt: "asc" } }),
    ]);
    const out: AutoResult[] = [...notRead];
    const s = autos.some((a) => a.state === "waiting") ? await getSettings() : null;
    const add = (leadId: string | null, at: Date, type: AutoResult["type"], parts: (string | null | false | undefined)[], used?: string | null, skip: AutoSkip | null = null) => {
      const lead = type.startsWith("auto_whatsapp") && leadId ? leadOf.get(leadId) : undefined;
      out.push({ at: at.toISOString(), type, stage: null, detail: parts.filter(Boolean).join(" · ") || null, actor: null, defaultUsed: whyOf(used), skip, ...(lead ? { callStage: leadStage(lead) } : {}) });
    };

    const earlier = (channel: AutoChannel, leadId: string) => events.filter((e) => e.type === EARLIER_NOTE && e.newValue === channel && e.leadId === leadId).at(-1)?.oldValue;
    /** The note goes with the message just added. */
    const note = (channel: AutoChannel, leadId: string) => {
      const at = earlier(channel, leadId);
      if (at) out.at(-1)!.earlier = at;
    };

    /* WhatsApp: what Full auto decided, and what became of its message */
    const sendIds = autos.map((a) => a.sendId).filter((x): x is string => !!x);
    const sends = sendIds.length ? await prisma.interestedLeadSend.findMany({ where: { id: { in: sendIds } } }) : [];
    const copyIds = sends.map((s) => s.copyId).filter((x): x is string => !!x);
    const copies = copyIds.length ? await prisma.followUpTemplateCopy.findMany({ where: { id: { in: copyIds } }, select: { id: true, kind: true } }) : [];
    for (const a of autos) {
      const send = sends.find((s) => s.id === a.sendId);
      if (a.state === "waiting") {
        // Said only while Full auto runs: off or paused, nothing goes out at that time.
        if (!s || effectiveMode(s) !== "full_auto" || s.pausedAt) continue;
        add(a.leadId, a.claimedAt, "auto_whatsapp_waiting", [], a.defaultUsed);
        out.at(-1)!.sendAt = willSendAt(a, s, new Date())?.toISOString() ?? null;
        continue;
      }
      if ((CANCEL_CODES as readonly string[]).includes(a.code ?? "")) {
        add(a.leadId, a.finishedAt ?? a.claimedAt, "auto_whatsapp_cancelled", [a.reason]);
        continue;
      }
      const test = a.testMode && "test mode";
      if (a.state !== "sent" || !send) {
        const skip = autoRowSkip(a, fieldOf.get(a.leadId) ?? null, skipStage(leadOf.get(a.leadId)));
        add(a.leadId, a.finishedAt ?? a.claimedAt, "auto_whatsapp_not_sent", [!skip && a.reason], a.defaultUsed, skip);
        continue;
      }
      const generic = copies.find((c) => c.id === send.copyId)?.kind === "company";
      const used = whyOf(a.defaultUsed);
      const template = used ? null : generic ? "Generic template" : `${fieldOf.get(a.leadId) ?? "Industry"} template`;
      const at = send.sentAt ?? a.finishedAt ?? a.claimedAt;
      if (WENT.includes(send.status)) add(a.leadId, at, "auto_whatsapp_sent", [template, send.status !== "sent" && send.status, test], used);
      else if (send.status === "queued") add(a.leadId, at, "auto_whatsapp_queued", [template, test], used);
      else {
        add(a.leadId, at, "auto_whatsapp_not_sent", [template, send.error ?? send.status, test], used);
        continue;
      }
      note("whatsapp", a.leadId);
    }

    /* Email: the ones that went, then every "not sent" of both channels */
    for (const r of emails) {
      const log = events.filter((e) => e.leadId === r.leadId && e.type === "email_auto_sent").at(-1)?.detail ?? "";
      const used = whyOf(r.defaultUsed);
      const template = used ? null : log.includes("Generic template") ? "Generic template" : `${fieldOf.get(r.leadId) ?? "Industry"} template`;
      const sent = r.status === "sent";
      add(r.leadId, r.sentAt ?? r.claimedAt ?? r.createdAt, sent ? "auto_email_sent" : "auto_email_queued", [template, sent && r.result !== "sent" && r.result, log.includes("test mode") && "test mode"], used);
      note("email", r.leadId);
    }
    for (const e of events) {
      if (e.type === WAITING_CANCELLED) add(e.leadId, e.createdAt, "auto_whatsapp_cancelled", [e.detail]);
      // Once per hold: automatic sending was held while this one waited.
      if (e.type === HOLD_NOTE) add(e.leadId, e.createdAt, `auto_${e.oldValue === "email" ? "email" : "whatsapp"}_held`, [e.detail], null, heldSkip(e.newValue as HoldCode));
      if (e.type === LATE_NOTE) add(e.leadId, e.createdAt, "auto_late_result", []);
      const channel = (["whatsapp", "email"] as const).find((c) => NOT_SENT[c] === e.type);
      if (!channel) continue;
      const { skip, own } = readSkip(channel, e);
      add(e.leadId, e.createdAt, `auto_${channel}_not_sent`, [own], skip?.industry || skip?.stage ? null : e.newValue, skip);
    }
    return out;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "interested leads: the automatic results could not be read for the timeline");
    return [];
  }
}

/**
 * 0067: calls Full auto never read because the box of their stage was OFF when they ended ("Auto for Follow-up needed is
 * OFF"). Nothing is stored for them: read from the boxes and their ON-since times. Never throws.
 */
async function passedStages(callLogIds: string[]): Promise<AutoResult[]> {
  if (!callLogIds.length) return [];
  try {
    const s = await getSettings();
    if (effectiveMode(s) !== "full_auto" || !s.autoFromAt) return [];
    const logs = await prisma.aiCallLog.findMany({ where: { id: { in: callLogIds }, status: { in: [...FINISHED] }, endedAt: { gt: s.autoFromAt } }, select: { status: true, outcome: true, endedAt: true } });
    const boxes = autoStagesOf(s);
    return logs.flatMap((log): AutoResult[] => {
      const stage = stageForCallResult(log.status, log.outcome);
      // An Interested call without a lead is on an opt-out list: said elsewhere.
      if (noResultYet(log) || !isAutoStage(stage) || stage === "INTERESTED") return [];
      const since = boxes.get(stage);
      if (since && log.endedAt! > since) return [];
      return [{ at: log.endedAt!.toISOString(), type: "auto_whatsapp_not_sent", stage: null, detail: callProblem(stage, log.outcome)?.reason ?? null, actor: null, defaultUsed: null, skip: stageOff(stage), callStage: stage }];
    });
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "interested leads: the calls Full auto passed by could not be read for the timeline");
    return [];
  }
}
