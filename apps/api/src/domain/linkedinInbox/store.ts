// LinkedIn Inbox — reading and writing the six linkedin_inbox_* tables (migration 0049). Nothing else is touched.
// The decisions (what may be queued, whether the next action may happen) come from rules.ts; this file applies them.
//
// "Never twice": the unique key (contactId, templateId, kind) on linkedin_inbox_actions, plus queueBlocker() before
// queuing, plus a conditional update when a card is completed (only an open row can become sent).

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { LinkedInInboxAction, LinkedInInboxContact, LinkedInInboxSettings, Prisma } from "@prisma/client";
import { joinName, nameUpdate, normalizeMadam, normalizeMadamIn, type ImportGenders } from "@dispatch/shared";
import { genderForWrite, knownGuesses, pickedInPreview } from "../genderGuess.js";
import { prisma } from "../../prisma.js";
import {
  CLAIM_STALE_MS,
  DEFAULT_WINDOW,
  LIMITS,
  MAX_CONSECUTIVE_FAILURES,
  QUEUE_MAX_CONTACTS,
  RUNNER_KEY_TTL_MS,
} from "../../config/linkedinInbox.js";
import { csvCell } from "../csv.js";
import type { ParsedLinkedInContact } from "./import.js";
import { removeMedia } from "./media.js";
import {
  capsLeft,
  countBounds,
  gateNext,
  OPEN_STATUSES,
  planFor,
  queueBlocker,
  randomGapSeconds,
  renderTemplate,
  runDmSettingsProblems,
  settingsProblems,
  warningPauseReason,
  windowState,
  type ActionKind,
  type ConnectionStatus,
  type Gate,
  type InboxLimits,
  type InboxWindow,
  type RunDmSettingsInput,
  type SentCounts,
  type WarningKind,
} from "./rules.js";

const SETTINGS_ID = "default";

export class InboxError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export type Actor = { id: string; email: string } | { runner: true };
const actorEmail = (a: Actor) => ("runner" in a ? "full-auto runner" : a.email);
const actorId = (a: Actor) => ("runner" in a ? "runner" : a.id);

const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === "P2002";

/* ------------------------------------------------------------------ audit */

export async function logEvent(type: string, detail: string | null, actor: Actor | null): Promise<void> {
  await prisma.linkedInInboxEvent.create({
    data: {
      type,
      detail: detail?.slice(0, 1000) ?? null,
      userId: actor && !("runner" in actor) ? actor.id : null,
      userEmail: actor ? actorEmail(actor) : null,
    },
  });
}

export async function recentEvents(limit = 20) {
  return prisma.linkedInInboxEvent.findMany({ orderBy: { createdAt: "desc" }, take: limit });
}

/* ------------------------------------------------------------------ settings */

export async function getSettings(): Promise<LinkedInInboxSettings> {
  const row = await prisma.linkedInInboxSettings.findUnique({ where: { id: SETTINGS_ID } });
  if (row) return row;
  try {
    return await prisma.linkedInInboxSettings.create({ data: { id: SETTINGS_ID } });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    return (await prisma.linkedInInboxSettings.findUnique({ where: { id: SETTINGS_ID } }))!;
  }
}

export type SettingsInput = InboxLimits & InboxWindow;

export async function saveSettings(input: SettingsInput, actor: Actor): Promise<LinkedInInboxSettings> {
  const problems = settingsProblems(input);
  if (Object.keys(problems).length > 0) throw new InboxError("Check the highlighted settings.", 400, { fields: problems });
  await getSettings();
  const row = await prisma.linkedInInboxSettings.update({
    where: { id: SETTINGS_ID },
    data: {
      dailyDmCap: input.dailyDmCap,
      dailyRequestCap: input.dailyRequestCap,
      weeklyRequestCap: input.weeklyRequestCap,
      gapMinSeconds: input.gapMinSeconds,
      gapMaxSeconds: input.gapMaxSeconds,
      startTime: input.startTime,
      endTime: input.endTime,
      timezone: input.timezone,
      startDate: input.startDate,
      endDate: input.endDate,
    },
  });
  await logEvent(
    "settings_saved",
    `DM cap ${input.dailyDmCap}/day, requests ${input.dailyRequestCap}/day and ${input.weeklyRequestCap}/week, gap ${input.gapMinSeconds}-${input.gapMaxSeconds} s, ${input.startTime}-${input.endTime} ${input.timezone}, ${input.startDate || input.endDate ? `dates ${input.startDate ?? "any"} to ${input.endDate ?? "any"}` : "no dates"}`,
    actor,
  );
  return row;
}

/* ------------------------------------------------------------------ Run DM settings (Settings → Run DM, migration 0051) */

/**
 * The settings Run DM works with: its OWN caps, gap, working hours and time zone (runDm* columns; no start / end
 * dates) in place of the Assisted ones. The shared state of the one LinkedIn account — pause, the gap timer, failures
 * in a row, the mode — stays as it is.
 */
export function runDmView(s: LinkedInInboxSettings): LinkedInInboxSettings {
  return {
    ...s,
    dailyDmCap: s.runDmDailyDmCap,
    dailyRequestCap: s.runDmDailyRequestCap,
    weeklyRequestCap: s.runDmWeeklyRequestCap,
    gapMinSeconds: s.runDmGapMinSeconds,
    gapMaxSeconds: s.runDmGapMaxSeconds,
    startTime: s.runDmStartTime,
    endTime: s.runDmEndTime,
    timezone: s.runDmTimezone,
    startDate: null,
    endDate: null,
  };
}

