// Interested leads, Phase D — Full auto's decision for ONE lead, shared by Full auto (autoSend.ts) and Shadow
// (engine.ts shadowDecide), so Shadow predicts exactly what Full auto will do with the same lead:
//
//   - the confidence floor: max(saved threshold, FULL_AUTO_MIN_THRESHOLD 0.85) — a manual send keeps the saved threshold
//   - the extended rules (rules.ts GateInput.extraReview): a stop request on the call, a wrong lead, no industry, an
//     industry conflict (0058), the industry's auto-send switch (0061, default OFF), more than one possible listing,
//     the follow-up-only mapping guard, and ANY template whose header needs a parameter (LOCATION, IMAGE, VIDEO,
//     DOCUMENT, or a TEXT header with a variable) — never auto-sent
//   - the call's stage (0067): its box ON, never a call nobody spoke on, a customer who hung up without speaking, a wrong
//     person, a lead a person added by hand, or a customer a person closed since (Not interested, Rejected, Do not call)
//   - the template: the industry's own, or the default message while its option is ON (0065, callFollowups/defaults.ts)
//   - the auto daily cap (0061, default 20) AND the total daily cap (manual + auto, lowered to Meta's messaging limit)
//
// Then every check a person's send has (callFollowups/send.ts evaluate: consent evidence, the opt-out and
// do-not-contact lists, the template copy, Meta's approval, the same template already sent by any feature, every
// placeholder filled, the sending hours). `fresh`: Meta asked now (Full auto right before it sends); otherwise the
// cached answer (Shadow, and Full auto's first look). What happens with the verdict is the caller's: Shadow logs it,
// Full auto acts on it. Nothing here writes, apart from evaluate saving Meta's fresh verdict on the copy.

import type { FollowUpTemplateCopy, InterestedLead, InterestedLeadSettings } from "@prisma/client";
import { stageForCallResult } from "@dispatch/shared";
import { fullAutoThreshold } from "../../config/interestedLeads.js";
import { prisma } from "../../prisma.js";
import { copyUnusable, sourcesById, templateCheck } from "../callFollowups/catalog.js";
import { DEFAULT_OFF, stopHeard, waDefaultFor, type DefaultWhy } from "../callFollowups/defaults.js";
import { copiesFor, copyLite, suggestedOf } from "../callFollowups/matching.js";
import { pickCopy, stringList } from "../callFollowups/rules.js";
import { evaluate, sentTodayCount, type Evaluation } from "../callFollowups/send.js";
import { DRAFT_APPROVED, draftApproved } from "./draftGuard.js";
import { fullAutoGate, type Gate, type GateCode } from "./rules.js";
import { autoStagesOf, callProblem, isAutoStage, isInterestedLead, leadBox, stageLabel, type AutoStage } from "./stages.js";
import { allowedFields, consentLinesOf, InterestedLeadsError } from "./store.js";
import { personStopped } from "./waiting.js";

/** Header formats a WhatsApp template (0060) or a copy carries that need a value the auto-send never fills. */
const PARAMETER_HEADERS = new Set(["IMAGE", "VIDEO", "DOCUMENT", "LOCATION"]);

