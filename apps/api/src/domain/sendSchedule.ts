// Scheduled sending — the part every channel shares (migration 0046). Channels are independent: email
// (ENABLE_SEND_SCHEDULE, domain/sendScheduleEmail.ts), WhatsApp (ENABLE_WHATSAPP_SCHEDULE, sendScheduleWhatsApp.ts)
// and AI calls, one schedule per language (ENABLE_CALL_SCHEDULE, sendScheduleCalls.ts). Each has its own saved
// schedule, its own Enable/Disable switch, its own cursor and its own runs; nothing here lets one channel block,
// stop or count against another.
//
// The schedule says when: a cron that fires at the window's start, and the window's end. At each start the worker
// (queue/sendScheduler.ts) makes ONE run for that channel: a normal drip batch / AI call run of the contacts that have
// not had it yet, so the Send Queue / call history show it and the usual gaps apply.
//
// Rules:
//   * Hard stop at the window's end: before EACH email / message / call the run checks the clock (and the switch). At
//     or after the end it stops at once: the item in progress (an email being sent, a call connected) always finishes,
//     no new one starts, the rest stay pending ("Stopped: window ended") and the next run picks them up.
//   * No duplicates: scheduled_send_ledger has one row per (channel, template, contact), and its primary key is the
//     lock. A contact is claimed with INSERT IGNORE (or a conditional update of a failed/skipped row) right before it
//     is sent, so two overlapping runs can never both send it. Email also uses a stable idempotency key.
//   * A contact already sent that comes round again (uploaded again) shows "This data was already run on <date>.
//     Skipped.".
//   * One summary row per run (scheduled_send_runs): started, ended, processed, skipped, pending left, stopped by the
//     deadline. The same summary is logged.
//   * Start date / end date ("YYYY-MM-DD" in the schedule's time zone, both included): no run starts on a day outside
//     them, a run on the end date stops at midnight at the latest, and once the end date is over the scheduler marks
//     the schedule Completed (switched off, completedAt set) and sends nothing more. Schedules saved before dates
//     existed are read with startDate = their saved day and endDate = null (no end), so they run exactly as before.
//
// Status words of the request → this app: pending = PENDING / QUEUED, running = SENDING / DIALING, applied = SENT /
// call placed, failed = FAILED, skipped_duplicate = SKIPPED (email, WhatsApp) / CANCELLED (calls) with that message.

import cronParser from "cron-parser";
import { Prisma, type ScheduledSendRun } from "@prisma/client";
import {
  buildSendScheduleCron,
  callLanguageOfChannel,
  dayBoundsIn,
  dayInScheduleRange,
  dayKeyIn,
  formatDateKey,
  scheduleDateErrors,
  scheduleEndsAt,
  scheduleIsOver,
  formatWindowLength,
  runNeverStarted,
  SEND_SCHEDULE_CALL_GAP_DEFAULT,
  SEND_SCHEDULE_DEFAULT_LIMIT,
  SEND_SCHEDULE_DEFAULT_TIMEZONE,
  sendScheduleInputSchema,
  stopReasonForStatus,
  windowCrossesMidnight,
  windowLengthMinutes,
  type SendScheduleChannel,
  type SendScheduleConfig,
  type SendScheduleInput,
  type SendScheduleRunView,
  type SendScheduleStats,
} from "@dispatch/shared";
import { env } from "../env.js";
import { logger } from "../logger.js";
import { prisma } from "../prisma.js";
import { getSetting, setSetting } from "./settings.js";
import { isChannelScheduleEnabled } from "../config/sendSchedule.js";
import { emailScheduleAdapter } from "./sendScheduleEmail.js";
import { whatsappScheduleAdapter } from "./sendScheduleWhatsApp.js";
import { callScheduleAdapter } from "./sendScheduleCalls.js";

/** Most items one run will hold: the window can't fit more at the fastest gap anyway. */
export const MAX_ITEMS_PER_RUN = 2000;
/** A ledger row left "sending" this long (worker killed mid-send) counts as failed. */
const STALE_SENDING_MS = 30 * 60 * 1000;
/** Ledger templateId for a call schedule with no flow (the English default agent). */
export const DEFAULT_AGENT_KEY = "default";

export class SendScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SendScheduleError";
  }
}

