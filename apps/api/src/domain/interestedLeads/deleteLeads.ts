// Interested leads — DELETE and RESTORE (migration 0059, ADMIN only). A SOFT delete: the row stays and only gets
// deletedAt / deletedByEmail, so
//   - the engine never re-creates a lead from the same call (callLogId stays unique and the scan skips it), and the
//     analysis step skips a deleted lead (engine.ts analysePending);
//   - the lead is hidden from Leads, Needs review, Shadow decisions, All and the counters, and shown only on the admins'
//     Deleted tab, where Restore brings it back as it was.
// A delete changes NOTHING else: not the opt-out list, not the WhatsApp contact or its tags, not AI Call Customers or
// Do not call, and it cancels nothing. A lead with any row in this feature's send log (interested_leads_sends) can't be
// deleted, so a message's history always stays visible. Every delete and restore is logged (who, when, the status at
// the time, the number masked). There is no hard delete.

import type { InterestedLead } from "@prisma/client";
import { maskPhone } from "@dispatch/shared";
import { prisma } from "../../prisma.js";
import { suppressionKey, suppressionOf } from "./contacts.js";
import { SUPPRESSION_LABEL } from "./rules.js";
import { InterestedLeadsError, leadView, logEvent, type Actor } from "./store.js";

/** The most leads one "Delete selected" takes. */
export const BULK_DELETE_MAX = 50;

/** The answer to a delete, shown in the confirmation dialog too. */
export const DELETE_EFFECT_TEXT = "Hides the lead from every list. The opt-out list, the WhatsApp contact and any AI call settings are not changed";

export const LEAD_DELETED_EVENT = "lead_deleted";
export const LEAD_RESTORED_EVENT = "lead_restored";

const DELETED_MESSAGE = "This lead was deleted. An admin can restore it from the Deleted tab.";

/** Any action on a lead (send, approve, dismiss, opt-out, …) is refused while it is deleted. */
export async function assertLeadNotDeleted(leadId: string): Promise<void> {
  const lead = await prisma.interestedLead.findUnique({ where: { id: leadId }, select: { deletedAt: true } });
  if (lead?.deletedAt) throw new InterestedLeadsError(409, DELETED_MESSAGE, { code: "lead_deleted" });
}

const statusLabel = (status: string) => status.replace(/_/g, " ");

/** Why this lead can't be deleted, or null: any message in this feature's send log. */
export async function deleteBlockedReason(lead: Pick<InterestedLead, "id" | "status">): Promise<string | null> {
  const sends = await prisma.interestedLeadSend.findMany({ where: { leadId: lead.id }, select: { status: true }, orderBy: [{ attempt: "desc" }, { createdAt: "desc" }] });
  if (sends.length)
    return `This lead has ${sends.length === 1 ? "a WhatsApp message" : `${sends.length} WhatsApp messages`} in the follow-ups send log (latest: ${sends[0]!.status}), so it can't be deleted: its message history must stay visible.`;
  if (lead.status === "sending" || lead.status === "sent")
    return `This lead is ${lead.status}, so it can't be deleted: its message history must stay visible.`;
  if (lead.status === "scheduled") return "This lead is scheduled to be sent: cancel its schedule first.";
  const email = await prisma.interestedLeadEmail.findUnique({ where: { leadId: lead.id }, select: { status: true, batchId: true } });
  if (email?.status === "scheduled") return "This lead's email is scheduled: cancel its schedule first.";
  if (email?.batchId || email?.status === "sending") return "This lead has an email in the Email follow-ups, so it can't be deleted: its history must stay visible.";
  return null;
}

const who = (lead: InterestedLead) => lead.customerName?.trim() || "No name";
const numberOf = (lead: InterestedLead) => maskPhone(lead.waPhone ? `+${lead.waPhone}` : lead.phone);

