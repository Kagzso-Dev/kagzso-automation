// "Already received": every WhatsApp message and email a customer was sent before, from any feature. READ ONLY.
//   WhatsApp   whatsapp_sends by phone (batches, schedules, follow-ups, Inbox replies)
//   Email      ManualSendBatchItem by address (survives a deleted contact) + EmailLog by contact (campaigns, triggers,
//              single sends). An email in both is listed once: the log has its latest status, the item its batch.
// A customer is matched by phone (toWhatsAppDigits, so +91…, 91… and 10 digits are one number) and by email address
// (trimmed, lowercase): the address typed on a follow-up email, the ones saved on their Voicecall and Email contacts.
// Imports nothing of the features that use it (they import this).

import { normalizePhoneE164, toWhatsAppDigits } from "@dispatch/shared";
import type { EmailStatus, WhatsAppSendStatus } from "@prisma/client";
import { logger } from "../logger.js";
import { prisma } from "../prisma.js";

export type MessageChannel = "whatsapp" | "email";
export interface EarlierMessage {
  channel: MessageChannel;
  kind: "template" | "inbox_reply";
  /** The template's name (an email without one: its subject). Null = the template was deleted. */
  template: string | null;
  at: Date;
  by: "auto" | "person";
  status: "queued" | "sent" | "delivered" | "read" | "opened" | "clicked" | "failed";
  batchId: string | null;
}
/** Failed and bounced messages are listed, but did not reach the customer. */
export const isReceived = (m: EarlierMessage) => m.status !== "failed";
/** The latest message the customer did receive (messages are newest first). */
export const lastReceived = (list: readonly EarlierMessage[] | undefined) => list?.find(isReceived) ?? null;

/** The number already received (or is being sent) this template — from any feature, not only this one. */
export async function alreadyReceived(waPhone: string | null, templateId: string): Promise<boolean> {
  if (!waPhone) return false;
  const n = await prisma.whatsAppSend.count({ where: { phone: waPhone, templateId, status: { in: ["QUEUED", "SENDING", "SENT", "DELIVERED", "READ"] } } });
  return n > 0;
}

/* ================================================================== who */

export interface Who {
  phones: Set<string>;
  emails: Set<string>;
}
/** Digits with country code. A landline is not on WhatsApp, but still tells whose email addresses these are. */
const phoneKey = (raw: string | null | undefined): string | null => (raw ? (toWhatsAppDigits(raw) ?? normalizePhoneE164(raw, "91")?.slice(1) ?? null) : null);
const emailKey = (raw: string | null | undefined): string | null => (raw ?? "").trim().toLowerCase() || null;
/** Every form a number is stored in: 919876543210, +919876543210, and 9876543210 on email contacts. */
const storedForms = (phones: readonly string[]) => phones.flatMap((p) => [p, `+${p}`, ...(/^91\d{10}$/.test(p) ? [p.slice(2)] : [])]);
const unique = <T>(list: readonly (T | null | undefined)[]) => [...new Set(list.filter((x): x is T => x != null))];

/** The numbers and addresses of these people: their own, and the addresses saved anywhere for the same number. */
export async function whoIs(people: readonly { id: string; phone: string | null; email?: string | null }[]): Promise<Map<string, Who>> {
  const out = new Map<string, Who>();
  for (const p of people) out.set(p.id, { phones: new Set(unique([phoneKey(p.phone)])), emails: new Set(unique([emailKey(p.email)])) });
  const phones = unique(people.map((p) => phoneKey(p.phone)));
  if (!phones.length) return out;
  const stored = { in: storedForms(phones) };
  const [customers, contacts, leads] = await Promise.all([
    prisma.aiCallCustomer.findMany({ where: { phone: stored, email: { not: null } }, select: { phone: true, email: true } }),
    prisma.contact.findMany({ where: { phone: stored }, select: { phone: true, email: true } }),
    prisma.interestedLead.findMany({ where: { waPhone: { in: phones } }, select: { id: true, waPhone: true } }),
  ]);
  const typed = leads.length ? await prisma.interestedLeadEmail.findMany({ where: { leadId: { in: leads.map((l) => l.id) }, email: { not: null } }, select: { leadId: true, email: true } }) : [];
  const phoneOfLead = new Map(leads.map((l) => [l.id, l.waPhone]));
  const emailsOf = new Map<string, Set<string>>();
  for (const r of [...customers, ...contacts, ...typed.map((t) => ({ phone: phoneOfLead.get(t.leadId) ?? null, email: t.email }))]) {
    const [phone, email] = [phoneKey(r.phone), emailKey(r.email)];
    if (phone && email) emailsOf.set(phone, (emailsOf.get(phone) ?? new Set()).add(email));
  }
  for (const who of out.values()) for (const p of who.phones) for (const e of emailsOf.get(p) ?? []) who.emails.add(e);
  return out;
}

