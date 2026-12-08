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
// Archived contacts (0048) are left out of Total and counted on their own ("<n> archived"). Sent today counts sends,
// not contacts, so a contact archived after today's send still counts.
// Read-only; no migration.

import {
  callLanguageOfChannel,
  SEND_SCHEDULE_DEFAULT_TIMEZONE,
  startOfTodayIn,
  scheduleNextRun,
  type ContactStats,
  type ContactStatsChannel,
} from "@dispatch/shared";
import { isChannelScheduleEnabled } from "../config/sendSchedule.js";
import { prisma } from "../prisma.js";
import { getSendSchedule, pendingForSchedule } from "./sendSchedule.js";
import { emailDailyState } from "./sendScheduleEmail.js";

/**
 * COUNT(*) of the channel's contacts table, with the same base filter as that page's list. archived = false (Total):
 * active contacts only; true: the ones "Remove contact from list after send" archived (migration 0048).
 */
export async function totalContacts(channel: ContactStatsChannel, archived = false): Promise<number> {
  const archivedAt = archived ? { not: null } : null;
  if (channel === "email") return prisma.contact.count({ where: { archivedAt } });
  if (channel === "whatsapp") return prisma.whatsAppContact.count({ where: { archivedAt } });
  const language = callLanguageOfChannel(channel);
  return prisma.aiCallCustomer.count({ where: { deletedAt: null, archivedAt, language: language ?? "en" } });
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

  const [total, archived, sentToday, scheduledSentToday, pending, runs] = await Promise.all([
    totalContacts(channel),
    totalContacts(channel, true),
    sentTodayCount(channel, since),
    prisma.scheduledSendLedger.count({ where: { channel, status: "sent", sentAt: { gte: since } } }),
    schedule ? pendingForSchedule(channel, schedule) : Promise.resolve(null),
    schedule
      ? prisma.scheduledSendRun.findMany({
          where: { channel },
          orderBy: { startedAt: "desc" },
          take: 5,
          select: { status: true, startedAt: true, endedAt: true, note: true, windowEndAt: true },
        })
      : Promise.resolve([]),
  ]);

  // Shared with the schedule card's summary, so the two never disagree.
  const nextRun: ContactStats["nextRun"] = scheduleOn ? scheduleNextRun(schedule, runs, now) : { state: "off", at: null, endsAt: null };

  // Email: the schedule's daily limit today ("Sent today 12 / 50", "Remaining today").
  const daily = channel === "email" && scheduleOn && schedule ? await emailDailyState(schedule, now).catch(() => null) : null;

  return { channel, total, archived, pending, sentToday, scheduledSentToday, timezone, nextRun, daily };
}
