// Manual Check (migration 0063), shared by WhatsApp and Email follow-ups: a person listens to the call and chooses the
// industry, or Generic. Their choice is saved on the lead (one per call), both channels then use that industry's
// template, and the AI never changes it again. Choosing sends nothing: the person still clicks Send or Schedule, and an
// automatic send never picks up a lead whose industry a person chose.

import type { InterestedLead, Prisma } from "@prisma/client";
import { interestTagLabel } from "../interestedLeads/rules.js";
import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import { consentLinesOf, getSettings, InterestedLeadsError, logEvent, type Actor } from "../interestedLeads/store.js";
import { isInterestedLead, stopHeard } from "../interestedLeads/stages.js";
import { waDefaultIds } from "./defaults.js";
import { clientForAgent, copiesFor, copyLite, listingsFor, listingLite } from "./matching.js";
import { INDUSTRY_CONFLICT_REASON, pickCopyOrGeneric, suggestListings } from "./rules.js";

/** Everything but the industry is in order for WhatsApp: the lead can wait for the person's Send. */
const readyForWhatsApp = (l: InterestedLead) =>
  (l.interested === true || !isInterestedLead(l)) && !stopHeard(l) && l.whatsappConsent !== false && consentLinesOf(l).length > 0 && l.stopRequested !== true && !l.analysisError && !l.wrongLeadAt;

export async function setLeadIndustry(leadId: string, industryId: string | null, actor: Actor, now = new Date()) {
  const lead = await prisma.interestedLead.findUnique({ where: { id: leadId } });
  if (!lead) throw new InterestedLeadsError(404, "Lead not found");
  if (lead.status === "analysing") throw new InterestedLeadsError(409, "This call is still being read: try again in a minute.");
  const email = await prisma.interestedLeadEmail.findUnique({ where: { leadId }, select: { status: true } });
  if (lead.status === "scheduled" || email?.status === "scheduled") throw new InterestedLeadsError(409, "This lead is scheduled: cancel the schedule first, then change the industry.");
  const industry = industryId ? await prisma.followUpIndustry.findUnique({ where: { id: industryId } }) : null;
  if (industryId && !industry) throw new InterestedLeadsError(404, "Industry not found");

  const data: Prisma.InterestedLeadUpdateManyMutationInput = {
    industryId: industry?.id ?? null,
    field: industry?.name ?? null,
    matchedBy: "person",
    industryConfirmed: true,
    industryConfirmedByEmail: actor.email,
    industryConfirmedAt: now,
  };
  // The WhatsApp template and the suggested listings follow the industry, unless the message already went out.
  if (!["sending", "sent"].includes(lead.status)) {
    const client = industry ? await clientForAgent(lead.agentId, industry.id) : null;
    const listings = industry ? await listingsFor(industry.id, client?.id ?? null) : [];
    const suggested = suggestListings(listings.map(listingLite), { location: lead.locationHint, budget: lead.budgetHint });
    const copy = pickCopyOrGeneric(
      (await copiesFor(lead.language)).map((c) => copyLite(c.row, c.unusable)),
      { industryId: industry?.id ?? null, clientId: client?.id ?? null, listingId: suggested[0] ?? null, language: lead.language },
      waDefaultIds(await getSettings())[lead.language],
    );
    Object.assign(data, { clientId: client?.id ?? null, suggestedListingIds: suggested, listingId: null, copyId: copy?.id ?? null });
    if (lead.status === "needs_review") {
      // Only the industry held it back: it waits for the person's Send. Anything else that is missing keeps it in review.
      if (readyForWhatsApp(lead) && copy) Object.assign(data, { status: "new", reason: null });
      else Object.assign(data, { reason: reasonWithoutIndustry(lead) });
    }
  }
  const { count } = await prisma.interestedLead.updateMany({ where: { id: lead.id, status: lead.status }, data });
  if (!count) throw new InterestedLeadsError(409, "This lead changed meanwhile: reload and try again.");
  await retag(lead, industry);
  await logEvent({ type: "industry_set", leadId, oldValue: lead.field, newValue: industry?.name ?? "Generic", detail: `Chosen by ${actor.email}. The AI said: ${lead.aiComment ?? "nothing"}`, actor });
  return (await prisma.interestedLead.findUnique({ where: { id: lead.id } }))!;
}

function reasonWithoutIndustry(lead: InterestedLead): string | null {
  if (stopHeard(lead)) return lead.reason; // it keeps blocking every send
  if (lead.whatsappConsent === false) return "No clear WhatsApp consent on the call";
  if (lead.whatsappConsent === true && !consentLinesOf(lead).length) return lead.reason;
  const r = (lead.reason ?? "").split(`; ${INDUSTRY_CONFLICT_REASON}`)[0]!;
  return r || null;
}

/** The "Interested: <industry>" tag this call put on its WhatsApp contact follows the person's choice. Never throws. */
async function retag(lead: InterestedLead, industry: { id: string; name: string } | null) {
  try {
    const label = interestTagLabel(industry?.name ?? null);
    const tag = await prisma.whatsAppContactTag.findFirst({ where: { leadId: lead.id, kind: "interested" } });
    if (!tag || tag.label === label) return;
    const same = await prisma.whatsAppContactTag.findFirst({ where: { contactId: tag.contactId, label }, select: { id: true } });
    if (same) await prisma.whatsAppContactTag.deleteMany({ where: { id: tag.id } });
    else await prisma.whatsAppContactTag.update({ where: { id: tag.id }, data: { label, field: industry?.name ?? null, industryId: industry?.id ?? null } });
  } catch (err) {
    logger.warn({ leadId: lead.id, err: err instanceof Error ? err.message : String(err) }, "call follow-ups: the contact's tag could not follow the new industry");
  }
}
