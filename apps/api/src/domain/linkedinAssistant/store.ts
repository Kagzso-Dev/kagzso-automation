// LinkedIn Outreach (manual assistant) — everything it keeps in its own five tables (migration 0052). LinkedIn Inbox
// contacts are only READ (to copy people in); nothing here writes to any other table, sends anything or calls any
// network service.

import type { LinkedInAssistantContact, LinkedInAssistantSettings, LinkedInAssistantTemplate } from "@prisma/client";
import { joinName, normalizeMadam, normalizeMadamIn, type ImportGenders } from "@dispatch/shared";
import { genderForWrite, knownGuesses, pickedInPreview } from "../genderGuess.js";
import type { ParsedLinkedInContact } from "../linkedinInbox/import.js";
import { normalizeProfileUrl } from "../linkedinInbox/rules.js";
import {
  ASSISTANT_ADD_MAX,
  ASSISTANT_GOAL,
  ASSISTANT_NOTES_MAX,
  DEFAULT_TIMEZONE,
  DEFAULT_WHATSAPP_NUMBER,
  DEFAULT_WHATSAPP_TEXT,
  MAX_FOLLOW_UPS,
  WHATSAPP_TEXT_MAX,
} from "../../config/linkedinAssistant.js";
import { prisma } from "../../prisma.js";
import {
  actionProblem,
  ACTIONS,
  dayKey,
  fillTemplate,
  followUpState,
  hasStrayBraces,
  LABELS,
  noteCheck,
  startOfDay,
  templateProblems,
  unknownVariables,
  validTimezone,
  whatsappLink,
  whatsappNumberProblem,
  type AssistantAction,
  type ContactStatus,
  type FollowUpState,
} from "./rules.js";

export class AssistantError extends Error {
  constructor(
    message: string,
    public status = 400,
    public details?: unknown,
  ) {
    super(message);
  }
}

type Actor = { id: string; email: string };

async function logEvent(action: string, actor: Actor, e: { contactId?: string | null; contactName?: string | null; fromStatus?: string | null; toStatus?: string | null; detail?: string | null } = {}) {
  await prisma.linkedInAssistantEvent.create({
    data: {
      action,
      contactId: e.contactId ?? null,
      contactName: e.contactName ? e.contactName.slice(0, 255) : null,
      fromStatus: e.fromStatus ?? null,
      toStatus: e.toStatus ?? null,
      detail: e.detail ? e.detail.slice(0, 500) : null,
      userId: actor.id,
      userEmail: actor.email,
    },
  });
}

export const nameOf = (c: { firstName: string | null; lastName: string | null; profileUrl: string }) =>
  [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || c.profileUrl.replace(/^https:\/\/www\.linkedin\.com\/in\//, "");

/* ================================================================== settings */

const SETTINGS_ID = "default";

export async function getSettings(): Promise<LinkedInAssistantSettings> {
  const found = await prisma.linkedInAssistantSettings.findUnique({ where: { id: SETTINGS_ID } });
  if (found) return found;
  try {
    return await prisma.linkedInAssistantSettings.create({
      data: { id: SETTINGS_ID, dailyGoal: ASSISTANT_GOAL.default, timezone: DEFAULT_TIMEZONE, whatsappNumber: DEFAULT_WHATSAPP_NUMBER, whatsappText: DEFAULT_WHATSAPP_TEXT },
    });
  } catch (err) {
    if ((err as { code?: string }).code === "P2002") return (await prisma.linkedInAssistantSettings.findUnique({ where: { id: SETTINGS_ID } }))!;
    throw err;
  }
}

export const settingsView = (s: LinkedInAssistantSettings) => ({
  dailyGoal: s.dailyGoal,
  timezone: s.timezone,
  whatsappNumber: s.whatsappNumber,
  whatsappText: s.whatsappText,
  updatedByEmail: s.updatedByEmail,
  updatedAt: s.updatedAt,
});

export interface SettingsInput {
  dailyGoal: number;
  timezone: string;
  whatsappNumber: string;
  whatsappText: string;
}

export function settingsProblems(s: SettingsInput): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Number.isInteger(s.dailyGoal) || s.dailyGoal < ASSISTANT_GOAL.min || s.dailyGoal > ASSISTANT_GOAL.max) out.dailyGoal = `A whole number from ${ASSISTANT_GOAL.min} to ${ASSISTANT_GOAL.max}.`;
  if (!validTimezone(s.timezone)) out.timezone = "Unknown time zone.";
  const num = whatsappNumberProblem(s.whatsappNumber);
  if (num) out.whatsappNumber = num;
  if (s.whatsappText.length > WHATSAPP_TEXT_MAX) out.whatsappText = `At most ${WHATSAPP_TEXT_MAX} characters.`;
  else {
    const unknown = unknownVariables(s.whatsappText);
    if (unknown.length) out.whatsappText = `Unknown variable: ${unknown.map((u) => `{{${u}}}`).join(", ")}.`;
    else if (hasStrayBraces(s.whatsappText)) out.whatsappText = "There is a stray “{{” or “}}” that isn't a variable.";
  }
  return out;
}

