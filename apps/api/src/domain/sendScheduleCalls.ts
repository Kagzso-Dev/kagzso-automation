// Scheduled sending — AI calls (ENABLE_CALL_SCHEDULE). Shared rules: domain/sendSchedule.ts. One schedule per call
// language (channel calls-en, calls-ta, …), each with its own switch, runs and ledger rows; email and WhatsApp are
// never touched.
//
// A run = a normal AI call run (the same start checks as "Call" on Voicecall Contact: the language's voice backend,
// the flow, one run at a time, the daily call cap, the do-not-call list) of that language's saved customers still
// "Not called", oldest first, with the schedule's gap between calls. Every check of the normal run applies; the
// schedule only adds, before EACH call: stop at the window's end (or when switched off) and the "already called"
// ledger. A call already connected at the end always finishes; the calls not reached are cancelled before dialling,
// which puts those customers back to "Not called", so the next run picks them up.
// "Applied" = the call was placed (answered or not). Busy / failed customers keep that stage and are not called again
// by the schedule unless their stage is set back to "Not called".
// No answer retry (Settings → No answer retry, else AI_CALL_NO_ANSWER_MAX_ATTEMPTS, default 3; 0 = off): a "No answer"
// customer below the limit is pending like a "Not called" one, once the hours between attempts (default 4) have passed
// since its last no-answer. At the limit the call result moves it to "Not interested" (domain/aiCallCustomerSync.ts), which is never
// picked. Same code for every call language.

import type { AiCallRun, Prisma, ScheduledSendRun } from "@prisma/client";
import {
  alreadyRunMessage,
  callLanguageOfChannel,
  SEND_SCHEDULE_CALL_GAP_DEFAULT,
  SEND_SCHEDULE_CALL_GAP_MIN,
  startAiCallsInput,
  type SendScheduleChannel,
  type SendScheduleConfig,
} from "@dispatch/shared";
import { logger } from "../logger.js";
import { prisma } from "../prisma.js";
import { aiCallsConfig } from "../config/aiCalls.js";
import { getNoAnswerRetry, type NoAnswerRetry } from "./aiCallNoAnswerRetry.js";
import { callsCountedTowardDailyCap } from "./aiCalls.js";
import { syncCustomerFromLog } from "./aiCallCustomerSync.js";
import { flowHasIdentityOpening } from "./aiAgents.js";
import { DeferJobError } from "../queue/engine.js";
import {
  checkBeforeItem,
  claimLedger,
  endRunNow,
  finishScheduledRun,
  ledgerFor,
  scheduleTimezone,
  SendScheduleError,
  type ScheduleChannelAdapter,
} from "./sendSchedule.js";

/** AiCallRun.createdById of a run the schedule started: "send-schedule:<scheduled run id>". */
export const SCHEDULE_CREATOR = "send-schedule:";
const PLACED = ["DIALING", "RINGING", "IN_PROGRESS", "COMPLETED"];
const NOT_REACHED = ["FAILED", "NO_ANSWER", "BUSY"];

function languageOf(channel: string) {
  const lang = callLanguageOfChannel(channel as SendScheduleChannel);
  if (!lang) throw new Error(`not a call channel: ${channel}`);
  return lang;
}

/**
 * Who is pending: "Not called", plus (No answer retry on) "No answer" below the attempt limit whose last no-answer is
 * at least the retry gap ago. Also what the "Pending for this template" card counts.
 */
export function pendingStageWhere(retry: NoAnswerRetry, now = new Date()): Prisma.AiCallCustomerWhereInput {
  if (!retry.enabled) return { stage: "NOT_CALLED" };
  return {
    OR: [
      { stage: "NOT_CALLED" },
      {
        stage: "NO_ANSWER",
        noAnswerCount: { lt: retry.maxAttempts },
        OR: [{ lastAttemptAt: null }, { lastAttemptAt: { lte: new Date(now.getTime() - retry.gapMs) } }],
      },
    ],
  };
}

async function notCalledCustomers(channel: string, retry: NoAnswerRetry) {
  return prisma.aiCallCustomer.findMany({
    where: { deletedAt: null, archivedAt: null, language: languageOf(channel), doNotCall: false, ...pendingStageWhere(retry) },
    orderBy: { createdAt: "asc" },
    take: 5000,
    select: { id: true, customerName: true, gender: true, followUpDetail: true, phone: true, stage: true, lastAttemptAt: true },
  });
}

/**
 * No answer retry: a "sent" ledger row for a No answer customer is the call that went unanswered (placed before its
 * last counted no-answer), so it doesn't make the customer "already called". A "sent" row newer than that is a real
 * send and still blocks.
 */
