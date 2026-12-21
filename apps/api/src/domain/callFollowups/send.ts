// Call follow-ups (Phase C) — the manual "WhatsApp" send of one interested lead: a person picks a template COPY (the
// matched one is pre-selected) and ONE listing (the suggestions first), sees the message as it will be sent, and sends.
//
// Every rule is checked again on the server right before sending (rules.followUpBlocks), with a clear reason for each:
// consent evidence, the opt-out / do-not-contact lists, a template copy, the same template already sent to this number
// by ANY feature, Meta's approval asked FRESH (not the 5-minute cache), a changed / deleted source template, every
// placeholder filled, the sending hours and today's cap. The message then goes through the separate sender (sender.ts)
// into the EXISTING WhatsApp queue and send log. Who sent it and when is saved on interested_leads_sends.
//
// Copies are the only source of templates: Settings' old template-per-industry map is never used to send.

import { startOfTodayIn } from "@dispatch/shared";
import type { FollowUpClient, FollowUpIndustry, FollowUpListing, FollowUpTemplateCopy, InterestedLead, InterestedLeadSettings } from "@prisma/client";
import { MAX_SEND_ATTEMPTS } from "../../config/interestedLeads.js";
import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import { buildWhatsAppVars } from "../whatsappSend.js";
import { qualifyLead } from "../interestedLeads/contacts.js";
import { evidenceTexts, windowState } from "../interestedLeads/rules.js";
import { isInterestedLead, leadStage, stageLabel, stopHeard } from "../interestedLeads/stages.js";
import {
  alreadyReceived,
  blockedReason,
  consentFromPerson,
  effectiveCap,
  getSettings,
  InterestedLeadsError,
  leadView,
  logConsentConfirmed,
  logConsentOverride,
  logEvent,
  messagingLimit,
  modeOf,
  recipientFor,
  type Actor,
} from "../interestedLeads/store.js";
import { copyUnusable, copyView, sourcesById, templateCheck } from "./catalog.js";
import { waDefaultIds } from "./defaults.js";
import { followUpDeps } from "./deps.js";
import { isManualCheck } from "./industry.js";
import { copiesFor, copyLite, listingsFor, suggestedOf } from "./matching.js";
import { approvalOf, followUpBlocks, isFollowUpOnlyTemplate, pickCopy, pickCopyOrGeneric, renderBody, resolvePlaceholders, stringList, unsafeMappings, type Block } from "./rules.js";

/** The statuses a person may send from (a failed lead: its one retry). */
export const SENDABLE = ["new", "needs_review", "failed"];

export interface SendInput {
  copyId?: string | null;
  listingId?: string | null;
  /** Transcript line positions a person ticks as the consent evidence (when none is saved). */
  consentLines?: number[];
  /** The person ticked "I confirm this line shows the customer agreed to WhatsApp" (required with ticked lines). */
  consentConfirmed?: boolean;
}

/** 0063: the worker sending a lead a person scheduled (or sent in bulk), at the time they picked. */
export interface ScheduledRun {
  scheduledAt: Date;
  now: Date;
}

const notFound = (what: string) => new InterestedLeadsError(404, `${what} not found`);
const bad = (m: string) => new InterestedLeadsError(400, m);

async function leadOrThrow(leadId: string) {
  const lead = await prisma.interestedLead.findUnique({ where: { id: leadId } });
  if (!lead) throw notFound("Lead");
  return lead;
}

const listingFill = (l: FollowUpListing | null) =>
  l ? { title: l.title, area: l.area, location: l.location, price: l.price, details: l.details, photoUrls: stringList(l.photoUrls) } : null;

export interface Evaluation {
  copy: FollowUpTemplateCopy | null;
  listing: FollowUpListing | null;
  client: FollowUpClient | null;
  industry: FollowUpIndustry | null;
  values: Record<string, string>;
  missing: string[];
  body: string | null;
  approval: { checked: boolean; approved: boolean; detail: string };
  copyProblem: string | null;
  suppressed: string | null;
  duplicate: boolean;
  window: ReturnType<typeof windowState>;
  consent: Awaited<ReturnType<typeof consentFromPerson>> | null;
  consentProblem: string | null;
  recipient: Awaited<ReturnType<typeof recipientFor>>;
  /** Today's cap, already lowered to Meta's messaging limit when that is smaller. */
  dailyCap: number;
  blocks: Block[];
}

/**
 * Check one lead + copy + listing against every rule. `fresh`: ask Meta now (the send); otherwise the cached answer
 * (the preview, Shadow). `sentToday` is counted by the caller's own measure (sends, or Shadow's would-sends).
 */
