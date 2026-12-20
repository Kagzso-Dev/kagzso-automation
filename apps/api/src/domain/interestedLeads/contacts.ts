// Interested leads — PHASE 2a (migration 0054): move real interested leads to WhatsApp Contacts with an
// "Interested: <field>" tag, this feature's opt-out / suppression list, the "Wrong lead" (false-positive) flag, and the
// measured rates shown on the settings section.
//
// WhatsApp Contacts stays exactly as it was:
//   - a contact is CREATED only when no contact has that number (whatsapp_contacts.phone is unique; a race is caught);
//     an existing contact is never updated — not its name, business, status or archive state. Only a tag row (in the
//     new whatsapp_contact_tags table) is added next to it.
//   - nobody on the do-not-contact lists, on this feature's opt-out list, or already opted out (contact UNSUBSCRIBED /
//     BLOCKED) is added or tagged.
//   - the list's tag filter and badges read the tag table only, and never fail the list (tagsForContacts).
//
// The opt-out list is this feature's own: everything on it is excluded from lead creation, the tag and every send
// path of Interested leads (blockedReason), in all modes. Adding a number dismisses its open leads, cancels its
// message still waiting in the queue, and removes its "Interested" tag. Nothing here sends a message.

import type { InterestedLead, Prisma } from "@prisma/client";
import { joinName, maskPhone, nameFromFull, normalizeMadamIn } from "@dispatch/shared";
import { optOutUnsubscribesContact } from "../../config/interestedLeads.js";
import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import { genderForWrite, knownGuesses, voicecallPickedGender } from "../genderGuess.js";
import { listSearchWhere } from "../listSearch.js";
import { deps } from "./deps.js";
import { interestTagLabel, rateOf, SUPPRESSION_LABEL, SUPPRESSION_REASONS, type SuppressionReason } from "./rules.js";
import type { Actor } from "./store.js";
import { cancelSendIfWaiting, InterestedLeadsError, latestSend, logEvent } from "./store.js";

const OPTED_OUT_CONTACT = new Set(["UNSUBSCRIBED", "BLOCKED"]);
/** Lead statuses a suppression closes (nothing was sent, or it may still be sent). */
const OPEN = ["analysing", "new", "needs_review", "scheduled", "failed"];

/** The number a lead is suppressed by: its WhatsApp digits, else the call's digits. */
export const suppressionKey = (lead: Pick<InterestedLead, "waPhone" | "phone">): string | null => lead.waPhone ?? (lead.phone.replace(/\D/g, "") || null);

/* ================================================================== the opt-out / suppression list */

export async function suppressionOf(phone: string | null | undefined): Promise<{ reason: SuppressionReason; addedAt: Date } | null> {
  if (!phone) return null;
  const r = await prisma.interestedLeadSuppression.findUnique({ where: { phone }, select: { reason: true, addedAt: true } });
  return r ? { reason: r.reason as SuppressionReason, addedAt: r.addedAt } : null;
}

/** Which of these numbers are on the list (number → reason). */
export async function suppressedAmong(phones: (string | null | undefined)[]): Promise<Map<string, SuppressionReason>> {
  const list = [...new Set(phones.filter((p): p is string => !!p))];
  if (!list.length) return new Map();
  const rows = await prisma.interestedLeadSuppression.findMany({ where: { phone: { in: list } }, select: { phone: true, reason: true } });
  return new Map(rows.map((r) => [r.phone, r.reason as SuppressionReason]));
}

export const suppressionText = (reason: SuppressionReason) => `On the Interested leads opt-out list (${SUPPRESSION_LABEL[reason] ?? reason})`;

/**
 * Put a number on the list (a number is listed once: the first reason stays) and apply it: open leads of that number
 * dismissed, its waiting message cancelled, its "Interested" tag removed, and — for an opt-out — its sent lead's result
 * set to opted out. Returns whether it was newly added. With INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES on, an OPT-OUT (only that
 * reason) also unsubscribes the number's Active / Paused WhatsApp contact (unsubscribeContactOnOptOut).
 */
