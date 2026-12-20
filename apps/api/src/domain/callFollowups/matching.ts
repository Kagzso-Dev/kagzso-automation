// Call follow-ups (Phase C) — matching one analysed lead to the catalogue. Runs right after the analysis, before the lead
// is tagged in WhatsApp Contacts, and never throws (a failure is logged; the lead and the call stay as they are).
//
//   industry   from the customer's business name (its words against each industry's name and keywords), else from the
//              topic asked on the call (and the AI's pick from the industry list), else NONE: a company template is
//              pre-selected and the lead goes to Needs review. Never an industry outside the configured list.
//              0058: the business the customer named ON THE CALL is used when the record has none (before the topic),
//              and when it points to a different industry than the record: then the call's industry is used, the lead
//              goes to Needs review ("Industry differs from contact record", both shown) and is not auto-tagged. The
//              contact record (ai_call_customers, whatsapp_contacts) is never written here.
//   client     the client linked to the AI agent that made the call (in the matched industry).
//   listings   up to 3 suggestions from the location and budget heard on the call (the client's listings, else the
//              industry's). A person picks ONE when sending.
//   copy       the template copy to pre-select: the industry's own, else the default message, else another Generic
//              (company) one in the call's language (rules.pickCopyOrGeneric); neither → Needs review. Never the old Settings map.
//   verdict    0063 (industry.ts judgeIndustry): is the industry clear from the customer's own words? No → Manual Check
//              (industryConfirmed false + the AI comment): never sent automatically, a person chooses it
//              (manualCheck.ts). An industry a person chose is never changed here.

import type { FollowUpTemplateCopy, InterestedLead, Prisma } from "@prisma/client";
import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import { deps as leadDeps } from "../interestedLeads/deps.js";
import { getSettings, logEvent } from "../interestedLeads/store.js";
import { copyUnusable, sourcesById } from "./catalog.js";
import { NO_DEFAULT, unclearNote, waDefault, waDefaultIds } from "./defaults.js";
import { followUpDeps } from "./deps.js";
import { judgeIndustry } from "./industry.js";
import { INDUSTRY_CONFLICT_REASON, matchIndustry, pickCopyOrGeneric, stringList, suggestListings, type CopyLite, type IndustryLite, type ListingLite } from "./rules.js";

export const copyLite = (c: FollowUpTemplateCopy, unusable: string | null): CopyLite => ({
  id: c.id,
  name: c.name,
  kind: c.kind,
  industryId: c.industryId,
  clientId: c.clientId,
  listingId: c.listingId,
  language: c.language,
  approvalStatus: c.approvalStatus,
  usable: !unusable,
});

/** Every copy for a call language, with whether it can be used at all. */
export async function copiesFor(language: string) {
  const rows = await prisma.followUpTemplateCopy.findMany({ where: { language }, orderBy: { name: "asc" } });
  const sources = await sourcesById(rows.map((r) => r.sourceTemplateId));
  return rows.map((r) => ({ row: r, unusable: copyUnusable(r, sources) }));
}

export const listingLite = (l: { id: string; title: string; area: string | null; location: string | null; price: string | null; active: boolean }): ListingLite => ({
  id: l.id,
  title: l.title,
  area: l.area,
  location: l.location,
  price: l.price,
  active: l.active,
});

/** The listings a person can pick for this lead: the client's, else every client's in the industry (active first). */
export async function listingsFor(industryId: string | null, clientId: string | null) {
  if (clientId) return prisma.followUpListing.findMany({ where: { clientId }, orderBy: [{ active: "desc" }, { title: "asc" }] });
  if (!industryId) return [];
  const clients = await prisma.followUpClient.findMany({ where: { industryId }, select: { id: true } });
  if (!clients.length) return [];
  return prisma.followUpListing.findMany({ where: { clientId: { in: clients.map((c) => c.id) } }, orderBy: [{ active: "desc" }, { title: "asc" }] });
}

/** The client linked to this AI agent: one in the matched industry first; with no industry, any linked one. */
export async function clientForAgent(agentId: string | null, industryId: string | null) {
  if (!agentId) return null;
  const clients = await prisma.followUpClient.findMany({ orderBy: { name: "asc" } });
  const linked = clients.filter((c) => stringList(c.agentIds).includes(agentId));
  if (industryId) return linked.find((c) => c.industryId === industryId) ?? null;
  return linked[0] ?? null;
}

