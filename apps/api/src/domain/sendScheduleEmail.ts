// Scheduled sending — email (ENABLE_SEND_SCHEDULE). Shared rules: domain/sendSchedule.ts.
// A run = a normal email drip batch (manual_send_batches) of the contacts that have not had the chosen template from
// the schedule yet, oldest first, with the usual random gaps (Settings → Bulk send pacing). Who: the chosen list's
// active contacts, or with no list (or a list deleted since) every active contact.
//
// Limits, whichever comes first: the end time, "Emails per run" (optional), and "Daily limit" (optional) — the
// emails this schedule sent today in its time zone (from 12:00 AM), across all its runs that day. With "Auto increase"
// the daily allowance warms up from 25, +10% per day the schedule sent, up to the daily limit.

import type { ScheduledSendRun } from "@prisma/client";
import {
  alreadyRunMessage,
  dayBoundsIn,
  dayKeyIn,
  nextWarmupAllowance,
  startOfTodayIn,
  warmupStart,
  windowLengthMinutes,
  type EmailDailyState,
  type SendScheduleConfig,
} from "@dispatch/shared";
import { logger } from "../logger.js";
import { archiveEmailContactAfterSend } from "./contactArchive.js";
import { prisma } from "../prisma.js";
import { deliverEmail } from "./delivery.js";
import { getBulkSendDelays, getSetting, setSetting } from "./settings.js";
import { pickDelayMs } from "./manualSend.js";
import { isSuppressed } from "./suppression.js";
import { isEmailDomainAllowed } from "./allowedDomains.js";
import { domainSkipText } from "./sendingDomainPolicy.js";
import { isHardStopEnabled } from "../config/hardStop.js";
import { claimEmailBatchItem } from "./hardStop.js";
import { DeferJobError } from "../queue/engine.js";
import { dailyCapReached } from "../queue/dailyCap.js";
import { enqueueManualBulkSend } from "../queue/queues.js";
import {
  checkBeforeItem,
  claimLedger,
  endRunNow,
  finishScheduledRun,
  getSendSchedule,
  itemsForWindow,
  ledgerFor,
  markLedgerSkipped,
  scheduleTimezone,
  SendScheduleError,
  setLedger,
  splitCandidates,
  type ScheduleChannelAdapter,
} from "./sendSchedule.js";

const CH = "email";

/** The email's idempotency key: no time stamp, so the same template never goes to the same contact twice. */
export function scheduledKey(templateId: string, contactId: string): string {
  return `sched:${templateId}:${contactId}`;
}

type Member = { contactId: string; addedAt: Date; updatedAt: Date; email: string; name: string | null };

/** The run's contacts: the list's active members, or with no list every active contact (archived left out). Oldest first. */
async function emailMembers(listId: string | null): Promise<Member[]> {
  if (!listId) {
    const rows = await prisma.contact.findMany({
      where: { status: "ACTIVE", archivedAt: null },
      orderBy: { createdAt: "asc" },
      select: { id: true, createdAt: true, updatedAt: true, email: true, firstName: true, lastName: true },
    });
    return rows.map((c) => ({
      contactId: c.id,
      addedAt: c.createdAt,
      updatedAt: c.updatedAt,
      email: c.email,
      name: [c.firstName, c.lastName].filter(Boolean).join(" ") || null,
    }));
  }
  const rows = await prisma.listMembership.findMany({
    where: { listId, contact: { status: "ACTIVE", archivedAt: null } },
    orderBy: { addedAt: "asc" },
    select: {
      contactId: true,
      addedAt: true,
      contact: { select: { email: true, firstName: true, lastName: true, updatedAt: true } },
    },
  });
  return rows.map((r) => ({
    contactId: r.contactId,
    addedAt: r.addedAt,
    updatedAt: r.contact.updatedAt,
    email: r.contact.email,
    name: [r.contact.firstName, r.contact.lastName].filter(Boolean).join(" ") || null,
  }));
}

/** The list to send to: the saved one while it exists, else null (= every active contact). */
async function usableListId(listId: string | null): Promise<string | null> {
  if (!listId) return null;
  const list = await prisma.list.findUnique({ where: { id: listId }, select: { id: true } });
  return list ? list.id : null;
}

/* ------------------------------------------------------------------ daily limit + warm-up */

const WARMUP_KEY = "sendSchedule.email.warmup";
type Warmup = { day: string; allowance: number };

