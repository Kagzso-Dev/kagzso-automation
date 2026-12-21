// Email follow-ups (migration 0063): the follow-up EMAIL of an interested customer, with its own status, schedule and
// result (interested_leads_emails), next to the WhatsApp one. The industry, both comments and Manual Check are the
// lead's own and shared (callFollowups/industry.ts, manualCheck.ts). What is Email's: the address, the template
// (templates.ts) and the sending, which goes through the EXISTING email bulk-send queue (its daily cap, gaps,
// suppression and domain checks all still apply).
//
// A row is "new" when an automatic send would be allowed to send it, else "manual_check" with the reason. `blocks` stop
// everybody; `warnings` only keep it from being sent automatically: a person can still decide to send.

import { startOfTodayIn } from "@dispatch/shared";
import type { Contact, InterestedLead, InterestedLeadEmail, InterestedLeadSettings, Prisma, Template } from "@prisma/client";
import { ALLOWLIST_MAX, EMAIL_MAX_ATTEMPTS, EMAIL_PREPARE_BATCH, fullAutoThreshold, LIMITS } from "../../config/interestedLeads.js";
import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import { render, RenderError, type RenderInput } from "../../render/render.js";
import { buildVars } from "../vars.js";
import { byRestoredFirst, restoredFirstPage } from "../contactRestore.js";
import { earlierOfRows, type RowEarlier } from "../earlierMessages.js";
import { defaultOff, NO_DEFAULT, stopHeard, type DefaultWhy } from "../callFollowups/defaults.js";
import { isManualCheck } from "../callFollowups/industry.js";
import { MANUAL_CHECK_TEXT, stringList } from "../callFollowups/rules.js";
import { checkedItems, checkedTime, type BulkResult } from "../callFollowups/schedule.js";
import { suppressionKey, suppressionOf } from "../interestedLeads/contacts.js";
import { skipsOf, TEST_MODE, type AutoSkip } from "../interestedLeads/autoSkip.js";
import { noteEmailPassedBy } from "../interestedLeads/autoTimeline.js";
import { currentHold, withHeld } from "../interestedLeads/holds.js";
import { consentLinesOf, getSettings, industryNamesOf, InterestedLeadsError, leadSearchWhere, leadView, logEvent, modeOf, runTotalsOf, type Actor } from "../interestedLeads/store.js";
import { emailDeps } from "./deps.js";
import { approvedEmailTemplates, emailDefaultLost, resolveEmailTemplate, type ResolvedEmailTemplate } from "./templates.js";