export async function saveSettings(input: SettingsInput, actor: Actor) {
  const problems = settingsProblems(input);
  if (Object.keys(problems).length) throw new AssistantError("Check the highlighted settings.", 400, { fields: problems });
  const before = await getSettings();
  const s = await prisma.linkedInAssistantSettings.update({
    where: { id: SETTINGS_ID },
    data: { ...input, whatsappText: normalizeMadam(input.whatsappText.trim()), updatedByEmail: actor.email },
  });
  const changed = (Object.keys(input) as (keyof SettingsInput)[]).filter((k) => before[k] !== s[k]);
  if (changed.length) await logEvent("settings_saved", actor, { detail: `Changed: ${changed.join(", ")}` });
  return s;
}

/* ================================================================== templates */

/** Two neutral samples, added once: no prices, no claims. */
const SAMPLES = [
  {
    name: "Introduction (sample)",
    note: "Hi {{first_name}}, I came across your work as {{role}} at {{company}} and would be glad to connect.",
    followUp1: "Thanks for connecting, {{first_name}}. I'd be happy to hear how things are going at {{company}}, and to share what we work on if it's ever useful.",
    followUp2: "Hi {{first_name}}, just a short follow-up on my earlier message. No pressure at all; if now isn't a good time, I understand.",
  },
  {
    name: "Same industry (sample)",
    note: "Hi {{first_name}}, we work in a related space and I'd like to stay in touch with people at {{company}}.",
    followUp1: "Thanks for accepting, {{first_name}}. If it would help, I'm happy to compare notes on what is working for teams like yours.",
    followUp2: null,
  },
];

export async function listTemplates(actor: Actor): Promise<LinkedInAssistantTemplate[]> {
  const s = await getSettings();
  if (!s.samplesAddedAt) {
    // Claim the "add samples" step first, so two quick page loads add them once.
    const { count } = await prisma.linkedInAssistantSettings.updateMany({ where: { id: SETTINGS_ID, samplesAddedAt: null }, data: { samplesAddedAt: new Date() } });
    if (count === 1) for (const t of SAMPLES) await prisma.linkedInAssistantTemplate.create({ data: { ...t, isSample: true, createdByEmail: actor.email } });
  }
  return prisma.linkedInAssistantTemplate.findMany({ orderBy: [{ createdAt: "asc" }] });
}

export interface TemplateInput {
  name: string;
  note: string;
  followUp1: string | null;
  followUp2: string | null;
}

function checkTemplate(t: TemplateInput) {
  const problems = templateProblems(t);
  if (Object.keys(problems).length) throw new AssistantError("Check the highlighted fields.", 400, { fields: problems });
}

