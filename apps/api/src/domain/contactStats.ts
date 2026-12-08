// The Contacts pages' stats bar (GET /api/contacts/stats?channel=…). One channel per call, and every count reads that
// channel's own table only:
//
//   email           contacts               email_logs (sentAt)              its schedule's ledger rows
//   whatsapp        whatsapp_contacts      whatsapp_sends (sentAt)          "
//   calls-<lang>    ai_call_customers      calls placed to that language's   "
//                   (that language, not    customers (ai_call_logs.startedAt
//                   deleted)               via ai_call_customer_calls)
//
// Total is a plain COUNT(*) with the list's base filter only: no search, no status filter, so it never moves with them.
// Read-only; no migration.

import {
  callLanguageOfChannel,
  SEND_SCHEDULE_DEFAULT_TIMEZONE,
  startOfTodayIn,
  upcomingScheduleWindow,
  type ContactStats,
  type ContactStatsChannel,
} from "@dispatch/shared";
import { isChannelScheduleEnabled } from "../config/sendSchedule.js";
import { prisma } from "../prisma.js";
import { getSendSchedule, pendingForSchedule } from "./sendSchedule.js";

/** COUNT(*) of the channel's contacts table, with the same base filter as that page's list. */
export async function totalContacts(channel: ContactStatsChannel): Promise<number> {
  if (channel === "email") return prisma.contact.count();
  if (channel === "whatsapp") return prisma.whatsAppContact.count();
  const language = callLanguageOfChannel(channel);
  return prisma.aiCallCustomer.count({ where: { deletedAt: null, language: language ?? "en" } });
}

/** Sent today on this channel only: emails sent, WhatsApp messages sent, calls placed to this language's customers. */
export async function sentTodayCount(channel: ContactStatsChannel, since: Date): Promise<number> {
  if (channel === "email") return prisma.emailLog.count({ where: { sentAt: { gte: since } } });
  if (channel === "whatsapp") return prisma.whatsAppSend.count({ where: { sentAt: { gte: since } } });
  const language = callLanguageOfChannel(channel) ?? "en";
  const rows = await prisma.$queryRaw<Array<{ n: bigint | number }>>`
    SELECT COUNT(*) AS n
    FROM ai_call_customer_calls cc
    JOIN ai_call_customers c ON c.id = cc.customerId
    JOIN ai_call_logs l ON l.id = cc.logId
    WHERE c.language = ${language} AND l.startedAt >= ${since}`;
  return Number(rows[0]?.n ?? 0);
}

export async function getContactStats(channel: ContactStatsChannel, now = new Date()): Promise<ContactStats> {
  const scheduleOn = isChannelScheduleEnabled(channel);
  const schedule = scheduleOn ? await getSendSchedule(channel) : null;
  const timezone = schedule?.timezone ?? SEND_SCHEDULE_DEFAULT_TIMEZONE;
  const since = startOfTodayIn(timezone, now);

  const [total, sentToday, scheduledSentToday, pending, runs] = await Promise.all([
    totalContacts(channel),
    sentTodayCount(channel, since),
    prisma.scheduledSendLedger.count({ where: { channel, status: "sent", sentAt: { gte: since } } }),
    schedule ? pendingForSchedule(channel, schedule) : Promise.resolve(null),
    schedule
      ? prisma.scheduledSendRun.findMany({
          where: { channel },
          orderBy: { startedAt: "desc" },
          take: 5,
          select: { status: true, startedAt: true, windowEndAt: true },
        })
      : Promise.resolve([]),
  ]);

  let nextRun: ContactStats["nextRun"];
  const running = runs.find((r) => r.status === "running");
  if (!scheduleOn) nextRun = { state: "off", at: null, endsAt: null };
  else if (!schedule) nextRun = { state: "none", at: null, endsAt: null };
  else if (running) nextRun = { state: "running", at: null, endsAt: running.windowEndAt.toISOString() };
  else if (!schedule.enabled) nextRun = { state: "paused", at: null, endsAt: null };
  else {
    const w = upcomingScheduleWindow(schedule, runs, now);
    if (!w) nextRun = { state: "never", at: null, endsAt: null };
    else if (w.openNow) nextRun = { state: "open_now", at: w.start.toISOString(), endsAt: w.end.toISOString() };
    else nextRun = { state: "scheduled", at: w.start.toISOString(), endsAt: w.end.toISOString() };
  }

  return { channel, total, pending, sentToday, scheduledSentToday, timezone, nextRun };
}
