// Interested leads, Phase D — Full auto's decision for ONE lead, shared by Full auto (autoSend.ts) and Shadow
// (engine.ts shadowDecide), so Shadow predicts exactly what Full auto will do with the same lead:
//
//   - the confidence floor: max(saved threshold, FULL_AUTO_MIN_THRESHOLD 0.85) — a manual send keeps the saved threshold
//   - the extended rules (rules.ts GateInput.extraReview): a stop request on the call, a wrong lead, no industry, an
//     industry conflict (0058), the industry's auto-send switch (0061, default OFF), more than one possible listing,
//     the follow-up-only mapping guard, and ANY template whose header needs a parameter (LOCATION, IMAGE, VIDEO,
//     DOCUMENT, or a TEXT header with a variable) — never auto-sent
//   - the auto daily cap (0061, default 20) AND the total daily cap (manual + auto, lowered to Meta's messaging limit)
//
// Then every check a person's send has (callFollowups/send.ts evaluate: consent evidence, the opt-out and
// do-not-contact lists, the template copy, Meta's approval, the same template already sent by any feature, every
// placeholder filled, the sending hours). `fresh`: Meta asked now (Full auto right before it sends); otherwise the
// cached answer (Shadow, and Full auto's first look). What happens with the verdict is the caller's: Shadow logs it,
// Full auto acts on it. Nothing here writes, apart from evaluate saving Meta's fresh verdict on the copy.

import type { FollowUpTemplateCopy, InterestedLead, InterestedLeadSettings } from "@prisma/client";
import { fullAutoThreshold } from "../../config/interestedLeads.js";
import { prisma } from "../../prisma.js";
import { templateCheck } from "../callFollowups/catalog.js";
import { suggestedOf } from "../callFollowups/matching.js";
import { stringList } from "../callFollowups/rules.js";
import { evaluate, sentTodayCount, type Evaluation } from "../callFollowups/send.js";
import { fullAutoGate, type Gate, type GateCode } from "./rules.js";
import { allowedFields, consentLinesOf, InterestedLeadsError } from "./store.js";

/** Header formats a WhatsApp template (0060) or a copy carries that need a value the auto-send never fills. */
const PARAMETER_HEADERS = new Set(["IMAGE", "VIDEO", "DOCUMENT", "LOCATION"]);

export interface AutoDecision {
  gate: Gate;
  evaluation: Evaluation | null;
  threshold: number;
  listingId: string | null;
}

export interface AutoDecideOptions {
  fresh: boolean;
  /** Full auto: its sends today; Shadow: today's "would send" decisions. Judged against the auto daily cap. */
  autoSentToday: number;
  /** Full auto: the end of the random gap; Shadow: null (the gap is not simulated). */
  nextSendAt: Date | null;
  dnc?: Set<string>;
}

const placeholderMapOf = (c: FollowUpTemplateCopy): Record<string, string> =>
  (c.placeholderMap && typeof c.placeholderMap === "object" && !Array.isArray(c.placeholderMap) ? c.placeholderMap : {}) as Record<string, string>;

/** True when the copy fills a placeholder from a listing and has no listing of its own (one must be picked). */
export function copyNeedsListing(c: FollowUpTemplateCopy | null): boolean {
  if (!c || c.listingId) return false;
  const map = placeholderMapOf(c);
  return stringList(c.placeholders).some((p) => (map[p] ?? "").startsWith("listing."));
}

/** Why a template is never auto-sent for its header, or null: the copy's header, Meta's answer now, the template (0060). */
export function headerProblem(copyHeader: string | null | undefined, checkHeader: string | null | undefined, templateHeader: string | null | undefined): string | null {
  const h = copyHeader || checkHeader || (templateHeader && PARAMETER_HEADERS.has(templateHeader.toUpperCase()) ? templateHeader.toUpperCase() : null);
  if (!h) return null;
  return h === "TEXT" ? "The template's header has a variable: never sent by Full auto" : `The template has a ${h} header: never sent by Full auto`;
}