function sentBeforeLastNoAnswer(
  row: { status: string; sentAt: Date | null; updatedAt: Date },
  c: { stage: string; lastAttemptAt: Date | null },
  retry: NoAnswerRetry,
): boolean {
  if (row.status !== "sent" || c.stage !== "NO_ANSWER" || !c.lastAttemptAt || !retry.enabled) return false;
  return (row.sentAt ?? row.updatedAt).getTime() <= c.lastAttemptAt.getTime();
}

/**
 * At dial time (scheduledCallStep), the ledger said "already sent": take the row over for this run when that send was
 * the unanswered call of a No answer customer still below the limit. Conditional on the row as read, so of two runs
 * racing here only one wins. True = this run may call now.
 */
async function reclaimForNoAnswerRetry(sched: ScheduledSendRun, customerId: string): Promise<boolean> {
  const retry = await getNoAnswerRetry();
  if (!retry.enabled) return false;
  const c = await prisma.aiCallCustomer.findUnique({ where: { id: customerId }, select: { noAnswerCount: true, lastAttemptAt: true } });
  if (!c?.lastAttemptAt || c.noAnswerCount < 1 || c.noAnswerCount >= retry.maxAttempts) return false;
  const { count } = await prisma.scheduledSendLedger.updateMany({
    where: { channel: sched.channel, templateId: sched.templateId, contactId: customerId, status: "sent", sentAt: { lte: c.lastAttemptAt } },
    data: { status: "sending", runId: sched.id, error: null },
  });
  return count === 1;
}

/** Not-called customers this schedule may call: never claimed, or claimed before but put back to "Not called". */
async function candidates(channel: string, templateId: string) {
  const retry = await getNoAnswerRetry();
  const customers = await notCalledCustomers(channel, retry);
  const ledger = await ledgerFor(channel, templateId, customers.map((c) => c.id));
  return customers.filter((c) => {
    const row = ledger.get(c.id);
    return !row || row.status === "failed" || row.status === "skipped" || sentBeforeLastNoAnswer(row, c, retry);
  });
}

/** Bring the ledger in line with this run's calls: placed = sent, not reached = failed, never dialled = unclaimed. */
async function syncCallLedger(sched: ScheduledSendRun, callRunId: string): Promise<void> {
  const logs = await prisma.aiCallLog.findMany({ where: { runId: callRunId }, select: { id: true, status: true, startedAt: true } });
  const links = await prisma.aiCallCustomerCall.findMany({ where: { logId: { in: logs.map((l) => l.id) } } });
  const customerOf = new Map(links.map((l) => [l.logId, l.customerId]));
  for (const log of logs) {
    const customerId = customerOf.get(log.id);
    if (!customerId) continue;
    const where = { channel: sched.channel, templateId: sched.templateId, contactId: customerId, runId: sched.id };
    if (PLACED.includes(log.status)) {
      await prisma.scheduledSendLedger.updateMany({ where: { ...where, status: { not: "sent" } }, data: { status: "sent", sentAt: log.startedAt ?? new Date(), error: null } });
    } else if (NOT_REACHED.includes(log.status)) {
      await prisma.scheduledSendLedger.updateMany({ where: { ...where, status: "sending" }, data: { status: "failed", error: log.status } });
    } else if (log.status === "CANCELLED") {
      await prisma.scheduledSendLedger.deleteMany({ where: { ...where, status: "sending" } });
    }
  }
}

/**
 * The average length (s) of this language's last 50 finished calls with a duration, for the card's fit hint.
 * Null when there are none yet (the card then assumes 2 min).
 */
export async function averageCallSeconds(language: string): Promise<number | null> {
  const rows = await prisma.$queryRaw<Array<{ avg: number | string | null }>>`
    SELECT AVG(t.durationSec) AS avg FROM (
      SELECT l.durationSec
      FROM ai_call_customer_calls cc
      JOIN ai_call_customers c ON c.id = cc.customerId
      JOIN ai_call_logs l ON l.id = cc.logId
      WHERE c.language = ${language} AND l.status = 'COMPLETED' AND l.durationSec > 0
      ORDER BY l.startedAt DESC
      LIMIT 50
    ) t`;
  const avg = rows[0]?.avg;
  return avg == null ? null : Math.round(Number(avg));
}

/** The lowest gap a scheduled call run may use: 10 s, or AI_CALLS_MIN_GAP_SEC when that is higher. */
export function callMinGapSeconds(): number {
  return Math.max(SEND_SCHEDULE_CALL_GAP_MIN, aiCallsConfig.minGapSec);
}