export async function evaluate(
  lead: InterestedLead,
  input: SendInput,
  o: { s: InterestedLeadSettings; fresh: boolean; actor: Actor | null; now: Date; sentToday: number; dnc?: Set<string>; sendable?: readonly string[]; defaultForUnclear?: boolean },
): Promise<Evaluation> {
  const copyId = input.copyId || lead.copyId;
  const copy = copyId ? await prisma.followUpTemplateCopy.findUnique({ where: { id: copyId } }) : null;
  if (input.copyId && !copy) throw notFound("Template copy");

  // One listing per message: the copy's own listing when it has one, else the one picked.
  let listing: FollowUpListing | null = null;
  const listingId = copy?.listingId || input.listingId || null;
  if (listingId) {
    listing = await prisma.followUpListing.findUnique({ where: { id: listingId } });
    if (!listing) throw notFound("Listing");
    if (!listing.active && !copy?.listingId) throw bad(`The listing “${listing.title}” is not active: pick another one.`);
  }
  const clientId = copy?.clientId || listing?.clientId || lead.clientId;
  const client = clientId ? await prisma.followUpClient.findUnique({ where: { id: clientId } }) : null;
  const industryId = copy?.industryId || lead.industryId;
  const industry = industryId ? await prisma.followUpIndustry.findUnique({ where: { id: industryId } }) : null;

  // Consent: the saved evidence, or the customer's lines ticked now. The AI's "no" can't be overridden.
  let consent: Evaluation["consent"] = null;
  let consentProblem: string | null = null;
  try {
    consent = await consentFromPerson(lead, input.consentLines, o.actor ?? { id: "", email: "" }, input.consentConfirmed);
  } catch (err) {
    if (!(err instanceof InterestedLeadsError)) throw err;
    consentProblem = err.message;
  }

  const recipient = await recipientFor(lead);
  const contact = buildWhatsAppVars({ ...recipient, phone: lead.waPhone });
  const placeholders = copy ? stringList(copy.placeholders) : [];
  const map = (copy?.placeholderMap && typeof copy.placeholderMap === "object" ? copy.placeholderMap : {}) as Record<string, string>;
  const { values, missing } = resolvePlaceholders(placeholders, map, { contact, listing: listingFill(listing), client, industry });

  let approval = { checked: false, approved: false, detail: "no template copy" };
  let copyProblem: string | null = null;
  let duplicate = false;
  let unsafeMapping: string[] = [];
  if (copy) {
    const check = await templateCheck(copy.sourceTemplateId, o.fresh);
    approval = { checked: check.checked, approved: check.approved, detail: check.detail };
    const verdict = approvalOf(check);
    if (o.fresh && verdict !== copy.approvalStatus) {
      // Meta's fresh answer is saved on the copy (as "Re-check status" would).
      await prisma.followUpTemplateCopy.update({
        where: { id: copy.id },
        data: { approvalStatus: verdict, approvalDetail: check.detail.slice(0, 300) || null, approvalCheckedAt: o.now, headerType: check.headerType },
      });
      copy.headerType = check.headerType;
    }
    const sources = await sourcesById([copy.sourceTemplateId]);
    copyProblem = copyUnusable(copy, sources);
    // A follow-up-only template still filled from the customer's own details (the default mapping) is never sent.
    const followUpOnly = isFollowUpOnlyTemplate({ metaTemplateName: copy.metaTemplateName, displayName: sources.get(copy.sourceTemplateId)?.name });
    unsafeMapping = unsafeMappings(placeholders, map, followUpOnly);
    if (!copyProblem && copy.language !== lead.language) copyProblem = `“${copy.name}” is for ${copy.language} calls; this call was in ${lead.language}.`;
    duplicate = await alreadyReceived(lead.waPhone, copy.sourceTemplateId);
  }

  const suppressed = await blockedReason(lead, o.dnc);
  const window = windowState({ startTime: o.s.startTime, endTime: o.s.endTime, timezone: o.s.timezone, startDate: null, endDate: null }, o.now);
  const limit = await messagingLimit(o.now);
  const notSendable = !(o.sendable ?? SENDABLE).includes(lead.status)
    ? `This lead is ${lead.status.replace("_", " ")}: it can't be sent now.`
    : lead.sendAttempts >= MAX_SEND_ATTEMPTS
      ? `Already tried ${lead.sendAttempts} times: not sent again.`
      : null;

  const dailyCap = effectiveCap(o.s.dailyCap, limit);
  const blocks = followUpBlocks({
    modeOff: modeOf(o.s) === "off",
    notSendable,
    // 0065: Full auto sending the default message because the industry is unclear (its option is ON): that is the point.
    manualCheck: isManualCheck(lead) && !o.defaultForUnclear,
    consentProblem,
    stopHeard: stopHeard(lead),
    // A person's send only (Full auto has its own test mode: the lead then stays for a person).
    testMode: !!o.actor && o.s.testMode && !stringList(o.s.testAllowlist).includes(lead.waPhone ?? ""),
    suppressed,
    copyName: copy?.name ?? null,
    duplicate,
    approval,
    copyProblem,
    missing,
    unsafeMapping,
    window: window.open ? { open: true, opensAt: null } : { open: false, opensAt: window.opensAt },
    sentToday: o.sentToday,
    dailyCap,
  });
  return {
    copy,
    listing,
    client,
    industry,
    values,
    missing,
    body: copy ? renderBody(copy.body, values) : null,
    approval,
    copyProblem,
    suppressed,
    duplicate,
    window,
    consent,
    consentProblem,
    recipient,
    dailyCap,
    blocks,
  };
}

