// "This customer already received a message": what the page asks before a person sends (one lead, a selection, or an
// approval in the Send Queue). READ ONLY, and only a warning: the hard block on the SAME template stays where it is, in
// each send. `blocked` is that block's own answer, so the popup and the send agree.

import { prisma } from "../prisma.js";
import { evaluateEmail } from "./emailFollowups/service.js";
import { alreadyReceived, earlierMessages, lastReceived, whoAreLeads, whoIs, type EarlierMessage, type MessageChannel, type Who } from "./earlierMessages.js";
import { getSettings } from "./interestedLeads/store.js";
import { normalizeWhatsAppPhone } from "./whatsappPhone.js";

export interface EarlierAnswer {
  id: string;
  /** At least one message reached (or is on its way to) the customer. */
  received: boolean;
  lastAt: Date | null;
  /** The same template was already sent: this send is refused. */
  blocked: boolean;
  /** Newest first, failed ones included. */
  messages: Omit<EarlierMessage, "batchId">[];
}
export interface EarlierLead {
  leadId: string;
  /** What will be sent, when it is not the lead's own: a template copy (WhatsApp) or an email template. */
  templateId?: string | null;
}

const EMAIL_AT_ONCE = 10;

async function answers(who: Map<string, Who>, blocked: ReadonlySet<string>): Promise<EarlierAnswer[]> {
  const found = await earlierMessages(who);
  return [...who.keys()].map((id) => {
    const messages = found.get(id) ?? [];
    const last = lastReceived(messages);
    return { id, received: !!last, lastAt: last?.at ?? null, blocked: blocked.has(id), messages: messages.map(({ batchId: _internal, ...m }) => m) };
  });
}

/** The leads of the WhatsApp or the Email follow-ups page, in the order asked. Unknown leads are left out. */
export async function earlierForLeads(channel: MessageChannel, picked: EarlierLead[]): Promise<EarlierAnswer[]> {
  const ids = [...new Set(picked.map((p) => p.leadId))];
  const rows = await prisma.interestedLead.findMany({ where: { id: { in: ids } } });
  const byId = new Map(rows.map((l) => [l.id, l]));
  const leads = ids.flatMap((id) => byId.get(id) ?? []);
  const templateOf = new Map(picked.map((p) => [p.leadId, p.templateId || null]));
  const blocked = new Set<string>();
  if (channel === "whatsapp") {
    const copyOf = (l: (typeof leads)[number]) => templateOf.get(l.id) ?? l.copyId;
    const copyIds = [...new Set(leads.map(copyOf).filter((x): x is string => !!x))];
    const source = new Map(copyIds.length ? (await prisma.followUpTemplateCopy.findMany({ where: { id: { in: copyIds } }, select: { id: true, sourceTemplateId: true } })).map((c) => [c.id, c.sourceTemplateId]) : []);
    await Promise.all(
      leads.map(async (l) => {
        const template = source.get(copyOf(l) ?? "");
        if (template && (await alreadyReceived(l.waPhone, template))) blocked.add(l.id);
      }),
    );
  } else {
    const s = await getSettings();
    const emails = new Map((await prisma.interestedLeadEmail.findMany({ where: { leadId: { in: ids } } })).map((r) => [r.leadId, r]));
    for (let i = 0; i < leads.length; i += EMAIL_AT_ONCE)
      await Promise.all(
        leads.slice(i, i + EMAIL_AT_ONCE).map(async (l) => {
          const e = await evaluateEmail(l, emails.get(l.id) ?? null, s, { templateId: templateOf.get(l.id) });
          if (e.blocks.some((b) => b.code === "duplicate_template")) blocked.add(l.id);
        }),
      );
  }
  return answers(await whoAreLeads(leads), blocked);
}

/** The WhatsApp follow-up waiting in the Send Queue. */
export async function earlierForFollowup(followupId: string): Promise<EarlierAnswer[]> {
  const f = await prisma.aiCallFollowup.findUnique({ where: { id: followupId } });
  const c = f && (await prisma.aiCallCustomer.findUnique({ where: { id: f.customerId } }));
  if (!f || !c) return [];
  const same = f.channel === "WHATSAPP" && !!f.whatsappTemplateId && (await alreadyReceived(normalizeWhatsAppPhone(c.phone, "91"), f.whatsappTemplateId));
  return answers(await whoIs([{ id: f.id, phone: c.phone, email: c.email }]), new Set(same ? [f.id] : []));
}

/** The customer of the Call detail (the badge). */
export async function earlierForCustomer(customerId: string): Promise<EarlierAnswer[]> {
  const c = await prisma.aiCallCustomer.findUnique({ where: { id: customerId } });
  return c ? answers(await whoIs([{ id: c.id, phone: c.phone, email: c.email }]), new Set()) : [];
}
