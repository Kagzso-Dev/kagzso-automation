// The "Default message" of automatic follow-ups (migration 0065), one set of rules for WhatsApp and Email.
//
//   the message   WhatsApp: ONE Generic template copy per call language, picked by an admin from the approved ones
//                 (settings waDefaultCopies). Email: the Generic template of the language, approved by an admin
//                 (emailFollowups/templates.ts). One that lost its approval counts as "no default message".
//   the options   per channel, both OFF at first: send it when the industry's own template is MISSING (or not approved),
//                 and when the industry is UNCLEAR. A date = ON since then: only calls analysed from then on may get it.
//
// It only decides WHICH template an automatic send would use. Every other rule (consent, opt-out, hours, caps, test mode,
// the claim that stops a second send) is checked exactly as for an industry's own template.

import type { FollowUpTemplateCopy, InterestedLead, InterestedLeadSettings, Prisma } from "@prisma/client";
import { AI_CALL_LANGUAGES } from "@dispatch/shared";
import { prisma } from "../../prisma.js";
import { listEmailTemplates } from "../emailFollowups/templates.js";
import { consentLinesOf, effectiveMode, getSettings, InterestedLeadsError, logEvent, type Actor } from "../interestedLeads/store.js";
import { isInterestedLead, stopHeard } from "../interestedLeads/stages.js";
import { copyUnusable, copyView, sourcesById, templateCheck } from "./catalog.js";
import { approvalOf } from "./rules.js";

export type DefaultChannel = "whatsapp" | "email";
/** Why the default message is used instead of the industry's own template. */
export type DefaultWhy = "missing" | "unclear";

export const DEFAULT_OFF = "Default message is OFF";
export const NO_DEFAULT = "No default message set";

const COLUMN = {
  whatsapp: { missing: "waDefaultMissingFromAt", unclear: "waDefaultUnclearFromAt" },
  email: { missing: "emailDefaultMissingFromAt", unclear: "emailDefaultUnclearFromAt" },
} as const satisfies Record<DefaultChannel, Record<DefaultWhy, keyof InterestedLeadSettings>>;

/** ON since when, or null = OFF. */
export const defaultOnSince = (s: InterestedLeadSettings, channel: DefaultChannel, why: DefaultWhy): Date | null => s[COLUMN[channel][why]] ?? null;

/** Why this call may not get the default message although everything else is fine, or null when it may. */
export function defaultOff(s: InterestedLeadSettings, channel: DefaultChannel, why: DefaultWhy, lead: Pick<InterestedLead, "analysedAt">): string | null {
  const since = defaultOnSince(s, channel, why);
  if (!since) return DEFAULT_OFF;
  return lead.analysedAt && lead.analysedAt >= since ? null : "Default message was OFF when this call was read";
}

/* ================================================================== WhatsApp */

/** { call language: copy id } as saved. */
export function waDefaultIds(s: Pick<InterestedLeadSettings, "waDefaultCopies">): Record<string, string> {
  const m = s.waDefaultCopies;
  return m && typeof m === "object" && !Array.isArray(m) ? (Object.fromEntries(Object.entries(m).filter(([, v]) => typeof v === "string" && v)) as Record<string, string>) : {};
}

/** The default copy for this language when it can be used now; else null and why (the one picked lost its approval…). */
export async function waDefault(s: Pick<InterestedLeadSettings, "waDefaultCopies">, language: string): Promise<{ copy: FollowUpTemplateCopy | null; picked: FollowUpTemplateCopy | null; problem: string | null }> {
  const id = waDefaultIds(s)[language];
  const picked = id ? await prisma.followUpTemplateCopy.findUnique({ where: { id } }) : null;
  if (!picked || picked.kind !== "company" || picked.language !== language) return { copy: null, picked: null, problem: NO_DEFAULT };
  if (picked.approvalStatus === "not_approved") return { copy: null, picked, problem: `${NO_DEFAULT} (“${picked.name}” is no longer approved in Meta)` };
  const unusable = copyUnusable(picked, await sourcesById([picked.sourceTemplateId]));
  if (unusable) return { copy: null, picked, problem: `${NO_DEFAULT} (${unusable.replace(/\.$/, "")})` };
  return { copy: picked, picked, problem: null };
}

/** The default copy Full auto may send for this reason, or why not ("Default message is OFF", "No default message set"). */
export async function waDefaultFor(lead: InterestedLead, s: InterestedLeadSettings, why: DefaultWhy): Promise<{ copy: FollowUpTemplateCopy; problem: null } | { copy: null; problem: string }> {
  const off = defaultOff(s, "whatsapp", why, lead);
  if (off) return { copy: null, problem: off };
  const d = await waDefault(s, lead.language);
  return d.copy ? { copy: d.copy, problem: null } : { copy: null, problem: d.problem ?? NO_DEFAULT };
}

/** The AI heard "do not contact me" but its quoted line is not in the transcript: a person checks, nothing automatic. */
export { stopHeard };

/**
 * A Manual Check lead Full auto may look at for the default message: only the industry is unclear. It stays in Manual
 * Check until it is sent, so a person can still choose the industry first (then it is theirs, never sent automatically).
 */
export function waitsForDefault(lead: InterestedLead, s: InterestedLeadSettings): boolean {
  return (
    lead.status === "needs_review" &&
    lead.industryConfirmed === false &&
    !lead.industryConfirmedByEmail &&
    (lead.interested === true || !isInterestedLead(lead)) && // 0067: another call stage needs only the consent
    !lead.addedByEmail &&
    lead.whatsappConsent === true &&
    consentLinesOf(lead).length > 0 &&
    !lead.deletedAt &&
    !stopHeard(lead) &&
    defaultOff(s, "whatsapp", "unclear", lead) === null
  );
}