/** Match one lead (see the top of this file) and save it on the lead. Returns what was saved, or null on a failure. */
export async function matchLead(leadId: string, now = new Date()) {
  try {
    const lead = await prisma.interestedLead.findUnique({ where: { id: leadId } });
    if (!lead || lead.industryConfirmedByEmail) return null;
    const industries: IndustryLite[] = (await prisma.followUpIndustry.findMany({ orderBy: { name: "asc" } })).map((i) => ({
      id: i.id,
      name: i.name,
      keywords: stringList(i.keywords),
    }));
    const business = await leadDeps()
      .businessFor(lead.callLogId, lead.phone, lead.language)
      .catch(() => null);
    const m = matchIndustry({ business, stated: lead.statedBusiness, topic: lead.topic, aiField: lead.field }, industries);
    const agentId = await followUpDeps()
      .agentForCall(lead.callLogId)
      .catch(() => null);
    const client = await clientForAgent(agentId, m.industry?.id ?? null);
    const listings = m.industry ? await listingsFor(m.industry.id, client?.id ?? null) : [];
    const suggested = suggestListings(listings.map(listingLite), { location: lead.locationHint, budget: lead.budgetHint });
    const copies = await copiesFor(lead.language);
    const s = await getSettings();
    const verdict = judgeIndustry({ match: m, stated: lead.statedBusiness, topic: lead.topic, aiField: lead.field, industryConfidence: lead.industryConfidence }, industries);
    const copy = pickCopyOrGeneric(
      copies.map((c) => copyLite(c.row, c.unusable)),
      { industryId: m.industry?.id ?? null, clientId: client?.id ?? null, listingId: suggested[0] ?? null, language: lead.language },
      waDefaultIds(s)[lead.language],
    );

    // Needs review: no industry (the Generic template is pre-selected), an industry conflict (0058), an unclear industry
    // (0063, Manual Check), or no copy to send.
    // Only an open lead moves. 0065: while Full auto is on, an unclear one also says why the default message does not go.
    const note = verdict.confirmed ? null : await unclearNote(lead, s);
    const why = !m.industry
      ? m.reason
      : m.conflict
        ? m.reason
        : !verdict.confirmed
          ? verdict.aiComment
          : !copy
            ? `No approved template copy for ${m.industry.name} in this call's language. ${(await waDefault(s, lead.language)).problem ?? NO_DEFAULT}: add one in WhatsApp follow-ups → Templates`
            : null;
    const review = why && note ? `${note}. ${why}` : why;
    const data: Prisma.InterestedLeadUpdateManyMutationInput = {
      industryId: m.industry?.id ?? null,
      matchedBy: m.matchedBy,
      // The interest field IS the industry's name (the tag's label); the AI's own pick stays when nothing matched.
      field: m.industry?.name ?? lead.field,
      agentId,
      clientId: client?.id ?? null,
      suggestedListingIds: suggested,
      copyId: copy?.id ?? null,
      industryConfirmed: verdict.confirmed,
      aiComment: verdict.aiComment,
    };
    await prisma.interestedLead.update({ where: { id: lead.id }, data });
    if (review && lead.status === "new") {
      await prisma.interestedLead.updateMany({ where: { id: lead.id, status: "new" }, data: { status: "needs_review", reason: review.slice(0, 300) } });
    } else if (m.conflict && lead.status === "needs_review" && !(lead.reason ?? "").includes(INDUSTRY_CONFLICT_REASON)) {
      // Already in Needs review for another reason: the conflict is added to it, so both are seen.
      const reason = lead.reason ? `${lead.reason}; ${m.reason}` : m.reason;
      await prisma.interestedLead.updateMany({ where: { id: lead.id, status: "needs_review" }, data: { reason: reason.slice(0, 300) } });
    }
    await logEvent({
      type: "matched",
      leadId: lead.id,
      newValue: (m.industry?.name ?? "no industry").slice(0, 64),
      detail: [m.reason, verdict.confirmed ? "industry confirmed" : "Manual Check", client ? `client ${client.name}` : "no client for the call's AI agent", `${suggested.length} listing suggestion(s)`, copy ? `template copy “${copy.name}”` : "no template copy"]
        .join("; ")
        .slice(0, 500),
    });
    return { ...data, review, conflict: m.conflict ?? null, at: now };
  } catch (err) {
    logger.warn({ leadId, err: err instanceof Error ? err.message : String(err) }, "call follow-ups: matching failed — the lead is unchanged");
    return null;
  }
}

/** Fields a lead carries for Phase C (read by the lead list and the send modal). */
export const suggestedOf = (l: Pick<InterestedLead, "suggestedListingIds">): string[] => stringList(l.suggestedListingIds);