/** Emails this schedule sent today (its time zone, from 12:00 AM): sent rows of its ledger, any template. */
export async function emailScheduleSentToday(timezone: string, now = new Date()): Promise<number> {
  return prisma.scheduledSendLedger.count({ where: { channel: CH, status: "sent", sentAt: { gte: startOfTodayIn(timezone, now) } } });
}

async function sentOnDay(day: string, timezone: string): Promise<boolean> {
  const { start, end } = dayBoundsIn(day, timezone);
  return (await prisma.scheduledSendLedger.count({ where: { channel: CH, status: "sent", sentAt: { gte: start, lt: end } } })) > 0;
}

/** Today's allowance: the daily limit, or with "Auto increase" the warm-up's. `persist` = a run is starting today. */
async function todaysAllowance(cfg: SendScheduleConfig, now: Date, persist: boolean): Promise<{ limit: number | null; warmingUp: boolean }> {
  const configured = cfg.dailyLimit ?? null;
  if (configured == null) return { limit: null, warmingUp: false };
  if (!cfg.autoIncrease) return { limit: configured, warmingUp: false };
  const today = dayKeyIn(cfg.timezone, now);
  const st = await getSetting<Warmup | null>(WARMUP_KEY, null);
  let allowance: number;
  if (!st || typeof st.allowance !== "number" || typeof st.day !== "string") allowance = warmupStart(configured);
  else if (st.day >= today) allowance = Math.min(st.allowance, configured);
  else allowance = nextWarmupAllowance(st.allowance, await sentOnDay(st.day, cfg.timezone), configured);
  if (persist && (!st || st.day !== today || st.allowance !== allowance)) await setSetting(WARMUP_KEY, { day: today, allowance });
  return { limit: allowance, warmingUp: allowance < configured };
}

/** The schedule's day: today's allowance, sent today, remaining. Null without a schedule. */
export async function emailDailyState(cfg: SendScheduleConfig | null, now = new Date(), persist = false): Promise<EmailDailyState | null> {
  if (!cfg) return null;
  const [{ limit, warmingUp }, sentToday] = await Promise.all([todaysAllowance(cfg, now, persist), emailScheduleSentToday(cfg.timezone, now)]);
  return { limit, configured: cfg.dailyLimit ?? null, sentToday, remaining: limit == null ? null : Math.max(0, limit - sentToday), warmingUp };
}

const dailyLimitNote = (limit: number) => `Stopped: daily limit reached (${limit} emails today) — the rest continue tomorrow`;

/** The daily limit or "Emails per run" reached? Checked before each email and right after one is sent. */
async function emailLimitStop(run: ScheduledSendRun, batchId: string): Promise<{ status: string; note: string } | null> {
  const cfg = await getSendSchedule(CH);
  const daily = await emailDailyState(cfg);
  if (daily?.limit != null && daily.sentToday >= daily.limit) return { status: "stopped_daily_limit", note: dailyLimitNote(daily.limit) };
  if (run.runLimit != null) {
    const sentInRun = await prisma.manualSendBatchItem.count({ where: { batchId, status: "SENT" } });
    if (sentInRun >= run.runLimit) {
      return { status: "stopped_limit", note: `Stopped: per-run limit reached (${run.runLimit} emails) — the rest wait for the next run` };
    }
  }
  return null;
}

/**
 * The "List (optional)" choices with counts: active contacts that have not had this template from the schedule
 * (no template yet = all active). `all` = every active contact (the "All active contacts" option).
 */
export async function emailListPending(templateId: string | null): Promise<{ all: number; lists: Record<string, number> }> {
  const tpl = templateId ?? "";
  const [perList, all] = await Promise.all([
    prisma.$queryRaw<Array<{ listId: string; n: bigint | number }>>`
      SELECT lm.listId AS listId, COUNT(*) AS n
      FROM ListMembership lm
      JOIN Contact c ON c.id = lm.contactId AND c.status = 'ACTIVE' AND c.archivedAt IS NULL
      LEFT JOIN scheduled_send_ledger l ON l.channel = 'email' AND l.templateId = ${tpl} AND l.contactId = lm.contactId
      WHERE l.contactId IS NULL
      GROUP BY lm.listId`,
    prisma.$queryRaw<Array<{ n: bigint | number }>>`
      SELECT COUNT(*) AS n
      FROM Contact c
      LEFT JOIN scheduled_send_ledger l ON l.channel = 'email' AND l.templateId = ${tpl} AND l.contactId = c.id
      WHERE c.status = 'ACTIVE' AND c.archivedAt IS NULL AND l.contactId IS NULL`,
  ]);
  const lists: Record<string, number> = {};
  for (const r of perList) lists[r.listId] = Number(r.n);
  return { all: Number(all[0]?.n ?? 0), lists };
}