/** Why an unclear lead stays in Manual Check while Full auto is on, or null (Full auto is off, or the default will go). */
export async function unclearNote(lead: InterestedLead, s: InterestedLeadSettings): Promise<string | null> {
  if (effectiveMode(s) !== "full_auto") return null;
  return (await waDefaultFor(lead, s, "unclear")).problem;
}

/* ================================================================== the "Default message" section (Templates tabs) */

export async function defaultMessageView(channel: DefaultChannel, language: string) {
  const s = await getSettings();
  const shared = {
    channel,
    language,
    missing: !!defaultOnSince(s, channel, "missing"),
    unclear: !!defaultOnSince(s, channel, "unclear"),
    autoOn: channel === "whatsapp" ? effectiveMode(s) === "full_auto" : s.emailAutoEnabled,
    testMode: channel === "whatsapp" ? s.testMode : s.emailTestMode,
  };
  if (channel === "email") {
    const row = (await listEmailTemplates(language)).items[0]!; // Generic comes first
    const state = !row.templateId ? "none" : row.state === "approved" ? "ready" : row.state === "not_approved" ? "unapproved" : "lost";
    return { ...shared, templateId: row.templateId, templateName: row.templateName, body: row.subject, state, problem: null, options: [] };
  }
  const d = await waDefault(s, language);
  const copies = await prisma.followUpTemplateCopy.findMany({ where: { kind: "company", language }, orderBy: { name: "asc" } });
  const sources = await sourcesById(copies.map((c) => c.sourceTemplateId));
  return {
    ...shared,
    templateId: d.picked?.id ?? null,
    templateName: d.picked?.name ?? null,
    body: d.picked?.body ?? null,
    state: d.copy ? "ready" : d.picked ? "lost" : "none",
    problem: d.picked ? d.problem : null,
    // Only approved ones that can be sent as they are.
    options: copies.filter((c) => copyView(c, sources).ready).map((c) => ({ id: c.id, name: c.name })),
  };
}

/** Pick the WhatsApp default of a language (null = none). Meta is asked now: only an approved template is accepted. */
export async function setWaDefault(b: { language: string; copyId: string | null }, actor: Actor, now = new Date()) {
  if (!(AI_CALL_LANGUAGES as readonly string[]).includes(b.language)) throw new InterestedLeadsError(400, "Pick the call language of the default message.");
  let name: string | null = null;
  if (b.copyId) {
    const copy = await prisma.followUpTemplateCopy.findUnique({ where: { id: b.copyId } });
    if (!copy) throw new InterestedLeadsError(404, "Template copy not found");
    if (copy.kind !== "company" || copy.language !== b.language) throw new InterestedLeadsError(400, "The default message must be a Generic template in this language.");
    const check = await templateCheck(copy.sourceTemplateId, true);
    if (!check.checked) throw new InterestedLeadsError(409, `Meta could not be asked whether “${copy.name}” is approved right now (${check.detail}). Try again.`);
    const data = { approvalStatus: approvalOf(check), approvalDetail: check.detail.slice(0, 300) || null, approvalCheckedAt: now, headerType: check.headerType };
    const fresh = await prisma.followUpTemplateCopy.update({ where: { id: copy.id }, data });
    if (!check.approved) throw new InterestedLeadsError(409, `“${copy.name}” is not approved in Meta: only an approved template can be the default message.`);
    const view = copyView(fresh, await sourcesById([copy.sourceTemplateId]));
    if (!view.ready) throw new InterestedLeadsError(409, `“${copy.name}” can't be the default message: ${view.problems[0]}`);
    name = copy.name;
  }
  const s = await getSettings();
  const ids = waDefaultIds(s);
  const before = ids[b.language] ? ((await prisma.followUpTemplateCopy.findUnique({ where: { id: ids[b.language] }, select: { name: true } }))?.name ?? "a deleted template") : null;
  if (b.copyId) ids[b.language] = b.copyId;
  else delete ids[b.language];
  await prisma.interestedLeadSettings.update({ where: { id: s.id }, data: { waDefaultCopies: ids, updatedByEmail: actor.email } });
  await logEvent({ type: "setting_changed", newValue: "default message", detail: `WhatsApp default message (${b.language}): ${before ?? "none"} → ${name ?? "none"}`, actor });
}

const WHY_TEXT: Record<DefaultWhy, string> = { missing: "when the industry template is missing or not approved", unclear: "when the industry is unclear" };

/** Turn the options on or off. ON must be confirmed, and counts for calls analysed from now on. */
export async function setDefaultOptions(channel: DefaultChannel, b: { missing?: boolean; unclear?: boolean; confirm?: boolean }, actor: Actor, now = new Date()) {
  const s = await getSettings();
  const data: Prisma.InterestedLeadSettingsUpdateInput = { updatedByEmail: actor.email };
  const changes: string[] = [];
  for (const why of ["missing", "unclear"] as const) {
    const on = b[why];
    if (on === undefined || on === !!defaultOnSince(s, channel, why)) continue;
    if (on && b.confirm !== true) throw new InterestedLeadsError(400, "Confirm that customers will get the default message without a click.", { confirm: "required" });
    data[COLUMN[channel][why]] = on ? now : null;
    changes.push(`${WHY_TEXT[why]}: ${on ? "OFF → ON" : "ON → OFF"}`);
  }
  if (!changes.length) return;
  await prisma.interestedLeadSettings.update({ where: { id: s.id }, data });
  const test = channel === "whatsapp" ? s.testMode : s.emailTestMode;
  await logEvent({ type: "setting_changed", newValue: "default message", detail: `${channel === "whatsapp" ? "WhatsApp" : "Email"}: send the default message ${changes.join("; ")}${test ? " (test mode is on)" : ""}`, actor });
}