/** What each channel provides. */
export interface ScheduleChannelAdapter {
  /** Check the saved choice (template, list, flow, …) exists and can be used. Throws SendScheduleError. */
  validate(channel: SendScheduleChannel, cfg: SendScheduleConfig): Promise<void>;
  /** Fill the run (a batch / call run linked through batchId) or close it with endRunNow. */
  start(run: ScheduledSendRun, cfg: SendScheduleConfig, lastRunAt: Date | null): Promise<ScheduledSendRun>;
  /** RUNNING / DONE / CANCELLED of the run's batch, null when gone. */
  batchState(batchId: string): Promise<"RUNNING" | "DONE" | "CANCELLED" | null>;
  /** End the batch for a stop (leaving the rest pending) and return the counts. */
  closeBatch(run: ScheduledSendRun, status: string, note: string | null): Promise<{ sent: number; failed: number; skipped: number }>;
  /** Contacts still waiting for this schedule. */
  pendingLeft(run: Pick<ScheduledSendRun, "channel" | "templateId" | "listId">): Promise<number>;
  /** Optional: a running run's live counts for the card's progress bar. */
  progress?(run: ScheduledSendRun): Promise<{ sent: number; failed: number; toSend: number } | null>;
  /** Optional: the page's stats row (WhatsApp). */
  stats?(cfg: SendScheduleConfig | null, timezone: string): Promise<SendScheduleStats>;
  /** Optional: the average length of one item (calls: this language's recent finished calls), null = no data. */
  avgItemSeconds?(channel: string): Promise<number | null>;
  /** Optional: the server's own cap on items per run (calls: AI_CALLS_MAX_PER_RUN). */
  maxItemsPerRun?(): number;
  /** Optional: the lowest gap between items the channel accepts (calls: 10 s or AI_CALLS_MIN_GAP_SEC). */
  minGapSeconds?(): number;
  /** Optional: after Save & Start (email: restart the warm-up when Auto increase is switched on). */
  onSaved?(prev: SendScheduleConfig | null, cfg: SendScheduleConfig): Promise<void>;
  /** Optional: extra fields for the card's view (email: today's daily limit, the random gap, a deleted list). */
  viewExtras?(cfg: SendScheduleConfig | null): Promise<Record<string, unknown>>;
}

function adapterFor(channel: string): ScheduleChannelAdapter {
  if (channel === "email") return emailScheduleAdapter;
  if (channel === "whatsapp") return whatsappScheduleAdapter;
  return callScheduleAdapter;
}

/* ------------------------------------------------------------------ pure helpers (tested) */

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Which cron occurrence (if any) should start a run now. Walks the occurrences after `cursor` up to `now` and keeps
 * the latest: one whose window is still open is due (a late start, e.g. after a worker restart, still runs until the
 * end); an older one whose window has closed is missed. `cursor` is where the next tick resumes.
 */
export function findDueOccurrence(
  cron: string,
  timezone: string,
  cursor: Date,
  now: Date,
  windowMinutes: number,
  /** Optional: occurrences this says no to (a day outside the start / end dates) are passed over, never due or missed. */
  allow?: (occurrence: Date) => boolean,
): { due: { occurrence: Date; windowEndAt: Date } | null; cursor: Date; missed: number } {
  // A cursor far in the past (worker down for weeks) only needs the last month's occurrences: older ones are missed.
  const floor = new Date(now.getTime() - (32 * 24 * 60 + windowMinutes) * 60_000);
  let c = cursor < floor ? floor : cursor;
  let latest: Date | null = null;
  let missed = 0;
  const it = cronParser.parseExpression(cron, { currentDate: c, tz: timezone });
  for (let i = 0; i < 5000; i++) {
    let next: Date;
    try {
      next = it.next().toDate();
    } catch {
      break; // no more occurrences
    }
    if (next > now) break;
    c = next;
    if (allow && !allow(next)) continue;
    if (latest) missed++;
    latest = next;
  }
  if (!latest) return { due: null, cursor: c, missed };
  const windowEndAt = new Date(latest.getTime() + windowMinutes * 60_000);
  if (now >= windowEndAt) return { due: null, cursor: c, missed: missed + 1 };
  return { due: { occurrence: latest, windowEndAt }, cursor: c, missed };
}

/** Why a run must stop before its next item, or null to carry on. Checked before EACH email / message / call. */
export function stopReason(now: Date, windowEndAt: Date, enabled: boolean, endsAt: Date | null = null): { status: string; note: string } | null {
  if (now >= windowEndAt) return { status: "stopped_window", note: "Stopped: window ended" };
  if (endsAt && now >= endsAt) return { status: "stopped_window", note: "Stopped: end date passed" };
  if (!enabled) return { status: "stopped_disabled", note: "Stopped: schedule disabled" };
  return null;
}

/** How many items fit in the window when each takes at least `perItemSec` (+1 for the first, which goes at once). */
export function itemsForWindow(windowMinutes: number, perItemSec: number): number {
  const fit = Math.ceil((windowMinutes * 60) / Math.max(1, perItemSec)) + 1;
  return Math.max(1, Math.min(MAX_ITEMS_PER_RUN, fit));
}

