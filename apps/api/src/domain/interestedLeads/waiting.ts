// Interested leads — messages that are WAITING to go out (migration 0067): when one will go, and cancelling it.
//
//   willSendAt            what the row and the Timeline say: the random delay, the sending hours, the cap and the gap
//   cancelWaitingAuto     takes waiting leads back from Full auto. Atomic: only while the row still says "waiting", so a
//                         message the worker already took is never cancelled half-way, and never sent twice
//   cancelPersonStopped   every tick: a person set Not interested, Rejected or Do not call on the customer after the call →
//                         a waiting message is cancelled, whatever its stage: Full auto's, a scheduled one, and one still
//                         queued. The customer pages are not changed: their events are only read

import type { InterestedLead, InterestedLeadAuto, InterestedLeadSettings, Prisma } from "@prisma/client";
import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import { windowState } from "./rules.js";
import { stageLabel } from "./stages.js";
import { customerForLead } from "./doNotCall.js";
import { cancelSendIfWaiting, latestSend, logEvent } from "./store.js";

/** When this waiting lead can go out at the earliest: its own time, moved to the next opening outside the hours. */
export function willSendAt(row: Pick<InterestedLeadAuto, "waitUntil" | "sendNotBefore">, s: Pick<InterestedLeadSettings, "startTime" | "endTime" | "timezone">, now: Date): Date | null {
  const at = new Date(Math.max(now.getTime(), row.waitUntil?.getTime() ?? 0, row.sendNotBefore?.getTime() ?? 0));
  const w = windowState({ startTime: s.startTime, endTime: s.endTime, timezone: s.timezone, startDate: null, endDate: null }, at);
  return w.open ? at : w.opensAt;
}

/** Codes of a waiting message that was cancelled: the Timeline says so instead of "not sent". */
export const CANCEL_CODES = ["cancelled", "stop_all", "person_stopped"] as const;
/** The same for a message a person sent or scheduled (it has no row in interested_leads_auto). */
export const WAITING_CANCELLED = "waiting_cancelled";

/** Take waiting leads back from Full auto. The leads themselves stay as they are. */
export async function cancelWaitingAuto(where: Prisma.InterestedLeadAutoWhereInput, code: (typeof CANCEL_CODES)[number], reason: string, now = new Date()): Promise<number> {
  const { count } = await prisma.interestedLeadAuto.updateMany({ where: { ...where, state: "waiting" }, data: { state: "review", code, reason: reason.slice(0, 300), finishedAt: now } });
  return count;
}

const STOPS = ["NOT_INTERESTED", "REJECTED", "DO_NOT_CALL"] as const;
const STAGE_EVENTS = ["stage_changed", "rejected", "do_not_call", "call_result", "no_answer_limit"];

/** "Rejected was set by asha@…": a person closed this customer after the call. Null = open, or closed by a call result. */
export async function personStopped(lead: Pick<InterestedLead, "callLogId" | "phone" | "language" | "callDate">): Promise<string | null> {
  const c = await customerForLead(lead);
  if (!c || !(c.doNotCall || (STOPS as readonly string[]).includes(c.stage))) return null;
  const stage = c.doNotCall ? "DO_NOT_CALL" : c.stage;
  const e = await prisma.aiCallCustomerEvent.findFirst({ where: { customerId: c.id, type: { in: STAGE_EVENTS }, stage }, orderBy: { createdAt: "desc" } });
  return e?.actorEmail && e.createdAt >= lead.callDate ? `${stageLabel(stage)} was set by ${e.actorEmail}` : null;
}

const SWEEP = 500;

export async function cancelPersonStopped(now: Date): Promise<number> {
  const waiting = await prisma.interestedLeadAuto.findMany({ where: { state: "waiting" }, orderBy: { claimedAt: "asc" }, take: SWEEP, select: { leadId: true } });
  const leads = [
    ...(waiting.length ? await prisma.interestedLead.findMany({ where: { id: { in: waiting.map((w) => w.leadId) } } }) : []),
    ...(await prisma.interestedLead.findMany({ where: { status: { in: ["scheduled", "sending"] }, deletedAt: null }, orderBy: { createdAt: "asc" }, take: SWEEP })),
  ];
  if (!leads.length) return 0;
  // One look at the customers of all of them: normally nobody is stopped and this is the end.
  const links = await prisma.aiCallCustomerCall.findMany({ where: { logId: { in: leads.map((l) => l.callLogId) } }, select: { logId: true, customerId: true } });
  const stopped = await prisma.aiCallCustomer.findMany({
    where: {
      AND: [
        { OR: [{ id: { in: links.map((l) => l.customerId) } }, { activePhone: { in: leads.map((l) => l.phone) } }] },
        { OR: [{ doNotCall: true }, { stage: { in: [...STOPS] } }] },
      ],
    },
    select: { id: true, phone: true },
  });
  if (!stopped.length) return 0;
  const ids = new Set(stopped.map((c) => c.id));
  const phones = new Set(stopped.map((c) => c.phone));
  const linked = new Map(links.map((l) => [l.logId, l.customerId]));
  let n = 0;
  for (const lead of new Map(leads.map((l) => [l.id, l])).values()) {
    if (!ids.has(linked.get(lead.callLogId) ?? "") && !phones.has(lead.phone)) continue;
    const why = await personStopped(lead);
    if (why && (await cancelOne(lead, why, now))) n++;
  }
  if (n) logger.info({ cancelled: n }, "interested leads: waiting messages cancelled, a person closed the customer");
  return n;
}

async function cancelOne(lead: InterestedLead, why: string, now: Date): Promise<boolean> {
  const data = { status: "needs_review", scheduledAt: null, scheduledByEmail: null, reason: `Not sent: ${why}`.slice(0, 300) };
  if (lead.status === "scheduled") {
    const { count } = await prisma.interestedLead.updateMany({ where: { id: lead.id, status: "scheduled" }, data });
    if (count) await logEvent({ type: WAITING_CANCELLED, leadId: lead.id, newValue: "scheduled", detail: why });
    return !!count;
  }
  if (lead.status === "sending") {
    if (!(await cancelSendIfWaiting(await latestSend(lead.id), why))) return false; // already on its way
    await prisma.interestedLead.updateMany({ where: { id: lead.id, status: "sending" }, data: { ...data, result: null } });
    if (lead.sentVia === "auto") await prisma.interestedLeadAuto.updateMany({ where: { leadId: lead.id, state: "sent" }, data: { state: "review", code: "person_stopped", reason: why.slice(0, 300) } });
    else await logEvent({ type: WAITING_CANCELLED, leadId: lead.id, newValue: "queued", detail: why });
    return true;
  }
  if (!(await cancelWaitingAuto({ leadId: lead.id }, "person_stopped", why, now))) return false;
  await prisma.interestedLead.updateMany({ where: { id: lead.id, status: { in: ["new", "needs_review"] } }, data });
  return true;
}