/** These leads' people. A lead without a WhatsApp number still has the address typed on its own email. */
export async function whoAreLeads(leads: readonly { id: string; phone: string; waPhone: string | null }[]): Promise<Map<string, Who>> {
  const own = leads.length ? await prisma.interestedLeadEmail.findMany({ where: { leadId: { in: leads.map((l) => l.id) }, email: { not: null } }, select: { leadId: true, email: true } }) : [];
  const typed = new Map(own.map((r) => [r.leadId, r.email]));
  return whoIs(leads.map((l) => ({ id: l.id, phone: l.waPhone ?? l.phone, email: typed.get(l.id) })));
}

/* ================================================================== what they were sent */

/** Every earlier message of each person, newest first. */
export async function earlierMessages(who: ReadonlyMap<string, Who>): Promise<Map<string, EarlierMessage[]>> {
  const all = [...who.values()];
  const [byPhone, byEmail] = await Promise.all([whatsAppOf(unique(all.flatMap((w) => [...w.phones]))), emailsTo(unique(all.flatMap((w) => [...w.emails])))]);
  return new Map(
    [...who].map(([id, w]) => [id, [...[...w.phones].flatMap((p) => byPhone.get(p) ?? []), ...[...w.emails].flatMap((e) => byEmail.get(e) ?? [])].sort((a, b) => b.at.getTime() - a.at.getTime())]),
  );
}

const push = <T>(map: Map<string, T[]>, key: string, value: T) => void map.set(key, [...(map.get(key) ?? []), value]);

const WA_STATUS: Partial<Record<WhatsAppSendStatus, EarlierMessage["status"]>> = { QUEUED: "queued", SENDING: "queued", SENT: "sent", DELIVERED: "delivered", READ: "read", FAILED: "failed" };

async function whatsAppOf(phones: string[]): Promise<Map<string, EarlierMessage[]>> {
  const out = new Map<string, EarlierMessage[]>();
  if (!phones.length) return out;
  const rows = await prisma.whatsAppSend.findMany({
    where: { phone: { in: phones.flatMap((p) => [p, `+${p}`]) }, status: { in: Object.keys(WA_STATUS) as WhatsAppSendStatus[] } },
    select: { phone: true, batchId: true, templateId: true, status: true, sentAt: true, failedAt: true, createdAt: true },
  });
  const [names, auto] = await Promise.all([whatsAppNames(unique(rows.map((r) => r.templateId))), automaticBatches(unique(rows.map((r) => r.batchId)))]);
  for (const r of rows) {
    push(out, r.phone.replace(/^\+/, ""), {
      channel: "whatsapp",
      kind: r.batchId || r.templateId ? "template" : "inbox_reply",
      template: (r.templateId && names.get(r.templateId)) || null,
      at: r.sentAt ?? r.failedAt ?? r.createdAt,
      by: r.batchId && auto.has(r.batchId) ? "auto" : "person",
      status: WA_STATUS[r.status]!,
      batchId: r.batchId,
    });
  }
  return out;
}

const LOG_STATUS: Record<EmailStatus, EarlierMessage["status"]> = { QUEUED: "queued", SENT: "sent", DELIVERED: "delivered", OPENED: "opened", CLICKED: "clicked", COMPLAINED: "delivered", BOUNCED: "failed", FAILED: "failed" };
/** manual:<template>:<contact>:<time> and sched:<template>:<contact> (domain/idempotency.ts, sendScheduleEmail.ts) */
const KEY = /^(manual|sched):([^:]+):/;