export interface AutoDecision {
  gate: Gate;
  evaluation: Evaluation | null;
  threshold: number;
  listingId: string | null;
  /** 0065: the default message is used, and why; null = the industry's own template (or none). */
  defaultUsed: DefaultWhy | null;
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

/**
 * 0067: may a lead of this call stage go at all? A lead of another stage than Interested is judged on the call as it is
 * NOW (its result may have changed since it was read). The box of an Interested lead is Interested's, whatever its stage.
 */
async function stageReview(lead: InterestedLead, s: InterestedLeadSettings): Promise<{ code: GateCode; reason: string } | null> {
  if (lead.addedByEmail) return { code: "added_by_hand", reason: `Added by ${lead.addedByEmail}: a person sends it` };
  let stage = leadBox(lead);
  if (!isInterestedLead(lead)) {
    const log = await prisma.aiCallLog.findUnique({ where: { id: lead.callLogId }, select: { status: true, outcome: true } });
    if (log) stage = stageForCallResult(log.status, log.outcome);
    const problem = callProblem(stage, log?.outcome ?? lead.callOutcome);
    if (problem) return problem;
    if (!isAutoStage(stage)) return { code: "opted_out", reason: `The call ended in ${stageLabel(stage)}: never sent automatically` };
  }
  const why = await personStopped(lead);
  if (why) return { code: "person_stopped", reason: why };
  return autoStagesOf(s).has(stage as AutoStage) ? null : { code: "stage_off", reason: `Auto for ${stageLabel(stage)} is OFF` };
}

/** The first extended rule this lead breaks (before the copy / listing checks), or null. */
async function leadReview(lead: InterestedLead, t: TemplateChoice, s: InterestedLeadSettings): Promise<{ code: GateCode; reason: string } | null> {
  if (lead.stopRequested) return { code: "stop_requested", reason: "Asked on the call not to be contacted" };
  if (stopHeard(lead)) return { code: "stop_requested", reason: lead.reason! };
  if (lead.wrongLeadAt) return { code: "wrong_lead", reason: "Marked as a wrong lead" };
  const stage = await stageReview(lead, s);
  if (stage) return stage;
  // 0065: the industry is unclear and the default message goes instead: no industry rule (or its switch) applies.
  if (t.used === "unclear") return (await draftApproved(lead)) ? { code: "followup_approved", reason: DRAFT_APPROVED } : null;
  const why = t.problem && lead.industryConfirmed === false ? `. ${t.problem}` : "";
  if (!lead.industryId) return { code: "no_industry", reason: `No industry matched: a person decides${why}` };
  if (lead.matchedBy === "stated_conflict") return { code: "industry_conflict", reason: `The call names a different industry than the contact record${why}` };
  // 0063: only an industry the customer said clearly on the call. Unclear, or a lead from before 0063: a person decides.
  if (lead.industryConfirmed !== true) return { code: "industry_unconfirmed", reason: `The industry is unclear: Manual Check${why}` };
  const industry = await prisma.followUpIndustry.findUnique({ where: { id: lead.industryId }, select: { name: true, autoSend: true } });
  if (!industry) return { code: "no_industry", reason: "The matched industry no longer exists" };
  if (!industry.autoSend) return { code: "industry_auto_off", reason: `Auto-send is off for ${industry.name}` };
  if (await draftApproved(lead)) return { code: "followup_approved", reason: DRAFT_APPROVED };
  return null;
}

interface TemplateChoice {
  copyId: string | null;
  used: DefaultWhy | null;
  /** Why the default message does not go where it could ("Default message is OFF", "No default message set"). */
  problem: string | null;
}

/**
 * 0065: the template this lead would be sent. Industry unclear: only the default message. Industry clear: its own
 * approved template (also one added since the call), else the default message. Each only while its option is ON.
 */
async function chooseTemplate(lead: InterestedLead, s: InterestedLeadSettings): Promise<TemplateChoice> {
  const own = lead.copyId ? await prisma.followUpTemplateCopy.findUnique({ where: { id: lead.copyId } }) : null;
  const ownId = own?.kind === "industry" ? own.id : null;
  if (lead.industryConfirmed === false) {
    const d = await waDefaultFor(lead, s, "unclear");
    return d.copy ? { copyId: d.copy.id, used: "unclear", problem: null } : { copyId: lead.copyId, used: null, problem: d.problem };
  }
  // A lead from before industries were checked (0063): a person decides, as before.
  if (!lead.industryId || lead.industryConfirmed !== true) return { copyId: lead.copyId, used: null, problem: null };
  if (own && ownId && own.approvalStatus !== "not_approved" && !copyUnusable(own, await sourcesById([own.sourceTemplateId]))) return { copyId: ownId, used: null, problem: null };
  const lites = (await copiesFor(lead.language)).map((c) => copyLite(c.row, c.unusable));
  const now = pickCopy(lites, { industryId: lead.industryId, clientId: lead.clientId, listingId: suggestedOf(lead)[0] ?? null, language: lead.language });
  if (now) return { copyId: now.id, used: null, problem: null };
  const d = await waDefaultFor(lead, s, "missing");
  // Not sent: the industry's own template, when it has one, still gives its own reason (and Full auto's pause).
  return d.copy ? { copyId: d.copy.id, used: "missing", problem: null } : { copyId: ownId, used: null, problem: d.problem };
}

export async function decideForAuto(lead: InterestedLead, s: InterestedLeadSettings, now: Date, o: AutoDecideOptions): Promise<AutoDecision> {
  const threshold = fullAutoThreshold(s.confidenceThreshold);
  let t = await chooseTemplate(lead, s);
  let extraReview = await leadReview(lead, t, s);

  // One listing: the copy's own, else exactly ONE active suggested listing when the copy fills a listing placeholder.
  const copy = t.copyId ? await prisma.followUpTemplateCopy.findUnique({ where: { id: t.copyId } }) : null;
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
  const judge = async () => {
    e = null;
    evalProblem = null;
    if (!t.copyId) lead = { ...lead, copyId: null }; // a Generic one picked for a person is never sent by itself
    try {
      e = await evaluate(lead, { copyId: t.copyId, listingId: t.used ? null : listingId }, { s, fresh: o.fresh, actor: null, now, sentToday: o.autoSentToday, dnc: o.dnc, defaultForUnclear: t.used === "unclear" });
    } catch (err) {
      if (!(err instanceof InterestedLeadsError)) throw err;
      evalProblem = err.message;
    }
    return e;
  };
  e = await judge();
  // Meta says now that the industry's own template is not approved: the default message, when that is ON (0065).
  if (!t.used && lead.industryConfirmed === true && e?.copy?.kind === "industry" && e.approval.checked && !e.approval.approved) {
    const d = await waDefaultFor(lead, s, "missing");
    if (d.copy) {
      t = { copyId: d.copy.id, used: "missing", problem: null };
      if (extraReview?.code === "listing_ambiguous") extraReview = null;
      e = await judge();
    } else t = { ...t, problem: d.problem };
  }
  if (t.used) listingId = null;
  // The default message itself is not approved any more: there is no default message.
  const lost = !!t.used && !!e?.copy && e.approval.checked && !e.approval.approved;
  if (lost) t = { ...t, problem: `No default message set (“${e!.copy!.name}” is no longer approved in Meta)` };
  const noTemplate = t.used === "unclear" ? `The industry is unclear. ${t.problem}` : `No approved template for ${lead.field ?? "this industry"} in this call's language. ${t.problem ?? DEFAULT_OFF}`;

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
    needInterest: isInterestedLead(lead),
    consentEvidence: consentLinesOf(lead).length > 0 && !e?.consentProblem,
    threshold,
    allowedFields: await allowedFields(s),
    extraReview,
    anyField: lead.industryConfirmed === false, // the unclear industry itself is the reason, said below
    templateId: lost ? null : (e?.copy?.sourceTemplateId ?? null),
    noTemplateReason: t.problem ? noTemplate : null,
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
  const base = { evaluation: e, threshold, listingId, defaultUsed: t.used };
  if (refused) return { ...base, gate: { action: "review", code: "send_blocked", reason: refused.reason } };
  // Its own template is not approved and the default message does not go: both are said.
  if (gate.action === "review" && gate.code === "template_not_approved" && e?.approval.checked && t.problem) return { ...base, gate: { ...gate, reason: `${gate.reason}. ${t.problem}` } };
  return { ...base, gate };
}
