// Interested leads — what automatic sending did with a customer's calls, for the Timeline of the Call detail
// (domain/aiCallCustomers.ts customerDetail). READ ONLY for the Timeline: nothing is copied into the customer's own events,
// so an entry always shows the message's latest result. The sources:
//   WhatsApp sent / queued / failed   interested_leads_auto + interested_leads_sends
//   Email sent / queued               interested_leads_emails (sent via "auto")
//   not sent, and why                 the event log: noteNotSent() below, written when the automatic step passes a lead by
// The log keeps the reason as it was then: a person who sends the lead later does not change what Auto did.

import type { InterestedLead, InterestedLeadSettings } from "@prisma/client";
import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import { waitsForDefault, type DefaultWhy } from "../callFollowups/defaults.js";
import { getSettings, logEvent } from "./store.js";

export type AutoChannel = "whatsapp" | "email";
const NOT_SENT: Record<AutoChannel, string> = { whatsapp: "auto_not_sent", email: "email_auto_not_sent" };

export interface AutoResult {
  at: string;
  type: `auto_${AutoChannel}_${"sent" | "queued" | "not_sent"}`;
  stage: null;
  detail: string | null;
  actor: null;
  /** 0065: the default message was used (or was about to be), and why. The page says it in the reader's language. */
  defaultUsed: DefaultWhy | null;
}
const whyOf = (v: string | null | undefined): DefaultWhy | null => (v === "missing" || v === "unclear" ? v : null);

/** Log why automatic sending did not send this lead (`used`: it was the default message). Never throws: the log must not stop a tick. */
export async function noteNotSent(channel: AutoChannel, leadId: string, reason: string, used?: string | null): Promise<void> {
  await logEvent({ type: NOT_SENT[channel], leadId, newValue: whyOf(used), detail: reason }).catch((err: unknown) =>
    logger.warn({ leadId, err: err instanceof Error ? err.message : String(err) }, "interested leads: an automatic result could not be logged"),
  );
}

/**
 * Full auto only picks leads in status New whose industry is switched on. A lead the analysis left anywhere else is never
 * looked at by it, so the reason is logged here, once, right after the analysis (engine.ts, only while Full auto is on).
 */
export async function noteWhatsAppPassedBy(leadId: string): Promise<void> {
  const lead = await prisma.interestedLead.findUnique({ where: { id: leadId } });
  if (!lead || lead.interested === false || lead.status === "analysing") return;
  if (waitsForDefault(lead, await getSettings())) return; // Full auto looks at it next, for the default message
  if (lead.status !== "new") return noteNotSent("whatsapp", leadId, lead.reason ?? "A person decides");
  const industry = lead.industryId ? await prisma.followUpIndustry.findUnique({ where: { id: lead.industryId }, select: { name: true, autoSend: true } }) : null;
  if (industry && !industry.autoSend) await noteNotSent("whatsapp", leadId, `Auto-send is off for ${industry.name}`);
}

/** The same for a new email row: in Manual Check, or of an industry whose email switch is off. */
export async function noteEmailPassedBy(lead: InterestedLead, s: InterestedLeadSettings, verdict: { status: string; reason: string | null; defaultUsed?: string | null }): Promise<void> {
  if (!s.emailAutoEnabled || !s.emailAutoFromAt || !lead.analysedAt || lead.analysedAt < s.emailAutoFromAt) return;
  if (verdict.defaultUsed) return; // it waits for the default message
  if (verdict.status !== "new") return noteNotSent("email", lead.id, verdict.reason ?? "Manual Check");
  const industry = lead.industryId ? await prisma.followUpIndustry.findUnique({ where: { id: lead.industryId }, select: { name: true, emailAutoSend: true } }) : null;
  if (industry && !industry.emailAutoSend) await noteNotSent("email", lead.id, `Automatic email is off for ${industry.name}`);
}

const WENT = ["sent", "delivered", "read"];