/** "Madam" in any spelling is saved as "Mam" (shared salutation.ts). */
const mamTemplate = (t: TemplateInput): TemplateInput => ({ ...t, note: normalizeMadam(t.note), followUp1: normalizeMadamIn(t.followUp1), followUp2: normalizeMadamIn(t.followUp2) });

export async function createTemplate(t: TemplateInput, actor: Actor) {
  checkTemplate(t);
  const row = await prisma.linkedInAssistantTemplate.create({ data: { ...mamTemplate(t), createdByEmail: actor.email } });
  await logEvent("template_created", actor, { detail: `“${row.name}”` });
  return row;
}

export async function updateTemplate(id: string, t: TemplateInput, actor: Actor) {
  checkTemplate(t);
  const found = await prisma.linkedInAssistantTemplate.findUnique({ where: { id } });
  if (!found) throw new AssistantError("Template not found", 404);
  const row = await prisma.linkedInAssistantTemplate.update({ where: { id }, data: mamTemplate(t) });
  await logEvent("template_updated", actor, { detail: `“${row.name}”` });
  return row;
}

export async function deleteTemplate(id: string, actor: Actor) {
  const found = await prisma.linkedInAssistantTemplate.findUnique({ where: { id } });
  if (!found) throw new AssistantError("Template not found", 404);
  const used = await prisma.linkedInAssistantContact.count({ where: { templateId: id } });
  if (used > 0) throw new AssistantError(`“${found.name}” is used by ${used} contact(s), and its results are on the dashboard. Pick another template for them first.`, 409);
  await prisma.linkedInAssistantTemplate.delete({ where: { id } });
  await logEvent("template_deleted", actor, { detail: `“${found.name}”` });
}

async function templateOrThrow(id: string | null | undefined): Promise<LinkedInAssistantTemplate | null> {
  if (!id) return null;
  const t = await prisma.linkedInAssistantTemplate.findUnique({ where: { id } });
  if (!t) throw new AssistantError("Template not found", 404);
  return t;
}

/* ================================================================== the outreach list */

export interface NewContact {
  profileUrl: string;
  firstName?: string | null;
  lastName?: string | null;
  company?: string | null;
  role?: string | null;
  notes?: string | null;
  sourceContactId?: string | null;
  /** The gender to start with (a file's column, or copied from LinkedIn Inbox); absent = guessed from the name. */
  gender?: string | null;
  /** gender was set by a person there (kept as manual, "Not specified" too). */
  genderByHand?: boolean;
}

export interface AddResult {
  added: number;
  alreadyListed: number;
  doNotContact: number;
  invalidUrl: number;
}

const clip = (v: string | null | undefined, max: number) => {
  const t = (v ?? "").trim();
  return t ? t.slice(0, max) : null;
};