export type ScheduleMember = { contactId: string; addedAt: Date; updatedAt: Date };
export type LedgerRow = { contactId: string; status: string; sentAt: Date | null; updatedAt: Date };

/**
 * Split the contacts for a run. pending = never claimed by this schedule, or failed / not sendable before and
 * uploaded again since the last run. duplicate = already sent and uploaded again since the last run (shown once as
 * skipped with "This data was already run on …").
 */
export function splitCandidates<M extends ScheduleMember>(
  members: M[],
  ledger: Map<string, LedgerRow>,
  lastRunAt: Date | null,
): { pending: M[]; duplicate: { member: M; sentAt: Date }[] } {
  const pending: M[] = [];
  const duplicate: { member: M; sentAt: Date }[] = [];
  for (const m of members) {
    const row = ledger.get(m.contactId);
    if (!row) {
      pending.push(m);
      continue;
    }
    const reUploaded = lastRunAt != null && (m.addedAt > lastRunAt || m.updatedAt > lastRunAt);
    if (!reUploaded) continue;
    if (row.status === "sent") duplicate.push({ member: m, sentAt: row.sentAt ?? row.updatedAt });
    else if (row.status === "failed" || row.status === "skipped") pending.push(m);
    // "sending": another run has it right now — leave it alone.
  }
  return { pending, duplicate };
}

/* ------------------------------------------------------------------ the saved schedules */

export function scheduleKey(channel: SendScheduleChannel): string {
  return channel === "email" ? "sendSchedule" : `sendSchedule.${channel}`;
}
export function cursorKey(channel: SendScheduleChannel): string {
  return channel === "email" ? "sendScheduleCursor" : `sendScheduleCursor.${channel}`;
}

export async function getSendSchedule(channel: SendScheduleChannel): Promise<SendScheduleConfig | null> {
  const stored = await getSetting<SendScheduleConfig | null>(scheduleKey(channel), null);
  if (!stored || typeof stored !== "object" || typeof stored.cron !== "string") return null;
  return withScheduleDates({ ...stored, channel });
}

/**
 * The backward-compatible read of a saved schedule (no database change): one saved before dates existed gets
 * startDate = the day it was saved (in its time zone) and endDate = null (no end), so it runs exactly as before.
 */
export function withScheduleDates(cfg: SendScheduleConfig): SendScheduleConfig {
  let startDate = cfg.startDate ?? null;
  if (!startDate) {
    try {
      const saved = new Date(cfg.savedAt);
      startDate = Number.isNaN(saved.getTime()) ? null : dayKeyIn(cfg.timezone, saved);
    } catch {
      startDate = null; // a bad time zone: no lower bound, as before
    }
  }
  return { ...cfg, startDate, endDate: cfg.endDate ?? null, completedAt: cfg.completedAt ?? null };
}

export function defaultTimezone(): string {
  return env.SCHEDULER_TIMEZONE;
}

/** Restart the occurrence cursor so a window that is open right now starts at the next tick. */
async function resetCursor(channel: SendScheduleChannel, cfg: Pick<SendScheduleConfig, "windowStart" | "windowEnd">, now: Date) {
  const back = windowLengthMinutes(cfg.windowStart, cfg.windowEnd) * 60_000 + 60_000;
  await setSetting(cursorKey(channel), new Date(now.getTime() - back).toISOString());
}

