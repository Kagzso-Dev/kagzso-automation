// LinkedIn Inbox → Run DM (LINKEDIN_FULL_AUTO_ENABLED, migration 0050). The server side of the flow:
//
//   Step 1 Write in inbox ........ startRun(): template + every contact's filled-in text checked; files exist
//   Step 2 Click Open LinkedIn ... helper opens a visible browser; you sign in (reported with helperStep)
//   Step 3 Messaging page ........ helper confirms linkedin.com/messaging works (helperStep) → the run is "running"
//   Step 8 Next contact, or stop . helperNext(): stop / count / window / caps / queue empty, else the next contact
//   Step 4 Already connected? .... helper reads the profile (helperStep; "pending" is reported with helperResult)
//   Step 6 Limit check (before) .. helperCheck(): caps for THIS action + working hours / hard stop, right before it
//   Step 5A / 5B ................. helper sends; helperResult() records it in linkedin_inbox_actions (never twice)
//   Step 6 Limit check (after) ... the random gap: helperStep("limits") while the page counts down
//   Step 7 Log result ............ helperStep("log"): the server writes the result it recorded, not the helper's word
//
// The server decides everything that matters (caps, window, gap, pauses, what was sent); the helper only reports
// what LinkedIn showed. Any safety stop ends the run as "paused" with the reason; nothing is retried in a loop.

import type { LinkedInInboxAction, LinkedInInboxRun, Prisma } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { MAX_SELECTOR_MISSES, RUN_HELPER_LOST_MS, RUN_HELPER_START_MS, RUN_MAX_CONTACTS } from "../../config/linkedinInbox.js";
import { mediaExists } from "./media.js";
import { capsLeft, windowState, warningPauseReason, type ConnectionStatus, type WarningKind } from "./rules.js";
import {
  contactRunProblems,
  RUN_ACTIVE_STATUSES,
  RUN_END_REASONS,
  runCapacity,
  templateRunProblems,
  type LinkedInRunResult,
  type LinkedInRunStepKey,
  type RunEndReason,
} from "./runRules.js";
import * as store from "./store.js";

const RUNNER_HOLDER = "runner";
const isActive = (r: LinkedInInboxRun) => (RUN_ACTIVE_STATUSES as readonly string[]).includes(r.status);
const clip = (s: string | null | undefined, n = 500) => (s == null ? null : s.slice(0, n));

/* ------------------------------------------------------------------ the run log */

async function logStep(
  run: LinkedInInboxRun,
  step: LinkedInRunStepKey,
  e: { result?: string | null; detail?: string | null; error?: string | null; contactName?: string | null; actionId?: string | null } = {},
  now = new Date(),
): Promise<void> {
  await prisma.linkedInInboxRunStep.create({
    data: { runId: run.id, step, result: e.result ?? null, detail: clip(e.detail), error: clip(e.error), contactName: clip(e.contactName ?? null, 255), actionId: e.actionId ?? null, createdAt: now },
  });
  await prisma.linkedInInboxRun.update({ where: { id: run.id }, data: { currentStep: step } });
}