export async function suppressNumber(
  input: { phone: string; reason: SuppressionReason; leadId?: string | null; note?: string | null; actor: Actor | null; source?: string },
  now = new Date(),
): Promise<{ added: boolean; reason: SuppressionReason }> {
  let added = true;
  let reason = input.reason;
  let rowId: string | null = null;
  try {
    const row = await prisma.interestedLeadSuppression.create({
      data: { phone: input.phone, reason: input.reason, leadId: input.leadId ?? null, note: input.note?.slice(0, 300) || null, addedByEmail: input.actor?.email ?? null, addedAt: now },
    });
    rowId = row.id;
  } catch (err) {
    if ((err as { code?: string })?.code !== "P2002") throw err;
    added = false;
    reason = (await suppressionOf(input.phone))?.reason ?? input.reason;
    rowId = (await prisma.interestedLeadSuppression.findUnique({ where: { phone: input.phone }, select: { id: true } }))?.id ?? null;
  }
  await applySuppression(input.phone, reason, now);
  if (input.reason === "opted_out" && optOutUnsubscribesContact()) await unsubscribeContactOnOptOut(input.phone, rowId, input.leadId ?? null, input.actor);
  if (added) {
    await logEvent({
      type: "suppressed",
      leadId: input.leadId ?? null,
      newValue: reason,
      detail: `${input.phone} added to the opt-out list${input.actor ? "" : ` automatically (${input.source ?? "opt-out reply"})`}${input.note ? `: ${input.note}` : ""}`.slice(0, 500),
      actor: input.actor,
    });
  }
  return { added, reason };
}

/** Contact statuses an opt-out may change to UNSUBSCRIBED; BLOCKED (and UNSUBSCRIBED itself) stay as they are. */
const UNSUBSCRIBABLE = ["ACTIVE", "PAUSED"];
/** The change-log type that marks "this opt-out unsubscribed the WhatsApp contact" (its detail names the opt-out row). */
export const CONTACT_UNSUBSCRIBED_EVENT = "contact_unsubscribed";

/**
 * INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES: the opted-out number's WhatsApp contact → UNSUBSCRIBED, when it exists and is
 * Active or Paused. Never creates a contact, never touches another status. Logged with the opt-out row's id, so
 * "Remove from opt-out list" can tell the person it stays Unsubscribed. NEVER throws: the opt-out itself is already saved.
 */
async function unsubscribeContactOnOptOut(phone: string, rowId: string | null, leadId: string | null, actor: Actor | null): Promise<void> {
  try {
    const contact = await prisma.whatsAppContact.findUnique({ where: { phone }, select: { id: true, status: true } });
    if (!contact || !UNSUBSCRIBABLE.includes(contact.status)) return;
    const { count } = await prisma.whatsAppContact.updateMany({ where: { id: contact.id, status: { in: UNSUBSCRIBABLE as ("ACTIVE" | "PAUSED")[] } }, data: { status: "UNSUBSCRIBED" } });
    if (!count) return;
    await logEvent({
      type: CONTACT_UNSUBSCRIBED_EVENT,
      leadId,
      oldValue: contact.status,
      newValue: "UNSUBSCRIBED",
      detail: `WhatsApp contact ${maskPhone(phone)} set to Unsubscribed after the opt-out (INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES); opt-out row ${rowId ?? "?"}`,
      actor,
    });
  } catch (err) {
    logger.warn({ err, phone: maskPhone(phone) }, "interested leads: the opt-out could not unsubscribe the WhatsApp contact");
  }
}

/**
 * "Remove from opt-out list" (admins): deletes this lead's number from the list. Restores NOTHING — leads stay as they
 * are, no tag comes back, no message is sent. A WhatsApp contact the opt-out set to Unsubscribed stays Unsubscribed (the
 * answer says so: set it back by hand in WhatsApp Contacts). Logged with the number masked.
 */
export async function removeLeadFromOptOut(leadId: string, actor: Actor) {
  const lead = await leadOrThrow(leadId);
  const phone = suppressionKey(lead);
  const row = phone ? await prisma.interestedLeadSuppression.findUnique({ where: { phone } }) : null;
  if (!phone || !row) throw new InterestedLeadsError(404, "This number is not on the opt-out list.");
  return removeSuppressionRow(row, leadId, actor);
}

/**
 * The removal itself, shared by the lead's "Remove from opt-out" and the Opt-outs tab (migration 0059's page change),
 * which works with no lead row for the number at all. Same behaviour and the same "unsuppressed" event (number masked).
 */