/** Save & Start: validate, build the cron, save it switched on. The next tick (≤ 15 s) starts an open window. */
export async function saveSendSchedule(
  channel: SendScheduleChannel,
  raw: unknown,
  savedBy: string | null,
  now = new Date(),
): Promise<SendScheduleConfig> {
  const input: SendScheduleInput = sendScheduleInputSchema.parse(raw);
  const isWhatsApp = channel === "whatsapp";
  const isEmail = channel === "email";
  if (!isValidTimezone(input.timezone)) throw new SendScheduleError(`Unknown time zone "${input.timezone}"`);
  const prev = await getSendSchedule(channel);
  // Monthly is no longer offered: only a schedule already saved as Monthly may stay Monthly (its day kept as saved).
  if (input.frequency === "monthly" && prev?.frequency !== "monthly") {
    throw new SendScheduleError("Monthly is no longer offered. Pick Daily or Weekly.");
  }
  // Dates, in the schedule's time zone: start defaults to today and may not be in the past; end is required, ≥ start.
  const today = dayKeyIn(input.timezone, now);
  const startDate = input.startDate ?? today;
  const dateErrors = scheduleDateErrors({ startDate, endDate: input.endDate }, today);
  if (dateErrors.startDate || dateErrors.endDate) throw new SendScheduleError((dateErrors.startDate ?? dateErrors.endDate)!.replace(/\.$/, ""));
  const overnight = windowCrossesMidnight(input.windowStart, input.windowEnd);
  // Email: an end before the start is never taken as "the next day" silently; the card asks to confirm it.
  if (isEmail && overnight && !input.overnightConfirmed) {
    throw new SendScheduleError(
      `This window crosses midnight and lasts ${formatWindowLength(windowLengthMinutes(input.windowStart, input.windowEnd))}. ` +
        "Confirm it on the card (or change the times) to save.",
    );
  }
  const cron = buildSendScheduleCron(input);
  cronParser.parseExpression(cron, { tz: input.timezone }); // throws on a bad expression
  const cfg: SendScheduleConfig = {
    ...input,
    channel,
    daysOfWeek: input.frequency === "weekly" ? [...new Set(input.daysOfWeek)].sort((a, b) => a - b) : [],
    dayOfMonth: input.frequency === "monthly" ? (prev?.dayOfMonth ?? input.dayOfMonth) : null,
    startDate,
    endDate: input.endDate,
    completedAt: null,
    listId: channel === "email" ? input.listId : null,
    gapSeconds: callLanguageOfChannel(channel) ? input.gapSeconds ?? SEND_SCHEDULE_CALL_GAP_DEFAULT : null,
    // WhatsApp: "Contacts per run" (migration 0047, default 50). Calls: "Calls per run (optional)" and email: "Emails
    // per run (optional)", null = no limit (call / send until the end time).
    contactsPerRun: isWhatsApp ? input.contactsPerRun ?? SEND_SCHEDULE_DEFAULT_LIMIT : input.contactsPerRun ?? null,
    gapMinSeconds: isWhatsApp ? input.gapMinSeconds : null,
    gapMaxSeconds: isWhatsApp ? input.gapMaxSeconds : null,
    // Email only: "Daily limit (optional)" (null = none) and its warm-up, which needs a daily limit.
    dailyLimit: isEmail ? input.dailyLimit : null,
    autoIncrease: isEmail && input.dailyLimit != null ? input.autoIncrease : false,
    overnightConfirmed: isEmail && overnight ? input.overnightConfirmed : false,
    cron,
    enabled: true,
    savedAt: now.toISOString(),
    savedBy,
  };
  // Monthly keeps its saved day: rebuild the cron from what is actually stored.
  cfg.cron = buildSendScheduleCron(cfg);
  const adapter = adapterFor(channel);
  await adapter.validate(channel, cfg);
  await setSetting(scheduleKey(channel), cfg);
  if (adapter.onSaved) await adapter.onSaved(prev, cfg);
  await resetCursor(channel, cfg, now);
  logger.info(
    {
      channel,
      cron: cfg.cron,
      timezone: cfg.timezone,
      windowStart: cfg.windowStart,
      windowEnd: cfg.windowEnd,
      contactsPerRun: cfg.contactsPerRun,
      gapMinSeconds: cfg.gapMinSeconds,
      gapMaxSeconds: cfg.gapMaxSeconds,
      dailyLimit: cfg.dailyLimit,
      autoIncrease: cfg.autoIncrease,
      removeAfterSend: cfg.removeAfterSend,
      startDate: cfg.startDate,
      endDate: cfg.endDate,
      daysOfWeek: cfg.daysOfWeek,
      savedBy,
    },
    "send schedule saved and started",
  );
  return cfg;
}

/** The Enable/Disable switch. Off: no new run starts, and a run in progress stops before its next item. */
export async function setSendScheduleEnabled(
  channel: SendScheduleChannel,
  on: boolean,
  by: string | null,
  now = new Date(),
): Promise<SendScheduleConfig> {
  const cfg = await getSendSchedule(channel);
  if (!cfg) throw new SendScheduleError("Save a schedule first");
  if (on && scheduleIsOver(cfg, now)) {
    throw new SendScheduleError(
      `This schedule is completed: its end date (${formatDateKey(cfg.endDate ?? "")}) has passed. Edit it, pick new dates, then Save & Start.`,
    );
  }
  const next = { ...cfg, enabled: on };
  await setSetting(scheduleKey(channel), next);
  if (on) await resetCursor(channel, next, now);
  logger.info({ channel, on, by }, on ? "send schedule enabled" : "send schedule disabled");
  return next;
}

/** The ledger's template key for a schedule (calls with no flow = the default agent). */
export function ledgerTemplateId(cfg: Pick<SendScheduleConfig, "templateId">): string {
  return cfg.templateId ?? DEFAULT_AGENT_KEY;
}

/* ------------------------------------------------------------------ the ledger */

