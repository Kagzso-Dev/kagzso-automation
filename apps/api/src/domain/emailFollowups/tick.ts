// Email follow-ups — the worker's part, inside the 15 s tick of Interested leads:
//   1. prepare   a row for each newly read interested call: "new", or "manual_check" with the reason
//   2. follow    emails handed to the queue: sent / failed, then delivered / opened / bounced
//   3. schedule  emails whose time came, every rule checked again
//   4. auto      only while a person turned it ON: ONE email per tick, with the gap, in the sending hours, up to the daily
//                limit; only a clear industry the AI read on the call, whose switch is on, or an unclear one while the
//                default message is ON for it (0065); test mode → test addresses only
// Three automatic emails failing in a row turn it OFF. A claim without a queue batch after 10 minutes (the worker
// stopped mid-way) is never sent again by itself: Manual Check.

import type { InterestedLead, InterestedLeadEmail, InterestedLeadSettings } from "@prisma/client";
import { AUTO_CLAIM_STALE_MS, AUTO_MAX_AGE_MS, EMAIL_DUE_BATCH, EMAIL_FAILURE_PAUSE, RESULT_FOLLOW_MS, SCHEDULE_LATE_MS } from "../../config/interestedLeads.js";
import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import { defaultOff, defaultOnSince } from "../callFollowups/defaults.js";
import { NOT_SENT, TEST_MODE } from "../interestedLeads/autoSkip.js";
import { emailTestSkip, noteEarlier, noteNotSent } from "../interestedLeads/autoTimeline.js";
import { deps } from "../interestedLeads/deps.js";
import { EMAIL_OFF_BY_ITSELF, noteHeld, trackedHold, trackHold, type HoldCode } from "../interestedLeads/holds.js";
import { windowState } from "../interestedLeads/rules.js";
import { getSettings, logEvent } from "../interestedLeads/store.js";
import { autoEmailsToday, claimEmail, EMAIL_TEST_REASON, emailAllowlistOf, evaluateEmail, handOver, prepareEmailRows, type Claimed } from "./service.js";

let lastFollow = 0;
const FOLLOW_MS = 5 * 60_000;
/** Tests only. */
export const resetEmailTick = () => void (lastFollow = 0);

export async function emailTick(now: Date): Promise<{ sent: number; held: string | null }> {
  await prepareEmailRows();
  await followEmails(now);
  const sent = await runDueEmails(now);
  const auto = await autoEmails(now);
  return { sent: sent + auto.sent, held: auto.held };
}

/* ------------------------------------------------------------------ results */

const LOG_RESULT: Record<string, string> = { DELIVERED: "delivered", OPENED: "opened", CLICKED: "clicked", BOUNCED: "bounced", COMPLAINED: "complained", FAILED: "failed" };

async function followEmails(now: Date) {
  const full = now.getTime() - lastFollow >= FOLLOW_MS;
  if (full) lastFollow = now.getTime();
  const rows = await prisma.interestedLeadEmail.findMany({
    where: full ? { OR: [{ status: "sending" }, { status: "sent", sentAt: { gte: new Date(now.getTime() - RESULT_FOLLOW_MS) } }] } : { status: "sending" },
    orderBy: { claimedAt: "desc" },
    take: 500,
  });
  for (const r of rows) {
    if (r.batchId) await followOne(r, now);
    else if (r.status === "sending" && (r.claimedAt?.getTime() ?? 0) < now.getTime() - AUTO_CLAIM_STALE_MS) {
      const reason = "The send was interrupted: check before sending again";
      const { count } = await prisma.interestedLeadEmail.updateMany({ where: { id: r.id, status: "sending", batchId: null }, data: { status: "manual_check", reason } });
      if (count && r.sentVia === "auto") await noteNotSent("email", r.leadId, reason, r.defaultUsed);
    }
  }
}

async function followOne(r: InterestedLeadEmail, now: Date) {
  const item = await prisma.manualSendBatchItem.findFirst({ where: { batchId: r.batchId!, contactId: r.contactId! }, select: { status: true, error: true, sentAt: true, emailLogId: true } });
  if (!item || item.status === "PENDING" || item.status === "SENDING") return;
  if (item.status !== "SENT") {
    if (r.status !== "sending") return;
    const reason = (item.error ?? "The email was not sent").slice(0, 300);
    await prisma.interestedLeadEmail.update({ where: { id: r.id }, data: { status: "failed", result: "failed", resultAt: now, reason } });
    if (r.sentVia === "auto") await noteNotSent("email", r.leadId, reason, r.defaultUsed);
    return;
  }
  const log = item.emailLogId ? await prisma.emailLog.findUnique({ where: { id: item.emailLogId }, select: { status: true } }) : null;
  const result = (log && LOG_RESULT[log.status]) || "sent";
  if (r.status !== "sent" || r.result !== result) await prisma.interestedLeadEmail.update({ where: { id: r.id }, data: { status: "sent", sentAt: r.sentAt ?? item.sentAt ?? now, result, resultAt: now, reason: null } });
}