/** The first extended rule this lead breaks (before the copy / listing checks), or null. */
async function leadReview(lead: InterestedLead): Promise<{ code: GateCode; reason: string } | null> {
  if (lead.stopRequested) return { code: "stop_requested", reason: "Asked on the call not to be contacted" };
  if (lead.wrongLeadAt) return { code: "wrong_lead", reason: "Marked as a wrong lead" };
  if (!lead.industryId) return { code: "no_industry", reason: "No industry matched: a person decides" };
  if (lead.matchedBy === "stated_conflict") return { code: "industry_conflict", reason: "The call names a different industry than the contact record" };
  // 0063: only an industry the customer said clearly on the call. Unclear, or a lead from before 0063: a person decides.
  if (lead.industryConfirmed !== true) return { code: "industry_unconfirmed", reason: "The industry is unclear: Manual Check" };
  const industry = await prisma.followUpIndustry.findUnique({ where: { id: lead.industryId }, select: { name: true, autoSend: true } });
  if (!industry) return { code: "no_industry", reason: "The matched industry no longer exists" };
  if (!industry.autoSend) return { code: "industry_auto_off", reason: `Auto-send is off for ${industry.name}` };
  return null;
}

export async function decideForAuto(lead: InterestedLead, s: InterestedLeadSettings, now: Date, o: AutoDecideOptions): Promise<AutoDecision> {
  const threshold = fullAutoThreshold(s.confidenceThreshold);
  let extraReview = await leadReview(lead);

  // One listing: the copy's own, else exactly ONE active suggested listing when the copy fills a listing placeholder.
  const copy = lead.copyId ? await prisma.followUpTemplateCopy.findUnique({ where: { id: lead.copyId } }) : null;
  let listingId: string | null = null;
  if (copyNeedsListing(copy)) {
    const ids = suggestedOf(lead);
    const active = ids.length ? await prisma.followUpListing.findMany({ where: { id: { in: ids }, active: true }, select: { id: true } }) : [];
    const activeIds = ids.filter((id) => active.some((l) => l.id === id));
    if (activeIds.length === 1) listingId = activeIds[0]!;
    else if (activeIds.length > 1) extraReview ??= { code: "listing_ambiguous", reason: `${activeIds.length} listings could fit: a person picks one` };
  }

  let e: Evaluation | null = null;
  let evalProblem: string | null = null;
  try {
    e = await evaluate(lead, { listingId }, { s, fresh: o.fresh, actor: null, now, sentToday: o.autoSentToday, dnc: o.dnc });
  } catch (err) {
    if (!(err instanceof InterestedLeadsError)) throw err;
    evalProblem = err.message;
  }

  if (e?.copy && !extraReview) {
    if (e.blocks.some((b) => b.code === "mapping_unsafe")) extraReview = { code: "mapping_guard", reason: e.blocks.find((b) => b.code === "mapping_unsafe")!.reason };
    else {
      // Meta's header now (the cache evaluate just used or refreshed), the copy's and the WhatsApp template's (0060).
      const check = await templateCheck(e.copy.sourceTemplateId, false);
      const tpl = await prisma.whatsAppTemplate.findUnique({ where: { id: e.copy.sourceTemplateId }, select: { headerType: true } });
      const h = headerProblem(e.copy.headerType, check.headerType, tpl?.headerType);
      if (h) extraReview = { code: "header_template", reason: h };
    }
  }

  const templateProblem =
    evalProblem ??
    e?.copyProblem ??
    (e?.missing.length ? `No value for ${e.missing.map((m) => `{{${m}}}`).join(", ")}` : null);
  const gate = fullAutoGate({
    now,
    fullAutoActive: true,
    lead,
    consentEvidence: consentLinesOf(lead).length > 0 && !e?.consentProblem,
    threshold,
    allowedFields: await allowedFields(s),
    extraReview,
    templateId: e?.copy?.sourceTemplateId ?? null,
    templateApproved: !!e?.approval.approved,
    templateProblem,
    blockedReason: e?.suppressed ?? null,
    alreadyReceived: !!e?.duplicate,
    window: e?.window ?? { open: false, reason: "outside_hours", opensAt: null },
    sentToday: o.autoSentToday,
    dailyCap: Math.min(s.autoDailyCap, e?.dailyCap ?? s.autoDailyCap),
    totalSentToday: await sentTodayCount(s, now),
    totalCap: e?.dailyCap ?? s.dailyCap,
    nextSendAt: o.nextSendAt,
  });
  // The manual WhatsApp button's own verdict on the same evaluate(): whatever it would refuse is never auto-sent (its
  // time rules, the sending hours and today's cap, are Full auto's waits above).
  const refused = gate.action === "send" ? e?.blocks.find((b) => b.code !== "outside_window" && b.code !== "cap_reached") : undefined;
  if (refused) return { gate: { action: "review", code: "send_blocked", reason: refused.reason }, evaluation: e, threshold, listingId };
  return { gate, evaluation: e, threshold, listingId };
}