export async function ledgerFor(channel: string, templateId: string, contactIds: string[]): Promise<Map<string, LedgerRow>> {
  const out = new Map<string, LedgerRow>();
  for (let i = 0; i < contactIds.length; i += 1000) {
    const rows = await prisma.scheduledSendLedger.findMany({
      where: { channel, templateId, contactId: { in: contactIds.slice(i, i + 1000) } },
      select: { contactId: true, status: true, sentAt: true, updatedAt: true },
    });
    for (const r of rows) out.set(r.contactId, r);
  }
  return out;
}

export type ClaimResult = { kind: "ok" } | { kind: "already_sent"; sentAt: Date } | { kind: "busy" };

/** Claim (channel, template, contact) for this run. "ok" = this run may send it now. */
export async function claimLedger(channel: string, templateId: string, contactId: string, runId: string): Promise<ClaimResult> {
  // INSERT IGNORE: the primary key decides; of two runs inserting at once exactly one gets count 1.
  const { count: inserted } = await prisma.scheduledSendLedger.createMany({
    data: [{ channel, templateId, contactId, runId, status: "sending" }],
    skipDuplicates: true,
  });
  if (inserted === 1) return { kind: "ok" };
  const row = await prisma.scheduledSendLedger.findUnique({
    where: { channel_templateId_contactId: { channel, templateId, contactId } },
  });
  if (!row) return { kind: "busy" };
  if (row.status === "sent") return { kind: "already_sent", sentAt: row.sentAt ?? row.updatedAt };
  if (row.status === "sending" && row.runId === runId) return { kind: "ok" }; // this run's own claim (a call waiting for its gap)
  const stale = row.status === "sending" && Date.now() - row.updatedAt.getTime() > STALE_SENDING_MS;
  if (row.status === "failed" || row.status === "skipped" || stale) {
    // Conditional on the status read: of two runs racing here, only one update matches.
    const { count } = await prisma.scheduledSendLedger.updateMany({
      where: { channel, templateId, contactId, status: row.status, updatedAt: row.updatedAt },
      data: { status: "sending", runId, error: null },
    });
    return count === 1 ? { kind: "ok" } : { kind: "busy" };
  }
  return { kind: "busy" };
}

export async function setLedger(
  channel: string,
  templateId: string,
  contactId: string,
  data: { status: string; sentAt?: Date; error?: string | null },
): Promise<void> {
  await prisma.scheduledSendLedger.updateMany({
    where: { channel, templateId, contactId },
    data: { status: data.status, sentAt: data.sentAt, error: data.error?.slice(0, 1000) ?? null },
  });
}

/** Record a contact as not sendable so it doesn't come back every run (uploading it again makes it a candidate). */
export async function markLedgerSkipped(channel: string, templateId: string, contactId: string, runId: string, reason: string) {
  await prisma.scheduledSendLedger.upsert({
    where: { channel_templateId_contactId: { channel, templateId, contactId } },
    create: { channel, templateId, contactId, status: "skipped", runId, error: reason.slice(0, 1000) },
    update: { status: "skipped", runId, error: reason.slice(0, 1000) },
  });
}

/* ------------------------------------------------------------------ runs */

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

/**
 * Make the run for one occurrence of one channel. Null when another worker already made it.
 *
 * One occurrence = one run, so a window whose run never started (e.g. "Not started: gap too low") used to stay
 * used up until the next day even after the schedule was fixed. Now, when the schedule was saved again AFTER that
 * run ended, the old row is kept in the history under a renamed key and the window gets one fresh try. Without a
 * re-save nothing is retried, so a lasting problem (voice service down) never retries every tick.
 */