async function emailsTo(emails: string[]): Promise<Map<string, EarlierMessage[]>> {
  const out = new Map<string, EarlierMessage[]>();
  if (!emails.length) return out;
  const [items, contacts] = await Promise.all([
    prisma.manualSendBatchItem.findMany({ where: { email: { in: emails } }, select: { id: true, batchId: true, contactId: true, email: true, status: true, sentAt: true, createdAt: true, emailLogId: true } }),
    prisma.contact.findMany({ where: { email: { in: emails } }, select: { id: true, email: true } }),
  ]);
  const contactIds = contacts.map((c) => c.id);
  const linked = unique(items.map((i) => i.emailLogId));
  const logs =
    contactIds.length || linked.length
      ? await prisma.emailLog.findMany({
          where: { OR: [{ contactId: { in: contactIds } }, { id: { in: linked } }] },
          select: { id: true, contactId: true, idempotencyKey: true, status: true, subject: true, campaignId: true, triggerId: true, sentAt: true, failedAt: true, createdAt: true },
        })
      : [];
  const batchIds = unique(items.map((i) => i.batchId));
  const [batches, campaigns, triggers, auto] = await Promise.all([
    batchIds.length ? prisma.manualSendBatch.findMany({ where: { id: { in: batchIds } }, select: { id: true, templateId: true, deletedTemplateName: true } }) : [],
    findIn(unique(logs.map((l) => l.campaignId)), (id) => prisma.campaign.findMany({ where: { id }, select: { id: true, templateId: true, scheduleType: true } })),
    findIn(unique(logs.map((l) => l.triggerId)), (id) => prisma.trigger.findMany({ where: { id }, select: { id: true, templateId: true } })),
    automaticBatches(batchIds),
  ]);
  const batchOf = new Map(batches.map((b) => [b.id, b]));
  const campaignOf = new Map(campaigns.map((c) => [c.id, c]));
  const triggerOf = new Map(triggers.map((t) => [t.id, t]));
  const templateOfLog = (l: (typeof logs)[number]) => KEY.exec(l.idempotencyKey)?.[2] ?? campaignOf.get(l.campaignId ?? "")?.templateId ?? triggerOf.get(l.triggerId ?? "")?.templateId ?? null;
  const names = await emailNames(unique([...batches.map((b) => b.templateId), ...logs.map(templateOfLog)]));

  // Each item goes with its log. One being sent right now is not linked yet: it is the newer log of its template.
  const itemsOf = new Map<string, typeof items>();
  const alone: typeof items = [];
  const known = new Set(logs.map((l) => l.id));
  const taken = new Set(linked);
  for (const i of items) {
    const log =
      (i.emailLogId && known.has(i.emailLogId) && i.emailLogId) ||
      (["PENDING", "SENDING"].includes(i.status) && logs.find((l) => l.contactId === i.contactId && !taken.has(l.id) && l.createdAt >= i.createdAt && templateOfLog(l) === batchOf.get(i.batchId)?.templateId)?.id);
    if (log) push(itemsOf, log, i);
    else alone.push(i);
  }
  const addressOf = new Map(contacts.map((c) => [c.id, emailKey(c.email)!]));
  const NOT_SENT = ["SKIPPED", "CANCELLED"];
  for (const l of logs) {
    const its = itemsOf.get(l.id) ?? [];
    if (its.length && its.every((i) => NOT_SENT.includes(i.status)) && ["FAILED", "QUEUED"].includes(l.status)) continue; // never sent, nor tried
    const item = its.find((i) => i.status === "SENT") ?? its.at(-1);
    const batch = item && batchOf.get(item.batchId);
    const templateId = templateOfLog(l) ?? batch?.templateId;
    push(out, item ? emailKey(item.email)! : addressOf.get(l.contactId)!, {
      channel: "email",
      kind: "template",
      template: (templateId && names.get(templateId)) || batch?.deletedTemplateName || l.subject,
      at: l.sentAt ?? l.failedAt ?? l.createdAt,
      by: l.triggerId || l.idempotencyKey.startsWith("sched:") || campaignOf.get(l.campaignId ?? "")?.scheduleType === "RECURRING" || (item && auto.has(item.batchId)) ? "auto" : "person",
      status: LOG_STATUS[l.status],
      batchId: item?.batchId ?? null,
    });
  }
  // Without a log: still waiting, or the contact and its logs were deleted.
  for (const i of alone) {
    if (NOT_SENT.includes(i.status)) continue;
    const batch = batchOf.get(i.batchId);
    push(out, emailKey(i.email)!, {
      channel: "email",
      kind: "template",
      template: (batch?.templateId && names.get(batch.templateId)) || batch?.deletedTemplateName || null,
      at: i.sentAt ?? i.createdAt,
      by: auto.has(i.batchId) ? "auto" : "person",
      status: i.status === "SENT" ? "sent" : i.status === "FAILED" ? "failed" : "queued",
      batchId: i.batchId,
    });
  }
  return out;
}