/* ------------------------------------------------------------------ scheduled by a person */

async function runDueEmails(now: Date): Promise<number> {
  const due = await prisma.interestedLeadEmail.findMany({ where: { status: "scheduled", scheduledAt: { lte: now } }, orderBy: { scheduledAt: "asc" }, take: EMAIL_DUE_BATCH });
  if (!due.length) return 0;
  const s = await getSettings();
  const claimed: Claimed[] = [];
  const addresses = new Set<string>();
  for (const row of due) {
    const back = (reason: string) =>
      prisma.interestedLeadEmail.updateMany({ where: { id: row.id, status: "scheduled" }, data: { status: "manual_check", scheduledAt: null, scheduledByEmail: null, templateId: null, reason: `Not sent: ${reason}`.slice(0, 300) } });
    if (now.getTime() - row.scheduledAt!.getTime() > SCHEDULE_LATE_MS) {
      await back("it could not go out at its time and waited too long. Check it and send again.");
      continue;
    }
    const lead = await prisma.interestedLead.findUnique({ where: { id: row.leadId } });
    const e = lead && (await evaluateEmail(lead, row, s, { from: ["scheduled"], templateId: row.templateId }));
    if (!lead || !e || e.blocks[0] || addresses.has(e.email!)) {
      await back(e?.blocks[0]?.reason ?? (lead ? "another customer with the same email address was scheduled too." : "the lead is gone."));
      continue;
    }
    const c = await claimEmail(lead, row, e, { via: "manual", from: ["scheduled"], byEmail: row.scheduledByEmail, now, scheduledAt: row.scheduledAt! });
    if (!c) continue; // cancelled or moved meanwhile
    addresses.add(e.email!);
    claimed.push(c);
  }
  const failed = await handOver(claimed);
  return claimed.length - failed.length;
}

/* ------------------------------------------------------------------ automatic */

async function autoEmails(now: Date): Promise<{ sent: number; held: string | null }> {
  const no = (held: string | null) => ({ sent: 0, held });
  const s = await getSettings();
  if (!s.emailAutoEnabled || !s.emailAutoFromAt) {
    await trackHold("email", null);
    return no(null);
  }
  if (await failuresInARow(s.emailAutoFromAt)) {
    await prisma.interestedLeadSettings.updateMany({ where: { id: s.id, emailAutoEnabled: true }, data: { emailAutoEnabled: false } });
    await logEvent({ type: "email_auto", oldValue: "on", newValue: "off", detail: `${EMAIL_OFF_BY_ITSELF}: the last ${EMAIL_FAILURE_PAUSE} automatic emails all failed` });
    await trackHold("email", null);
    logger.warn("email follow-ups: automatic email turned OFF — the last emails all failed");
    return no("Turned off: the last automatic emails all failed");
  }
  const industries = (await prisma.followUpIndustry.findMany({ where: { emailAutoSend: true }, select: { id: true } })).map((i) => i.id);
  const unclearFrom = defaultOnSince(s, "email", "unclear");
  // Held while emails wait: said once in the log and once on each of them (holds.ts), not on every tick.
  const held = async (code: HoldCode, why: string) => {
    const waiting = [...(await autoRows(s, now, code === "no_industry" ? null : industries)).byId.keys()];
    const hold = await trackHold("email", waiting.length ? { code } : null, s.emailAutoFromAt);
    await noteHeld("email", hold, code === "no_industry" ? await notYetSaid(waiting) : waiting.slice(0, HELD_NOTE_MAX));
    return no(why);
  };
  if (s.emailNextAutoSendAt && s.emailNextAutoSendAt > now) return held("gap", "Waiting for the gap between emails");
  if (!windowState({ startTime: s.startTime, endTime: s.endTime, timezone: s.timezone, startDate: null, endDate: null }, now).open) return held("hours", "Outside the sending hours");
  if ((await autoEmailsToday(s, now)) >= s.emailAutoDailyCap) return held("cap", "Today's limit is reached");
  if (!industries.length && !unclearFrom) return held("no_industry", "No industry is switched on for automatic email");

  const { rows, byId } = await autoRows(s, now, industries);
  // The gap is one hold from the first email that waits for it to the last: a send in between does not end it.
  if (!byId.size || trackedHold("email")?.code !== "gap") await trackHold("email", null);
  const allow = emailAllowlistOf(s);
  for (const row of rows) {
    const lead = byId.get(row.leadId);
    if (!lead) continue;
    const e = await evaluateEmail(lead, row, s, { from: [row.status], auto: true });
    const problem = e.blocks[0] ?? e.warnings[0];
    if (problem) {
      const { count } = await prisma.interestedLeadEmail.updateMany({ where: { id: row.id, status: row.status }, data: { status: "manual_check", defaultUsed: null, reason: problem.reason.slice(0, 300) } });
      if (count) await noteNotSent("email", lead.id, problem.reason, e.defaultUsed, emailTestSkip(s, e.email));
      continue;
    }
    if (s.emailTestMode && !allow.includes(e.email!)) {
      const { count } = await prisma.interestedLeadEmail.updateMany({ where: { id: row.id, status: row.status }, data: { result: "test_skipped", reason: EMAIL_TEST_REASON } });
      if (count) await noteNotSent("email", lead.id, null, e.defaultUsed, TEST_MODE);
      continue;
    }
    // Read again right before the claim: OFF applies at once.
    if (!(await getSettings()).emailAutoEnabled) return no("Turned off");
    const c = await claimEmail(lead, row, e, { via: "auto", from: [row.status], byEmail: null, now });
    if (!c) continue;
    const gap = s.gapMinSec + deps().rand() * Math.max(0, s.gapMaxSec - s.gapMinSec);
    await prisma.interestedLeadSettings.update({ where: { id: s.id }, data: { emailNextAutoSendAt: new Date(now.getTime() + gap * 1000) } });
    const failed = await handOver([c]);
    if (failed.length) {
      await noteNotSent("email", lead.id, failed[0]!.error, e.defaultUsed);
      return no(failed[0]!.error);
    }
    await logEvent({ type: "email_auto_sent", leadId: lead.id, newValue: e.templateName, detail: `${lead.field ?? "industry"}${e.defaultUsed ? `, default message (${e.defaultUsed})` : e.generic ? ", Generic template" : ""}${s.emailTestMode ? "; test mode" : ""}` });
    await noteEarlier("email", lead, (await prisma.interestedLeadEmail.findUnique({ where: { id: row.id }, select: { batchId: true } }).catch(() => null))?.batchId ?? null);
    return { sent: 1, held: null };
  }
  return no(null);
}