async function sendableReason(contactId: string, email: string): Promise<string | null> {
  if (await isSuppressed(contactId)) return "contact is unsubscribed, bounced or complained";
  if (!(await isEmailDomainAllowed(email))) return domainSkipText(email);
  return null;
}

export const emailScheduleAdapter: ScheduleChannelAdapter = {
  async validate(_channel, cfg) {
    if (!cfg.templateId) throw new SendScheduleError("Pick an email template");
    const [template, list] = await Promise.all([
      prisma.template.findUnique({ where: { id: cfg.templateId }, select: { id: true } }),
      cfg.listId ? prisma.list.findUnique({ where: { id: cfg.listId }, select: { id: true } }) : Promise.resolve(null),
    ]);
    if (!template) throw new SendScheduleError("That email template does not exist any more");
    // The list is optional (none = every active contact); a chosen one must exist.
    if (cfg.listId && !list) throw new SendScheduleError("That list does not exist any more");
  },

  async onSaved(prev, cfg) {
    // Auto increase switched on: the warm-up starts again at 25.
    if (cfg.autoIncrease && !prev?.autoIncrease) await setSetting(WARMUP_KEY, null);
  },

  async viewExtras(cfg) {
    const [daily, gap, listMissing] = await Promise.all([
      emailDailyState(cfg),
      getBulkSendDelays(),
      cfg?.listId ? usableListId(cfg.listId).then((id) => id == null) : Promise.resolve(false),
    ]);
    return { daily, emailGap: { minSeconds: gap.minDelaySec, maxSeconds: gap.maxDelaySec }, listMissing };
  },

  async start(run: ScheduledSendRun, cfg: SendScheduleConfig, lastRunAt: Date | null) {
    const templateId = cfg.templateId!;
    const template = await prisma.template.findUnique({ where: { id: templateId }, select: { id: true } });
    if (!template) return endRunNow(run.id, "failed", "The email template was deleted — save the schedule again");
    // A list deleted since it was saved: every active contact instead (the card shows a warning).
    const listId = await usableListId(cfg.listId);
    if (cfg.listId && !listId) logger.warn({ channel: CH, runId: run.id, listId: cfg.listId }, "scheduled email: the saved list was deleted — sending to all active contacts");

    // Daily limit: nothing left for today → this window is done, the rest continue tomorrow.
    const daily = await emailDailyState(cfg, new Date(), true);
    if (daily?.limit != null && daily.sentToday >= daily.limit) return endRunNow(run.id, "stopped_daily_limit", dailyLimitNote(daily.limit));

    const members = await emailMembers(listId);
    const ledger = await ledgerFor(CH, templateId, members.map((m) => m.contactId));
    const { pending, duplicate } = splitCandidates(members, ledger, lastRunAt);

    const { minDelaySec, maxDelaySec } = await getBulkSendDelays();
    const picked = pending.slice(0, itemsForWindow(windowLengthMinutes(cfg.windowStart, cfg.windowEnd), minDelaySec));

    type Item = { contactId: string; email: string; name: string | null; status: "PENDING" | "SKIPPED"; error: string | null };
    const items: Item[] = duplicate.map(({ member, sentAt }) => ({
      contactId: member.contactId,
      email: member.email,
      name: member.name,
      status: "SKIPPED" as const,
      error: alreadyRunMessage(sentAt, cfg.timezone),
    }));
    for (const m of picked) {
      const reason = await sendableReason(m.contactId, m.email);
      items.push({ contactId: m.contactId, email: m.email, name: m.name, status: reason ? "SKIPPED" : "PENDING", error: reason });
      if (reason) await markLedgerSkipped(CH, templateId, m.contactId, run.id, reason);
    }
    if (items.length === 0) return endRunNow(run.id, "nothing_to_do", listId ? "No new contacts in the list" : "No pending contacts");

    const batch = await prisma.manualSendBatch.create({
      data: { templateId, minDelaySec, maxDelaySec, total: items.length, items: { create: items } },
    });
    const linked = await prisma.scheduledSendRun.update({ where: { id: run.id }, data: { batchId: batch.id } });
    await enqueueManualBulkSend({ batchId: batch.id });
    logger.info(
      {
        channel: CH,
        runId: run.id,
        batchId: batch.id,
        windowEndAt: run.windowEndAt.toISOString(),
        toSend: items.filter((i) => i.status === "PENDING").length,
        alreadySent: duplicate.length,
        waitingForLaterRuns: pending.length - picked.length,
        emailsPerRun: run.runLimit,
        dailyLimit: daily?.limit ?? null,
        sentToday: daily?.sentToday ?? 0,
        list: listId ?? "all active contacts",
      },
      "scheduled run started",
    );
    return linked;
  },

  async batchState(batchId) {
    const b = await prisma.manualSendBatch.findUnique({ where: { id: batchId }, select: { status: true } });
    return b?.status ?? null;
  },

  async closeBatch(run, status, note) {
    const counts: Record<string, number> = {};
    if (run.batchId) {
      await prisma.manualSendBatch.updateMany({ where: { id: run.batchId, status: "RUNNING" }, data: { status: "DONE", nextItemAt: null } });
      if (status.startsWith("stopped_")) {
        await prisma.manualSendBatchItem.updateMany({
          where: { batchId: run.batchId, status: "PENDING" },
          data: { error: `${note ?? "Stopped"} — waits for the next scheduled run` },
        });
      }
      const rows = await prisma.manualSendBatchItem.groupBy({ by: ["status"], where: { batchId: run.batchId }, _count: { _all: true } });
      for (const r of rows) counts[r.status] = r._count._all;
    }
    return { sent: counts.SENT ?? 0, failed: counts.FAILED ?? 0, skipped: counts.SKIPPED ?? 0 };
  },

  async pendingLeft(run) {
    const members = await emailMembers(await usableListId(run.listId));
    const ledger = await ledgerFor(CH, run.templateId, members.map((m) => m.contactId));
    return members.filter((m) => !ledger.has(m.contactId)).length;
  },
};

