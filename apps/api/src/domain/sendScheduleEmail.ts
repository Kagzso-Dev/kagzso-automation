// Scheduled sending — email (ENABLE_SEND_SCHEDULE). Shared rules: domain/sendSchedule.ts.
// A run = a normal email drip batch (manual_send_batches) of the chosen list's contacts that have not had the chosen
// template from the schedule yet, oldest upload first, with the usual random gaps (Settings → Bulk send pacing).

import type { ScheduledSendRun } from "@prisma/client";
import { alreadyRunMessage, windowLengthMinutes, type SendScheduleConfig } from "@dispatch/shared";
import { logger } from "../logger.js";
import { prisma } from "../prisma.js";
import { deliverEmail } from "./delivery.js";
import { getBulkSendDelays } from "./settings.js";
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

async function listMembers(listId: string): Promise<Member[]> {
  const rows = await prisma.listMembership.findMany({
    where: { listId, contact: { status: "ACTIVE" } },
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

async function sendableReason(contactId: string, email: string): Promise<string | null> {
  if (await isSuppressed(contactId)) return "contact is unsubscribed, bounced or complained";
  if (!(await isEmailDomainAllowed(email))) return domainSkipText(email);
  return null;
}

export const emailScheduleAdapter: ScheduleChannelAdapter = {
  async validate(_channel, cfg) {
    if (!cfg.templateId) throw new SendScheduleError("Pick an email template");
    if (!cfg.listId) throw new SendScheduleError("Pick a list");
    const [template, list] = await Promise.all([
      prisma.template.findUnique({ where: { id: cfg.templateId }, select: { id: true } }),
      prisma.list.findUnique({ where: { id: cfg.listId }, select: { id: true } }),
    ]);
    if (!template) throw new SendScheduleError("That email template does not exist any more");
    if (!list) throw new SendScheduleError("That list does not exist any more");
  },

  async start(run: ScheduledSendRun, cfg: SendScheduleConfig, lastRunAt: Date | null) {
    const templateId = cfg.templateId!;
    const listId = cfg.listId!;
    const [template, list] = await Promise.all([
      prisma.template.findUnique({ where: { id: templateId }, select: { id: true } }),
      prisma.list.findUnique({ where: { id: listId }, select: { id: true } }),
    ]);
    if (!template || !list) {
      return endRunNow(run.id, "failed", template ? "The list was deleted — save the schedule again" : "The email template was deleted — save the schedule again");
    }

    const members = await listMembers(listId);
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
    if (items.length === 0) return endRunNow(run.id, "nothing_to_do", "No new contacts in the list");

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
    if (!run.listId) return 0;
    const members = await listMembers(run.listId);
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

  // The usual random gap after a real send (none after a skip), never past the window's end: the next step at that
  // moment sees the end and stops.
  const gap = sentSomething ? pickDelayMs(batch.minDelaySec, batch.maxDelaySec) : 1000;
  const runAt = new Date(Math.min(Date.now() + gap, run.windowEndAt.getTime()));
  await prisma.manualSendBatch.update({ where: { id: batchId }, data: { nextItemAt: runAt } });
  throw new DeferJobError(runAt);
}