/** Most leads that get a note for one hold in one tick. */
const HELD_NOTE_MAX = 500;

/** The leads whose Timeline does not say yet that the switch of their industry is off. */
async function notYetSaid(leadIds: string[]): Promise<string[]> {
  const said = await prisma.interestedLeadEvent.findMany({ where: { leadId: { in: leadIds }, type: NOT_SENT.email, oldValue: "industry_off" }, select: { leadId: true } });
  return leadIds.filter((id) => !said.some((e) => e.leadId === id)).slice(0, HELD_NOTE_MAX);
}

/** The emails that wait for automatic sending, oldest first, and the leads of those that may go (`industries` null: any clear industry). */
async function autoRows(s: InterestedLeadSettings, now: Date, industries: string[] | null): Promise<{ rows: InterestedLeadEmail[]; byId: Map<string, InterestedLead> }> {
  const unclearFrom = defaultOnSince(s, "email", "unclear");
  const from = new Date(Math.max(s.emailAutoFromAt?.getTime() ?? now.getTime(), now.getTime() - AUTO_MAX_AGE_MS));
  const rows = await prisma.interestedLeadEmail.findMany({ where: { OR: [{ status: "new" }, ...(unclearFrom ? [{ status: "manual_check", defaultUsed: "unclear", attempts: 0 }] : [])], result: null, createdAt: { gte: from } }, orderBy: { createdAt: "asc" }, take: 1000 });
  if (!rows.length) return { rows, byId: new Map() };
  const leads = await prisma.interestedLead.findMany({
    // Only an industry the customer said clearly (the AI's verdict), or an unclear one for the default message; one a
    // person chose waits for that person's Send.
    where: { id: { in: rows.map((r) => r.leadId) }, deletedAt: null, interested: true, stage: null, industryConfirmed: { not: null }, industryConfirmedByEmail: null, analysedAt: { gte: from } },
  });
  const mayGo = (l: InterestedLead) => (l.industryConfirmed ? !!l.industryId && (!industries || industries.includes(l.industryId)) : defaultOff(s, "email", "unclear", l) === null);
  return { rows, byId: new Map(leads.filter(mayGo).map((l) => [l.id, l])) };
}

async function failuresInARow(since: Date): Promise<boolean> {
  const last = await prisma.interestedLeadEmail.findMany({
    where: { sentVia: "auto", claimedAt: { gte: since }, status: { in: ["sent", "failed"] } },
    orderBy: { claimedAt: "desc" },
    take: EMAIL_FAILURE_PAUSE,
    select: { status: true },
  });
  return last.length >= EMAIL_FAILURE_PAUSE && last.every((r) => r.status === "failed");
}