export const callScheduleAdapter: ScheduleChannelAdapter = {
  minGapSeconds: callMinGapSeconds,
  maxItemsPerRun: () => aiCallsConfig.maxPerRun,

  async validate(channel, cfg) {
    const lang = languageOf(channel);
    const minGap = callMinGapSeconds();
    if ((cfg.gapSeconds ?? SEND_SCHEDULE_CALL_GAP_DEFAULT) < minGap) {
      throw new SendScheduleError(`Gap between calls must be at least ${minGap} seconds`);
    }
    if (!cfg.templateId && lang !== "en") throw new SendScheduleError("Pick a call flow (AI agent) for this language");
    if (cfg.templateId) {
      const flow = await prisma.callFlow.findUnique({ where: { id: cfg.templateId }, select: { id: true } });
      if (!flow) throw new SendScheduleError("That call flow does not exist any more");
    }
  },

  async start(run: ScheduledSendRun, cfg: SendScheduleConfig) {
    const language = languageOf(run.channel);
    const pending = await candidates(run.channel, run.templateId);
    const gapSeconds = cfg.gapSeconds ?? SEND_SCHEDULE_CALL_GAP_DEFAULT;
    // A schedule saved before the 10 s floor (or with AI_CALLS_MIN_GAP_SEC raised since): never call with a gap the
    // call service refuses. Nothing is claimed, so every customer stays pending; the card says how to fix it.
    const minGap = callMinGapSeconds();
    if (gapSeconds < minGap) {
      return endRunNow(run.id, "not_started", `Not started: Gap between calls must be at least ${minGap} seconds (this schedule has ${gapSeconds} s)`);
    }
    const used = await callsCountedTowardDailyCap();
    const capLeft = aiCallsConfig.dailyCap - used;
    if (pending.length > 0 && capLeft <= 0) return endRunNow(run.id, "not_started", "Not started: daily AI call limit reached");
    // The TIME WINDOW is the main control: everyone pending is queued (oldest added first) and the run calls one by
    // one until the end time stops it (a connected call finishes); whoever wasn't reached goes back to "Not called"
    // for the next run. Only real limits cut the list: "Calls per run" (optional, null = no limit), the server's
    // per-run cap (AI_CALLS_MAX_PER_RUN) and what is left of today's AI call limit.
    const limit = cfg.contactsPerRun ?? null;
    const caps: Array<{ n: number; note: string }> = [
      ...(limit != null ? [{ n: limit, note: `Stopped: call limit reached (${limit} calls per run) — the rest wait for the next run` }] : []),
      { n: aiCallsConfig.maxPerRun, note: `Stopped: the server's per-run cap was reached (AI_CALLS_MAX_PER_RUN = ${aiCallsConfig.maxPerRun}) — the rest wait for the next run` },
      { n: 500, note: "Stopped: 500 calls per run at most — the rest wait for the next run" },
      { n: capLeft, note: "Stopped: today's AI call limit was reached — the rest wait for the next run" },
    ];
    const cap = caps.reduce((a, b) => (b.n < a.n ? b : a));
    const picked = pending.slice(0, cap.n);
    // A limit left customers waiting: once these calls are done the run ends as "Stopped: … limit reached" (its note
    // says which). The end time still stops it first when it comes first.
    const cutByLimit = pending.length > cap.n;
    if (picked.length === 0) return endRunNow(run.id, "nothing_to_do", "No customers waiting to be called");

    const rows = picked.map((c) => ({ customerName: c.customerName, gender: c.gender, followUpDetail: c.followUpDetail, phone: c.phone }));
    const body = startAiCallsInput.parse({
      rows,
      mode: "all",
      gapSeconds,
      maxCalls: picked.length,
      flowId: cfg.templateId,
      language,
    });
    // Same as the Voicecall Contact "Call" button: an AI Agent with the identity opening calls "Not specified" as unknown.
    const neutral = (await flowHasIdentityOpening(cfg.templateId))
      ? new Set(rows.flatMap((r, i) => (r.gender === "unspecified" ? [i] : [])))
      : undefined;
    // Loaded when used: the route module pulls in the whole AI call stack.
    const { planAndStartAiCallRun } = await import("../http/routes/aiCalls.js");
    let out: { status: number; json: Record<string, unknown> };
    try {
      out = await planAndStartAiCallRun(
        body,
        { id: `${SCHEDULE_CREATOR}${run.id}`, email: cfg.savedBy ?? "scheduled sending" },
        picked.map((c) => c.id),
        neutral?.size ? { neutralGenderRows: neutral } : undefined,
      );
    } catch (err) {
      // Another run calling, voice backend unreachable, language switched off, …: nothing was created.
      return endRunNow(run.id, "not_started", `Not started: ${err instanceof Error ? err.message : String(err)}`);
    }
    const callRunId = String(out.json.runId);
    const linked = await prisma.scheduledSendRun.update({
      where: { id: run.id },
      data: { batchId: callRunId, ...(cutByLimit ? { stopReason: "limit", note: cap.note } : {}) },
    });
    logger.info(
      { channel: run.channel, runId: run.id, callRunId, windowEndAt: run.windowEndAt.toISOString(), toCall: picked.length, callsPerRun: limit, waitingForLaterRuns: pending.length - picked.length },
      "scheduled run started",
    );
    return linked;
  },

  async batchState(batchId) {
    const r = await prisma.aiCallRun.findUnique({ where: { id: batchId }, select: { status: true } });
    return r?.status ?? null;
  },

  async closeBatch(run, status, note) {
    if (!run.batchId) return { sent: 0, failed: 0, skipped: 0 };
    if (status.startsWith("stopped_") || status === "failed") {
      // Cancel only the calls not dialled yet; a call in progress is never touched.
      const queued = await prisma.aiCallLog.findMany({ where: { runId: run.batchId, status: "QUEUED" }, select: { id: true } });
      await prisma.aiCallLog.updateMany({
        where: { runId: run.batchId, status: "QUEUED" },
        data: { status: "CANCELLED", error: `${note ?? "Stopped"} — waits for the next scheduled run` },
      });
      for (const l of queued) await syncCustomerFromLog(l.id); // back to "Not called"
      await prisma.aiCallRun.updateMany({ where: { id: run.batchId, status: "RUNNING" }, data: { status: "DONE", nextCallAt: null } });
    }
    await syncCallLedger(run, run.batchId);
    const rows = await prisma.aiCallLog.findMany({ where: { runId: run.batchId }, select: { status: true, error: true } });
    let sent = 0;
    let failed = 0;
    let skipped = 0;
    for (const r of rows) {
      if (r.status === "COMPLETED") sent++;
      else if (NOT_REACHED.includes(r.status)) failed++;
      else if (r.status === "CANCELLED" && !(r.error ?? "").startsWith("Stopped:")) skipped++;
    }
    return { sent, failed, skipped };
  },

  async pendingLeft(run) {
    return (await candidates(run.channel, run.templateId)).length;
  },

  async avgItemSeconds(channel) {
    return averageCallSeconds(languageOf(channel));
  },
};