export async function startScheduledRun(
  cfg: SendScheduleConfig,
  occurrence: Date,
  windowEndAt: Date,
  retried = false,
): Promise<ScheduledSendRun | null> {
  const channel = cfg.channel;
  const occurrenceKey = occurrence.toISOString();
  const previous = await prisma.scheduledSendRun.findFirst({
    where: { channel, status: { notIn: ["skipped_overlap", "not_started"] } },
    orderBy: { startedAt: "desc" },
    select: { startedAt: true },
  });
  // Only this channel's own runs count: an email run never holds up WhatsApp or a call language.
  const overlapping = await prisma.scheduledSendRun.findFirst({ where: { channel, status: "running" }, select: { id: true } });

  let run: ScheduledSendRun;
  try {
    run = await prisma.scheduledSendRun.create({
      data: {
        channel,
        occurrenceKey,
        templateId: ledgerTemplateId(cfg),
        listId: cfg.listId,
        status: overlapping ? "skipped_overlap" : "running",
        windowEndAt,
        endedAt: overlapping ? new Date() : null,
        note: overlapping ? "Not started: the previous run is still going" : null,
        stopReason: overlapping ? "overlap" : null,
        runLimit: cfg.contactsPerRun ?? null, // WhatsApp contacts / calls / emails per run
      },
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    if (retried) return null;
    const old = await prisma.scheduledSendRun.findFirst({ where: { channel, occurrenceKey } });
    const savedAfter = old?.endedAt != null && new Date(cfg.savedAt).getTime() > old.endedAt.getTime();
    if (!old || !savedAfter || !runNeverStarted(old.status, old.note)) return null;
    const renamed = await prisma.scheduledSendRun.updateMany({
      where: { id: old.id, occurrenceKey },
      data: { occurrenceKey: `${occurrenceKey}~${old.id}`.slice(0, 64) },
    });
    if (renamed.count === 0) return null; // another worker got there first
    logger.info({ channel, occurrence: occurrenceKey, previousRun: old.id }, "scheduled run: saved again after a run that never started — trying this window again");
    return startScheduledRun(cfg, occurrence, windowEndAt, true);
  }
  if (overlapping) {
    logger.warn({ channel, runId: run.id, occurrence: occurrenceKey, running: overlapping.id }, "scheduled run not started: previous run still going");
    return run;
  }
  try {
    return await adapterFor(channel).start(run, cfg, previous?.startedAt ?? null);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ channel, runId: run.id, err: message }, "scheduled run failed to start");
    return endRunNow(run.id, "failed", `Could not start: ${message}`.slice(0, 500));
  }
}

/** Close a run that never got a batch (nothing to do, not started, failed). */
export async function endRunNow(runId: string, status: string, note: string): Promise<ScheduledSendRun> {
  const run = await prisma.scheduledSendRun.update({
    where: { id: runId },
    data: { status, note: note.slice(0, 500), endedAt: new Date(), stopReason: stopReasonForStatus(status) },
  });
  const pendingLeft = await adapterFor(run.channel).pendingLeft(run).catch(() => 0);
  const done = await prisma.scheduledSendRun.update({ where: { id: runId }, data: { pendingLeft } });
  logRunSummary(done);
  return done;
}

function logRunSummary(run: ScheduledSendRun): void {
  logger.info(
    {
      channel: run.channel,
      runId: run.id,
      started_at: run.startedAt.toISOString(),
      ended_at: run.endedAt?.toISOString() ?? null,
      processed: run.processed,
      sent: run.sent,
      failed: run.failed,
      skipped: run.skipped,
      pending_left: run.pendingLeft,
      stopped_by_deadline: run.stoppedByDeadline,
      stop_reason: run.stopReason,
      run_limit: run.runLimit,
      status: run.status,
      note: run.note,
    },
    "scheduled run summary",
  );
}

/**
 * Close a run once: its batch is ended by the channel (the rest left pending for the next run), the counts are
 * written and the summary logged.
 */
export async function finishScheduledRun(runId: string, status: string, note: string | null): Promise<ScheduledSendRun | null> {
  // A run whose start was cut by "Contacts per run" (stopReason "limit" set at start) and that then sent everything
  // it held ends as "Stopped: limit reached"; the end time or a pause reaching it first wins.
  if (status === "done") {
    const before = await prisma.scheduledSendRun.findUnique({ where: { id: runId }, select: { stopReason: true, channel: true, note: true } });
    if (before?.stopReason === "limit") {
      status = "stopped_limit";
      const what = before.channel.startsWith("calls-") ? "calls-per-run" : "contacts-per-run";
      // A note set at the start says which limit (calls per run, the server's per-run cap, today's call limit).
      note = note ?? before.note ?? `Stopped: ${what} limit reached — the rest wait for the next run`;
    }
  }
  const { count } = await prisma.scheduledSendRun.updateMany({
    where: { id: runId, status: "running" },
    data: { status, note, endedAt: new Date(), stoppedByDeadline: status === "stopped_window", stopReason: stopReasonForStatus(status) },
  });
  if (count === 0) return null; // already closed by another path
  const run = await prisma.scheduledSendRun.findUniqueOrThrow({ where: { id: runId } });
  const adapter = adapterFor(run.channel);
  const counts = await adapter.closeBatch(run, status, note);
  const pendingLeft = await adapter.pendingLeft(run).catch(() => 0);
  const done = await prisma.scheduledSendRun.update({
    where: { id: runId },
    data: { sent: counts.sent, failed: counts.failed, processed: counts.sent + counts.failed, skipped: counts.skipped, pendingLeft },
  });
  if (status === "stopped_window") logger.info({ channel: run.channel, runId, batchId: run.batchId }, "Stopped: window ended");
  logRunSummary(done);
  return done;
}

/** The checks every channel's step makes before each item. Null = carry on. */
export async function checkBeforeItem(run: ScheduledSendRun): Promise<{ status: string; note: string } | null> {
  const cfg = await getSendSchedule(run.channel as SendScheduleChannel);
  return stopReason(new Date(), run.windowEndAt, cfg?.enabled === true, cfg ? scheduleEndsAt(cfg) : null);
}