export type RunDmFallbacks = { company: string | null; position: string | null };
export const runDmFallbacks = (s: LinkedInInboxSettings): RunDmFallbacks => ({ company: s.runDmFallbackCompany, position: s.runDmFallbackPosition });

/** A contact with Run DM's fallback company / position where its own value is blank (for filling the text only). */
export function withFallbacks<C extends { company: string | null; position: string | null }>(c: C, fb: RunDmFallbacks | undefined): C {
  if (!fb) return c;
  return {
    ...c,
    company: c.company?.trim() ? c.company : fb.company || c.company,
    position: c.position?.trim() ? c.position : fb.position || c.position,
  };
}

export async function saveRunDmSettings(input: RunDmSettingsInput, actor: Actor): Promise<LinkedInInboxSettings> {
  const problems = runDmSettingsProblems(input);
  if (Object.keys(problems).length > 0) throw new InboxError("Check the highlighted Run DM settings.", 400, { fields: problems });
  await getSettings();
  const row = await prisma.linkedInInboxSettings.update({
    where: { id: SETTINGS_ID },
    data: {
      runDmEnabled: input.enabled,
      runDmHelperUrl: input.helperUrl || null,
      runDmDailyDmCap: input.dailyDmCap,
      runDmDailyRequestCap: input.dailyRequestCap,
      runDmWeeklyRequestCap: input.weeklyRequestCap,
      runDmGapMinSeconds: input.gapMinSeconds,
      runDmGapMaxSeconds: input.gapMaxSeconds,
      runDmStartTime: input.startTime,
      runDmEndTime: input.endTime,
      runDmTimezone: input.timezone,
      runDmFallbackCompany: input.fallbackCompany || null,
      runDmFallbackPosition: input.fallbackPosition || null,
    },
  });
  await logEvent(
    "run_dm_settings_saved",
    `Run DM ${input.enabled ? "on" : "off"}: DM cap ${input.dailyDmCap}/day, requests ${input.dailyRequestCap}/day and ${input.weeklyRequestCap}/week, gap ${input.gapMinSeconds}-${input.gapMaxSeconds} s, ${input.startTime}-${input.endTime} ${input.timezone}`,
    actor,
  );
  return row;
}

/** A new helper token for Run DM (shown once; only its hash and last 4 characters are kept). Replaces any older one. */
export async function createRunDmHelperToken(actor: { id: string; email: string }, now = new Date()): Promise<{ token: string; hint: string }> {
  await getSettings();
  const token = `lir_${randomBytes(32).toString("base64url")}`;
  const hint = token.slice(-4);
  await prisma.linkedInInboxSettings.update({
    where: { id: SETTINGS_ID },
    data: { runDmHelperTokenHash: sha256(token), runDmHelperTokenHint: hint, runDmHelperTokenAt: now, runDmHelperTokenBy: actor.email },
  });
  await logEvent("run_dm_token_created", `Run DM helper token created by ${actor.email}`, actor);
  return { token, hint };
}

export async function removeRunDmHelperToken(actor: { id: string; email: string }): Promise<void> {
  await getSettings();
  await prisma.linkedInInboxSettings.update({
    where: { id: SETTINGS_ID },
    data: { runDmHelperTokenHash: null, runDmHelperTokenHint: null, runDmHelperTokenAt: null, runDmHelperTokenBy: null },
  });
  await logEvent("run_dm_token_removed", `Run DM helper token removed by ${actor.email}`, actor);
}

export const settingsDefaults = () => ({
  dailyDmCap: LIMITS.dailyDmCap.default,
  dailyRequestCap: LIMITS.dailyRequestCap.default,
  weeklyRequestCap: LIMITS.weeklyRequestCap.default,
  gapMinSeconds: LIMITS.gapMinSeconds.default,
  gapMaxSeconds: LIMITS.gapMaxSeconds.default,
  ...DEFAULT_WINDOW,
});

/**
 * Assisted ↔ Full auto. Full auto needs the flag (checked by the route) AND the explicit confirm; who switched it on,
 * and when, is kept on the settings row and in the audit trail. Back to Assisted also cancels the runner key.
 */
export async function setMode(mode: "assisted" | "full_auto", confirmed: boolean, actor: { id: string; email: string }): Promise<LinkedInInboxSettings> {
  const current = await getSettings();
  if (mode === "full_auto") {
    if (!confirmed) throw new InboxError("Tick the box to confirm you understand the risk before turning on Full auto.");
    const row = await prisma.linkedInInboxSettings.update({
      where: { id: SETTINGS_ID },
      data: { mode, fullAutoConsentById: actor.id, fullAutoConsentByEmail: actor.email, fullAutoConsentAt: new Date() },
    });
    await logEvent("full_auto_enabled", `Full auto turned on by ${actor.email}, risk warning confirmed`, actor);
    return row;
  }
  const row = await prisma.linkedInInboxSettings.update({
    where: { id: SETTINGS_ID },
    data: { mode: "assisted", runnerKeyHash: null, runnerKeyExpiresAt: null, runnerLoggedIn: false },
  });
  if (current.mode !== "assisted") await logEvent("full_auto_disabled", `Back to Assisted by ${actor.email}; runner key cancelled`, actor);
  // A card the runner held goes back to the queue.
  await prisma.linkedInInboxAction.updateMany({ where: { status: "in_progress", claimedBy: "runner" }, data: { status: "queued", claimedAt: null, claimedBy: null } });
  return row;
}