/** Adds people (de-duplicated by profile link). Anyone on the do-not-contact list is never added. */
export async function addContacts(rows: NewContact[], source: string, templateId: string | null, actor: Actor, genders?: ImportGenders | null): Promise<AddResult> {
  await templateOrThrow(templateId);
  const out: AddResult = { added: 0, alreadyListed: 0, doNotContact: 0, invalidUrl: 0 };
  const seen = new Set<string>();
  const clean: (NewContact & { profileUrl: string })[] = [];
  for (const r of rows.slice(0, ASSISTANT_ADD_MAX)) {
    const url = normalizeProfileUrl(r.profileUrl);
    if (!url) {
      out.invalidUrl++;
      continue;
    }
    if (seen.has(url)) {
      out.alreadyListed++;
      continue;
    }
    seen.add(url);
    clean.push({ ...r, firstName: normalizeMadamIn(r.firstName), lastName: normalizeMadamIn(r.lastName), profileUrl: url });
  }
  const known = await knownGuesses(clean.map((r) => joinName(r.firstName, r.lastName)));
  const urls = clean.map((r) => r.profileUrl);
  const blocked = new Set((await prisma.linkedInAssistantDoNotContact.findMany({ where: { profileUrl: { in: urls } }, select: { profileUrl: true } })).map((d) => d.profileUrl));
  const listed = new Set((await prisma.linkedInAssistantContact.findMany({ where: { profileUrl: { in: urls } }, select: { profileUrl: true } })).map((c) => c.profileUrl));
  for (const r of clean) {
    if (blocked.has(r.profileUrl)) {
      out.doNotContact++;
      continue;
    }
    if (listed.has(r.profileUrl)) {
      out.alreadyListed++;
      continue;
    }
    try {
      await prisma.linkedInAssistantContact.create({
        data: {
          profileUrl: r.profileUrl,
          firstName: clip(r.firstName, 120),
          lastName: clip(r.lastName, 120),
          company: clip(r.company, 255),
          role: clip(r.role, 255),
          notes: clip(r.notes, ASSISTANT_NOTES_MAX),
          source,
          sourceContactId: r.sourceContactId ?? null,
          templateId,
          addedByEmail: actor.email,
          ...genderForWrite({
            name: joinName(r.firstName, r.lastName),
            picked: pickedInPreview(genders, r.profileUrl) ?? (r.genderByHand ? r.gender : null),
            file: r.gender,
            known,
          }),
        },
      });
      out.added++;
    } catch (err) {
      if ((err as { code?: string }).code === "P2002") out.alreadyListed++;
      else throw err;
    }
  }
  if (out.added) await logEvent("contacts_added", actor, { detail: `${out.added} added from ${source}${out.doNotContact ? `; ${out.doNotContact} on the do-not-contact list skipped` : ""}` });
  return out;
}

/** From a CSV / XLSX / Connections.csv read by the LinkedIn Inbox's own reader (used read-only). */
export const fromParsed = (c: ParsedLinkedInContact): NewContact => ({ profileUrl: c.profileUrl, firstName: c.firstName, lastName: c.lastName, company: c.company, role: c.position, gender: c.gender });