/**
 * Called by the email drip worker (queue/manualBulkSend.ts) for every batch while ENABLE_SEND_SCHEDULE is on.
 * { handled: false } = not a scheduled batch: the worker runs its usual code. Otherwise this sends at most one email,
 * then defers the job by the usual random gap (never past the window's end), or closes the run.
 */
export async function scheduledBatchStep(batchId: string): Promise<{ handled: false } | { handled: true; result: unknown }> {
  const run = await prisma.scheduledSendRun.findUnique({ where: { batchId } });
  if (!run || run.channel !== CH) return { handled: false };
  if (run.status !== "running") return { handled: true, result: { skipped: `scheduled run ${run.status}` } };

  const batch = await prisma.manualSendBatch.findUnique({ where: { id: batchId } });
  if (!batch || batch.status !== "RUNNING") {
    await finishScheduledRun(run.id, "cancelled", "Stopped from the Send Queue or by a hard stop");
    return { handled: true, result: { stopped: batch?.status ?? "gone" } };
  }

  // Before EACH email: the window's end and the Enable/Disable switch.
  const stop = await checkBeforeItem(run);
  if (stop) return { handled: true, result: { stopped: stop.status, run: await finishScheduledRun(run.id, stop.status, stop.note) } };

  const templateId = batch.templateId;
  if (!templateId) {
    return { handled: true, result: { stopped: "template deleted", run: await finishScheduledRun(run.id, "failed", "The email template was deleted") } };
  }

  const item = await prisma.manualSendBatchItem.findFirst({ where: { batchId, status: "PENDING" }, orderBy: { createdAt: "asc" } });
  if (!item) return { handled: true, result: { done: true, run: await finishScheduledRun(run.id, "done", null) } };

  const limited = await emailLimitStop(run, batchId);
  if (limited) return { handled: true, result: { stopped: limited.status, run: await finishScheduledRun(run.id, limited.status, limited.note) } };

  if (await dailyCapReached()) {
    return {
      handled: true,
      result: { stopped: "daily cap", run: await finishScheduledRun(run.id, "stopped_daily_cap", "Stopped: daily send cap reached") },
    };
  }

  // Start the item only if it is still PENDING (and, with hard stop on, the batch still running).
  const claimed = isHardStopEnabled()
    ? await claimEmailBatchItem(batchId, item.id)
    : (await prisma.manualSendBatchItem.updateMany({ where: { id: item.id, status: "PENDING" }, data: { status: "SENDING" } })).count === 1;
  if (!claimed) throw new DeferJobError(new Date(Date.now() + 1000));

  let sentSomething = false;
  const lock = await claimLedger(CH, templateId, item.contactId, run.id);
  if (lock.kind === "already_sent") {
    await prisma.manualSendBatchItem.update({
      where: { id: item.id },
      data: { status: "SKIPPED", error: alreadyRunMessage(lock.sentAt, await scheduleTimezone(CH)) },
    });
  } else if (lock.kind === "busy") {
    await prisma.manualSendBatchItem.update({
      where: { id: item.id },
      data: { status: "SKIPPED", error: "Another scheduled run is sending this contact right now. Skipped." },
    });
  } else {
    sentSomething = true;
    const key = scheduledKey(templateId, item.contactId);
    try {
      const outcome = await deliverEmail({ idempotencyKey: key, contactId: item.contactId, source: { type: "manual", templateId } });
      if (outcome.result === "skipped") {
        await setLedger(CH, templateId, item.contactId, { status: "skipped", error: outcome.reason });
        await prisma.manualSendBatchItem.update({ where: { id: item.id }, data: { status: "SKIPPED", error: outcome.reason, emailLogId: outcome.emailLogId } });
      } else if (outcome.result === "duplicate") {
        // The email ledger already has this exact send (the second safety net).
        const log = await prisma.emailLog.findUnique({ where: { id: outcome.emailLogId }, select: { sentAt: true, createdAt: true } });
        const at = log?.sentAt ?? log?.createdAt ?? new Date();
        await setLedger(CH, templateId, item.contactId, { status: "sent", sentAt: at });
        await prisma.manualSendBatchItem.update({
          where: { id: item.id },
          data: { status: "SKIPPED", error: alreadyRunMessage(at, await scheduleTimezone(CH)), emailLogId: outcome.emailLogId },
        });
      } else {
        const now = new Date();
        await setLedger(CH, templateId, item.contactId, { status: "sent", sentAt: now });
        await prisma.manualSendBatchItem.update({ where: { id: item.id }, data: { status: "SENT", sentAt: now, error: null, emailLogId: outcome.emailLogId } });
        // "Remove contact from list after send" (default off): only a send that succeeded archives the contact.
        await archiveEmailContactAfterSend(item.contactId).catch((err) =>
          logger.warn({ contactId: item.contactId, err: err instanceof Error ? err.message : String(err) }, "email archive after send failed"),
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const log = await prisma.emailLog.findUnique({ where: { idempotencyKey: key }, select: { id: true } });
      await setLedger(CH, templateId, item.contactId, { status: "failed", error: message });
      await prisma.manualSendBatchItem.update({
        where: { id: item.id },
        data: { status: "FAILED", error: message.slice(0, 2000), emailLogId: log?.id ?? null },
      });
      logger.warn({ channel: CH, runId: run.id, batchId, itemId: item.id, err: message }, "scheduled email failed — continuing run");
    }
  }

  // A cancel that landed mid-send stops here.
  const fresh = await prisma.manualSendBatch.findUnique({ where: { id: batchId }, select: { status: true } });
  if (fresh?.status !== "RUNNING") {
    await finishScheduledRun(run.id, "cancelled", "Stopped from the Send Queue or by a hard stop");
    return { handled: true, result: { stopped: fresh?.status ?? "gone" } };
  }
  const remaining = await prisma.manualSendBatchItem.count({ where: { batchId, status: "PENDING" } });
  if (remaining === 0) return { handled: true, result: { done: true, run: await finishScheduledRun(run.id, "done", null) } };
  // A limit reached by this email stops now, not after the next gap.
  const limitedAfter = sentSomething ? await emailLimitStop(run, batchId) : null;
  if (limitedAfter) {
    return { handled: true, result: { stopped: limitedAfter.status, run: await finishScheduledRun(run.id, limitedAfter.status, limitedAfter.note) } };
  }

  // The usual random gap after a real send (none after a skip), never past the window's end: the next step at that
  // moment sees the end and stops.
  const gap = sentSomething ? pickDelayMs(batch.minDelaySec, batch.maxDelaySec) : 1000;
  const runAt = new Date(Math.min(Date.now() + gap, run.windowEndAt.getTime()));
  await prisma.manualSendBatch.update({ where: { id: batchId }, data: { nextItemAt: runAt } });
  throw new DeferJobError(runAt);
}