/** The time zone to word "already run on <date>" in. */
export async function scheduleTimezone(channel: string): Promise<string> {
  return (await getSendSchedule(channel as SendScheduleChannel))?.timezone ?? defaultTimezone();
}

/* ------------------------------------------------------------------ the scheduler tick */

/** Close this channel's runs whose batch was stopped elsewhere or never got going; free stale ledger claims. */
async function reconcile(channel: SendScheduleChannel, now: Date): Promise<void> {
  const running = await prisma.scheduledSendRun.findMany({ where: { channel, status: "running" } });
  for (const run of running) {
    if (!run.batchId) {
      if (now.getTime() - run.startedAt.getTime() > 5 * 60_000) await finishScheduledRun(run.id, "failed", "Interrupted while starting");
      continue;
    }
    const state = await adapterFor(channel).batchState(run.batchId);
    if (!state || state === "CANCELLED") await finishScheduledRun(run.id, "cancelled", "Stopped from the Send Queue / call page or by a hard stop");
    else if (state === "DONE") await finishScheduledRun(run.id, "done", null);
    else if (now.getTime() > run.windowEndAt.getTime() + 10 * 60_000 && !channel.startsWith("calls-")) {
      // The worker should have stopped it at the end; if it is down, close the run so the next one can start.
      // (A call run is left to its own step: a call may still be connected.)
      await finishScheduledRun(run.id, "stopped_window", "Stopped: window ended");
    }
  }
  await prisma.scheduledSendLedger.updateMany({
    where: { channel, status: "sending", updatedAt: { lt: new Date(now.getTime() - STALE_SENDING_MS) } },
    data: { status: "failed", error: "Interrupted while sending (worker restarted)" },
  });
}

/** One channel's tick: tidy up, then start a run if an occurrence's window is open. */
export async function channelTick(channel: SendScheduleChannel, now = new Date()): Promise<ScheduledSendRun | null> {
  await reconcile(channel, now);
  const cfg = await getSendSchedule(channel);
  if (!cfg) return null;
  // The end date is over: mark it Completed and switch it off, once. Nothing is sent after that.
  if (!cfg.completedAt && scheduleIsOver(cfg, now)) {
    await setSetting(scheduleKey(channel), { ...cfg, enabled: false, completedAt: now.toISOString() });
    logger.info({ channel, endDate: cfg.endDate }, "send schedule completed: its end date has passed");
    return null;
  }
  if (!cfg.enabled || cfg.completedAt) return null;
  const stored = await getSetting<string | null>(cursorKey(channel), null);
  const cursor = stored ? new Date(stored) : new Date(cfg.savedAt);
  const windowMinutes = windowLengthMinutes(cfg.windowStart, cfg.windowEnd);
  const inDates = (occurrence: Date) => dayInScheduleRange(dayKeyIn(cfg.timezone, occurrence), cfg);
  const found = findDueOccurrence(cfg.cron, cfg.timezone, Number.isNaN(cursor.getTime()) ? now : cursor, now, windowMinutes, inDates);
  if (found.cursor.getTime() !== cursor.getTime()) await setSetting(cursorKey(channel), found.cursor.toISOString());
  if (found.missed > 0) logger.warn({ channel, missed: found.missed }, "scheduled sending: window(s) passed while the worker was not running — skipped");
  if (!found.due) return null;
  // A window on the end date that runs past midnight stops at midnight: nothing is sent after the end date.
  const endsAt = scheduleEndsAt(cfg);
  const windowEndAt = endsAt && endsAt < found.due.windowEndAt ? endsAt : found.due.windowEndAt;
  return startScheduledRun(cfg, found.due.occurrence, windowEndAt);
}

/** The next cron occurrence after `now` inside the schedule's dates (null = none: completed, or no day left). */
export function nextOccurrenceInDates(cfg: Pick<SendScheduleConfig, "cron" | "timezone" | "startDate" | "endDate" | "completedAt">, now: Date): Date | null {
  if (scheduleIsOver(cfg, now)) return null;
  try {
    // A start date far ahead: begin the walk there rather than stepping through every day until then.
    const from = cfg.startDate ? dayBoundsIn(cfg.startDate, cfg.timezone).start : null;
    const currentDate = from && from.getTime() - 1000 > now.getTime() ? new Date(from.getTime() - 1000) : now;
    const it = cronParser.parseExpression(cfg.cron, { currentDate, tz: cfg.timezone });
    for (let i = 0; i < 1000; i++) {
      const next = it.next().toDate();
      const day = dayKeyIn(cfg.timezone, next);
      if (cfg.endDate && day > cfg.endDate) return null;
      if (dayInScheduleRange(day, cfg)) return next;
    }
  } catch {
    return null;
  }
  return null;
}