/** LinkedIn Inbox contacts, READ ONLY, for "Add from LinkedIn Inbox". */
export async function inboxContacts(q: { search?: string; page: number; pageSize: number }) {
  const where = q.search
    ? { OR: [{ firstName: { contains: q.search } }, { lastName: { contains: q.search } }, { company: { contains: q.search } }, { position: { contains: q.search } }, { profileUrl: { contains: q.search } }] }
    : {};
  const [total, rows] = await Promise.all([
    prisma.linkedInInboxContact.count({ where }),
    prisma.linkedInInboxContact.findMany({ where, orderBy: [{ createdAt: "desc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize, select: { id: true, profileUrl: true, firstName: true, lastName: true, company: true, position: true } }),
  ]);
  const urls = rows.map((r) => r.profileUrl);
  const listed = new Set((await prisma.linkedInAssistantContact.findMany({ where: { profileUrl: { in: urls } }, select: { profileUrl: true } })).map((c) => c.profileUrl));
  const blocked = new Set((await prisma.linkedInAssistantDoNotContact.findMany({ where: { profileUrl: { in: urls } }, select: { profileUrl: true } })).map((c) => c.profileUrl));
  return { total, items: rows.map((r) => ({ ...r, role: r.position, listed: listed.has(r.profileUrl), doNotContact: blocked.has(r.profileUrl) })) };
}

export async function addFromInbox(ids: string[], templateId: string | null, actor: Actor): Promise<AddResult> {
  const rows = await prisma.linkedInInboxContact.findMany({ where: { id: { in: ids.slice(0, ASSISTANT_ADD_MAX) } }, select: { id: true, profileUrl: true, firstName: true, lastName: true, company: true, position: true, gender: true, genderSource: true } });
  return addContacts(
    rows.map((r) => ({ profileUrl: r.profileUrl, firstName: r.firstName, lastName: r.lastName, company: r.company, role: r.position, sourceContactId: r.id, ...(r.genderSource === "manual" ? { gender: r.gender, genderByHand: true } : {}) })),
    "inbox",
    templateId,
    actor,
  );
}

export interface ContactPatch {
  firstName?: string | null;
  lastName?: string | null;
  company?: string | null;
  role?: string | null;
  notes?: string | null;
  templateId?: string | null;
}

export async function updateContact(id: string, patch: ContactPatch, actor: Actor) {
  const c = await prisma.linkedInAssistantContact.findUnique({ where: { id } });
  if (!c) throw new AssistantError("Contact not found", 404);
  if (patch.templateId !== undefined) await templateOrThrow(patch.templateId);
  const data: Record<string, string | null> = {};
  if (patch.firstName !== undefined) data.firstName = clip(normalizeMadamIn(patch.firstName), 120);
  if (patch.lastName !== undefined) data.lastName = clip(normalizeMadamIn(patch.lastName), 120);
  if (patch.company !== undefined) data.company = clip(patch.company, 255);
  if (patch.role !== undefined) data.role = clip(patch.role, 255);
  if (patch.notes !== undefined) data.notes = clip(patch.notes, ASSISTANT_NOTES_MAX);
  if (patch.templateId !== undefined) data.templateId = patch.templateId;
  const changed = Object.keys(data).filter((k) => (c as unknown as Record<string, unknown>)[k] !== data[k]);
  if (!changed.length) return c;
  const after = { firstName: c.firstName, lastName: c.lastName, ...data };
  const name = joinName(after.firstName, after.lastName);
  // A new name drops the guess made for the old one; a gender set by hand stays.
  const gender = genderForWrite({ saved: { ...c, name: joinName(c.firstName, c.lastName) }, name, known: await knownGuesses([name]) });
  const row = await prisma.linkedInAssistantContact.update({ where: { id }, data: { ...data, ...gender } });
  await logEvent("contact_edited", actor, { contactId: id, contactName: nameOf(row), detail: `Changed: ${changed.join(", ")}` });
  return row;
}

/* ================================================================== drafts */

export interface Draft {
  template: { id: string; name: string } | null;
  note: { text: string; missing: string[]; ready: boolean; length: number; tooLong: boolean; warn: boolean } | null;
  /** The next follow-up message (follow-up 1, then 2; the second falls back to the first when it's empty). */
  followUp: { number: number; text: string; missing: string[]; ready: boolean } | null;
  whatsapp: { link: string; missing: string[] };
}

const values = (c: LinkedInAssistantContact) => ({ firstName: c.firstName, lastName: c.lastName, company: c.company, role: c.role, gender: c.gender });

export function draftFor(c: LinkedInAssistantContact, t: LinkedInAssistantTemplate | null, s: LinkedInAssistantSettings): Draft {
  // A missing value is flagged here too (the page won't copy the link until it's filled), never left blank.
  const wa = fillTemplate(s.whatsappText, values(c));
  const whatsapp = { link: whatsappLink(s.whatsappNumber, wa.text), missing: wa.missing };
  if (!t) return { template: null, note: null, followUp: null, whatsapp };
  const note = fillTemplate(t.note, values(c));
  const check = noteCheck(note.text);
  const number = Math.min(c.followUps + 1, MAX_FOLLOW_UPS);
  const followText = number === 2 ? t.followUp2 || t.followUp1 : t.followUp1;
  const follow = followText ? fillTemplate(followText, values(c)) : null;
  return {
    template: { id: t.id, name: t.name },
    note: { text: note.text, missing: note.missing, ready: note.ready && !check.tooLong, length: check.length, tooLong: check.tooLong, warn: check.warn },
    followUp: follow ? { number, text: follow.text, missing: follow.missing, ready: follow.ready } : null,
    whatsapp,
  };
}

export const contactView = (c: LinkedInAssistantContact) => ({
  id: c.id,
  profileUrl: c.profileUrl,
  name: nameOf(c),
  firstName: c.firstName,
  lastName: c.lastName,
  company: c.company,
  role: c.role,
  gender: c.gender,
  genderSource: c.genderSource,
  genderConfidence: c.genderConfidence,
  notes: c.notes,
  source: c.source,
  templateId: c.templateId,
  status: c.status,
  skippedOn: c.skippedOn,
  sentAt: c.sentAt,
  acceptedAt: c.acceptedAt,
  repliedAt: c.repliedAt,
  whatsappAt: c.whatsappAt,
  closedAt: c.closedAt,
  followUps: c.followUps,
  lastFollowUpAt: c.lastFollowUpAt,
  createdAt: c.createdAt,
});

async function templatesById(ids: (string | null)[]) {
  const wanted = [...new Set(ids.filter((x): x is string => !!x))];
  const rows = wanted.length ? await prisma.linkedInAssistantTemplate.findMany({ where: { id: { in: wanted } } }) : [];
  return new Map(rows.map((t) => [t.id, t]));
}

export async function listContacts(q: { status?: string; search?: string; page: number; pageSize: number }) {
  const where = {
    ...(q.status ? { status: q.status } : {}),
    ...(q.search ? { OR: [{ firstName: { contains: q.search } }, { lastName: { contains: q.search } }, { company: { contains: q.search } }, { role: { contains: q.search } }, { profileUrl: { contains: q.search } }] } : {}),
  };
  const [total, rows, s] = await Promise.all([
    prisma.linkedInAssistantContact.count({ where }),
    prisma.linkedInAssistantContact.findMany({ where, orderBy: [{ createdAt: "desc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    getSettings(),
  ]);
  const templates = await templatesById(rows.map((r) => r.templateId));
  return { total, items: rows.map((c) => ({ ...contactView(c), draft: draftFor(c, c.templateId ? templates.get(c.templateId) ?? null : null, s) })) };
}

/* ================================================================== today */

export async function sentToday(s: LinkedInAssistantSettings, now: Date) {
  return prisma.linkedInAssistantEvent.count({ where: { action: "sent", createdAt: { gte: startOfDay(s.timezone, now) } } });
}

/** Today's to-do: people not contacted yet (oldest first), as many as the daily goal still allows. */
export async function today(now = new Date()) {
  const s = await getSettings();
  const day = dayKey(s.timezone, now);
  const sent = await sentToday(s, now);
  const remaining = Math.max(0, s.dailyGoal - sent);
  const candidates = remaining
    ? await prisma.linkedInAssistantContact.findMany({
        where: { status: "new", OR: [{ skippedOn: null }, { skippedOn: { not: day } }] },
        orderBy: [{ createdAt: "asc" }],
        take: remaining + 50, // room for any that turn out to be on the do-not-contact list
      })
    : [];
  const blocked = new Set((await prisma.linkedInAssistantDoNotContact.findMany({ where: { profileUrl: { in: candidates.map((c) => c.profileUrl) } }, select: { profileUrl: true } })).map((d) => d.profileUrl));
  const rows = candidates.filter((c) => !blocked.has(c.profileUrl)).slice(0, remaining);
  const templates = await templatesById(rows.map((r) => r.templateId));
  const waiting = await prisma.linkedInAssistantContact.count({ where: { status: "new" } });
  return {
    day,
    goal: s.dailyGoal,
    sentToday: sent,
    remaining,
    waiting,
    items: rows.map((c) => ({ ...contactView(c), draft: draftFor(c, c.templateId ? templates.get(c.templateId) ?? null : null, s) })),
  };
}

/* ================================================================== follow-ups */

export async function followUps(now = new Date()) {
  const s = await getSettings();
  const rows = await prisma.linkedInAssistantContact.findMany({ where: { status: { in: ["sent", "accepted"] } }, orderBy: [{ sentAt: "asc" }], take: 500 });
  const templates = await templatesById(rows.map((r) => r.templateId));
  const items = rows
    .map((c) => ({ c, f: followUpState(c, now) }))
    .filter((x): x is { c: LinkedInAssistantContact; f: Exclude<FollowUpState, { state: "none" }> } => x.f.state !== "none")
    .map(({ c, f }) => ({ ...contactView(c), followUp: f, draft: draftFor(c, c.templateId ? templates.get(c.templateId) ?? null : null, s) }));
  const order = { overdue: 0, due: 1, done: 2, waiting: 3, pending_request: 4 } as const;
  items.sort((a, b) => order[a.followUp.state] - order[b.followUp.state]);
  return { maxFollowUps: MAX_FOLLOW_UPS, items };
}

/* ================================================================== buttons (status changes) */

export async function applyAction(id: string, action: AssistantAction, actor: Actor, now = new Date()) {
  const c = await prisma.linkedInAssistantContact.findUnique({ where: { id } });
  if (!c) throw new AssistantError("Contact not found", 404);
  const status = c.status as ContactStatus;
  const problem = actionProblem(action, status, c.followUps);
  if (problem) throw new AssistantError(problem, 409);
  if (action === "sent" && !c.templateId) throw new AssistantError("Pick a template for this contact first, so the dashboard can count it.", 409);
  const rule = ACTIONS[action];
  const to = rule.to as ContactStatus | null;
  const data: Record<string, unknown> = {};
  if (to) data.status = to;
  if (action === "sent") data.sentAt = now;
  if (action === "accepted") data.acceptedAt = now;
  if (action === "replied") data.repliedAt = now;
  if (action === "whatsapp") data.whatsappAt = now;
  if (action === "not_interested" || action === "no_response") data.closedAt = now;
  if (action === "follow_up") {
    data.followUps = c.followUps + 1;
    data.lastFollowUpAt = now;
  }
  if (action === "skip") data.skippedOn = dayKey((await getSettings()).timezone, now);

  // Only change it if nobody changed it meanwhile (two quick clicks, two tabs).
  const { count } = await prisma.linkedInAssistantContact.updateMany({ where: { id, status: c.status, followUps: c.followUps }, data });
  if (count === 0) throw new AssistantError("This contact was just changed. Reload and try again.", 409);

  if (action === "not_interested") {
    try {
      await prisma.linkedInAssistantDoNotContact.create({ data: { profileUrl: c.profileUrl, name: nameOf(c), reason: "Marked not interested", addedByEmail: actor.email } });
    } catch (err) {
      if ((err as { code?: string }).code !== "P2002") throw err;
    }
  }
  const detail = action === "follow_up" ? `Follow-up ${c.followUps + 1} of ${MAX_FOLLOW_UPS}` : action === "not_interested" ? "Added to the do-not-contact list" : null;
  await logEvent(action, actor, { contactId: id, contactName: nameOf(c), fromStatus: c.status, toStatus: to ?? c.status, detail });
  const row = (await prisma.linkedInAssistantContact.findUnique({ where: { id } }))!;
  return { contact: contactView(row), label: LABELS[action] };
}

/* ================================================================== do-not-contact */

export async function doNotContact(q: { page: number; pageSize: number }) {
  const [total, items] = await Promise.all([
    prisma.linkedInAssistantDoNotContact.count(),
    prisma.linkedInAssistantDoNotContact.findMany({ orderBy: [{ createdAt: "desc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  return { total, items };
}

/** Takes someone off the list. They stay "Not interested" in the outreach list; "Reopen" there puts them back to New. */
export async function removeDoNotContact(id: string, actor: Actor) {
  const d = await prisma.linkedInAssistantDoNotContact.findUnique({ where: { id } });
  if (!d) throw new AssistantError("Not on the do-not-contact list", 404);
  await prisma.linkedInAssistantDoNotContact.delete({ where: { id } });
  await logEvent("dnc_removed", actor, { contactName: d.name, detail: `${d.profileUrl} taken off the do-not-contact list` });
}

/** "Not interested" → New again, only once they're off the do-not-contact list. */
export async function reopen(id: string, actor: Actor) {
  const c = await prisma.linkedInAssistantContact.findUnique({ where: { id } });
  if (!c) throw new AssistantError("Contact not found", 404);
  if (c.status !== "not_interested" && c.status !== "no_response") throw new AssistantError("Only a closed contact (not interested / no response) can be reopened.", 409);
  if (await prisma.linkedInAssistantDoNotContact.findUnique({ where: { profileUrl: c.profileUrl } }))
    throw new AssistantError("They're on the do-not-contact list. Take them off it first (Contacts → Do not contact).", 409);
  const row = await prisma.linkedInAssistantContact.update({ where: { id }, data: { status: "new", closedAt: null, sentAt: null, acceptedAt: null, repliedAt: null, whatsappAt: null, followUps: 0, lastFollowUpAt: null, skippedOn: null } });
  await logEvent("reopened", actor, { contactId: id, contactName: nameOf(c), fromStatus: c.status, toStatus: "new" });
  return contactView(row);
}

/* ================================================================== dashboard and log */

const rate = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : null);

export async function dashboard(now = new Date()) {
  const s = await getSettings();
  const contacted = await prisma.linkedInAssistantContact.findMany({
    where: { sentAt: { not: null } },
    select: { templateId: true, acceptedAt: true, repliedAt: true, whatsappAt: true, status: true },
  });
  const count = (f: (c: (typeof contacted)[number]) => boolean) => contacted.filter(f).length;
  const totals = {
    sent: contacted.length,
    accepted: count((c) => !!c.acceptedAt),
    replied: count((c) => !!c.repliedAt),
    whatsapp: count((c) => !!c.whatsappAt),
    notInterested: await prisma.linkedInAssistantContact.count({ where: { status: "not_interested" } }),
    waiting: await prisma.linkedInAssistantContact.count({ where: { status: "new" } }),
    doNotContact: await prisma.linkedInAssistantDoNotContact.count(),
  };
  const templates = await prisma.linkedInAssistantTemplate.findMany({ select: { id: true, name: true } });
  const names = new Map(templates.map((t) => [t.id, t.name]));
  const by = new Map<string, { sent: number; accepted: number; replied: number; whatsapp: number }>();
  for (const c of contacted) {
    const k = c.templateId ?? "";
    const b = by.get(k) ?? { sent: 0, accepted: 0, replied: 0, whatsapp: 0 };
    b.sent++;
    if (c.acceptedAt) b.accepted++;
    if (c.repliedAt) b.replied++;
    if (c.whatsappAt) b.whatsapp++;
    by.set(k, b);
  }
  return {
    today: { goal: s.dailyGoal, sent: await sentToday(s, now) },
    totals: { ...totals, acceptanceRate: rate(totals.accepted, totals.sent), replyRate: rate(totals.replied, totals.sent) },
    byTemplate: [...by.entries()]
      .map(([id, b]) => ({ templateId: id || null, name: id ? names.get(id) ?? "(deleted template)" : "(no template)", ...b, acceptanceRate: rate(b.accepted, b.sent), replyRate: rate(b.replied, b.sent) }))
      .sort((a, b) => b.sent - a.sent),
  };
}

export async function events(q: { page: number; pageSize: number; contactId?: string }) {
  const where = q.contactId ? { contactId: q.contactId } : {};
  const [total, items] = await Promise.all([
    prisma.linkedInAssistantEvent.count({ where }),
    prisma.linkedInAssistantEvent.findMany({ where, orderBy: [{ createdAt: "desc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  return { total, items };
}
