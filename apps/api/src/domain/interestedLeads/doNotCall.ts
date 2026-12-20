// Interested leads — a verified stop request on the call also sets Do not call on the call's AI Call Customer, when
// INTERESTED_LEADS_STOP_AUTO_OPTOUT is on (engine.ts stopRequestOnCall; off: nothing here runs, the lead is only flagged).
//
//   setDoNotCallFromStop(lead)   the same effect as a person's "Mark Do not call" on the customer's call detail: doNotCall
//                                and stage Do not call, pending follow-ups cancelled, an entry on the customer's timeline.
//                                The do-not-call list (aiCalls.loadDoNotCallPhones) then holds the number for every
//                                language list, and "Call again" (queue/aiCallFollowup.ts) is refused. No AI Call Customer
//                                for the call → nothing is set, only logged (a person may still mark one by hand).
//   undoDoNotCallFromStop(id)    ADMIN only: lifts it again ONLY when this feature set it and nobody changed the customer
//                                afterwards; restores the stage it had before. Cancelled follow-ups are not restored.
//
// Both are logged in this feature's event log (who, when) and on the customer's own timeline. The existing call code is
// not changed: it is only read, and its exported helpers (addCustomerEvent, cancelPendingFollowups) are reused.

import type { AiCallCustomer, AiCallCustomerStage, InterestedLead } from "@prisma/client";
import { maskPhone } from "@dispatch/shared";
import { prisma } from "../../prisma.js";
import { addCustomerEvent, cancelPendingFollowups } from "../aiCallFollowups.js";
import { deps } from "./deps.js";
import { InterestedLeadsError, logEvent, type Actor } from "./store.js";

export const DNC_SET = "do_not_call_set";
export const DNC_SKIPPED = "do_not_call_skipped";
export const DNC_UNDONE = "do_not_call_undone";

/** Stages the dialler sets while a call runs: never restored as such (the call is long over), "Not called" instead. */
const TRANSIENT: ReadonlySet<string> = new Set(["QUEUED", "CALLING", "DO_NOT_CALL"]);

/**
 * The call's AI Call Customer: the one the call was made for (its link), else the same number in the call language's
 * list — the same rule as aiCallCustomerSync.customerOfCall, read here without changing that file.
 */
export async function customerForLead(lead: Pick<InterestedLead, "callLogId" | "phone" | "language">): Promise<AiCallCustomer | null> {
  const link = await prisma.aiCallCustomerCall.findUnique({ where: { logId: lead.callLogId }, select: { customerId: true } });
  if (link) {
    const c = await prisma.aiCallCustomer.findUnique({ where: { id: link.customerId } });
    if (c) return c;
  }
  return prisma.aiCallCustomer.findFirst({ where: { activePhone: lead.phone, language: lead.language } });
}

/** INTERESTED_LEADS_STOP_AUTO_OPTOUT on, a verified stop request: Do not call on the call's AI Call Customer. */
export async function setDoNotCallFromStop(lead: InterestedLead, line: string | null, _now: Date): Promise<"set" | "already" | "no_customer"> {
  const c = await customerForLead(lead);
  if (!c) {
    await logEvent({
      type: DNC_SKIPPED,
      leadId: lead.id,
      newValue: "no_customer",
      detail: `No AI Call Customer record for ${maskPhone(lead.phone)} in the ${lead.language} list: Do not call was not set. If the number is in another list, use “Mark Do not call” there.`,
    });
    return "no_customer";
  }
  if (c.doNotCall) {
    await logEvent({ type: DNC_SKIPPED, leadId: lead.id, newValue: "already", detail: `The AI Call Customer (${c.language} list) was already Do not call: nothing changed.` });
    return "already";
  }
  const { count } = await prisma.aiCallCustomer.updateMany({ where: { id: c.id, doNotCall: false }, data: { doNotCall: true, stage: "DO_NOT_CALL", needsReview: false } });
  if (!count) {
    await logEvent({ type: DNC_SKIPPED, leadId: lead.id, newValue: "already", detail: `The AI Call Customer (${c.language} list) was already Do not call: nothing changed.` });
    return "already";
  }
  await addCustomerEvent({
    customerId: c.id,
    type: "do_not_call",
    stage: "DO_NOT_CALL",
    detail: `Set automatically by Interested leads: asked on the call not to be contacted${line ? ` (“${line}”)` : ""}`.slice(0, 1000),
    refId: lead.id,
  });
  await cancelPendingFollowups(c.id, "asked on the call not to be contacted (Interested leads)");
  await logEvent({
    type: DNC_SET,
    leadId: lead.id,
    oldValue: c.stage,
    newValue: c.id,
    detail: `Do not call set on the AI Call Customer (${c.language} list): AI calls and “Call again” are blocked for ${maskPhone(c.phone)}.`,
  });
  return "set";
}