/** Delete one lead (soft). 404 unknown, 409 already deleted or blocked by its sends (details.code says which). */
export async function deleteLead(leadId: string, actor: Actor, now = new Date()) {
  const lead = await prisma.interestedLead.findUnique({ where: { id: leadId } });
  if (!lead) throw new InterestedLeadsError(404, "Lead not found");
  if (lead.deletedAt) throw new InterestedLeadsError(409, "This lead is already deleted.", { code: "already_deleted" });
  const blocked = await deleteBlockedReason(lead);
  if (blocked) throw new InterestedLeadsError(409, blocked, { code: "has_sends" });
  const { count } = await prisma.interestedLead.updateMany({ where: { id: leadId, deletedAt: null }, data: { deletedAt: now, deletedByEmail: actor.email } });
  if (!count) throw new InterestedLeadsError(409, "This lead changed meanwhile — reload and try again.", { code: "changed" });
  // A send that started between the check and the write wins: the delete is undone and refused.
  const late = await deleteBlockedReason({ id: leadId, status: lead.status });
  if (late) {
    await prisma.interestedLead.updateMany({ where: { id: leadId, deletedAt: now }, data: { deletedAt: null, deletedByEmail: null } });
    throw new InterestedLeadsError(409, late, { code: "has_sends" });
  }
  const masked = numberOf(lead);
  await logEvent({
    type: LEAD_DELETED_EVENT,
    leadId,
    oldValue: lead.status,
    newValue: masked,
    detail: `Deleted ${who(lead)} · ${masked} · status ${statusLabel(lead.status)}. Hidden from every list; the opt-out list, the WhatsApp contact and AI call settings not changed`,
    actor,
  });
  return { deleted: true, id: leadId, status: lead.status, phone: masked, deletedAt: now };
}

/** "Delete selected": at most BULK_DELETE_MAX ids, each deleted (or refused) on its own; one result per id. */
export async function bulkDeleteLeads(ids: string[], actor: Actor) {
  const unique = [...new Set(ids)];
  if (!unique.length) throw new InterestedLeadsError(400, "Pick at least one lead.");
  if (unique.length > BULK_DELETE_MAX) throw new InterestedLeadsError(400, `At most ${BULK_DELETE_MAX} leads can be deleted at a time.`, { max: BULK_DELETE_MAX });
  const results: { id: string; ok: boolean; error?: string; code?: string }[] = [];
  for (const id of unique) {
    try {
      await deleteLead(id, actor);
      results.push({ id, ok: true });
    } catch (err) {
      if (!(err instanceof InterestedLeadsError)) throw err;
      results.push({ id, ok: false, error: err.message, code: (err.details as { code?: string } | undefined)?.code ?? (err.status === 404 ? "not_found" : "refused") });
    }
  }
  return { deleted: results.filter((r) => r.ok).length, refused: results.filter((r) => !r.ok).length, results };
}

/**
 * Restore a deleted lead: first in its list (restoredAt, contactRestore.ts), otherwise as it was (status untouched). When its number is on the opt-out list
 * the answer carries a warning: the lead stays Dismissed and nothing can be sent while the number is listed.
 */
export async function restoreLead(leadId: string, actor: Actor) {
  const lead = await prisma.interestedLead.findUnique({ where: { id: leadId } });
  if (!lead) throw new InterestedLeadsError(404, "Lead not found");
  if (!lead.deletedAt) throw new InterestedLeadsError(409, "This lead is not deleted.", { code: "not_deleted" });
  const { count } = await prisma.interestedLead.updateMany({ where: { id: leadId, deletedAt: { not: null } }, data: { deletedAt: null, deletedByEmail: null, restoredAt: new Date() } });
  if (!count) throw new InterestedLeadsError(409, "This lead changed meanwhile — reload and try again.", { code: "changed" });
  const fresh = (await prisma.interestedLead.findUnique({ where: { id: leadId } }))!;
  const sup = await suppressionOf(suppressionKey(fresh));
  const warning = sup
    ? `This number is on the opt-out list (${SUPPRESSION_LABEL[sup.reason] ?? sup.reason}), so the lead stays ${fresh.status === "dismissed" ? "Dismissed" : statusLabel(fresh.status)} and nothing can be sent to it until the number is removed from the Opt-outs tab. Removing the number does not reopen the lead by itself.`
    : null;
  const masked = numberOf(fresh);
  await logEvent({
    type: LEAD_RESTORED_EVENT,
    leadId,
    oldValue: fresh.status,
    newValue: masked,
    detail: `Restored ${who(fresh)} · ${masked} · status ${statusLabel(fresh.status)} (deleted by ${lead.deletedByEmail ?? "unknown"})${sup ? "; the number is on the opt-out list" : ""}`,
    actor,
  });
  return { restored: true, warning, onOptOutList: !!sup, lead: leadView(fresh, new Map()) };
}