const findIn = async <T>(ids: string[], read: (id: { in: string[] }) => Promise<T[]>): Promise<T[]> => (ids.length ? read({ in: ids }) : []);
const nameMap = (rows: { id: string; name: string }[]) => new Map(rows.map((r) => [r.id, r.name]));
const whatsAppNames = async (ids: string[]) => nameMap(await findIn(ids, (id) => prisma.whatsAppTemplate.findMany({ where: { id }, select: { id: true, name: true } })));
const emailNames = async (ids: string[]) => nameMap(await findIn(ids, (id) => prisma.template.findMany({ where: { id }, select: { id: true, name: true } })));

/** The batches no person sent: automatic follow-ups (WhatsApp, email) and the sending schedules. */
async function automaticBatches(ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const batchId = { in: ids };
  const rows = await Promise.all([
    prisma.interestedLeadSend.findMany({ where: { batchId, via: "auto" }, select: { batchId: true } }),
    prisma.interestedLeadEmail.findMany({ where: { batchId, sentVia: "auto" }, select: { batchId: true } }),
    prisma.scheduledSendRun.findMany({ where: { batchId }, select: { batchId: true } }),
  ]);
  return new Set(unique(rows.flat().map((r) => r.batchId)));
}

/* ================================================================== the follow-up lists */

/** The event written after an automatic send to a customer who already had a message (autoTimeline.noteEarlier). */
export const EARLIER_NOTE = "auto_earlier_message";
export interface RowEarlier {
  /** The badge: the last message received, other than this row's own. */
  received: { at: Date; channel: MessageChannel } | null;
  /** It was sent automatically although there was an earlier message, of this date. */
  earlierNote: string | null;
}

/**
 * The badge and the note of these rows. `own`: the row's own batches, which are not "earlier". Never throws: the lists
 * work without it.
 */
export async function earlierOfRows(channel: MessageChannel, leads: readonly { id: string; phone: string; waPhone: string | null }[], own: (leadId: string) => readonly (string | null)[]): Promise<Map<string, RowEarlier>> {
  if (!leads.length) return new Map();
  try {
    const [messages, notes] = await Promise.all([
      whoAreLeads(leads).then(earlierMessages),
      prisma.interestedLeadEvent.findMany({ where: { leadId: { in: leads.map((l) => l.id) }, type: EARLIER_NOTE, newValue: channel }, orderBy: { createdAt: "asc" }, select: { leadId: true, oldValue: true } }),
    ]);
    const noteOf = new Map(notes.map((n) => [n.leadId, n.oldValue]));
    return new Map(
      leads.map((l) => {
        const mine = own(l.id);
        const last = lastReceived(messages.get(l.id)?.filter((m) => !(m.batchId && mine.includes(m.batchId))));
        return [l.id, { received: last && { at: last.at, channel: last.channel }, earlierNote: noteOf.get(l.id) ?? null }];
      }),
    );
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "earlier messages could not be read for the list");
    return new Map();
  }
}