/** Messages this feature queued today (in the settings' time zone), cancelled ones not counted. */
export async function sentTodayCount(s: InterestedLeadSettings, now: Date): Promise<number> {
  return prisma.interestedLeadSend.count({ where: { createdAt: { gte: startOfTodayIn(s.timezone, now) }, status: { not: "cancelled" } } });
}

/** What the send modal opens with: the copies for the call's language, the listings (suggested first), the pre-selection. */
export async function sendOptions(leadId: string) {
  const lead = await leadOrThrow(leadId);
  const copies = await copiesFor(lead.language);
  const sources = await sourcesById(copies.map((c) => c.row.sourceTemplateId));
  const listings = await listingsFor(lead.industryId, lead.clientId);
  const suggested = suggestedOf(lead).filter((id) => listings.some((l) => l.id === id && l.active));
  const listingId = suggested[0] ?? null;
  const lites = copies.map((c) => copyLite(c.row, c.unusable));
  const defaultId = waDefaultIds(await getSettings())[lead.language];
  const current = lead.copyId ? copies.find((c) => c.row.id === lead.copyId) : undefined;
  const pre =
    // The lead's own pick, unless it is only a Generic one that was never sent: then the industry's own (it may have been
    // approved since), else the default message (0065).
    current && !current.unusable && current.row.approvalStatus !== "not_approved" && (current.row.kind !== "company" || lead.sendAttempts > 0)
      ? current.row.id
      : (pickCopyOrGeneric(lites, { industryId: lead.industryId, clientId: lead.clientId, listingId, language: lead.language }, defaultId)?.id ?? null);
  const [industry, client] = await Promise.all([
    lead.industryId ? prisma.followUpIndustry.findUnique({ where: { id: lead.industryId }, select: { id: true, name: true } }) : null,
    lead.clientId ? prisma.followUpClient.findUnique({ where: { id: lead.clientId }, select: { id: true, name: true } }) : null,
  ]);
  const rank = new Map(suggested.map((id, i) => [id, i]));
  return {
    leadId: lead.id,
    language: lead.language,
    topic: lead.topic,
    location: lead.locationHint,
    budget: lead.budgetHint,
    matchedBy: lead.matchedBy,
    industry,
    client,
    hasConsentEvidence: stringList(lead.consentLines).length > 0,
    copies: copies.map((c) => ({ ...copyView(c.row, sources), usable: !c.unusable && c.row.approvalStatus !== "not_approved" })),
    listings: [...listings]
      .sort((a, b) => (rank.get(a.id) ?? 99) - (rank.get(b.id) ?? 99))
      .map((l) => ({ id: l.id, title: l.title, area: l.area, location: l.location, price: l.price, active: l.active, photoUrls: stringList(l.photoUrls), suggested: rank.has(l.id) })),
    copyId: pre,
    listingId,
    // 0063: the industry dropdown (picking one loads its template), the verdict on this call and both comments.
    industryOptions: await industryOptions(lead.language, lites),
    genericCopyId: pickCopyOrGeneric(lites, { industryId: null, clientId: null, listingId: null, language: lead.language }, defaultId)?.id ?? null,
    industryConfirmed: lead.industryConfirmed,
    industryConfirmedByEmail: lead.industryConfirmedByEmail,
    aiComment: lead.aiComment,
    transcriptComment: lead.transcriptComment,
  };
}

/** Every industry, with the template it would send in this language: its own approved one (approved) or none (the Generic). */
export async function industryOptions(language: string, lites?: ReturnType<typeof copyLite>[]) {
  const all = lites ?? (await copiesFor(language)).map((c) => copyLite(c.row, c.unusable));
  const industries = await prisma.followUpIndustry.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } });
  return industries.map((i) => {
    const copy = pickCopy(all, { industryId: i.id, clientId: null, listingId: null, language });
    return { id: i.id, name: i.name, copyId: copy?.id ?? null, approved: copy?.approvalStatus === "approved" };
  });
}

