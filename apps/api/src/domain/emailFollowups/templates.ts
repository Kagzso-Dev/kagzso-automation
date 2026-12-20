// Email follow-ups — which email template an industry uses in a call language (migration 0063). industryId "" = Generic,
// the fallback of every industry. The template itself (subject + body) is an ordinary one of Email → Templates; an admin
// approves it here, and any later change to it needs a new approval before it is used again.

import { AI_CALL_LANGUAGES } from "@dispatch/shared";
import type { FollowUpEmailTemplate, Template } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { InterestedLeadsError, logEvent, type Actor } from "../interestedLeads/store.js";

export const GENERIC = "";
export type EmailTemplateState = "approved" | "not_approved" | "changed" | "deleted";

const stateOf = (link: FollowUpEmailTemplate, t: Pick<Template, "updatedAt"> | undefined | null): EmailTemplateState =>
  !t ? "deleted" : !link.approvedAt ? "not_approved" : t.updatedAt > link.approvedAt ? "changed" : "approved";

export interface ResolvedEmailTemplate {
  template: Template;
  /** The Generic one was used because the industry has no approved template of its own. */
  generic: boolean;
}

/** The approved template for this industry and language, else the approved Generic one, else null. */
export async function resolveEmailTemplate(industryId: string | null, language: string): Promise<ResolvedEmailTemplate | null> {
  for (const id of industryId ? [industryId, GENERIC] : [GENERIC]) {
    const link = await prisma.followUpEmailTemplate.findFirst({ where: { industryId: id, language } });
    const template = link && (await prisma.template.findUnique({ where: { id: link.templateId } }));
    if (link && template && stateOf(link, template) === "approved") return { template, generic: id === GENERIC };
  }
  return null;
}

/** Every approved template of this language (Generic first), each once: what a person can pick for one email. */
export async function approvedEmailTemplates(language: string): Promise<{ id: string; name: string; generic: boolean }[]> {
  const links = await prisma.followUpEmailTemplate.findMany({ where: { language } });
  const templates = new Map((await prisma.template.findMany({ where: { id: { in: links.map((l) => l.templateId) } }, select: { id: true, name: true, updatedAt: true } })).map((t) => [t.id, t]));
  const out = new Map<string, { id: string; name: string; generic: boolean }>();
  for (const l of [...links].sort((a, b) => Number(b.industryId === GENERIC) - Number(a.industryId === GENERIC))) {
    const t = templates.get(l.templateId);
    if (t && !out.has(t.id) && stateOf(l, t) === "approved") out.set(t.id, { id: t.id, name: t.name, generic: l.industryId === GENERIC });
  }
  return [...out.values()];
}

/** The default email of this language was picked but can't be used now (not approved, changed since, deleted)? */
export async function emailDefaultLost(language: string): Promise<boolean> {
  return !!(await prisma.followUpEmailTemplate.findFirst({ where: { industryId: GENERIC, language } })) && !(await resolveEmailTemplate(null, language));
}

/** Every industry (and Generic first) with its email template in this language, and the templates that can be picked. */
export async function listEmailTemplates(language: string) {
  const [industries, links, templates] = await Promise.all([
    prisma.followUpIndustry.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, emailAutoSend: true } }),
    prisma.followUpEmailTemplate.findMany({ where: { language } }),
    prisma.template.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, subject: true, updatedAt: true } }),
  ]);
  const byId = new Map(templates.map((t) => [t.id, t]));
  const row = (industryId: string, name: string, autoSend: boolean) => {
    const link = links.find((l) => l.industryId === industryId);
    const t = link ? byId.get(link.templateId) : undefined;
    return {
      industryId,
      name,
      autoSend,
      templateId: link?.templateId ?? null,
      templateName: t?.name ?? null,
      subject: t?.subject ?? null,
      state: link ? stateOf(link, t) : null,
      approvedByEmail: link?.approvedByEmail ?? null,
      approvedAt: link?.approvedAt ?? null,
    };
  };
  return {
    items: [row(GENERIC, "Generic", false), ...industries.map((i) => row(i.id, i.name, i.emailAutoSend))],
    templates: templates.map((t) => ({ id: t.id, name: t.name, subject: t.subject })),
  };
}

function checkedLanguage(language: string) {
  if (!(AI_CALL_LANGUAGES as readonly string[]).includes(language)) throw new InterestedLeadsError(400, "Pick the call language this template is for.");
}
async function industryName(industryId: string): Promise<string> {
  if (industryId === GENERIC) return "Generic";
  const i = await prisma.followUpIndustry.findUnique({ where: { id: industryId }, select: { name: true } });
  if (!i) throw new InterestedLeadsError(404, "Industry not found");
  return i.name;
}

/** Pick the template of an industry (or Generic). It is used only after it is approved. null removes it (never Generic). */
export async function setEmailTemplate(b: { industryId: string; language: string; templateId: string | null }, actor: Actor) {
  checkedLanguage(b.language);
  const name = await industryName(b.industryId);
  const link = await prisma.followUpEmailTemplate.findFirst({ where: { industryId: b.industryId, language: b.language } });
  if (!b.templateId) {
    if (b.industryId === GENERIC) throw new InterestedLeadsError(409, "Generic is the fallback when an industry has no template: pick another template for it instead of removing it.");
    if (link) await prisma.followUpEmailTemplate.delete({ where: { id: link.id } });
  } else {
    const t = await prisma.template.findUnique({ where: { id: b.templateId }, select: { id: true } });
    if (!t) throw new InterestedLeadsError(404, "Email template not found");
    const fresh = { templateId: t.id, approvedAt: null, approvedByEmail: null, createdByEmail: actor.email };
    if (!link) await prisma.followUpEmailTemplate.create({ data: { industryId: b.industryId, language: b.language, ...fresh } });
    else if (link.templateId !== t.id) await prisma.followUpEmailTemplate.update({ where: { id: link.id }, data: fresh });
  }
  await logEvent({ type: "catalog_changed", newValue: b.templateId ? "email template picked" : "email template removed", detail: `${name} (${b.language})`, actor });
}

/** An admin has read the subject and body as they are now. */
export async function approveEmailTemplate(b: { industryId: string; language: string }, actor: Actor, now = new Date()) {
  checkedLanguage(b.language);
  const name = await industryName(b.industryId);
  const link = await prisma.followUpEmailTemplate.findFirst({ where: { industryId: b.industryId, language: b.language } });
  const t = link && (await prisma.template.findUnique({ where: { id: link.templateId }, select: { name: true, subject: true, htmlBody: true } }));
  if (!link || !t) throw new InterestedLeadsError(409, "Pick an email template first.");
  if (!t.subject.trim() || !t.htmlBody.replace(/<[^>]*>/g, "").trim()) throw new InterestedLeadsError(409, "The template needs a subject and a body before it can be approved.");
  await prisma.followUpEmailTemplate.update({ where: { id: link.id }, data: { approvedAt: now, approvedByEmail: actor.email } });
  await logEvent({ type: "catalog_changed", newValue: "email template approved", detail: `${name} (${b.language}): ${t.name}`.slice(0, 500), actor });
}