async function removeSuppressionRow(row: { id: string; phone: string; reason: string }, leadId: string | null, actor: Actor) {
  const phone = row.phone;
  const { count } = await prisma.interestedLeadSuppression.deleteMany({ where: { id: row.id } });
  if (!count) throw new InterestedLeadsError(404, "This number is not on the opt-out list.");
  const unsubscribedByOptOut = await prisma.interestedLeadEvent.findFirst({ where: { type: CONTACT_UNSUBSCRIBED_EVENT, detail: { contains: row.id } }, select: { id: true } });
  const contact = unsubscribedByOptOut ? await prisma.whatsAppContact.findUnique({ where: { phone }, select: { status: true } }) : null;
  const contactNote =
    contact?.status === "UNSUBSCRIBED"
      ? "The WhatsApp contact was set to Unsubscribed when this number opted out, and it stays Unsubscribed. If the customer agrees to messages again, set it back by hand in WhatsApp Contacts."
      : null;
  const reason = row.reason as SuppressionReason;
  await logEvent({
    type: "unsuppressed",
    leadId,
    oldValue: reason,
    newValue: maskPhone(phone),
    detail: `${maskPhone(phone)} removed from the opt-out list (was ${SUPPRESSION_LABEL[reason] ?? reason}); nothing restored${contactNote ? "; the WhatsApp contact stays Unsubscribed" : ""}`,
    actor,
  });
  return { removed: true, phone: maskPhone(phone), reason, contactNote };
}

/* ================================================================== the Opt-outs tab (ADMIN; the number masked in the list) */

const reasonLabel = (reason: string) => SUPPRESSION_LABEL[reason as SuppressionReason] ?? reason;