export async function pause(reason: string, actor: Actor): Promise<LinkedInInboxSettings> {
  await getSettings();
  const row = await prisma.linkedInInboxSettings.update({
    where: { id: SETTINGS_ID },
    data: { paused: true, pauseReason: reason.slice(0, 500), pausedAt: new Date() },
  });
  await logEvent("paused", reason, actor);
  return row;
}

export async function resume(actor: { id: string; email: string }): Promise<LinkedInInboxSettings> {
  await getSettings();
  const row = await prisma.linkedInInboxSettings.update({
    where: { id: SETTINGS_ID },
    data: { paused: false, pauseReason: null, pausedAt: null, consecutiveFailures: 0 },
  });
  await logEvent("resumed", `Resumed by ${actor.email}`, actor);
  return row;
}

/** A LinkedIn warning, CAPTCHA, identity check, restriction or limit: pause at once. The card goes back, untouched. */
export async function reportWarning(kind: WarningKind, text: string | null, actionId: string | null, actor: Actor): Promise<LinkedInInboxSettings> {
  if (actionId) {
    await prisma.linkedInInboxAction.updateMany({ where: { id: actionId, status: "in_progress" }, data: { status: "queued", claimedAt: null, claimedBy: null } });
  }
  return pause(warningPauseReason(kind, text), actor);
}

/* ------------------------------------------------------------------ templates */

const templateInclude = { media: { orderBy: { position: "asc" } } } satisfies Prisma.LinkedInInboxTemplateInclude;

export async function listTemplates() {
  return prisma.linkedInInboxTemplate.findMany({ orderBy: { updatedAt: "desc" }, include: templateInclude });
}

export async function getTemplate(id: string) {
  const t = await prisma.linkedInInboxTemplate.findUnique({ where: { id }, include: templateInclude });
  if (!t) throw new InboxError("Template not found", 404);
  return t;
}

/** "Madam" in any spelling is saved as "Mam" (shared salutation.ts). */
const mamTemplate = <T extends { body: string; connectionNote: string | null }>(t: T): T => ({ ...t, body: normalizeMadam(t.body), connectionNote: normalizeMadamIn(t.connectionNote) });

export async function createTemplate(input: { name: string; body: string; connectionNote: string | null }, actor: { id: string; email: string }) {
  return prisma.linkedInInboxTemplate.create({
    data: { ...mamTemplate(input), createdById: actor.id, createdByEmail: actor.email },
    include: templateInclude,
  });
}

export async function updateTemplate(id: string, input: { name: string; body: string; connectionNote: string | null }) {
  await getTemplate(id);
  const t = await prisma.linkedInInboxTemplate.update({ where: { id }, data: mamTemplate(input), include: templateInclude });
  // Queued rows keep the name the log shows in step with the template.
  await prisma.linkedInInboxAction.updateMany({ where: { templateId: id, status: { in: [...OPEN_STATUSES] } }, data: { templateName: input.name } });
  return t;
}

/** Delete a template and its files. Open queue rows for it are skipped ("template deleted"); the log is kept. */
export async function deleteTemplate(id: string, actor: Actor): Promise<{ skipped: number }> {
  const t = await getTemplate(id);
  const { count } = await prisma.linkedInInboxAction.updateMany({
    where: { templateId: id, status: { in: [...OPEN_STATUSES] } },
    data: { status: "skipped", error: "Template deleted", doneAt: new Date(), doneByEmail: actorEmail(actor), claimedAt: null, claimedBy: null },
  });
  await prisma.linkedInInboxTemplate.delete({ where: { id } });
  for (const m of t.media) await removeMedia(m.storageKey);
  return { skipped: count };
}

/* ------------------------------------------------------------------ contacts */

export interface ContactFilters {
  search?: string;
  company?: string;
  position?: string;
  connectionStatus?: string;
  messageStatus?: string;
  business?: boolean;
}

export function contactWhere(f: ContactFilters): Prisma.LinkedInInboxContactWhereInput {
  const and: Prisma.LinkedInInboxContactWhereInput[] = [];
  if (f.search?.trim()) {
    const s = f.search.trim();
    and.push({ OR: [{ firstName: { contains: s } }, { lastName: { contains: s } }, { email: { contains: s } }, { profileUrl: { contains: s } }] });
  }
  if (f.company?.trim()) and.push({ company: { contains: f.company.trim() } });
  if (f.position?.trim()) and.push({ position: { contains: f.position.trim() } });
  if (f.connectionStatus) and.push({ connectionStatus: f.connectionStatus });
  if (f.messageStatus === "none") and.push({ messageStatus: null });
  else if (f.messageStatus) and.push({ messageStatus: f.messageStatus });
  if (f.business !== undefined) and.push({ isBusiness: f.business });
  return and.length ? { AND: and } : {};
}

export async function listContacts(f: ContactFilters, page: number, pageSize: number) {
  const where = contactWhere(f);
  const [items, total] = await Promise.all([
    prisma.linkedInInboxContact.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.linkedInInboxContact.count({ where }),
  ]);
  return { items, total, page, pageSize };
}