/** The reason on a row that only test mode stopped; the page says it in its own words (autoSkip). */
export const EMAIL_TEST_REASON = "Test mode: not one of the test addresses. Send it by hand.";
/** A person may send or schedule from these. */
const OPEN = ["new", "manual_check", "failed"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface EmailProblem {
  code: string;
  reason: string;
}
export interface EmailEvaluation {
  email: string | null;
  businessName: string | null;
  templateId: string | null;
  templateName: string | null;
  /** The Generic template is used (the industry has none of its own, or a person chose Generic). */
  generic: boolean;
  /** 0065, automatic sending only: the default message is used, and why. */
  defaultUsed: DefaultWhy | null;
  subject: string | null;
  html: string | null;
  blocks: EmailProblem[];
  warnings: EmailProblem[];
}

export const normalizeEmail = (v: string | null | undefined): string | null => (v ?? "").trim().toLowerCase() || null;
const words = (status: string) => status.replace(/_/g, " ");

export interface EvaluateOptions {
  /** The statuses it may be sent from. */
  from?: readonly string[];
  /** Judged for automatic sending: the default message's two options apply (0065). Otherwise a person decides. */
  auto?: boolean;
  /** The template a person picked for this one email (one of the approved ones of the call's language). */
  templateId?: string | null;
}

/** Automatic email may look at this call: it is ON, the call was read since, and no person took the industry over. */
const autoApplies = (lead: InterestedLead, s: InterestedLeadSettings) =>
  s.emailAutoEnabled && !!s.emailAutoFromAt && !!lead.analysedAt && lead.analysedAt >= s.emailAutoFromAt && !lead.industryConfirmedByEmail;

/** Every rule for one lead's email, read fresh. Nothing is written. */
export async function evaluateEmail(
  lead: InterestedLead,
  row: Pick<InterestedLeadEmail, "email" | "status" | "attempts"> | null,
  s: InterestedLeadSettings,
  o: EvaluateOptions = {},
): Promise<EmailEvaluation> {
  const from = o.from ?? OPEN;
  const blocks: EmailProblem[] = [];
  const warnings: EmailProblem[] = [];
  const block = (code: string, reason: string) => void blocks.push({ code, reason });
  const warn = (code: string, reason: string) => void warnings.push({ code, reason });

  if (lead.deletedAt) block("lead_deleted", "This lead was deleted.");
  if (row && !from.includes(row.status)) block("not_sendable", `This email is ${words(row.status)}: it can't be sent now.`);
  else if (row && row.attempts >= EMAIL_MAX_ATTEMPTS) block("not_sendable", `Already tried ${row.attempts} times: not sent again.`);
  if (lead.stopRequested) block("stop_requested", "The customer asked on the call not to be contacted.");
  if (lead.interested !== true) block("not_interested", "The customer was not interested on the call.");
  if (stopHeard(lead)) warn("stop_heard", "The AI heard a request not to be contacted, but could not quote it: check the call.");
  if (lead.wrongLeadAt) block("wrong_lead", "Marked as a wrong lead.");
  const unclear = isManualCheck(lead);
  // 0065: an automatic email to a customer whose industry is unclear is the default message, while that is ON.
  const unclearOff = unclear && o.auto ? defaultOff(s, "email", "unclear", lead) : null;
  let used: DefaultWhy | null = unclear && o.auto && !unclearOff ? "unclear" : null;
  if (unclear && !used) block("industry_unconfirmed", unclearOff ? `The industry is unclear. ${unclearOff}.` : `${MANUAL_CHECK_TEXT}.`);
  else if (!unclear && lead.industryConfirmed !== true) warn("industry_unconfirmed", "This call is from before industries were checked: choose the industry.");

  const customer = await emailDeps()
    .customerFor(lead)
    .catch(() => null);
  const email = normalizeEmail(row?.email) ?? normalizeEmail(customer?.email);
  let contact: Contact | null = null;
  if (!email) block("no_address", "No email address is saved for this customer.");
  else if (!EMAIL_RE.test(email)) block("bad_address", "The saved email address is not valid.");
  else {
    contact = await prisma.contact.findUnique({ where: { email } });
    if (contact && (await emailDeps().isSuppressed(contact.id))) block("unsubscribed", "This address unsubscribed, bounced or complained.");
    else if (!(await emailDeps().domainAllowed(email))) block("domain_not_allowed", "Email to this address's domain is not allowed (Settings, sending domains).");
  }
  const sup = await suppressionOf(suppressionKey(lead));
  if (sup?.reason === "do_not_contact") block("do_not_contact", "The customer is on the opt-out list (do not contact).");
  else if (sup) warn("opted_out", "The customer is on the WhatsApp opt-out list.");
  if (customer?.doNotCall) warn("do_not_call", "The customer is marked Do not call.");
  if (lead.status === "dismissed" && lead.whatsappDeclined !== true) warn("dismissed", "The lead was dismissed on the WhatsApp follow-ups page.");
  // Automatic email needs the customer's "yes" on the call, like WhatsApp; without it the row is in Manual Check and a person
  // decides. NOTE: that "yes" is currently the WhatsApp one: the agent asks to send the details on WhatsApp, and the analysis
  // records whatsappConsent with its transcript lines. When agents ask for email on its own, read that answer here instead.
  if (lead.whatsappConsent !== true || !consentLinesOf(lead).length) warn("no_consent", "The customer did not clearly say yes on the call to getting the details: a person decides.");
  if ((lead.confidence ?? 0) < fullAutoThreshold(s.confidenceThreshold)) warn("low_confidence", "The AI is not sure enough that the customer was interested.");

  let t: ResolvedEmailTemplate | null;
  if (o.templateId) {
    const picked = (await approvedEmailTemplates(lead.language)).find((x) => x.id === o.templateId);
    const template = picked && (await prisma.template.findUnique({ where: { id: picked.id } }));
    t = picked && template ? { template, generic: picked.generic } : null;
  } else t = await resolveEmailTemplate(used === "unclear" ? null : lead.industryId, lead.language);
  // Only where automatic email is on for the industry: any other row just waits for a person, Generic template and all.
  if (o.auto && !unclear && lead.industryId && t?.generic && (await prisma.followUpIndustry.findUnique({ where: { id: lead.industryId }, select: { emailAutoSend: true } }))?.emailAutoSend) {
    const off = defaultOff(s, "email", "missing", lead);
    if (off) warn("default_off", `No approved email template for ${lead.field ?? "this industry"} in this language. ${off}.`);
    else used = "missing";
  }
  let out: { subject: string; html: string } | null = null;
  if (!t && o.templateId) block("no_template", "The email template picked is not approved any more: pick another one.");
  else if (!t) {
    const none = `${NO_DEFAULT}${(await emailDefaultLost(lead.language)) ? " (the one picked is not approved, or changed since)" : ""}`;
    block("no_template", used === "unclear" ? `The industry is unclear. ${none}: add one in Templates.` : `No approved email template for this industry and language. ${none}: add one in Templates.`);
  } else {
    try {
      out = renderFor(t.template, lead, contact, email, customer?.businessName ?? null);
    } catch (err) {
      if (!(err instanceof RenderError)) throw err;
      block("template_problem", `“${t.template.name}” can't be filled for this customer: ${err.message}.`);
    }
    if (email && (await alreadyEmailed(contact?.id ?? null, email, t.template.id, lead.id))) block("duplicate_template", "This address already received this email.");
  }
  return {
    email,
    businessName: customer?.businessName ?? null,
    templateId: t?.template.id ?? null,
    templateName: t?.template.name ?? null,
    generic: !!t?.generic,
    defaultUsed: used,
    subject: out?.subject ?? null,
    html: out?.html ?? null,
    blocks,
    warnings,
  };
}

/** The email as the bulk-send worker will render it (no tracking, no footer: a one-to-one email, like a manual send). */
function renderFor(t: Template, lead: InterestedLead, contact: Contact | null, email: string | null, businessName: string | null) {
  const [first = "", ...rest] = (lead.customerName ?? "").trim().split(/\s+/);
  const to = contact ?? ({ email: email ?? "", firstName: first, lastName: rest.join(" "), phone: lead.phone, businessName, customFields: {}, status: "ACTIVE", gender: "unspecified" } as unknown as Contact);
  const r = render({
    subject: t.subject,
    htmlBody: t.htmlBody,
    textBody: t.textBody,
    declaredVariables: stringList(t.variables),
    vars: buildVars(to),
    includeComplianceFooter: false,
    kind: t.kind,
    links: t.links as RenderInput["links"],
    meeting: t.meeting as RenderInput["meeting"],
    imageUrl: t.imageUrl,
    videoUrl: t.videoUrl,
    images: t.images as RenderInput["images"],
    videos: t.videos as RenderInput["videos"],
  });
  return { subject: r.subject, html: r.html };
}

/** This address already got (or is getting) this template: from this page, or by a manual or bulk send. */
async function alreadyEmailed(contactId: string | null, email: string, templateId: string, leadId: string): Promise<boolean> {
  const own = await prisma.interestedLeadEmail.count({ where: { email, templateId, leadId: { not: leadId }, status: { in: ["sending", "sent"] } } });
  if (own) return true;
  if (!contactId) return false;
  return (await prisma.emailLog.count({ where: { contactId, idempotencyKey: { startsWith: `manual:${templateId}:` }, status: { not: "FAILED" } } })) > 0;
}

/* ================================================================== rows */

const leadOf = async (leadId: string) => {
  const lead = await prisma.interestedLead.findUnique({ where: { id: leadId } });
  if (!lead) throw new InterestedLeadsError(404, "Lead not found");
  return lead;
};
const rowOf = (leadId: string) => prisma.interestedLeadEmail.findUnique({ where: { leadId } });

const verdictOf = (e: EmailEvaluation) => {
  const p = e.blocks[0] ?? e.warnings[0];
  if (p) return { status: "manual_check", reason: p.reason.slice(0, 300), defaultUsed: null };
  // An unclear industry stays in Manual Check until the default email goes (tick.ts picks it up by defaultUsed): a person
  // can still choose the industry first.
  if (e.defaultUsed === "unclear") return { status: "manual_check", reason: `${MANUAL_CHECK_TEXT}.`, defaultUsed: "unclear" };
  return { status: "new", reason: null, defaultUsed: null };
};

/** Make the email row of an interested lead, or judge an open one again (the industry, address or template changed). */
export async function refreshEmailRow(leadId: string, settings?: InterestedLeadSettings): Promise<InterestedLeadEmail | null> {
  const lead = await leadOf(leadId);
  const row = await rowOf(leadId);
  if (row && !["new", "manual_check"].includes(row.status)) return row;
  if (!row && (lead.interested !== true || lead.status === "analysing" || lead.stage)) return null; // 0067: a stage = a WhatsApp-only lead
  const s = settings ?? (await getSettings());
  const e = await evaluateEmail(lead, row, s, { auto: autoApplies(lead, s) });
  const v = verdictOf(e);
  if (!row) {
    try {
      const made = await prisma.interestedLeadEmail.create({ data: { leadId, ...v } });
      await noteEmailPassedBy(lead, s, v, e.email);
      return made;
    } catch (err) {
      if ((err as { code?: string })?.code !== "P2002") throw err;
      return rowOf(leadId);
    }
  }
  await prisma.interestedLeadEmail.updateMany({ where: { id: row.id, status: row.status }, data: v });
  return rowOf(leadId);
}

/** Rows for the interested leads that have none yet, newest first. Stops at the first pass where nothing is missing. */
export async function prepareEmailRows(): Promise<number> {
  const s = await getSettings();
  let made = 0;
  for (let skip = 0; ; skip += EMAIL_PREPARE_BATCH) {
    const leads = await prisma.interestedLead.findMany({
      where: { interested: true, stage: null, status: { not: "analysing" } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip,
      take: EMAIL_PREPARE_BATCH,
      select: { id: true },
    });
    const ids = leads.map((l) => l.id);
    const have = new Set(ids.length ? (await prisma.interestedLeadEmail.findMany({ where: { leadId: { in: ids } }, select: { leadId: true } })).map((r) => r.leadId) : []);
    const missing = ids.filter((id) => !have.has(id));
    for (const id of missing) if (await refreshEmailRow(id, s)) made++;
    if (!missing.length || leads.length < EMAIL_PREPARE_BATCH) return made;
  }
}

/** A template was picked, approved or removed: the open rows of that language are judged again. */
export async function refreshOpenRows(language: string): Promise<void> {
  const s = await getSettings();
  const leads = await prisma.interestedLead.findMany({ where: { interested: true, stage: null, deletedAt: null, language }, orderBy: { createdAt: "desc" }, take: 2000, select: { id: true } });
  const rows = await prisma.interestedLeadEmail.findMany({ where: { leadId: { in: leads.map((l) => l.id) }, status: { in: ["new", "manual_check"] } }, select: { leadId: true } });
  for (const r of rows) await refreshEmailRow(r.leadId, s);
}

/* ================================================================== the page */

export const EMAIL_TABS = { leads: ["new", "scheduled", "sending", "sent", "failed"], manual_check: ["manual_check"], all: null } as const;
export type EmailTab = keyof typeof EMAIL_TABS;

export async function listEmails(q: { tab: EmailTab; search?: string; language?: string; page: number; pageSize: number }) {
  await prepareEmailRows().catch((err) => {
    if (["P2021", "P2022"].includes((err as { code?: string })?.code ?? "")) throw err; // no migration 0063: said so
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "email follow-ups: rows could not be prepared");
  });
  const search = await leadSearchWhere(q.search, q.language);
  const found = await prisma.interestedLead.findMany({
    where: { interested: true, stage: null, deletedAt: null, ...(q.language ? { language: q.language } : {}), ...(search ? { AND: [search] } : {}) },
    select: { id: true, restoredAt: true },
    orderBy: { createdAt: "desc" },
    take: 20_000,
  });
  const leadIds = found.map((l) => l.id);
  // A restored lead's email row comes first too (contactRestore.ts); the date is on the lead, not on the row.
  const restoredAt = new Map(found.flatMap((l) => (l.restoredAt ? [[l.id, l.restoredAt] as const] : [])));
  const statuses = EMAIL_TABS[q.tab];
  const where: Prisma.InterestedLeadEmailWhereInput = { leadId: { in: leadIds }, ...(statuses ? { status: { in: [...statuses] } } : {}) };
  const [total, manualCheck, rows] = await Promise.all([
    prisma.interestedLeadEmail.count({ where }),
    prisma.interestedLeadEmail.count({ where: { leadId: { in: leadIds }, status: "manual_check" } }),
    restoredFirstPage({ skip: (q.page - 1) * q.pageSize, take: q.pageSize }, async ({ where: w, skip, take }) => {
      if (!w.restoredAt) return prisma.interestedLeadEmail.findMany({ where: { AND: [where, { leadId: { notIn: [...restoredAt.keys()] } }] }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip, take });
      const back = restoredAt.size ? await prisma.interestedLeadEmail.findMany({ where: { AND: [where, { leadId: { in: [...restoredAt.keys()] } }] } }) : [];
      return back.map((r) => ({ ...r, restoredAt: restoredAt.get(r.leadId) })).sort(byRestoredFirst).slice(skip, skip + take);
    }),
  ]);
  const leads = rows.length ? await prisma.interestedLead.findMany({ where: { id: { in: rows.map((r) => r.leadId) } } }) : [];
  const byId = new Map(leads.map((l) => [l.id, l]));
  const open = new Set(rows.filter((r) => ["new", "manual_check"].includes(r.status)).map((r) => r.leadId));
  const [runTotals, names, skips, earlier] = await Promise.all([
    runTotalsOf(leads),
    industryNamesOf(leads),
    skipsOf("email", leads.filter((l) => open.has(l.id))).then(async (own) => withHeld("email", await getSettings(), [...open], own)),
    earlierOfRows("email", leads, (id) => rows.filter((r) => r.leadId === id).map((r) => r.batchId)),
  ]);
  const items = [];
  for (const r of rows) {
    const lead = byId.get(r.leadId);
    if (lead) items.push(await emailView(lead, r, { runTotal: runTotals.get(lead.callLogId) ?? null, industryName: (lead.industryId && names.get(lead.industryId)) || null, autoSkip: skips.get(lead.id) ?? null, earlier: earlier.get(lead.id) }));
  }
  return { total, manualCheck, items };
}

async function emailView(lead: InterestedLead, r: InterestedLeadEmail, { autoSkip, earlier, ...extra }: { runTotal: number | null; industryName: string | null; autoSkip?: AutoSkip | null; earlier?: RowEarlier }) {
  const testOnly = r.reason === EMAIL_TEST_REASON && ["new", "manual_check"].includes(r.status);
  const customer = await emailDeps()
    .customerFor(lead)
    .catch(() => null);
  const saved = normalizeEmail(customer?.email);
  // Once sent (or being sent): the template it went with. Before that: the one it would go with now.
  const used = r.templateId ? await prisma.template.findUnique({ where: { id: r.templateId }, select: { name: true } }) : null;
  const next = r.templateId ? null : await resolveEmailTemplate(r.defaultUsed === "unclear" ? null : lead.industryId, lead.language);
  return {
    lead: leadView(lead, new Map(), null, null, { ...extra, businessName: customer?.businessName ?? null }),
    email: {
      status: r.status,
      reason: testOnly ? null : r.reason,
      // The switch that keeps automatic email from it, until it is sent.
      autoSkip: testOnly ? TEST_MODE : (autoSkip ?? null),
      // The last message this customer already received, and the date of an earlier one an automatic email came after.
      received: earlier?.received ?? null,
      earlierNote: earlier?.earlierNote ?? null,
      address: r.email ?? saved,
      addressTyped: !!r.email && r.email !== saved,
      templateName: used?.name ?? next?.template.name ?? null,
      generic: !!next?.generic,
      // 0065: the default message it was sent with automatically (or tried to), and why.
      defaultUsed: r.sentVia === "auto" ? (r.defaultUsed ?? null) : null,
      sentVia: r.sentVia,
      scheduledAt: r.scheduledAt,
      scheduledByEmail: r.scheduledByEmail,
      sentByEmail: r.sentByEmail,
      sentAt: r.sentAt,
      result: r.result,
    },
  };
}

/** The email as it will be sent, and every rule it breaks now. */
export async function previewEmail(leadId: string, templateId?: string | null) {
  const lead = await leadOf(leadId);
  const e = await evaluateEmail(lead, await rowOf(leadId), await getSettings(), { templateId });
  return { ...e, canSend: e.blocks.length === 0, templates: await approvedEmailTemplates(lead.language) };
}

/** A person types the address when none (or a wrong one) is saved. Kept on this email only; null = the saved one again. */
export async function setEmailAddress(leadId: string, address: string | null, actor: Actor) {
  const email = normalizeEmail(address);
  if (email && (!EMAIL_RE.test(email) || email.length > 191)) throw new InterestedLeadsError(400, "Enter a valid email address.", { email: "invalid" });
  const row = (await rowOf(leadId)) ?? (await refreshEmailRow(leadId));
  if (!row) throw new InterestedLeadsError(409, "The customer was not interested on this call.");
  const { count } = await prisma.interestedLeadEmail.updateMany({ where: { id: row.id, status: { in: OPEN } }, data: { email } });
  if (!count) throw new InterestedLeadsError(409, `This email is ${words(row.status)}: its address can't be changed.`);
  await logEvent({ type: "email_address_set", leadId, newValue: email ? "typed" : "saved address", actor });
  await refreshEmailRow(leadId);
}

export async function dismissEmail(leadId: string, actor: Actor) {
  const { count } = await prisma.interestedLeadEmail.updateMany({ where: { leadId, status: { in: OPEN } }, data: { status: "dismissed", reason: `Dismissed by ${actor.email}` } });
  if (!count) throw new InterestedLeadsError(409, "This email can't be dismissed now: reload and try again.");
  await logEvent({ type: "email_dismissed", leadId, actor });
}

/* ================================================================== sending: now, or at a time */

/** Send these emails now (at null) or at a time. Each is accepted or refused on its own, with the reason. `templateId`: picked for one email. */
export async function sendEmails(input: { leadIds: string[]; at: Date | null; templateId?: string | null }, actor: Actor, now = new Date()) {
  const ids = checkedItems(input.leadIds.map((leadId) => ({ leadId }))).map((i) => i.leadId);
  const at = checkedTime(input.at, now);
  const s = await getSettings();
  const results: BulkResult[] = [];
  const claimed: Claimed[] = [];
  const addresses = new Set<string>();
  for (const id of ids) {
    const no = (error: string, code = "refused") => void results.push({ id, ok: false, error, code });
    const lead = await prisma.interestedLead.findUnique({ where: { id } });
    const row = lead && ((await rowOf(id)) ?? (await refreshEmailRow(id, s)));
    if (!lead || !row) {
      no(lead ? "The customer was not interested on this call." : "Lead not found", lead ? "not_interested" : "not_found");
      continue;
    }
    const e = await evaluateEmail(lead, row, s, { templateId: input.templateId });
    if (e.blocks[0]) {
      no(e.blocks[0].reason, e.blocks[0].code);
      continue;
    }
    if (addresses.has(e.email!)) {
      no("Another selected customer has the same email address: it is sent only once.", "duplicate_address");
      continue;
    }
    if (input.at) {
      const { count } = await prisma.interestedLeadEmail.updateMany({
        where: { id: row.id, status: { in: OPEN } },
        // The template a person picked is kept for its time; none: the one that fits then.
        data: { status: "scheduled", scheduledAt: at, scheduledByEmail: actor.email, reason: null, templateId: input.templateId ?? null, defaultUsed: null },
      });
      if (!count) {
        no("This email changed meanwhile: reload and try again.", "changed");
        continue;
      }
    } else {
      const c = await claimEmail(lead, row, e, { via: "manual", from: OPEN, byEmail: actor.email, now });
      if (!c) {
        no("This email changed meanwhile: reload and try again.", "changed");
        continue;
      }
      claimed.push(c);
    }
    addresses.add(e.email!);
    results.push({ id, ok: true });
  }
  for (const f of await handOver(claimed)) Object.assign(results.find((x) => x.id === f.leadId)!, { ok: false, error: f.error, code: "queue_error" });
  const accepted = results.filter((r) => r.ok).length;
  if (accepted)
    await logEvent({ type: input.at ? "email_scheduled" : "email_sent", newValue: `${accepted} email(s)`, detail: `${accepted} of ${ids.length} picked${input.at ? `, scheduled for ${at.toISOString()}` : ""}`, actor });
  return { accepted, refused: results.length - accepted, at, results };
}

export interface Claimed {
  rowId: string;
  lead: InterestedLead;
  templateId: string;
  email: string;
  businessName: string | null;
}

/** Take the row for sending: one claim wins, so an email is never sent twice. Null = someone else took it. */
export async function claimEmail(
  lead: InterestedLead,
  row: InterestedLeadEmail,
  e: EmailEvaluation,
  o: { via: "manual" | "auto"; from: readonly string[]; byEmail: string | null; now: Date; scheduledAt?: Date },
): Promise<Claimed | null> {
  const { count } = await prisma.interestedLeadEmail.updateMany({
    where: { id: row.id, status: { in: [...o.from] }, ...(o.scheduledAt ? { scheduledAt: o.scheduledAt } : {}) },
    data: {
      status: "sending",
      sentVia: o.via,
      attempts: { increment: 1 },
      claimedAt: o.now,
      sentByEmail: o.byEmail,
      templateId: e.templateId,
      defaultUsed: o.via === "auto" ? e.defaultUsed : null,
      email: e.email,
      reason: null,
      result: null,
      resultAt: null,
      batchId: null,
      scheduledAt: null,
      scheduledByEmail: null,
    },
  });
  return count ? { rowId: row.id, lead, templateId: e.templateId!, email: e.email!, businessName: e.businessName } : null;
}

/** Hand claimed emails to the existing queue, one batch per template. Returns the ones it refused (marked failed). */
export async function handOver(claimed: Claimed[]): Promise<{ leadId: string; error: string }[]> {
  const failed: { leadId: string; error: string }[] = [];
  const fail = async (c: Claimed, err: unknown) => {
    const error = `Could not queue the email: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
    await prisma.interestedLeadEmail.update({ where: { id: c.rowId }, data: { status: "failed", reason: error, result: "failed" } });
    logger.warn({ leadId: c.lead.id, err: error }, "email follow-ups: not queued");
    failed.push({ leadId: c.lead.id, error });
  };
  const groups = new Map<string, { c: Claimed; contactId: string }[]>();
  for (const c of claimed) {
    try {
      const contactId = await emailDeps().contactFor(c.lead, c.email, c.businessName);
      await prisma.interestedLeadEmail.update({ where: { id: c.rowId }, data: { contactId } });
      groups.set(c.templateId, [...(groups.get(c.templateId) ?? []), { c, contactId }]);
    } catch (err) {
      await fail(c, err);
    }
  }
  for (const [templateId, group] of groups) {
    let batchId: string;
    try {
      batchId = await emailDeps().createBatch(
        templateId,
        group.map((g) => g.contactId),
      );
    } catch (err) {
      for (const g of group) await fail(g.c, err);
      continue;
    }
    await prisma.interestedLeadEmail.updateMany({ where: { id: { in: group.map((g) => g.c.rowId) } }, data: { batchId } });
  }
  return failed;
}

export async function cancelEmailSchedules(leadIds: string[], actor: Actor) {
  const ids = checkedItems(leadIds.map((leadId) => ({ leadId }))).map((i) => i.leadId);
  // To Manual Check, never to "new": an automatic send must not pick up what a person just cancelled.
  const { count } = await prisma.interestedLeadEmail.updateMany({
    where: { leadId: { in: ids }, status: "scheduled" },
    data: { status: "manual_check", scheduledAt: null, scheduledByEmail: null, templateId: null, reason: `Schedule cancelled by ${actor.email}` },
  });
  if (count) await logEvent({ type: "schedule_cancelled", newValue: `${count} email(s)`, detail: "Email", actor });
  return { cancelled: count };
}

/* ================================================================== the Auto button and its settings */

export const emailAllowlistOf = (s: Pick<InterestedLeadSettings, "emailTestAllowlist">): string[] => stringList(s.emailTestAllowlist);

/** Automatic emails today (in the settings' time zone). */
export const autoEmailsToday = (s: InterestedLeadSettings, now: Date) =>
  prisma.interestedLeadEmail.count({ where: { sentVia: "auto", claimedAt: { gte: startOfTodayIn(s.timezone, now) } } });

export async function emailConfig(isAdmin: boolean) {
  const s = await getSettings();
  const [industriesOn, generic, sentToday] = await Promise.all([
    prisma.followUpIndustry.count({ where: { emailAutoSend: true } }),
    prisma.followUpEmailTemplate.findMany({ where: { industryId: "" }, select: { language: true } }),
    autoEmailsToday(s, new Date()),
  ]);
  return {
    canEdit: isAdmin,
    autoEnabled: s.emailAutoEnabled,
    autoFromAt: s.emailAutoFromAt,
    hold: await currentHold("email", s), // what holds automatic email now (interestedLeads/holds.ts)
    dailyCap: s.emailAutoDailyCap,
    sentToday,
    testMode: s.emailTestMode,
    testAllowlist: isAdmin ? emailAllowlistOf(s) : [],
    industriesOn,
    genericLanguages: generic.map((g) => g.language),
    /** Calls are read (and rows appear) while WhatsApp follow-ups are not Off, or automatic email is on. */
    reading: modeOf(s) !== "off" || s.emailAutoEnabled,
    sendingHours: { startTime: s.startTime, endTime: s.endTime, timezone: s.timezone },
  };
}

/** Turn ON / Turn OFF. Only calls analysed from now on are sent automatically; OFF leaves everything in the queue. */
export async function setEmailAuto(enabled: boolean, opts: { confirmRisks?: boolean }, actor: Actor, now = new Date()) {
  const before = await getSettings();
  if (before.emailAutoEnabled === enabled) return;
  if (enabled && opts.confirmRisks !== true) throw new InterestedLeadsError(400, "Tick the box to confirm that emails will be sent without a click.", { confirmRisks: "required" });
  await prisma.interestedLeadSettings.update({
    where: { id: before.id },
    data: {
      emailAutoEnabled: enabled,
      updatedByEmail: actor.email,
      ...(enabled ? { emailAutoFromAt: now, emailNextAutoSendAt: null } : {}),
      // WhatsApp follow-ups are Off: calls were not being read until now, so reading starts from here.
      ...(enabled && modeOf(before) === "off" ? { scanFrom: now, scanCursor: now } : {}),
    },
  });
  const note = enabled ? `ON${before.emailTestMode ? " (test mode: only the test addresses)" : ""}` : "OFF";
  await logEvent({ type: "email_auto", oldValue: before.emailAutoEnabled ? "on" : "off", newValue: enabled ? "on" : "off", detail: `Automatic email turned ${note}`, actor });
}

export async function saveEmailSettings(b: { dailyCap?: number; testMode?: boolean; confirmTestModeOff?: boolean; testAllowlist?: string[] }, actor: Actor) {
  const before = await getSettings();
  const data: Prisma.InterestedLeadSettingsUpdateInput = { updatedByEmail: actor.email };
  const changes: string[] = [];
  if (b.dailyCap !== undefined && b.dailyCap !== before.emailAutoDailyCap) {
    const { min, max } = LIMITS.autoDailyCap;
    if (!Number.isInteger(b.dailyCap) || b.dailyCap < min || b.dailyCap > max) throw new InterestedLeadsError(400, `The daily limit must be a whole number from ${min} to ${max}.`, { dailyCap: "range" });
    data.emailAutoDailyCap = b.dailyCap;
    changes.push(`daily limit ${before.emailAutoDailyCap} → ${b.dailyCap}`);
  }
  if (b.testAllowlist !== undefined) {
    const list = [...new Set(b.testAllowlist.map(normalizeEmail).filter((x): x is string => !!x))];
    if (list.some((x) => !EMAIL_RE.test(x))) throw new InterestedLeadsError(400, "One of the test addresses is not a valid email address.", { testAllowlist: "invalid" });
    if (list.length > ALLOWLIST_MAX) throw new InterestedLeadsError(400, `At most ${ALLOWLIST_MAX} test addresses.`, { testAllowlist: "too_many" });
    data.emailTestAllowlist = list;
    changes.push(`${list.length} test address(es)`);
  }
  if (b.testMode !== undefined && b.testMode !== before.emailTestMode) {
    if (!b.testMode && b.confirmTestModeOff !== true)
      throw new InterestedLeadsError(400, "Confirm turning test mode off: emails will then go to every customer whose industry is clear, not only the test addresses.", { confirmTestModeOff: "required" });
    data.emailTestMode = b.testMode;
    changes.push(`test mode ${b.testMode ? "on" : "OFF (confirmed)"}`);
  }
  await prisma.interestedLeadSettings.update({ where: { id: before.id }, data });
  if (changes.length) await logEvent({ type: "setting_changed", newValue: "automatic email", detail: changes.join("; ").slice(0, 500), actor });
}
