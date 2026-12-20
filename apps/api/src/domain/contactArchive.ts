// Auto-remove finished contacts (migration 0048): an ARCHIVE, never a delete.
//
//   email          a successful scheduled email          → Contact.archivedAt, reason "sent"
//   whatsapp       a successful scheduled WhatsApp send  → whatsapp_contacts.archivedAt, reason "sent"
//   calls-<lang>   a call result of Interested / Not     → ai_call_customers.archivedAt, reason "interested" /
//                  interested (that language's customers)   "not_interested"
//
// Each only while that schedule's own "Remove contact from list after send" switch is on (default OFF), and its
// ENABLE_*_SCHEDULE flag. Archived rows leave the Contacts lists, Total and the schedule runs; the "already sent"
// ledger, unsubscribe / do-not-call checks and the import duplicate check still see them. Restore clears both fields
// and sets restoredAt, which puts the contact first in its list (contactRestore.ts).
// A failure reported later (email hard bounce, WhatsApp "failed" from Meta) puts a "sent" contact back in the list.

import { archiveReasonForCallStage, type ArchiveReason, type SendScheduleChannel } from "@dispatch/shared";
import { isChannelScheduleEnabled } from "../config/sendSchedule.js";
import { logger } from "../logger.js";
import { prisma } from "../prisma.js";
import { restoredFromArchive } from "./contactRestore.js";
import { getSendSchedule } from "./sendSchedule.js";

/** Where clause for "not archived" (every list, count and runner uses it). */
export const NOT_ARCHIVED = { archivedAt: null } as const;

/** Is this channel's "Remove contact from list after send" switch on? Never throws (false on any error). */
export async function removeAfterSendOn(channel: SendScheduleChannel): Promise<boolean> {
  try {
    if (!isChannelScheduleEnabled(channel)) return false;
    const cfg = await getSendSchedule(channel);
    return cfg?.removeAfterSend === true;
  } catch {
    return false;
  }
}

/** Email: archive after a successful scheduled send, if the email schedule's switch is on. */
export async function archiveEmailContactAfterSend(contactId: string): Promise<boolean> {
  if (!(await removeAfterSendOn("email"))) return false;
  const r = await prisma.contact.updateMany({
    where: { id: contactId, archivedAt: null },
    data: { archivedAt: new Date(), archiveReason: "sent" },
  });
  if (r.count) logger.info({ contactId }, "email contact archived after send");
  return r.count > 0;
}

/** WhatsApp: archive after a successful scheduled send, if the WhatsApp schedule's switch is on. */
export async function archiveWhatsAppContactAfterSend(contactId: string): Promise<boolean> {
  if (!(await removeAfterSendOn("whatsapp"))) return false;
  const r = await prisma.whatsAppContact.updateMany({
    where: { id: contactId, archivedAt: null },
    data: { archivedAt: new Date(), archiveReason: "sent" },
  });
  if (r.count) logger.info({ contactId }, "whatsapp contact archived after send");
  return r.count > 0;
}

/**
 * Calls: after a call result set the customer's stage. Interested / Not interested archive (if that language's
 * switch is on). Any other stage for the SAME call (a refined result) brings back a customer that call archived.
 */
export async function archiveCallCustomerForStage(
  customer: { id: string; language: string; archivedAt: Date | null },
  stage: string,
  logId: string,
): Promise<"archived" | "restored" | null> {
  const reason = archiveReasonForCallStage(stage);
  if (!reason) {
    if (!customer.archivedAt) return null;
    const byThisCall = await prisma.aiCallCustomerEvent.findFirst({
      where: { customerId: customer.id, type: "archived", refId: logId },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    if (byThisCall && byThisCall.createdAt.getTime() >= customer.archivedAt.getTime() - 1000) {
      await prisma.aiCallCustomer.updateMany({
        where: { id: customer.id, archiveReason: { in: ["interested", "not_interested"] } },
        data: restoredFromArchive(),
      });
      return "restored";
    }
    return null;
  }
  if (!(await removeAfterSendOn(`calls-${customer.language}` as SendScheduleChannel))) return null;
  const r = await prisma.aiCallCustomer.updateMany({
    where: { id: customer.id, deletedAt: null },
    data: { archivedAt: customer.archivedAt ?? new Date(), archiveReason: reason },
  });
  if (r.count) logger.info({ customerId: customer.id, logId, reason }, "ai call customer archived after call result");
  return r.count ? "archived" : null;
}

/** Email hard bounce: a contact archived as "sent" goes back to the list (it shows as Bounced; still never re-sent). */
export async function unarchiveEmailAfterFailure(contactId: string): Promise<void> {
  await prisma.contact.updateMany({ where: { id: contactId, archiveReason: "sent" }, data: restoredFromArchive() });
}

/** WhatsApp "failed" reported by Meta after the send: the contact goes back to the list. */
export async function unarchiveWhatsAppAfterFailure(contactId: string, sentAt: Date | null): Promise<void> {
  await prisma.whatsAppContact.updateMany({
    where: { id: contactId, archiveReason: "sent", ...(sentAt ? { archivedAt: { gte: sentAt } } : {}) },
    data: restoredFromArchive(),
  });
}

/* ------------------------------------------------------------------ Restore (the pages' per-row action) */

export async function restoreEmailContact(id: string): Promise<boolean> {
  const r = await prisma.contact.updateMany({ where: { id, archivedAt: { not: null } }, data: restoredFromArchive() });
  return r.count > 0;
}

export async function restoreWhatsAppContact(id: string): Promise<boolean> {
  const r = await prisma.whatsAppContact.updateMany({ where: { id, archivedAt: { not: null } }, data: restoredFromArchive() });
  return r.count > 0;
}

export async function restoreCallCustomer(id: string, at = new Date()): Promise<boolean> {
  const r = await prisma.aiCallCustomer.updateMany({
    where: { id, deletedAt: null, archivedAt: { not: null } },
    data: restoredFromArchive(at),
  });
  return r.count > 0;
}

export type { ArchiveReason };