/** Ids of every contact matching the filters (for "select all matching"), capped. */
export async function contactIdsMatching(f: ContactFilters, cap = QUEUE_MAX_CONTACTS): Promise<string[]> {
  const rows = await prisma.linkedInInboxContact.findMany({ where: contactWhere(f), orderBy: { createdAt: "desc" }, take: cap, select: { id: true } });
  return rows.map((r) => r.id);
}

const STATUS_RANK: Record<string, number> = { unknown: 0, not_connected: 1, request_pending: 2, connected: 3 };

/**
 * Save imported contacts. New links are created; known links get the file's non-empty fields (names, company,
 * position, email) — their queue / message history is never touched. Connection status only moves forward
 * (unknown → not connected → pending → connected), so an old file can't undo an accepted request; becoming
 * connected releases any DM waiting for that person.
 */
export async function importContacts(parsed: ParsedLinkedInContact[], source: string, genders?: ImportGenders | null) {
  const rows = parsed.map((r) => ({ ...r, firstName: normalizeMadamIn(r.firstName), lastName: normalizeMadamIn(r.lastName) }));
  const known = await knownGuesses(rows.map((r) => joinName(r.firstName, r.lastName)));
  let created = 0;
  let updated = 0;
  let unchanged = 0;
  let nowConnected = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const existing = await prisma.linkedInInboxContact.findMany({ where: { profileUrl: { in: chunk.map((r) => r.profileUrl) } } });
    const byUrl = new Map(existing.map((c) => [c.profileUrl, c]));
    for (const r of chunk) {
      const old = byUrl.get(r.profileUrl);
      if (!old) {
        try {
          await prisma.linkedInInboxContact.create({
            data: {
              profileUrl: r.profileUrl,
              firstName: r.firstName ?? null,
              lastName: r.lastName ?? null,
              email: r.email ?? null,
              company: r.company ?? null,
              position: r.position ?? null,
              connectedOn: r.connectedOn ?? null,
              source,
              connectionStatus: r.connectionStatus ?? "unknown",
              connectedAt: r.connectionStatus === "connected" ? new Date() : null,
              ...genderForWrite({ name: joinName(r.firstName, r.lastName), picked: pickedInPreview(genders, r.profileUrl), file: r.gender, known }),
            },
          });
          created++;
        } catch (err) {
          if (!isUniqueViolation(err)) throw err;
          unchanged++; // the same link arrived from a parallel import
        }
        continue;
      }
      const data: Prisma.LinkedInInboxContactUpdateInput = {};
      for (const k of ["email", "company", "position", "connectedOn"] as const) {
        if (r[k] && r[k] !== old[k]) data[k] = r[k];
      }
      Object.assign(data, nameUpdate(old, r)); // a blank name never replaces a saved one
      const name = { firstName: old.firstName, lastName: old.lastName, ...nameUpdate(old, r) };
      const gender = genderForWrite({
        saved: { ...old, name: joinName(old.firstName, old.lastName) },
        name: joinName(name.firstName, name.lastName),
        picked: pickedInPreview(genders, r.profileUrl),
        file: r.gender,
        known,
      });
      if (Object.entries(gender).some(([k, v]) => old[k as "gender" | "genderSource" | "genderConfidence"] !== v)) Object.assign(data, gender);
      const becomesConnected = r.connectionStatus === "connected" && old.connectionStatus !== "connected";
      if (r.connectionStatus && (STATUS_RANK[r.connectionStatus] ?? 0) > (STATUS_RANK[old.connectionStatus] ?? 0)) {
        data.connectionStatus = r.connectionStatus;
        if (becomesConnected) data.connectedAt = new Date();
      }
      if (Object.keys(data).length === 0) {
        unchanged++;
        continue;
      }
      await prisma.linkedInInboxContact.update({ where: { id: old.id }, data });
      if (becomesConnected) {
        nowConnected++;
        await releaseWaitingDms(old.id);
      }
      updated++;
    }
  }
  return { created, updated, unchanged, nowConnected };
}

export async function setBusinessTag(ids: string[], value: boolean): Promise<number> {
  const { count } = await prisma.linkedInInboxContact.updateMany({ where: { id: { in: ids } }, data: { isBusiness: value } });
  return count;
}

/** DMs that waited for this person to accept: queued now. */
async function releaseWaitingDms(contactId: string): Promise<number> {
  const { count } = await prisma.linkedInInboxAction.updateMany({ where: { contactId, kind: "dm", status: "waiting" }, data: { status: "queued", queuedAt: new Date() } });
  if (count > 0) await prisma.linkedInInboxContact.update({ where: { id: contactId }, data: { messageStatus: "queued" } });
  return count;
}

/**
 * The user (or the runner) says what the connection is now. Connected → waiting DMs are queued. Not connected after
 * a pending request (withdrawn / ignored) → waiting DMs stay waiting.
 */
export async function setConnectionStatus(ids: string[], status: ConnectionStatus): Promise<{ updated: number; released: number }> {
  const now = new Date();
  const data: Prisma.LinkedInInboxContactUpdateManyMutationInput = { connectionStatus: status };
  if (status === "connected") data.connectedAt = now;
  if (status === "request_pending") data.requestSentAt = now;
  const { count } = await prisma.linkedInInboxContact.updateMany({ where: { id: { in: ids } }, data });
  let released = 0;
  if (status === "connected") for (const id of ids) released += await releaseWaitingDms(id);
  return { updated: count, released };
}