/**
 * Called by the AI call worker (queue/aiCallRun.ts) before each call of a run the schedule started, while
 * ENABLE_CALL_SCHEDULE is on. A call in flight has already been waited for. { handled: false } = dial as usual.
 */
export async function scheduledCallStep(run: AiCallRun): Promise<{ handled: false } | { handled: true; result: unknown }> {
  const sched = await prisma.scheduledSendRun.findUnique({ where: { id: (run.createdById ?? "").slice(SCHEDULE_CREATOR.length) } });
  if (!sched) return { handled: false };
  if (sched.status !== "running") {
    // Closed elsewhere: dial nothing more.
    const queued = await prisma.aiCallLog.findMany({ where: { runId: run.id, status: "QUEUED" }, select: { id: true } });
    await prisma.aiCallLog.updateMany({ where: { runId: run.id, status: "QUEUED" }, data: { status: "CANCELLED", error: "Stopped: the scheduled run was closed — waits for the next scheduled run" } });
    for (const l of queued) await syncCustomerFromLog(l.id);
    await prisma.aiCallRun.updateMany({ where: { id: run.id, status: "RUNNING" }, data: { status: "DONE", nextCallAt: null } });
    return { handled: true, result: { stopped: `scheduled run ${sched.status}` } };
  }
  await syncCallLedger(sched, run.id);

  // Before EACH call: the window's end and the Enable/Disable switch.
  const stop = await checkBeforeItem(sched);
  if (stop) return { handled: true, result: { stopped: stop.status, run: await finishScheduledRun(sched.id, stop.status, stop.note) } };

  const next = await prisma.aiCallLog.findFirst({ where: { runId: run.id, status: "QUEUED" }, orderBy: { position: "asc" } });
  if (!next) return { handled: false }; // the run finishes as usual; the scheduler closes the scheduled run
  const link = await prisma.aiCallCustomerCall.findUnique({ where: { logId: next.id } });
  if (!link) return { handled: false };

  const lock = await claimLedger(sched.channel, sched.templateId, link.customerId, sched.id);
  if (lock.kind === "ok") return { handled: false };
  if (lock.kind === "already_sent" && (await reclaimForNoAnswerRetry(sched, link.customerId))) return { handled: false };
  const error =
    lock.kind === "already_sent"
      ? alreadyRunMessage(lock.sentAt, await scheduleTimezone(sched.channel))
      : "Another scheduled run is calling this customer right now. Skipped.";
  await prisma.aiCallLog.updateMany({ where: { id: next.id, status: "QUEUED" }, data: { status: "CANCELLED", error } });
  await syncCustomerFromLog(next.id);
  throw new DeferJobError(new Date(Date.now() + 1000));
}