/** Every channel whose .env switch is on, plus every call language with a saved schedule. */
export async function activeChannels(): Promise<SendScheduleChannel[]> {
  const out: SendScheduleChannel[] = [];
  if (isChannelScheduleEnabled("email")) out.push("email");
  if (isChannelScheduleEnabled("whatsapp")) out.push("whatsapp");
  if (isChannelScheduleEnabled("calls-en")) {
    const rows = await prisma.setting.findMany({ where: { key: { startsWith: "sendSchedule.calls-" } }, select: { key: true } });
    for (const r of rows) out.push(r.key.slice("sendSchedule.".length) as SendScheduleChannel);
  }
  return out;
}

/** One tick for every active channel. Each channel is separate: one failing never stops the others. */
export async function sendScheduleTick(now = new Date()): Promise<void> {
  for (const channel of await activeChannels()) {
    try {
      await channelTick(channel, now);
    } catch (err) {
      logger.error({ channel, err: err instanceof Error ? err.message : String(err) }, "scheduled sending tick failed for this channel");
    }
  }
}

/* ------------------------------------------------------------------ what each page's card shows */

function runView(r: ScheduledSendRun, progress: SendScheduleRunView["progress"] = null): SendScheduleRunView {
  return {
    id: r.id,
    status: r.status,
    startedAt: r.startedAt.toISOString(),
    endedAt: r.endedAt?.toISOString() ?? null,
    windowEndAt: r.windowEndAt.toISOString(),
    processed: r.processed,
    sent: r.sent,
    failed: r.failed,
    skipped: r.skipped,
    pendingLeft: r.pendingLeft,
    stoppedByDeadline: r.stoppedByDeadline,
    note: r.note,
    batchId: r.batchId,
    stopReason: r.stopReason,
    runLimit: r.runLimit,
    progress,
  };
}

/** This channel's contacts that have not got the saved schedule's template yet (null if it cannot be counted). */
export async function pendingForSchedule(channel: SendScheduleChannel, schedule: SendScheduleConfig): Promise<number | null> {
  return adapterFor(channel)
    .pendingLeft({ channel, templateId: ledgerTemplateId(schedule), listId: schedule.listId })
    .catch(() => null);
}

export async function getSendScheduleView(channel: SendScheduleChannel, now = new Date()) {
  const [schedule, runs] = await Promise.all([
    getSendSchedule(channel),
    prisma.scheduledSendRun.findMany({ where: { channel }, orderBy: { startedAt: "desc" }, take: 20 }),
  ]);
  let nextRunAt: string | null = null;
  let pendingNow: number | null = null;
  if (schedule) {
    nextRunAt = nextOccurrenceInDates(schedule, now)?.toISOString() ?? null;
    pendingNow = await pendingForSchedule(channel, schedule);
  }
  const adapter = adapterFor(channel);
  const views = await Promise.all(
    runs.map(async (r) => runView(r, r.status === "running" && adapter.progress ? await adapter.progress(r).catch(() => null) : null)),
  );
  const stats = adapter.stats ? await adapter.stats(schedule, schedule?.timezone ?? SEND_SCHEDULE_DEFAULT_TIMEZONE).catch(() => null) : null;
  // Calls: the average length of this language's recent calls, for the card's fit hint (null = no calls yet).
  const avgCallSeconds = adapter.avgItemSeconds ? await adapter.avgItemSeconds(channel).catch(() => null) : null;
  const minGapSeconds = adapter.minGapSeconds ? adapter.minGapSeconds() : null;
  const maxItemsPerRun = adapter.maxItemsPerRun ? adapter.maxItemsPerRun() : null;
  const extras = adapter.viewExtras ? await adapter.viewExtras(schedule).catch(() => ({})) : {};
  return {
    channel,
    schedule,
    nextRunAt,
    pendingNow,
    runs: views,
    stats,
    avgCallSeconds,
    minGapSeconds,
    maxItemsPerRun,
    ...extras,
    defaultTimezone: defaultTimezone(),
  };
}

/**
 * Who a schedule with this template (call flow) would pick right now, before it is saved: the card's live summary
 * ("9 waiting"). templateId null = the English default agent; email: listId null = every active contact.
 */
export async function pendingForChoice(channel: SendScheduleChannel, templateId: string | null, listId: string | null): Promise<number | null> {
  // Email with no list = every active contact.
  return adapterFor(channel)
    .pendingLeft({ channel, templateId: templateId ?? DEFAULT_AGENT_KEY, listId })
    .catch(() => null);
}