/** They replied: message status "replied", and nothing more is sent to them (open rows skipped). */
export async function markReplied(ids: string[], actor: Actor): Promise<number> {
  const now = new Date();
  const { count } = await prisma.linkedInInboxContact.updateMany({ where: { id: { in: ids } }, data: { messageStatus: "replied", repliedAt: now } });
  await prisma.linkedInInboxAction.updateMany({
    where: { contactId: { in: ids }, status: { in: [...OPEN_STATUSES] } },
    data: { status: "skipped", error: "They replied", doneAt: now, doneByEmail: actorEmail(actor), claimedAt: null, claimedBy: null },
  });
  return count;
}

/** Remove contacts. Their open queue rows go; the log of what was already sent stays (names are snapshots). */
export async function deleteContacts(ids: string[]): Promise<number> {
  await prisma.linkedInInboxAction.deleteMany({ where: { contactId: { in: ids }, status: { in: [...OPEN_STATUSES] } } });
  const { count } = await prisma.linkedInInboxContact.deleteMany({ where: { id: { in: ids } } });
  return count;
}

/* ------------------------------------------------------------------ queue */

const nameOf = (c: Pick<LinkedInInboxContact, "firstName" | "lastName" | "profileUrl">) =>
  [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || c.profileUrl.replace(/^https:\/\/www\.linkedin\.com\//, "");

export interface QueueResult {
  queuedDm: number;
  queuedRequest: number;
  waiting: number;
  skipped: { replied: number; already_sent: number; already_queued: number; request_pending: number; not_found: number };
}

/** "Add to queue": a DM for connected people, a connection request otherwise (rules.planFor), never twice. */
export async function addToQueue(contactIds: string[], templateId: string): Promise<QueueResult> {
  const template = await getTemplate(templateId);
  const ids = [...new Set(contactIds)].slice(0, QUEUE_MAX_CONTACTS);
  const out: QueueResult = { queuedDm: 0, queuedRequest: 0, waiting: 0, skipped: { replied: 0, already_sent: 0, already_queued: 0, request_pending: 0, not_found: 0 } };
  const contacts = await prisma.linkedInInboxContact.findMany({ where: { id: { in: ids } } });
  out.skipped.not_found = ids.length - contacts.length;
  const actions = await prisma.linkedInInboxAction.findMany({ where: { templateId, contactId: { in: ids } } });
  for (const c of contacts) {
    const existing = actions.filter((a) => a.contactId === c.id).map((a) => ({ kind: a.kind as ActionKind, status: a.status }));
    const plan = planFor(c.connectionStatus);
    const blocker = queueBlocker(c, existing, plan);
    if (blocker) {
      out.skipped[blocker]++;
      continue;
    }
    const prior = actions.find((a) => a.contactId === c.id && a.kind === plan.kind);
    const data = {
      status: plan.status,
      contactName: nameOf(c),
      profileUrl: c.profileUrl,
      templateName: template.name,
      error: null,
      messageText: null,
      queuedAt: new Date(),
      claimedAt: null,
      claimedBy: null,
      doneAt: null,
      doneByEmail: null,
      mode: null,
    };
    try {
      if (prior) {
        // a skipped / failed row for the same thing: queue it again (never a second row)
        const { count } = await prisma.linkedInInboxAction.updateMany({ where: { id: prior.id, status: { in: ["skipped", "failed"] } }, data });
        if (count === 0) {
          out.skipped.already_queued++;
          continue;
        }
      } else {
        await prisma.linkedInInboxAction.create({ data: { ...data, contactId: c.id, templateId, kind: plan.kind } });
      }
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      out.skipped.already_queued++;
      continue;
    }
    if (plan.status === "waiting") out.waiting++;
    else if (plan.kind === "dm") out.queuedDm++;
    else out.queuedRequest++;
    await prisma.linkedInInboxContact.update({ where: { id: c.id }, data: { messageStatus: "queued" } });
  }
  return out;
}

/** Take rows out of the queue (only rows not yet done). */
export async function removeFromQueue(actionIds: string[]): Promise<number> {
  const { count } = await prisma.linkedInInboxAction.deleteMany({ where: { id: { in: actionIds }, status: { in: [...OPEN_STATUSES] } } });
  return count;
}

export async function sentCounts(tz: string, now = new Date()): Promise<SentCounts> {
  const { todayStart, weekStart } = countBounds(tz, now);
  const [dmToday, requestsToday, requestsThisWeek] = await Promise.all([
    prisma.linkedInInboxAction.count({ where: { kind: "dm", status: "sent", doneAt: { gte: todayStart } } }),
    prisma.linkedInInboxAction.count({ where: { kind: "request", status: "sent", doneAt: { gte: todayStart } } }),
    prisma.linkedInInboxAction.count({ where: { kind: "request", status: "sent", doneAt: { gte: weekStart } } }),
  ]);
  return { dmToday, requestsToday, requestsThisWeek };
}

export async function currentGate(s: LinkedInInboxSettings, now = new Date()): Promise<{ gate: Gate; counts: SentCounts }> {
  const counts = await sentCounts(s.timezone, now);
  const gate = gateNext(
    { paused: s.paused, pauseReason: s.pauseReason, nextActionAt: s.nextActionAt, window: windowState(s, now), limits: s, counts },
    now,
  );
  return { gate, counts };
}

export interface Card {
  action: LinkedInInboxAction;
  contact: LinkedInInboxContact;
  template: Awaited<ReturnType<typeof getTemplate>>;
  message: string;
  note: string | null;
  missing: string[];
}

async function cardFor(action: LinkedInInboxAction, fallbacks?: RunDmFallbacks): Promise<Card | null> {
  const [contact, template] = await Promise.all([
    prisma.linkedInInboxContact.findUnique({ where: { id: action.contactId } }),
    prisma.linkedInInboxTemplate.findUnique({ where: { id: action.templateId }, include: templateInclude }),
  ]);
  if (!contact || !template) return null;
  const values = withFallbacks(contact, fallbacks); // Run DM: its fallback company / position where blank
  const msg = renderTemplate(template.body, values);
  const note = template.connectionNote ? renderTemplate(template.connectionNote, values) : null;
  return { action, contact, template, message: msg.text, note: note?.text || null, missing: [...new Set([...msg.missing, ...(note?.missing ?? [])])] };
}

/**
 * The next card (Assisted) or job (Full auto), after the one gate both share. A card already handed to this person
 * comes back first (reload-safe); one left for CLAIM_STALE_MS by someone else is offered again. Claiming is a
 * conditional update, so two people never get the same card.
 */
export async function nextCard(
  holder: string,
  now = new Date(),
  only?: { templateId?: string; runDm?: boolean },
): Promise<{ card: Card | null; gate: Gate; counts: SentCounts; settings: LinkedInInboxSettings }> {
  const row = await getSettings();
  // Run DM: its own caps, gap, hours and time zone, and its fallback company / position.
  const settings = only?.runDm ? runDmView(row) : row;
  const fallbacks = only?.runDm ? runDmFallbacks(row) : undefined;
  const { gate, counts } = await currentGate(settings, now);
  if (!gate.ok) return { card: null, gate, counts, settings };

  const mine = await prisma.linkedInInboxAction.findFirst({
    where: { status: "in_progress", claimedBy: holder, kind: { in: gate.kinds }, templateId: only?.templateId },
    orderBy: { queuedAt: "asc" },
  });
  if (mine) {
    const card = await cardFor(mine, fallbacks);
    if (card) return { card, gate, counts, settings };
  }
  const stale = new Date(now.getTime() - CLAIM_STALE_MS);
  for (let tries = 0; tries < 5; tries++) {
    const next = await prisma.linkedInInboxAction.findFirst({
      where: {
        kind: { in: gate.kinds },
        templateId: only?.templateId, // Run DM: only the run's template
        OR: [{ status: "queued" }, { status: "in_progress", claimedAt: { lt: stale } }],
      },
      orderBy: { queuedAt: "asc" },
    });
    if (!next) return { card: null, gate, counts, settings };
    const { count } = await prisma.linkedInInboxAction.updateMany({
      where: { id: next.id, status: next.status, claimedAt: next.claimedAt },
      data: { status: "in_progress", claimedAt: now, claimedBy: holder },
    });
    if (count === 0) continue; // someone else took it
    const claimed = { ...next, status: "in_progress", claimedAt: now, claimedBy: holder };
    const card = await cardFor(claimed, fallbacks);
    if (card) return { card, gate, counts, settings };
    await prisma.linkedInInboxAction.update({ where: { id: next.id }, data: { status: "skipped", error: "Contact or template no longer exists", doneAt: now } });
  }
  return { card: null, gate, counts, settings };
}

export type Outcome =
  | { type: "sent"; as: ActionKind }
  | { type: "skipped"; reason: string | null }
  | { type: "failed"; error: string }
  | { type: "already_connected" }
  | { type: "already_pending" };

/**
 * Finish a card. Only an open row (queued / in progress) can be finished, so a double click or a second tab can't
 * record the same send twice (409).
 *   sent dm       → row sent, the text that went out is kept, contact "sent", the random gap starts
 *   sent request  → row sent, contact "request pending", the DM for this template waits for acceptance
 *   a request card marked "sent" as a DM (the person turned out to be connected) → recorded as the DM
 *   skipped       → row skipped (can be queued again later); no gap
 *   failed        → row failed (never retried automatically); MAX_CONSECUTIVE_FAILURES in a row pauses the run
 *   already_connected / already_pending (Full auto saw it on the profile) → status corrected, nothing counted
 */
export async function completeAction(actionId: string, outcome: Outcome, actor: Actor, mode: "assisted" | "full_auto", now = new Date()) {
  const action = await prisma.linkedInInboxAction.findUnique({ where: { id: actionId } });
  if (!action) throw new InboxError("Queue item not found", 404);
  if (!["queued", "in_progress"].includes(action.status)) throw new InboxError(`This item is already ${action.status}.`, 409);
  const row = await getSettings();
  // Full auto (Run DM) uses its own gap and fallback company / position; Assisted keeps its own settings.
  const settings = mode === "full_auto" ? runDmView(row) : row;
  const fallbacks = mode === "full_auto" ? runDmFallbacks(row) : undefined;
  const contact = await prisma.linkedInInboxContact.findUnique({ where: { id: action.contactId } });
  const done = { doneAt: now, doneByEmail: actorEmail(actor), mode, claimedAt: null, claimedBy: null };
  const finish = async (id: string, data: Prisma.LinkedInInboxActionUpdateManyMutationInput) => {
    const { count } = await prisma.linkedInInboxAction.updateMany({ where: { id, status: { in: ["queued", "in_progress", "waiting"] } }, data });
    if (count === 0) throw new InboxError("This item was already finished.", 409);
  };
  const touchContact = (data: Prisma.LinkedInInboxContactUpdateInput) =>
    contact ? prisma.linkedInInboxContact.update({ where: { id: contact.id }, data: { lastActionAt: now, ...data } }) : null;

  if (outcome.type === "sent") {
    const card = await cardFor(action, fallbacks);
    const kind = outcome.as;
    const text = kind === "dm" ? (card?.message ?? null) : (card?.note ?? null);
    let rowId = action.id;
    if (kind !== action.kind) {
      // The card planned one thing and the person did the other: record what really happened, on the right row.
      const other = await prisma.linkedInInboxAction.findUnique({ where: { contactId_templateId_kind: { contactId: action.contactId, templateId: action.templateId, kind } } });
      if (other?.status === "sent") throw new InboxError(kind === "dm" ? "This message was already sent to this person." : "A request was already sent to this person.", 409);
      if (other) {
        await finish(action.id, { status: "skipped", error: kind === "dm" ? "Sent the message instead" : "Sent a connection request instead", ...done });
        rowId = other.id;
      } else {
        await prisma.linkedInInboxAction.update({ where: { id: action.id }, data: { kind } });
      }
    }
    await finish(rowId, { status: "sent", messageText: text, error: null, ...done });
    const gap = randomGapSeconds(settings.gapMinSeconds, settings.gapMaxSeconds);
    await prisma.linkedInInboxSettings.update({ where: { id: SETTINGS_ID }, data: { nextActionAt: new Date(now.getTime() + gap * 1000), consecutiveFailures: 0 } });
    if (kind === "dm") {
      await touchContact({ messageStatus: "sent", lastError: null, ...(contact && contact.connectionStatus !== "connected" ? { connectionStatus: "connected", connectedAt: now } : {}) });
    } else {
      await touchContact({ connectionStatus: "request_pending", requestSentAt: now, messageStatus: "queued", lastError: null });
      try {
        await prisma.linkedInInboxAction.create({
          data: {
            contactId: action.contactId,
            templateId: action.templateId,
            kind: "dm",
            status: "waiting",
            contactName: action.contactName,
            profileUrl: action.profileUrl,
            templateName: action.templateName,
          },
        });
      } catch (err) {
        if (!isUniqueViolation(err)) throw err; // the DM row exists already
      }
    }
    return { status: "sent" as const, kind, gapSeconds: gap };
  }

  if (outcome.type === "skipped") {
    await finish(action.id, { status: "skipped", error: outcome.reason?.slice(0, 500) ?? null, ...done });
    await touchContact({ messageStatus: "skipped" });
    return { status: "skipped" as const };
  }

  if (outcome.type === "failed") {
    const error = outcome.error.slice(0, 500) || "Failed";
    await finish(action.id, { status: "failed", error, ...done });
    await touchContact({ messageStatus: "failed", lastError: error });
    const failures = settings.consecutiveFailures + 1;
    await prisma.linkedInInboxSettings.update({ where: { id: SETTINGS_ID }, data: { consecutiveFailures: failures } });
    if (failures >= MAX_CONSECUTIVE_FAILURES) {
      await pause(`${failures} actions failed in a row (last: ${error}). The run was paused so nothing is retried in a loop; check LinkedIn, then resume.`, actor);
      return { status: "failed" as const, paused: true };
    }
    return { status: "failed" as const, paused: false };
  }

  if (outcome.type === "already_connected") {
    if (contact) await setConnectionStatus([contact.id], "connected");
    if (action.kind === "request") {
      const dm = await prisma.linkedInInboxAction.findUnique({ where: { contactId_templateId_kind: { contactId: action.contactId, templateId: action.templateId, kind: "dm" } } });
      if (dm) {
        await finish(action.id, { status: "skipped", error: "Already connected: the message is sent instead", ...done });
        if (dm.status === "waiting") await prisma.linkedInInboxAction.update({ where: { id: dm.id }, data: { status: "queued", queuedAt: now } });
      } else {
        await prisma.linkedInInboxAction.update({ where: { id: action.id }, data: { kind: "dm", status: "queued", claimedAt: null, claimedBy: null, queuedAt: now } });
      }
    } else {
      await prisma.linkedInInboxAction.update({ where: { id: action.id }, data: { status: "queued", claimedAt: null, claimedBy: null } });
    }
    return { status: "requeued" as const };
  }

  // already_pending: an invitation is already out — no second one; the DM waits for acceptance.
  if (contact) await setConnectionStatus([contact.id], "request_pending");
  if (action.kind === "request") {
    await finish(action.id, { status: "skipped", error: "An invitation was already pending", ...done });
    try {
      await prisma.linkedInInboxAction.create({
        data: { contactId: action.contactId, templateId: action.templateId, kind: "dm", status: "waiting", contactName: action.contactName, profileUrl: action.profileUrl, templateName: action.templateName },
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
    }
  } else {
    await prisma.linkedInInboxAction.update({ where: { id: action.id }, data: { status: "waiting", claimedAt: null, claimedBy: null } });
  }
  return { status: "requeued" as const };
}

/** Give a held card back without doing anything (e.g. "Later"). */
export async function releaseCard(actionId: string, holder: string): Promise<void> {
  await prisma.linkedInInboxAction.updateMany({ where: { id: actionId, status: "in_progress", claimedBy: holder }, data: { status: "queued", claimedAt: null, claimedBy: null } });
}

/* ------------------------------------------------------------------ counters, queue view, log */

export async function stats(now = new Date()) {
  const s = await getSettings();
  const counts = await sentCounts(s.timezone, now);
  const left = capsLeft(s, counts);
  const [queued, waiting, failed, replied, requestsPending, contacts] = await Promise.all([
    prisma.linkedInInboxAction.count({ where: { status: { in: ["queued", "in_progress"] } } }),
    prisma.linkedInInboxAction.count({ where: { status: "waiting" } }),
    prisma.linkedInInboxAction.count({ where: { status: "failed" } }),
    prisma.linkedInInboxContact.count({ where: { messageStatus: "replied" } }),
    prisma.linkedInInboxContact.count({ where: { connectionStatus: "request_pending" } }),
    prisma.linkedInInboxContact.count(),
  ]);
  return {
    sentToday: counts.dmToday + counts.requestsToday,
    dmToday: counts.dmToday,
    requestsToday: counts.requestsToday,
    requestsThisWeek: counts.requestsThisWeek,
    remainingToday: { dm: left.dm, request: left.request },
    caps: { dailyDm: s.dailyDmCap, dailyRequest: s.dailyRequestCap, weeklyRequest: s.weeklyRequestCap },
    queued,
    waiting,
    failed,
    replied,
    requestsPending,
    contacts,
  };
}

export async function listActions(f: { status?: string; kind?: string; search?: string }, page: number, pageSize: number) {
  const where: Prisma.LinkedInInboxActionWhereInput = {};
  if (f.status === "open") where.status = { in: [...OPEN_STATUSES] };
  else if (f.status) where.status = f.status;
  if (f.kind) where.kind = f.kind;
  if (f.search?.trim()) where.OR = [{ contactName: { contains: f.search.trim() } }, { profileUrl: { contains: f.search.trim() } }, { templateName: { contains: f.search.trim() } }];
  const [items, total] = await Promise.all([
    prisma.linkedInInboxAction.findMany({ where, orderBy: { updatedAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.linkedInInboxAction.count({ where }),
  ]);
  return { items, total, page, pageSize };
}

/** The whole log as CSV (newest first, at most 50,000 rows). */
export async function exportActionsCsv(tz: string): Promise<string> {
  const rows = await prisma.linkedInInboxAction.findMany({ orderBy: { updatedAt: "desc" }, take: 50_000 });
  const fmt = (d: Date | null) => (d ? new Intl.DateTimeFormat("sv-SE", { timeZone: tz, dateStyle: "short", timeStyle: "medium" }).format(d) : "");
  const header = ["Contact", "Profile URL", "Template", "Action", "Status", "Mode", "Queued", "Done", "By", "Error", "Message"];
  const lines = [header.join(",")];
  for (const r of rows) {
    lines.push(
      [r.contactName, r.profileUrl, r.templateName, r.kind === "dm" ? "dm" : "request", r.status, r.mode ?? "", fmt(r.queuedAt), fmt(r.doneAt), r.doneByEmail ?? "", r.error ?? "", r.messageText ?? ""]
        .map((v) => csvCell(String(v)))
        .join(","),
    );
  }
  return "﻿" + lines.join("\r\n") + "\r\n";
}

/* ------------------------------------------------------------------ Full auto runner key */

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** A new runner key (shown once; only its hash is kept). Replaces any older key. */
export async function createRunnerKey(actor: { id: string; email: string }, now = new Date()): Promise<{ key: string; expiresAt: Date }> {
  await getSettings();
  const key = `lir_${randomBytes(32).toString("base64url")}`;
  const expiresAt = new Date(now.getTime() + RUNNER_KEY_TTL_MS);
  await prisma.linkedInInboxSettings.update({ where: { id: SETTINGS_ID }, data: { runnerKeyHash: sha256(key), runnerKeyExpiresAt: expiresAt, runnerLoggedIn: false } });
  await logEvent("runner_key_created", `Runner key created by ${actor.email}, valid until ${expiresAt.toISOString()}`, actor);
  return { key, expiresAt };
}

export async function revokeRunnerKey(actor: { id: string; email: string }): Promise<void> {
  await getSettings();
  await prisma.linkedInInboxSettings.update({ where: { id: SETTINGS_ID }, data: { runnerKeyHash: null, runnerKeyExpiresAt: null, runnerLoggedIn: false } });
  await logEvent("runner_key_revoked", `Runner key cancelled by ${actor.email}`, actor);
}

const hashMatches = (key: string, hash: string | null) => {
  if (!hash) return false;
  const a = Buffer.from(sha256(key), "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * True, while the mode is Full auto, when `key` is the current unexpired runner key (12 h, Queue → Run DM → Helper)
 * or the Run DM helper token (Settings → Run DM).
 */
export function runnerKeyValid(s: LinkedInInboxSettings, key: string | undefined, now = new Date()): boolean {
  if (!key || s.mode !== "full_auto") return false;
  const keyOk = !!s.runnerKeyExpiresAt && s.runnerKeyExpiresAt > now && hashMatches(key, s.runnerKeyHash);
  return keyOk || hashMatches(key, s.runDmHelperTokenHash);
}

export async function runnerHeartbeat(loggedIn: boolean, now = new Date()): Promise<void> {
  await prisma.linkedInInboxSettings.update({ where: { id: SETTINGS_ID }, data: { runnerSeenAt: now, runnerLoggedIn: loggedIn } });
}

export { actorId };