export interface UndoResult {
  restoredStage: AiCallCustomerStage;
  /** Still on the do-not-call list for another reason (e.g. an unsubscribed WhatsApp contact, a call outcome). */
  stillOnDoNotCallList: boolean;
}

const conflict = (m: string) => new InterestedLeadsError(409, m);

/**
 * ADMIN: lift the Do not call this feature set for this lead's stop request. Refused when this feature did not set it,
 * it was already lifted, or anyone (or any call) changed the customer afterwards. Restores the stage it had before.
 */
export async function undoDoNotCallFromStop(leadId: string, actor: Actor): Promise<UndoResult> {
  const lead = await prisma.interestedLead.findUnique({ where: { id: leadId } });
  if (!lead) throw new InterestedLeadsError(404, "Lead not found");
  const set = await prisma.interestedLeadEvent.findFirst({ where: { leadId, type: DNC_SET }, orderBy: { createdAt: "desc" } });
  if (!set?.newValue) throw conflict("Interested leads did not set Do not call for this lead: nothing to undo. A Do not call set by a person stays as it is.");
  const undone = await prisma.interestedLeadEvent.findFirst({ where: { leadId, type: DNC_UNDONE, createdAt: { gte: set.createdAt } } });
  if (undone) throw conflict("This Do not call was already undone.");

  const c = await prisma.aiCallCustomer.findUnique({ where: { id: set.newValue } });
  if (!c) throw conflict("The AI Call Customer no longer exists: nothing to undo.");
  if (!c.doNotCall || c.stage !== "DO_NOT_CALL") throw conflict("The customer was changed after Interested leads set Do not call: not undone. Check the customer's call detail.");
  // Anything on the customer's timeline since our own entry (other than the follow-ups we cancelled) is a change by
  // someone else — a person's Mark Do not call, a stage change, an edit, a call — and the undo is refused.
  const ours = await prisma.aiCallCustomerEvent.findFirst({ where: { customerId: c.id, type: "do_not_call", refId: leadId }, orderBy: { createdAt: "desc" } });
  if (!ours) throw conflict("The customer's timeline has no entry from Interested leads: not undone. Check the customer's call detail.");
  const later = await prisma.aiCallCustomerEvent.findMany({ where: { customerId: c.id, createdAt: { gte: ours.createdAt } }, orderBy: { createdAt: "asc" } });
  const changed = later.find((e) => e.id !== ours.id && e.type !== "followup_cancelled");
  if (changed) throw conflict(`The customer was changed after Interested leads set Do not call (${changed.type.replace(/_/g, " ")}${changed.actorEmail ? ` by ${changed.actorEmail}` : ""}): not undone.`);

  const before = set.oldValue ?? "NOT_CALLED";
  const restoredStage = (TRANSIENT.has(before) ? "NOT_CALLED" : before) as AiCallCustomerStage;
  const { count } = await prisma.aiCallCustomer.updateMany({ where: { id: c.id, doNotCall: true, stage: "DO_NOT_CALL" }, data: { doNotCall: false, stage: restoredStage, restoredAt: new Date() } });
  if (!count) throw conflict("The customer was changed a moment ago: not undone. Reload and check the customer's call detail.");
  await addCustomerEvent({
    customerId: c.id,
    type: "stage_changed",
    stage: restoredStage,
    detail: `Do not call removed by ${actor.email}: it was set automatically by Interested leads (stop request on the call). Cancelled follow-ups are not restored.`,
    actorEmail: actor.email,
  });
  await logEvent({
    type: DNC_UNDONE,
    leadId,
    oldValue: "DO_NOT_CALL",
    newValue: restoredStage,
    detail: `Do not call removed from the AI Call Customer (${c.language} list); stage restored to ${restoredStage}. Cancelled follow-ups are not restored.`,
    actor,
  });
  const stillOnDoNotCallList = (await deps().doNotCallPhones().catch(() => new Set<string>())).has(c.phone);
  return { restoredStage, stillOnDoNotCallList };
}
