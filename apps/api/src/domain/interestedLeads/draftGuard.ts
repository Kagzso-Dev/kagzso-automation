// Interested leads — one WhatsApp message per call, not two. An interested call of an opted-in customer also makes a
// WhatsApp DRAFT in Send Queue → "AI Call follow-ups" (domain/aiCallFollowups.ts). When Full auto sends the message
// itself, that draft must never be approved too, and a draft a person already approved must not be followed by Full auto.
//
//   holdDrafts(lead)      right before Full auto queues its message: every WhatsApp draft of the customer still waiting for
//                         approval is cancelled, THEN an approved one is looked for. Approving and cancelling both claim the
//                         row from PENDING_APPROVAL, so only one of them wins: either the draft is cancelled (approving it
//                         answers "already cancelled") or the approval is seen here and Full auto does not send.
//   releaseDrafts(held)   nothing was queued after all: exactly those drafts wait for approval again.
//   sweepLateDrafts(now)  each tick: a draft the call made after Full auto had sent (a late result, a stage change).
//
// "Call again" follow-ups are never touched. A WhatsApp follow-up an admin adds by hand AFTER the automatic message is
// that person's own decision and stays. aiCallFollowups.ts is not changed: only its exported timeline helper is used.

import type { InterestedLead } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { addCustomerEvent } from "../aiCallFollowups.js";
import { customerForLead } from "./doNotCall.js";

export const DRAFT_CANCELLED = "The automatic WhatsApp message took its place";
export const DRAFT_APPROVED = "A WhatsApp message to this customer was already approved in Send Queue, AI Call follow-ups";
/** aiCallFollowups.ts createManualFollowup's reason. */
const ADDED_BY_ADMIN = "Added by admin";
const SWEEP_MS = 7 * 24 * 3_600_000;

type LeadCall = Pick<InterestedLead, "callLogId" | "phone" | "language" | "callDate">;

/** A WhatsApp follow-up of this customer approved for this call (or since it): its message is on its way. */
export async function draftApproved(lead: LeadCall, customerId?: string | null): Promise<boolean> {
  const id = customerId ?? (await customerForLead(lead))?.id;
  if (!id) return false;
  const n = await prisma.aiCallFollowup.count({
    where: { customerId: id, channel: "WHATSAPP", status: "APPROVED", OR: [{ sourceCallLogId: lead.callLogId }, { decidedAt: { gte: lead.callDate } }] },
  });
  return n > 0;
}

export interface HeldDrafts {
  customerId: string | null;
  ids: string[];
  /** A person approved one first: Full auto must not send. */
  approved: boolean;
}

const cancelled = (customerId: string, n: number) =>
  addCustomerEvent({ customerId, type: "followup_cancelled", detail: `${n} WhatsApp draft(s) cancelled: the automatic WhatsApp message took its place` });

export async function holdDrafts(lead: LeadCall): Promise<HeldDrafts> {
  const customerId = (await customerForLead(lead))?.id ?? null;
  if (!customerId) return { customerId, ids: [], approved: false };
  const waiting = await prisma.aiCallFollowup.findMany({ where: { customerId, channel: "WHATSAPP", status: "PENDING_APPROVAL" }, select: { id: true } });
  const ids: string[] = [];
  for (const f of waiting) {
    const { count } = await prisma.aiCallFollowup.updateMany({ where: { id: f.id, status: "PENDING_APPROVAL" }, data: { status: "CANCELLED", error: DRAFT_CANCELLED } });
    if (count) ids.push(f.id);
  }
  return { customerId, ids, approved: await draftApproved(lead, customerId) };
}

export async function releaseDrafts(h: HeldDrafts): Promise<void> {
  if (h.ids.length) await prisma.aiCallFollowup.updateMany({ where: { id: { in: h.ids }, status: "CANCELLED", error: DRAFT_CANCELLED }, data: { status: "PENDING_APPROVAL", error: null } });
}

/** The message is queued: the cancelled drafts are noted on the customer's timeline. */
export async function noteHeldDrafts(h: HeldDrafts): Promise<void> {
  if (h.customerId && h.ids.length) await cancelled(h.customerId, h.ids.length);
}

export async function sweepLateDrafts(now: Date): Promise<number> {
  const sent = await prisma.interestedLeadAuto.findMany({ where: { state: "sent", finishedAt: { gte: new Date(now.getTime() - SWEEP_MS) } }, select: { leadId: true, callLogId: true, finishedAt: true } });
  if (!sent.length) return 0;
  const drafts = await prisma.aiCallFollowup.findMany({
    where: { channel: "WHATSAPP", status: "PENDING_APPROVAL" },
    select: { id: true, customerId: true, sourceCallLogId: true, reason: true, createdAt: true },
  });
  if (!drafts.length) return 0;
  const byCall = new Map(sent.map((a) => [a.callLogId, a]));
  let n = 0;
  for (const d of drafts) {
    if (d.reason === ADDED_BY_ADMIN) continue;
    // The call it came from; a draft from a stage change names none: the customer's latest call.
    const callLogId = d.sourceCallLogId ?? (await prisma.aiCallCustomer.findUnique({ where: { id: d.customerId }, select: { lastCallLogId: true } }))?.lastCallLogId;
    if (!callLogId || !byCall.has(callLogId)) continue;
    const { count } = await prisma.aiCallFollowup.updateMany({ where: { id: d.id, status: "PENDING_APPROVAL" }, data: { status: "CANCELLED", error: DRAFT_CANCELLED } });
    if (!count) continue;
    n++;
    await cancelled(d.customerId, 1);
  }
  return n;
}