export async function runSteps(runId: string, take = 60) {
  return prisma.linkedInInboxRunStep.findMany({ where: { runId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take });
}

/* ------------------------------------------------------------------ ending a run */

/**
 * End a run: "finished" (queue empty, count reached, cap reached, outside the window) or "paused" (Stop, a warning,
 * failures, the helper gone…). A queue item the helper was holding goes back to the queue untouched. Step 8 logs it.
 */
async function endRun(run: LinkedInInboxRun, reason: RunEndReason, message: string, now = new Date()): Promise<LinkedInInboxRun> {
  const status = RUN_END_REASONS[reason];
  const { count } = await prisma.linkedInInboxRun.updateMany({
    where: { id: run.id, status: { in: [...RUN_ACTIVE_STATUSES] } },
    data: { status, endReason: reason, endMessage: clip(message), endedAt: now, nextActionAt: null, stopRequested: reason === "stopped" ? true : run.stopRequested },
  });
  if (count === 0) return (await prisma.linkedInInboxRun.findUnique({ where: { id: run.id } }))!; // already ended
  if (run.currentActionId) {
    await prisma.linkedInInboxAction.updateMany({ where: { id: run.currentActionId, status: "in_progress", claimedBy: RUNNER_HOLDER }, data: { status: "queued", claimedAt: null, claimedBy: null } });
  }
  await logStep(run, "next", { result: status === "finished" ? "stop" : "paused", detail: `${status === "finished" ? "Run finished" : "Run paused"}: ${message}` }, now);
  await store.logEvent(status === "finished" ? "run_dm_finished" : "run_dm_paused", `Run DM (${run.templateName}): ${message}`, null);
  return (await prisma.linkedInInboxRun.findUnique({ where: { id: run.id } }))!;
}

/** The run that is going now, if any. A helper that went quiet, or never started, pauses it here. */
export async function activeRun(now = new Date()): Promise<LinkedInInboxRun | null> {
  const run = await prisma.linkedInInboxRun.findFirst({ where: { status: { in: [...RUN_ACTIVE_STATUSES] } }, orderBy: { startedAt: "desc" } });
  if (!run) return null;
  if (run.status === "waiting_helper" && !run.helperSeenAt && now.getTime() - run.startedAt.getTime() > RUN_HELPER_START_MS) {
    await endRun(run, "helper_not_started", "The helper on your PC didn't pick up the run within 30 minutes. Start it, then press Run DM again.", now);
    return null;
  }
  if (run.helperSeenAt && now.getTime() - run.helperSeenAt.getTime() > RUN_HELPER_LOST_MS) {
    await endRun(run, "helper_lost", "The helper on your PC stopped responding (closed, asleep or offline). Nothing more was sent.", now);
    return null;
  }
  return run;
}

export async function latestRun(): Promise<LinkedInInboxRun | null> {
  return prisma.linkedInInboxRun.findFirst({ orderBy: { startedAt: "desc" } });
}

/** Stop pressed on the page: the run ends now; the helper sees it on its next call and stops before any Send. */
export async function stopRun(runId: string, actor: { id: string; email: string }, now = new Date()): Promise<LinkedInInboxRun> {
  const run = await prisma.linkedInInboxRun.findUnique({ where: { id: runId } });
  if (!run) throw new store.InboxError("Run not found", 404);
  if (!isActive(run)) return run;
  await prisma.linkedInInboxRun.update({ where: { id: run.id }, data: { stopRequested: true } });
  return endRun(run, "stopped", `Stopped by ${actor.email}.`, now);
}

/** The inbox was paused (a warning, Pause, three failures) or Full auto was turned off: the run stops too. */
export async function pauseActiveRun(reason: RunEndReason, message: string, now = new Date()): Promise<void> {
  const run = await prisma.linkedInInboxRun.findFirst({ where: { status: { in: [...RUN_ACTIVE_STATUSES] } } });
  if (run) await endRun(run, reason, message, now);
}

/* ------------------------------------------------------------------ the Run DM form */

/** What the Run DM form offers: templates with queued contacts, how many today's limits allow, the window. */
export async function runOptions(now = new Date()) {
  const row = await store.getSettings();
  const settings = store.runDmView(row); // Run DM's own caps, hours and time zone (Settings → Run DM)
  const { counts } = await store.currentGate(settings, now);
  const queued = await prisma.linkedInInboxAction.findMany({ where: { status: "queued" }, select: { templateId: true, templateName: true } });
  const byTemplate = new Map<string, { id: string; name: string; queued: number }>();
  for (const a of queued) {
    const t = byTemplate.get(a.templateId) ?? { id: a.templateId, name: a.templateName, queued: 0 };
    t.queued += 1;
    byTemplate.set(a.templateId, t);
  }
  const window = windowState(settings, now);
  return {
    enabled: row.runDmEnabled,
    templates: [...byTemplate.values()].sort((a, b) => a.name.localeCompare(b.name)),
    capacity: runCapacity(settings, counts),
    window: window.open ? { open: true as const, closesAt: window.closesAt } : { open: false as const, reason: window.reason, opensAt: window.opensAt },
    maxContacts: RUN_MAX_CONTACTS,
  };
}

/**
 * Run DM pressed (ADMIN, Full auto flag, the red risk box ticked). Step 1 "Write in inbox": the template is checked
 * (variables, braces, one greeting, a note when requests may be needed, every file on disk) and each contact's
 * filled-in text (no empty variable, note ≤ 200). A template problem refuses the run (400, with the list); a contact
 * problem skips that contact, with the reason, before anything is sent. The count is capped by today's limits.
 */
export async function startRun(input: { templateId: string; count: number; confirm: boolean }, actor: { id: string; email: string }, now = new Date()) {
  if (!input.confirm) throw new store.InboxError("Tick the box to confirm you understand the risk before running.");
  if (await activeRun(now)) throw new store.InboxError("A run is already going. Stop it first.", 409);
  const row = await store.getSettings();
  if (!row.runDmEnabled) throw new store.InboxError("Run DM is off. An admin turns it on in Settings → Run DM.", 409);
  const settings = store.runDmView(row); // Run DM reads only its own settings
  const fallbacks = store.runDmFallbacks(row);
  if (settings.paused) throw new store.InboxError(`Paused: ${settings.pauseReason ?? "resume first"}`, 409);
  const template = await store.getTemplate(input.templateId);
  const window = windowState(settings, now);
  if (!window.open) throw new store.InboxError(`Outside Run DM's working hours (${settings.startTime}-${settings.endTime}, Settings → Run DM): nothing may be sent now.`, 409);
  const { counts } = await store.currentGate(settings, now);
  const capacity = runCapacity(settings, counts);
  if (capacity.total <= 0) throw new store.InboxError("Today's limits are reached. Run DM can start again tomorrow.", 409);

  const queued = await prisma.linkedInInboxAction.findMany({ where: { status: "queued", templateId: template.id }, orderBy: { queuedAt: "asc" } });
  if (queued.length === 0) throw new store.InboxError("No contact is queued with this template. Add contacts to the queue first.");
  const maxCount = Math.max(1, Math.min(Math.trunc(input.count), capacity.total, RUN_MAX_CONTACTS, queued.length));
  const batch = queued.slice(0, maxCount);
  const contacts = await prisma.linkedInInboxContact.findMany({ where: { id: { in: batch.map((a) => a.contactId) } } });
  const contactById = new Map(contacts.map((c) => [c.id, c]));

  const missingFiles: string[] = [];
  for (const m of template.media) if (!(await mediaExists(m.storageKey))) missingFiles.push(m.filename);
  const needsNote = batch.some((a) => a.kind === "request" || contactById.get(a.contactId)?.connectionStatus !== "connected");
  const problems = templateRunProblems(template, { needsNote, missingFiles });
  if (problems.length) throw new store.InboxError("Fix the template before running (Step 1 - Write in inbox).", 400, { problems });

  if (settings.mode !== "full_auto") await store.setMode("full_auto", true, actor);
  const run = await prisma.linkedInInboxRun.create({
    data: { status: "waiting_helper", templateId: template.id, templateName: template.name, requestedCount: Math.trunc(input.count), maxCount, startedById: actor.id, startedByEmail: actor.email, startedAt: now },
  });
  await store.logEvent("run_dm_started", `Run DM started by ${actor.email}: “${template.name}”, up to ${maxCount} contact(s); risk warning confirmed`, actor);

  let skipped = 0;
  for (const a of batch) {
    const c = contactById.get(a.contactId);
    const why = c ? contactRunProblems(template, store.withFallbacks(c, fallbacks)) : ["The contact no longer exists."];
    if (why.length === 0) continue;
    await store.completeAction(a.id, { type: "skipped", reason: `Step 1: ${why.join(" ")}` }, actor, "full_auto", now);
    await logStep(run, "write", { result: "skipped", contactName: a.contactName, actionId: a.id, error: why.join(" ") }, now);
    skipped += 1;
  }
  const media = template.media.length ? template.media.map((m) => m.kind).join(" + ") : "no attachment";
  const notePart = template.connectionNote ? `note ${[...template.connectionNote].length}/200 before filling in` : "no note";
  await logStep(run, "write", { result: "ok", detail: `“${template.name}”: text + ${media}, ${notePart}. Up to ${maxCount} contact(s)${skipped ? `; ${skipped} skipped (see above)` : ""}. Waiting for the helper on your PC.` }, now);
  const updated = await prisma.linkedInInboxRun.update({ where: { id: run.id }, data: { skipped, currentStep: "open_linkedin" } });
  return updated;
}

/* ------------------------------------------------------------------ the helper (runner key) */

type Guarded = { run: LinkedInInboxRun; stop: false } | { run: LinkedInInboxRun; stop: true; reason: string | null; message: string | null };

/** Every helper call: the run must exist; it's marked as seen. An ended run answers stop (with its reason). */
async function guard(runId: string, now: Date): Promise<Guarded> {
  const run = await prisma.linkedInInboxRun.findUnique({ where: { id: runId } });
  if (!run) throw new store.InboxError("Run not found", 404);
  if (!isActive(run)) return { run, stop: true, reason: run.endReason, message: run.endMessage };
  const seen = await prisma.linkedInInboxRun.update({ where: { id: run.id }, data: { helperSeenAt: now } });
  return { run: seen, stop: false };
}
const stopAnswer = (g: Extract<Guarded, { stop: true }>) => ({ stop: true as const, reason: g.reason, message: g.message, status: g.run.status });

/** The helper's poll while it waits: is there a run for it? (The runner key heartbeat is recorded too.) */
export async function helperPoll(loggedIn: boolean, now = new Date()) {
  await store.runnerHeartbeat(loggedIn, now);
  const run = await activeRun(now);
  return { run: run ? helperRunView(run) : null };
}

export function helperRunView(run: LinkedInInboxRun) {
  return { id: run.id, status: run.status, templateId: run.templateId, templateName: run.templateName, maxCount: run.maxCount, processed: run.processed };
}

/** The helper's state check (also used every few seconds while it waits out the gap, so Stop takes effect at once). */
export async function helperState(runId: string, now = new Date()) {
  const g = await guard(runId, now);
  if (g.stop) return stopAnswer(g);
  return { stop: false as const, run: helperRunView(g.run), nextActionAt: g.run.nextActionAt };
}

const HELPER_STEP_RESULTS: Partial<Record<LinkedInRunStepKey, readonly string[]>> = {
  open_linkedin: ["opened", "logged_in", "login_timeout", "browser_failed"],
  messaging: ["ok", "failed"],
  connected: ["connected", "not_connected", "pending", "unknown"],
  limits: ["gap"],
  log: [],
};

/**
 * Steps the helper reports: 2 (browser opened / signed in / sign-in timed out), 3 (messaging page ok), 4 (what the
 * profile shows), 6 (the gap it's waiting) and 7 (log: the server writes the result IT recorded for this contact).
 */
export async function helperStep(
  runId: string,
  body: { step: LinkedInRunStepKey; result?: string | null; detail?: string | null; error?: string | null; actionId?: string | null },
  now = new Date(),
) {
  const g = await guard(runId, now);
  if (g.stop) return stopAnswer(g);
  let run = g.run;
  const allowed = HELPER_STEP_RESULTS[body.step];
  if (!allowed) throw new store.InboxError(`The helper can't report ${body.step}.`);
  if (body.result && allowed.length && !allowed.includes(body.result)) throw new store.InboxError(`Unknown result for ${body.step}: ${body.result}`);

  if (body.step === "open_linkedin") {
    await logStep(run, "open_linkedin", { result: body.result, detail: body.detail, error: body.error }, now);
    if (body.result === "login_timeout") return { stop: true as const, ...(await endedAnswer(await endRun(run, "login_timeout", "You didn't finish signing in to LinkedIn within 15 minutes.", now))) };
    if (body.result === "browser_failed") return { stop: true as const, ...(await endedAnswer(await endRun(run, "error", body.error || "The browser couldn't be opened on your PC.", now))) };
    if (run.status === "waiting_helper") run = await prisma.linkedInInboxRun.update({ where: { id: run.id }, data: { status: "logging_in" } });
    return { stop: false as const };
  }
  if (body.step === "messaging") {
    await logStep(run, "messaging", { result: body.result, detail: body.detail, error: body.error }, now);
    if (body.result !== "ok") return { stop: true as const, ...(await endedAnswer(await endRun(run, "login_lost", body.error || "LinkedIn messaging didn't open: the session isn't working.", now))) };
    await prisma.linkedInInboxRun.update({ where: { id: run.id }, data: { status: "running" } });
    return { stop: false as const };
  }
  if (body.step === "connected") {
    const action = await heldAction(run, body.actionId);
    await logStep(run, "connected", { result: body.result, detail: body.detail, contactName: action.contactName, actionId: action.id }, now);
    const status: ConnectionStatus | null = body.result === "connected" ? "connected" : body.result === "not_connected" ? "not_connected" : null;
    if (status) {
      const contact = await prisma.linkedInInboxContact.findUnique({ where: { id: action.contactId } });
      if (contact && contact.connectionStatus !== status && !(status === "not_connected" && contact.connectionStatus === "request_pending")) {
        await prisma.linkedInInboxContact.update({ where: { id: contact.id }, data: { connectionStatus: status, ...(status === "connected" ? { connectedAt: now } : {}) } });
      }
    }
    return { stop: false as const };
  }
  if (body.step === "limits") {
    await logStep(run, "limits", { result: "gap", detail: body.detail ?? (run.nextActionAt ? `Random gap until ${run.nextActionAt.toISOString()}` : "No gap"), contactName: run.currentContactName }, now);
    return { stop: false as const, nextActionAt: run.nextActionAt };
  }
  // Step 7: the result as the SERVER recorded it.
  if (!run.currentActionId || !run.lastResult) throw new store.InboxError("Nothing to log yet.", 409);
  const action = await prisma.linkedInInboxAction.findUnique({ where: { id: run.currentActionId } });
  await logStep(run, "log", { result: run.lastResult, contactName: run.currentContactName, actionId: run.currentActionId, error: action?.status === "failed" ? action.error : null, detail: action?.status === "skipped" ? action.error : null }, now);
  await prisma.linkedInInboxRun.update({ where: { id: run.id }, data: { currentActionId: null, currentContactName: null, lastResult: null } });
  return { stop: false as const };
}

async function endedAnswer(run: LinkedInInboxRun) {
  return { reason: run.endReason, message: run.endMessage, status: run.status };
}

async function heldAction(run: LinkedInInboxRun, actionId: string | null | undefined): Promise<LinkedInInboxAction> {
  if (!actionId || actionId !== run.currentActionId) throw new store.InboxError("That contact isn't the run's current one.", 409);
  const action = await prisma.linkedInInboxAction.findUnique({ where: { id: actionId } });
  if (!action) throw new store.InboxError("Queue item not found", 404);
  return action;
}

/** Step 7 for a contact the server itself skipped (replied, or its text can't be filled in), then on to the next. */
async function skipWithLog(run: LinkedInInboxRun, card: store.Card, result: LinkedInRunResult, reason: string, now: Date) {
  await store.completeAction(card.action.id, { type: "skipped", reason }, { runner: true }, "full_auto", now);
  await logStep(run, "log", { result, contactName: card.action.contactName, actionId: card.action.id, detail: reason }, now);
  return prisma.linkedInInboxRun.update({ where: { id: run.id }, data: result === "replied" ? { replied: { increment: 1 } } : { skipped: { increment: 1 } } });
}

/**
 * Step 8 "Next contact, or stop". In this order: Stop pressed / inbox paused → paused; the run's count done →
 * finished; outside the working hours (or past the hard stop) → finished; both caps reached → finished; still in the
 * random gap → wait (with the time); the queue for this template empty → finished. Otherwise the next contact is
 * claimed for the helper (a contact who replied, or whose text can't be filled, is skipped and logged on the way).
 */
export async function helperNext(runId: string, from: "messaging" | "next" = "next", now = new Date()) {
  const g = await guard(runId, now);
  if (g.stop) return stopAnswer(g);
  let run = g.run;
  if (run.status !== "running") throw new store.InboxError("Finish Steps 2 and 3 (sign in, messaging page) first.", 409);
  const row = await store.getSettings();
  const settings = store.runDmView(row);
  const fallbacks = store.runDmFallbacks(row);
  const end = async (reason: RunEndReason, message: string) => ({ stop: true as const, ...(await endedAnswer(await endRun(run, reason, message, now))) });

  if (!row.runDmEnabled) return end("run_dm_off", "Run DM was turned off in Settings → Run DM.");
  if (settings.paused) return end("inbox_paused", settings.pauseReason ?? "The inbox is paused.");
  if (settings.mode !== "full_auto") return end("mode_changed", "The page was switched back to Assisted.");
  if (run.processed >= run.maxCount) return end("count_reached", `Done: ${run.processed} of ${run.maxCount} contact(s).`);

  for (let tries = 0; tries < 50; tries++) {
    const { gate } = await store.currentGate(settings, now);
    if (!gate.ok) {
      if (gate.reason === "gap") return { stop: false as const, wait: gate.until };
      if (gate.reason === "caps_reached") return end("cap_reached", "Cap reached: today's message and connection request limits are used up.");
      if (gate.reason === "paused") return end("inbox_paused", gate.message);
      return end("outside_window", `Outside window: ${gate.message}`);
    }
    const { card } = await store.nextCard(RUNNER_HOLDER, now, { templateId: run.templateId, runDm: true });
    if (!card) {
      // Contacts still queued but none of a kind today's limits allow (e.g. messages used up, only DMs left).
      const blocked = await prisma.linkedInInboxAction.count({ where: { templateId: run.templateId, status: "queued" } });
      if (blocked > 0) {
        const kinds = gate.kinds.includes("dm") ? "connection request" : "message";
        return end("cap_reached", `Cap reached: today's ${kinds} limit is used up; ${blocked} contact(s) stay queued for later.`);
      }
      return end("queue_empty", run.processed ? `Queue empty: no more contacts queued with “${run.templateName}”.` : `Queue empty: nothing queued with “${run.templateName}”.`);
    }
    if (card.contact.messageStatus === "replied") {
      run = await skipWithLog(run, card, "replied", "Replied already: not messaged again.", now);
      continue;
    }
    const problems = contactRunProblems(card.template, store.withFallbacks(card.contact, fallbacks));
    if (problems.length) {
      run = await skipWithLog(run, card, "skipped", `Step 1: ${problems.join(" ")}`, now);
      continue;
    }
    run = await prisma.linkedInInboxRun.update({ where: { id: run.id }, data: { currentActionId: card.action.id, currentContactName: card.action.contactName, lastResult: null } });
    // The first contact is taken at Step 3 (messaging page → the queue); every later one at Step 8.
    await logStep(run, from, { result: "next", contactName: card.action.contactName, actionId: card.action.id, detail: `Contact ${run.processed + 1} of ${run.maxCount}: ${card.action.contactName}` }, now);
    return { stop: false as const, card };
  }
  return { stop: false as const, wait: new Date(now.getTime() + 5000) };
}

/**
 * Step 6 BEFORE the action: the limit for THIS action (a message, or a connection request: daily and 7-day) and the
 * working hours / hard stop, checked again right before the helper acts. Reached → the run ends; the contact goes
 * back to the queue untouched. A cap is never exceeded, whatever count the run was started with.
 */
export async function helperCheck(runId: string, body: { actionId: string; kind: "dm" | "request" }, now = new Date()) {
  const g = await guard(runId, now);
  if (g.stop) return stopAnswer(g);
  const run = g.run;
  const action = await heldAction(run, body.actionId);
  const row = await store.getSettings();
  const settings = store.runDmView(row);
  const end = async (reason: RunEndReason, message: string) => {
    await logStep(run, "limits", { result: "stop", contactName: action.contactName, actionId: action.id, detail: message }, now);
    return { ok: false as const, stop: true as const, ...(await endedAnswer(await endRun(run, reason, message, now))) };
  };
  if (!row.runDmEnabled) return end("run_dm_off", "Run DM was turned off in Settings → Run DM.");
  if (settings.paused) return end("inbox_paused", settings.pauseReason ?? "The inbox is paused.");
  const window = windowState(settings, now);
  if (!window.open) return end("outside_window", `Outside window: Run DM's working hours (${settings.startTime}-${settings.endTime} ${settings.timezone}) are over.`);
  const { counts } = await store.currentGate(settings, now);
  const left = capsLeft(settings, counts);
  if (body.kind === "dm" && left.dm <= 0) return end("cap_reached", `Cap reached: ${settings.dailyDmCap} messages today.`);
  if (body.kind === "request" && left.request <= 0) {
    return end("cap_reached", left.requestWeekly <= 0 ? `Cap reached: ${settings.weeklyRequestCap} connection requests in 7 days.` : `Cap reached: ${settings.dailyRequestCap} connection requests today.`);
  }
  if (settings.nextActionAt && settings.nextActionAt > now) return { ok: false as const, stop: false as const, wait: settings.nextActionAt };
  const detail = body.kind === "dm" ? `Message ${counts.dmToday + 1} of ${settings.dailyDmCap} today` : `Request ${counts.requestsToday + 1} of ${settings.dailyRequestCap} today, ${counts.requestsThisWeek + 1} of ${settings.weeklyRequestCap} in 7 days`;
  await logStep(run, "limits", { result: "ok", contactName: action.contactName, actionId: action.id, detail: `${detail}; inside working hours (hard stop ${settings.endTime})` }, now);
  return { ok: true as const, stop: false as const };
}

export type HelperOutcome = "sent_dm" | "sent_request" | "request_pending" | "failed";

/**
 * Step 5A / 5B (or Step 4 "pending") done: what happened, recorded on the queue item through the same
 * completeAction() as Assisted (only an open item can become sent, so never twice). A message or request sent starts
 * the random gap. Failures: 3 in a row pause (MAX_CONSECUTIVE_FAILURES); a selector LinkedIn no longer has, 3 times
 * in a row, pauses too. A send reported after Stop is still recorded (it happened), but the run stays stopped.
 */
export async function helperResult(
  runId: string,
  body: { actionId: string; outcome: HelperOutcome; error?: string | null; selectorMissing?: boolean },
  now = new Date(),
) {
  const run0 = await prisma.linkedInInboxRun.findUnique({ where: { id: runId } });
  if (!run0) throw new store.InboxError("Run not found", 404);
  if (body.actionId !== run0.currentActionId) throw new store.InboxError("That contact isn't the run's current one.", 409);
  const g = await guard(runId, now);
  const run = g.run;
  const action = await prisma.linkedInInboxAction.findUnique({ where: { id: body.actionId } });
  if (!action) throw new store.InboxError("Queue item not found", 404);
  if (g.stop && body.outcome !== "sent_dm" && body.outcome !== "sent_request") return stopAnswer(g);

  const step: LinkedInRunStepKey = body.outcome === "sent_dm" ? "send_dm" : body.outcome === "sent_request" ? "send_request" : body.outcome === "request_pending" ? "connected" : action.kind === "dm" ? "send_dm" : "send_request";
  let result: LinkedInRunResult;
  let paused = false;
  const data: Prisma.LinkedInInboxRunUpdateInput = { processed: { increment: 1 } };

  if (body.outcome === "sent_dm" || body.outcome === "sent_request") {
    await store.completeAction(action.id, { type: "sent", as: body.outcome === "sent_dm" ? "dm" : "request" }, { runner: true }, "full_auto", now);
    result = body.outcome === "sent_dm" ? "sent" : "request_sent";
    Object.assign(data, body.outcome === "sent_dm" ? { sentDm: { increment: 1 } } : { sentRequest: { increment: 1 } }, { selectorMisses: 0 });
  } else if (body.outcome === "request_pending") {
    await store.completeAction(action.id, { type: "already_pending" }, { runner: true }, "full_auto", now);
    result = "request_pending";
    Object.assign(data, { pending: { increment: 1 } });
  } else {
    const error = body.error?.trim() || "Failed";
    const r = await store.completeAction(action.id, { type: "failed", error }, { runner: true }, "full_auto", now);
    result = "failed";
    paused = !!(r as { paused?: boolean }).paused;
    Object.assign(data, { failed: { increment: 1 }, selectorMisses: body.selectorMissing ? { increment: 1 } : 0 });
  }
  // "pending" is the Step 4 branch (already logged there): nothing is sent; Step 7 writes the result.
  if (result !== "request_pending") await logStep(run, step, { result, contactName: action.contactName, actionId: action.id, error: result === "failed" ? body.error : null }, now);
  const settings = await store.getSettings();
  let updated = await prisma.linkedInInboxRun.update({ where: { id: run.id }, data: { ...data, lastResult: result, nextActionAt: settings.nextActionAt } });

  if (g.stop) return { stop: true as const, result, reason: run.endReason, message: run.endMessage, status: run.status };
  if (updated.selectorMisses >= MAX_SELECTOR_MISSES) {
    const why = `LinkedIn's buttons weren't found ${updated.selectorMisses} times in a row (last: ${body.error ?? "unknown"}). LinkedIn may have changed its pages; nothing is retried.`;
    await store.pause(why, { runner: true });
    updated = await endRun(updated, "selectors", why, now);
    return { stop: true as const, result, reason: updated.endReason, message: updated.endMessage, status: updated.status };
  }
  if (paused) {
    updated = await endRun(updated, "failures", settings.pauseReason ?? "3 actions failed in a row.", now);
    return { stop: true as const, result, reason: updated.endReason, message: updated.endMessage, status: updated.status };
  }
  // The random gap (Step 6 after the action). After the run's last contact there is nothing to wait for.
  const more = updated.processed < updated.maxCount;
  const gapOn = !!settings.nextActionAt && settings.nextActionAt > now;
  const gapSeconds = gapOn ? Math.round((settings.nextActionAt!.getTime() - now.getTime()) / 1000) : 0;
  return { stop: false as const, result, more, gapSeconds, nextActionAt: gapOn && more ? settings.nextActionAt : null };
}

/**
 * The helper ended the run itself: Stop / Ctrl+C on the PC, the browser window closed, sign-in lost, an unexpected
 * error. The run is paused with that reason; a lost sign-in also pauses the inbox (check the account first).
 */
export async function helperEnd(runId: string, body: { reason: "stopped" | "browser_closed" | "login_lost" | "error"; message?: string | null }, now = new Date()) {
  const run = await prisma.linkedInInboxRun.findUnique({ where: { id: runId } });
  if (!run) throw new store.InboxError("Run not found", 404);
  if (!isActive(run)) return { status: run.status, reason: run.endReason };
  const text: Record<typeof body.reason, string> = {
    stopped: "Stopped on your PC (Stop or Ctrl+C in the helper).",
    browser_closed: "The LinkedIn browser window was closed.",
    login_lost: "LinkedIn signed you out during the run.",
    error: "The helper hit an unexpected error.",
  };
  const message = body.message ? `${text[body.reason]} ${body.message}` : text[body.reason];
  if (body.reason === "login_lost") await store.pause(`${message} Sign in again and check the account before resuming.`, { runner: true });
  const ended = await endRun(run, body.reason, message, now);
  return { status: ended.status, reason: ended.endReason };
}

/** A LinkedIn warning, CAPTCHA, identity check or restriction seen by the helper: pause the inbox AND the run. */
export async function helperWarning(runId: string | null, kind: WarningKind, text: string | null, actionId: string | null, now = new Date()) {
  const s = await store.reportWarning(kind, text, actionId, { runner: true });
  const run = runId ? await prisma.linkedInInboxRun.findUnique({ where: { id: runId } }) : await prisma.linkedInInboxRun.findFirst({ where: { status: { in: [...RUN_ACTIVE_STATUSES] } } });
  if (run && isActive(run)) await endRun(run, "warning", warningPauseReason(kind, text), now);
  return { paused: s.paused, reason: s.pauseReason };
}