/** The opt-out list, newest first. The number is MASKED here; only optOutDetail shows it whole. */
export async function listOptOuts(q: { reason?: SuppressionReason; search?: string; page: number; pageSize: number }) {
  // Search box (listSearch.ts): the number (with or without +91) or who added it. The list still shows it masked.
  const search = listSearchWhere<Prisma.InterestedLeadSuppressionWhereInput>(q.search, { text: ["addedByEmail"], phone: ["phone"] });
  const where: Prisma.InterestedLeadSuppressionWhereInput = { ...(q.reason ? { reason: q.reason } : {}), ...(search ? { AND: [search] } : {}) };
  const [total, rows] = await Promise.all([
    prisma.interestedLeadSuppression.count({ where }),
    prisma.interestedLeadSuppression.findMany({ where, orderBy: [{ addedAt: "desc" }, { id: "desc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  return {
    total,
    items: rows.map((r) => ({
      id: r.id,
      phone: maskPhone(r.phone),
      reason: r.reason,
      reasonLabel: reasonLabel(r.reason),
      addedByEmail: r.addedByEmail, // null = added automatically (an opt-out reply to a message)
      automatic: r.addedByEmail === null,
      addedAt: r.addedAt,
    })),
  };
}

/** One opt-out row with the FULL number (admins), its note, and how many leads have that number (deleted ones too). */
export async function optOutDetail(id: string) {
  const r = await prisma.interestedLeadSuppression.findUnique({ where: { id } });
  if (!r) throw new InterestedLeadsError(404, "This number is not on the opt-out list.");
  const leads = await prisma.interestedLead.count({ where: { waPhone: r.phone } });
  return {
    id: r.id,
    phone: `+${r.phone}`,
    maskedPhone: maskPhone(r.phone),
    reason: r.reason,
    reasonLabel: reasonLabel(r.reason),
    note: r.note,
    leadId: r.leadId,
    leads,
    addedByEmail: r.addedByEmail,
    automatic: r.addedByEmail === null,
    addedAt: r.addedAt,
  };
}

/** "Remove from opt-out" on the Opt-outs tab: works with or without a lead for the number. Restores nothing. */
export async function removeOptOut(id: string, actor: Actor) {
  const row = await prisma.interestedLeadSuppression.findUnique({ where: { id } });
  if (!row) throw new InterestedLeadsError(404, "This number is not on the opt-out list.");
  return removeSuppressionRow(row, row.leadId, actor);
}

async function applySuppression(phone: string, reason: SuppressionReason, now: Date): Promise<void> {
  const why = suppressionText(reason).slice(0, 300);
  // A message of this feature still waiting in the queue is cancelled (one already being sent finishes).
  for (const lead of await prisma.interestedLead.findMany({ where: { waPhone: phone, status: "sending" } })) {
    if (await cancelSendIfWaiting(await latestSend(lead.id), why)) {
      await prisma.interestedLead.updateMany({ where: { id: lead.id, status: "sending" }, data: { status: "dismissed", reason: `Not sent: ${why}`.slice(0, 300), result: null } });
    }
  }
  await prisma.interestedLead.updateMany({ where: { waPhone: phone, status: { in: OPEN } }, data: { status: "dismissed", reason: why, scheduledAt: null } });
  await prisma.whatsAppContactTag.deleteMany({ where: { phone, kind: "interested" } });
  if (reason === "opted_out") {
    for (const lead of await prisma.interestedLead.findMany({ where: { waPhone: phone, sentAt: { not: null } } })) {
      const send = await latestSend(lead.id);
      if (send && !send.optedOutAt) await prisma.interestedLeadSend.update({ where: { id: send.id }, data: { optedOutAt: now } });
      if (lead.result !== "opted_out") await prisma.interestedLead.update({ where: { id: lead.id }, data: { result: "opted_out", resultAt: now } });
    }
  }
}

/* ================================================================== move to WhatsApp Contacts + the tag */

export type ContactResult = "created" | "existing" | "skipped";

/**
 * Move a qualified lead to WhatsApp Contacts: find the contact by its number, or create it (first and last name from
 * the call, nothing else), and tag it "Interested: <field>" with the call date, language and call id. Never changes an
 * existing contact. Skipped (with the reason on the lead) for a number without WhatsApp, on the opt-out list, on the
 * do-not-contact lists, or whose contact has opted out. Once moved, a lead is not moved again.
 */
export async function moveToContacts(leadId: string, actor: Actor | null, now = new Date(), dnc?: Set<string>): Promise<ContactResult | null> {
  const lead = await prisma.interestedLead.findUnique({ where: { id: leadId } });
  if (!lead || lead.contactResult === "created" || lead.contactResult === "existing" || lead.wrongLeadAt) return null;
  const skip = async (note: string): Promise<ContactResult> => {
    await prisma.interestedLead.update({ where: { id: lead.id }, data: { contactResult: "skipped", contactNote: note.slice(0, 300), contactAt: now } });
    await logEvent({ type: "contact_skipped", leadId: lead.id, detail: note, actor });
    return "skipped";
  };
  const phone = lead.waPhone;
  if (!phone) return skip("No valid WhatsApp number");
  const sup = await suppressionOf(phone);
  if (sup) return skip(suppressionText(sup.reason));
  const blocked = dnc ?? (await deps().doNotCallPhones());
  if (blocked.has(`+${phone}`) || blocked.has(lead.phone)) return skip("On a do-not-contact / unsubscribe list");

  let contact = await prisma.whatsAppContact.findUnique({ where: { phone }, select: { id: true, status: true } });
  let result: ContactResult = "existing";
  if (contact && OPTED_OUT_CONTACT.has(contact.status)) return skip(`WhatsApp contact is ${contact.status.toLowerCase()} (opted out)`);
  if (!contact) {
    try {
      const { firstName, lastName } = nameFromFull(normalizeMadamIn(lead.customerName));
      const name = joinName(firstName, lastName);
      const gender = genderForWrite({ name, picked: await voicecallPickedGender(lead.phone, lead.language), known: await knownGuesses([name]) });
      contact = await prisma.whatsAppContact.create({ data: { phone, firstName, lastName, ...gender }, select: { id: true, status: true } });
      result = "created";
    } catch (err) {
      if ((err as { code?: string })?.code !== "P2002") throw err;
      // Added meanwhile (an import, another lead): use it as it is.
      contact = await prisma.whatsAppContact.findUnique({ where: { phone }, select: { id: true, status: true } });
      if (!contact) throw err;
      if (OPTED_OUT_CONTACT.has(contact.status)) return skip(`WhatsApp contact is ${contact.status.toLowerCase()} (opted out)`);
    }
  }
  await writeTag(contact.id, lead, actor);
  await prisma.interestedLead.update({ where: { id: lead.id }, data: { contactId: contact.id, contactResult: result, contactNote: null, contactAt: now } });
  await logEvent({ type: "contact_added", leadId: lead.id, newValue: result, detail: `${interestTagLabel(lead.field)} on ${phone}`, actor });
  return result;
}

/** One tag per contact and label; a newer call refreshes the date, language and call id. */
async function writeTag(contactId: string, lead: InterestedLead, actor: Actor | null): Promise<void> {
  const label = interestTagLabel(lead.field);
  const data = {
    phone: lead.waPhone!,
    kind: "interested",
    field: lead.field,
    callDate: lead.callDate,
    callLanguage: lead.language,
    sourceCallId: lead.consentCallId ?? lead.callLogId,
    leadId: lead.id,
    // Phase C: the industry's id, so a later rename doesn't split the filter (the label keeps the name it had).
    industryId: lead.industryId ?? null,
    createdByEmail: actor?.email ?? null,
  };
  const existing = await prisma.whatsAppContactTag.findFirst({ where: { contactId, label }, select: { id: true, callDate: true } });
  if (existing) {
    if (!existing.callDate || existing.callDate.getTime() <= lead.callDate.getTime()) await prisma.whatsAppContactTag.update({ where: { id: existing.id }, data });
    return;
  }
  try {
    await prisma.whatsAppContactTag.create({ data: { contactId, label, ...data } });
  } catch (err) {
    if ((err as { code?: string })?.code !== "P2002") throw err;
  }
}

/** Count a lead as qualified (once) and move it to WhatsApp Contacts. */
export async function qualifyLead(leadId: string, by: "ai" | "person", actor: Actor | null, now = new Date(), dnc?: Set<string>): Promise<ContactResult | null> {
  await prisma.interestedLead.updateMany({ where: { id: leadId, qualifiedAt: null }, data: { qualifiedAt: now, qualifiedBy: by } });
  return moveToContacts(leadId, actor, now, dnc);
}

/* ================================================================== lead actions (ADMIN and EDITOR) */

async function leadOrThrow(leadId: string): Promise<InterestedLead> {
  const lead = await prisma.interestedLead.findUnique({ where: { id: leadId } });
  if (!lead) throw new InterestedLeadsError(404, "Lead not found");
  return lead;
}

/** "Add to opt-out": the customer opted out, or must not be contacted. */
export async function addLeadToOptOut(leadId: string, body: { reason?: "opted_out" | "do_not_contact"; note?: string | null }, actor: Actor) {
  const lead = await leadOrThrow(leadId);
  const phone = suppressionKey(lead);
  if (!phone) throw new InterestedLeadsError(400, "This lead has no phone number to add.");
  const r = await suppressNumber({ phone, reason: body.reason ?? "opted_out", leadId, note: body.note, actor });
  await closeLead(lead, suppressionText(r.reason));
  return { ...r, phone };
}

/** "Wrong lead": not really interested (or not consenting). The false-positive flag + the number on the list. */
export async function markWrongLead(leadId: string, body: { note?: string | null }, actor: Actor) {
  const lead = await leadOrThrow(leadId);
  const now = new Date();
  const { count } = await prisma.interestedLead.updateMany({ where: { id: leadId, wrongLeadAt: null }, data: { wrongLeadAt: now, wrongLeadByEmail: actor.email } });
  if (!count) throw new InterestedLeadsError(409, "This lead is already marked as a wrong lead.");
  await prisma.whatsAppContactTag.deleteMany({ where: { leadId, kind: "interested" } });
  await logEvent({ type: "wrong_lead", leadId, oldValue: lead.status, detail: body.note?.slice(0, 300) || null, actor });
  const phone = suppressionKey(lead);
  if (phone) await suppressNumber({ phone, reason: "wrong_lead", leadId, note: body.note, actor }, now);
  await closeLead(lead, "Wrong lead");
  return { ok: true };
}

/** The clicked lead itself, when the list did not reach it (no WhatsApp number): closed if still open. */
async function closeLead(lead: InterestedLead, why: string) {
  await prisma.interestedLead.updateMany({ where: { id: lead.id, status: { in: OPEN } }, data: { status: "dismissed", reason: why.slice(0, 300), scheduledAt: null } });
}

/* ================================================================== WhatsApp Contacts: tag badges + filter */

export interface ContactTagView {
  label: string;
  field: string | null;
  callDate: Date | null;
  callLanguage: string | null;
  sourceCallId: string | null;
}

/**
 * The tags of these contacts, for the WhatsApp Contacts list. NEVER throws (no migration 0054, any database error):
 * the list then shows no badge, exactly as before.
 */
export async function tagsForContacts(contactIds: string[]): Promise<Map<string, ContactTagView[]>> {
  const out = new Map<string, ContactTagView[]>();
  if (!contactIds.length) return out;
  try {
    const rows = await prisma.whatsAppContactTag.findMany({
      where: { contactId: { in: contactIds } },
      orderBy: { label: "asc" },
      select: { contactId: true, label: true, field: true, callDate: true, callLanguage: true, sourceCallId: true },
    });
    for (const { contactId, ...t } of rows) out.set(contactId, [...(out.get(contactId) ?? []), t]);
  } catch (err) {
    logger.debug({ err: err instanceof Error ? err.message : String(err) }, "whatsapp contact tags not readable — list shown without tags");
  }
  return out;
}

/** The WhatsApp Contacts list's tag filter: `{}` without a tag; else only contacts carrying it (none if unreadable). */
export async function contactTagWhere(tag: unknown): Promise<{ id?: { in: string[] } }> {
  if (typeof tag !== "string" || !tag.trim()) return {};
  try {
    const label = tag.trim().slice(0, 80);
    // Phase C: also the tags of the industry that has this name NOW (written under its old name before a rename).
    const ids = await industryIdsLabelled(label);
    const rows = await prisma.whatsAppContactTag.findMany({ where: ids.length ? { OR: [{ label }, { industryId: { in: ids } }] } : { label }, select: { contactId: true } });
    return { id: { in: [...new Set(rows.map((r) => r.contactId))] } };
  } catch {
    return { id: { in: [] } };
  }
}

/** The industries whose CURRENT name gives this tag label (none when the 0055 tables can't be read). */
async function industryIdsLabelled(label: string): Promise<string[]> {
  const all = await prisma.followUpIndustry.findMany({ select: { id: true, name: true } }).catch(() => [] as { id: string; name: string }[]);
  return all.filter((i) => interestTagLabel(i.name) === label).map((i) => i.id);
}

/**
 * The tag labels in use, with how many contacts carry each (for the filter). Phase C: a tag with an industry id is
 * counted under that industry's CURRENT name, so a renamed industry is one entry.
 */
export async function tagLabels(): Promise<{ label: string; count: number }[]> {
  const rows = await prisma.whatsAppContactTag.findMany({ select: { label: true, industryId: true } });
  const industries = await prisma.followUpIndustry.findMany({ select: { id: true, name: true } }).catch(() => [] as { id: string; name: string }[]);
  const nameOf = new Map(industries.map((i) => [i.id, i.name]));
  const counts = new Map<string, number>();
  for (const r of rows) {
    const label = r.industryId && nameOf.has(r.industryId) ? interestTagLabel(nameOf.get(r.industryId)) : r.label;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([label, count]) => ({ label, count })).sort((a, b) => a.label.localeCompare(b.label));
}

/* ================================================================== measurement */

/**
 * The rates on the settings section, MEASURED from what people flagged:
 *   false positives  leads the AI alone qualified (interested + evidence + confidence ≥ threshold) that a person then
 *                    marked "Wrong lead", of all leads the AI qualified
 *   opt-outs         sent leads whose number opted out (a STOP reply, an unsubscribed contact, or "Add to opt-out"),
 *                    of all leads a message went to
 */
export async function measurement() {
  // 0059: a deleted lead is left out of the false-positive counts (the opt-out rate is unchanged: a lead with a message
  // can't be deleted).
  const ai: Prisma.InterestedLeadWhereInput = { qualifiedBy: "ai", qualifiedAt: { not: null }, deletedAt: null };
  const [qualified, wrongLead, wrongLeadAll, sent, optedOut, ...byReason] = await Promise.all([
    prisma.interestedLead.count({ where: ai }),
    prisma.interestedLead.count({ where: { ...ai, wrongLeadAt: { not: null } } }),
    prisma.interestedLead.count({ where: { wrongLeadAt: { not: null }, deletedAt: null } }),
    prisma.interestedLead.count({ where: { sentAt: { not: null } } }),
    prisma.interestedLead.count({ where: { sentAt: { not: null }, result: "opted_out" } }),
    ...SUPPRESSION_REASONS.map((reason) => prisma.interestedLeadSuppression.count({ where: { reason } })),
  ]);
  const reasons = Object.fromEntries(SUPPRESSION_REASONS.map((r, i) => [r, byReason[i]])) as Record<SuppressionReason, number>;
  return {
    falsePositive: { rate: rateOf(wrongLead, qualified), wrongLead, qualified, wrongLeadAll, measured: qualified > 0 },
    optOut: { rate: rateOf(optedOut, sent), optedOut, sent, measured: sent > 0 },
    suppressed: { total: byReason.reduce((a, b) => a + b, 0), ...reasons },
  };
}