/** The automatic results of these calls, unsorted. Never throws: without them the Timeline still shows the rest. */
export async function automaticResults(callLogIds: string[]): Promise<AutoResult[]> {
  if (!callLogIds.length) return [];
  try {
    const leads = await prisma.interestedLead.findMany({ where: { callLogId: { in: callLogIds } }, select: { id: true, field: true } });
    if (!leads.length) return [];
    const ids = leads.map((l) => l.id);
    const fieldOf = new Map(leads.map((l) => [l.id, l.field]));
    const [autos, emails, events] = await Promise.all([
      prisma.interestedLeadAuto.findMany({ where: { leadId: { in: ids }, state: { notIn: ["waiting", "claimed"] } } }),
      prisma.interestedLeadEmail.findMany({ where: { leadId: { in: ids }, sentVia: "auto", status: { in: ["sending", "sent"] } } }),
      prisma.interestedLeadEvent.findMany({ where: { leadId: { in: ids }, type: { in: [...Object.values(NOT_SENT), "email_auto_sent"] } }, orderBy: { createdAt: "asc" } }),
    ]);
    const out: AutoResult[] = [];
    const add = (at: Date, type: AutoResult["type"], parts: (string | null | false | undefined)[], used?: string | null) =>
      void out.push({ at: at.toISOString(), type, stage: null, detail: parts.filter(Boolean).join(" · ") || null, actor: null, defaultUsed: whyOf(used) });

    /* WhatsApp: what Full auto decided, and what became of its message */
    const sendIds = autos.map((a) => a.sendId).filter((x): x is string => !!x);
    const sends = sendIds.length ? await prisma.interestedLeadSend.findMany({ where: { id: { in: sendIds } } }) : [];
    const copyIds = sends.map((s) => s.copyId).filter((x): x is string => !!x);
    const copies = copyIds.length ? await prisma.followUpTemplateCopy.findMany({ where: { id: { in: copyIds } }, select: { id: true, kind: true } }) : [];
    for (const a of autos) {
      const send = sends.find((s) => s.id === a.sendId);
      const test = a.testMode && "test mode";
      if (a.state !== "sent" || !send) {
        add(a.finishedAt ?? a.claimedAt, "auto_whatsapp_not_sent", [a.reason], a.defaultUsed);
        continue;
      }
      const generic = copies.find((c) => c.id === send.copyId)?.kind === "company";
      const used = whyOf(a.defaultUsed);
      const template = used ? null : generic ? "Generic template" : `${fieldOf.get(a.leadId) ?? "Industry"} template`;
      const at = send.sentAt ?? a.finishedAt ?? a.claimedAt;
      if (WENT.includes(send.status)) add(at, "auto_whatsapp_sent", [template, send.status !== "sent" && send.status, test], used);
      else if (send.status === "queued") add(at, "auto_whatsapp_queued", [template, test], used);
      else add(at, "auto_whatsapp_not_sent", [template, send.error ?? send.status, test], used);
    }

    /* Email: the ones that went, then every "not sent" of both channels */
    for (const r of emails) {
      const note = events.filter((e) => e.leadId === r.leadId && e.type === "email_auto_sent").at(-1)?.detail ?? "";
      const used = whyOf(r.defaultUsed);
      const template = used ? null : note.includes("Generic template") ? "Generic template" : `${fieldOf.get(r.leadId) ?? "Industry"} template`;
      const sent = r.status === "sent";
      add(r.sentAt ?? r.claimedAt ?? r.createdAt, sent ? "auto_email_sent" : "auto_email_queued", [template, sent && r.result !== "sent" && r.result, note.includes("test mode") && "test mode"], used);
    }
    for (const e of events) {
      if (e.type === NOT_SENT.whatsapp) add(e.createdAt, "auto_whatsapp_not_sent", [e.detail], e.newValue);
      if (e.type === NOT_SENT.email) add(e.createdAt, "auto_email_not_sent", [e.detail], e.newValue);
    }
    return out;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "interested leads: the automatic results could not be read for the timeline");
    return [];
  }
}