/** The message as it will be sent, and every rule it breaks now (Meta's cached answer). Nothing is written. */
export async function previewSend(leadId: string, input: SendInput, actor: Actor) {
  const lead = await leadOrThrow(leadId);
  const s = await getSettings();
  const now = new Date();
  const e = await evaluate(lead, input, { s, fresh: false, actor, now, sentToday: await sentTodayCount(s, now) });
  return {
    copyId: e.copy?.id ?? null,
    listingId: e.listing?.id ?? null,
    body: e.body,
    values: e.values,
    missing: e.missing,
    clientName: e.client?.name ?? null,
    industryName: e.industry?.name ?? null,
    blocks: e.blocks,
    canSend: e.blocks.length === 0,
  };
}

/**
 * Send ONE follow-up message (admin, route). Refused with 409 and the first rule's reason (all of them in `details`)
 * when anything blocks it. The lead is claimed first, so a second click can never send it twice.
 */
export async function sendFollowUp(leadId: string, input: SendInput, actor: Actor, scheduled?: ScheduledRun) {
  const lead = await leadOrThrow(leadId);
  const s = await getSettings();
  const now = scheduled?.now ?? new Date();
  const sendable = scheduled ? ["scheduled"] : SENDABLE;
  const e = await evaluate(lead, input, { s, fresh: true, actor, now, sentToday: await sentTodayCount(s, now), sendable });
  if (e.blocks.length)
    throw new InterestedLeadsError(409, `Not sent: ${e.blocks[0]!.reason}`, { code: e.blocks[0]!.code, blocks: e.blocks, metaUnreachable: !!e.copy && !e.approval.checked });
  const copy = e.copy!;
  const attempt = lead.sendAttempts + 1;
  const { count } = await prisma.interestedLead.updateMany({
    // A schedule cancelled or moved meanwhile is not this one any more.
    where: { id: lead.id, status: { in: sendable }, ...(scheduled ? { scheduledAt: scheduled.scheduledAt } : {}) },
    data: {
      ...(e.consent?.extra ?? {}),
      status: "sending",
      scheduledAt: null,
      scheduledByEmail: null,
      templateId: copy.sourceTemplateId,
      copyId: copy.id,
      listingId: e.listing?.id ?? null,
      sentVia: "manual",
      sendAttempts: attempt,
      reason: null,
      result: "queued",
    },
  });
  if (!count) throw new InterestedLeadsError(409, "This lead changed meanwhile: reload and try again.");
  const send = await prisma.interestedLeadSend.create({
    data: { leadId: lead.id, attempt, via: "manual", templateId: copy.sourceTemplateId, copyId: copy.id, listingId: e.listing?.id ?? null, status: "queued", createdByEmail: actor.email },
  });
  try {
    const name = [e.recipient.firstName, e.recipient.lastName].filter(Boolean).join(" ") || null;
    const batchId = await followUpDeps().createBatch({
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
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await prisma.interestedLeadSend.update({ where: { id: send.id }, data: { status: "failed", error: msg.slice(0, 500) } });
    await prisma.interestedLead.update({ where: { id: lead.id }, data: { status: "failed", reason: `Could not queue the message: ${msg}`.slice(0, 300), result: "failed" } });
    logger.warn({ leadId: lead.id, err: msg }, "call follow-ups: the WhatsApp queue refused the message");
    throw new InterestedLeadsError(502, `Could not queue the message: ${msg}`.slice(0, 300));
  }
  if (e.consent?.picked.length) await logEvent({ type: "consent_evidence", leadId, newValue: "person", detail: `${e.consent.picked.length} transcript line(s) ticked`, actor });
  if (e.consent?.picked.length) await logConsentConfirmed(lead, evidenceTexts(e.consent.picked), actor);
  if (e.consent?.override) await logConsentOverride(leadId, e.consent.picked.length, actor);
  await logEvent({
    type: "manual_sent",
    leadId,
    newValue: copy.name.slice(0, 64),
    detail: `${lead.customerName ?? lead.phone} — attempt ${attempt}${scheduled ? "; scheduled" : ""}${isInterestedLead(lead) ? "" : `; ${stageLabel(leadStage(lead))}`}${e.listing ? `; listing ${e.listing.title}` : ""}`.slice(0, 500),
    actor,
  });
  // A person sending it is a person approving it: qualified (by a person) and moved to WhatsApp Contacts, tagged. Not a
  // lead of another call stage (0067): it is not an interested one.
  if (isInterestedLead(lead)) await qualifyLead(leadId, "person", actor).catch((err) => logger.warn({ leadId, err: err instanceof Error ? err.message : String(err) }, "call follow-ups: move to WhatsApp Contacts failed"));
  return leadView((await prisma.interestedLead.findUnique({ where: { id: leadId } }))!, new Map(), null, null, { copyName: copy.name });
}
