// WhatsApp follow-ups: "Send selected" and "Schedule selected" (migration 0063). A person picks leads (each with its own
// industry's template) and sends them now or at a time. The leads become "scheduled"; the worker (interestedLeadsTick)
// hands them over one at a time with the same random gap Full auto uses, through sendFollowUp: EVERY check of a single
// send runs again right before each message (consent, opt-outs, approval, duplicates, sending hours, the daily cap).
//
// Outside the sending hours, at today's cap, or with Meta unreachable the rest simply waits; longer than SCHEDULE_LATE_MS
// after its time, or refused for any other reason, a lead goes back to Needs review with that reason. Nothing is
// scheduled that a person could not send now (apart from the hours and the cap), and never a Manual Check lead.

import type { InterestedLeadSettings } from "@prisma/client";
import { BULK_SEND_MAX, SCHEDULE_LATE_MS, SCHEDULE_MAX_AHEAD_MS, SCHEDULE_SCAN } from "../../config/interestedLeads.js";
import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import { deps } from "../interestedLeads/deps.js";
import { windowState } from "../interestedLeads/rules.js";
import { getSettings, InterestedLeadsError, logEvent, type Actor } from "../interestedLeads/store.js";
import type { Block, BlockCode } from "./rules.js";
import { evaluate, SENDABLE, sendFollowUp, sentTodayCount } from "./send.js";

/** Rules that only mean "not yet". */
const TIME_RULES: readonly BlockCode[] = ["outside_window", "cap_reached"];

export interface BulkItem {
  leadId: string;
  copyId?: string | null;
  listingId?: string | null;
}
export interface BulkResult {
  id: string;
  ok: boolean;
  error?: string;
  code?: string;
}

const windowOf = (s: InterestedLeadSettings, at: Date) => windowState({ startTime: s.startTime, endTime: s.endTime, timezone: s.timezone, startDate: null, endDate: null }, at);

/** The time a person picked, checked (both channels use it); null = now. */
export function checkedTime(at: Date | null, now: Date): Date {
  if (!at) return now;
  if (Number.isNaN(at.getTime())) throw new InterestedLeadsError(400, "Pick a valid date and time.", { scheduledAt: "invalid" });
  if (at.getTime() < now.getTime() - 60_000) throw new InterestedLeadsError(400, "Pick a time in the future.", { scheduledAt: "past" });
  if (at.getTime() > now.getTime() + SCHEDULE_MAX_AHEAD_MS) throw new InterestedLeadsError(400, "Pick a time within the next 60 days.", { scheduledAt: "too_far" });
  return at;
}

/** The picked rows, each once, within the limit. */
export function checkedItems<T extends { leadId: string }>(items: T[]): T[] {
  const unique = [...new Map(items.map((i) => [i.leadId, i])).values()];
  if (!unique.length) throw new InterestedLeadsError(400, "Pick at least one lead.");
  if (unique.length > BULK_SEND_MAX) throw new InterestedLeadsError(400, `At most ${BULK_SEND_MAX} leads at a time.`, { max: BULK_SEND_MAX });
  return unique;
}

/** Send these leads now (at null) or at a time. Each lead is accepted or refused on its own, with the reason. */
export async function scheduleFollowUps(input: { items: BulkItem[]; at: Date | null }, actor: Actor, now = new Date()) {
  const items = checkedItems(input.items);
  const at = checkedTime(input.at, now);
  const s = await getSettings();
  if (!windowOf(s, at).open)
    throw new InterestedLeadsError(400, `WhatsApp follow-ups go out only from ${s.startTime} to ${s.endTime} (${s.timezone}). ${input.at ? "Pick a time inside those hours." : "Schedule them for a time inside those hours."}`, { scheduledAt: "outside_window" });
  const dnc = await deps().doNotCallPhones();
  const sentToday = await sentTodayCount(s, now);
  const results: BulkResult[] = [];
  for (const i of items) results.push(await scheduleOne(i, { s, at, actor, now, dnc, sentToday }));
  const accepted = results.filter((r) => r.ok).length;
  if (accepted)
    await logEvent({ type: "scheduled", newValue: `${accepted} lead(s)`, detail: `WhatsApp: ${accepted} of ${items.length} picked lead(s) ${input.at ? `scheduled for ${at.toISOString()}` : "to send now, one at a time"}`, actor });
  return { accepted, refused: results.length - accepted, at, results };
}

async function scheduleOne(i: BulkItem, o: { s: InterestedLeadSettings; at: Date; actor: Actor; now: Date; dnc: Set<string>; sentToday: number }): Promise<BulkResult> {
  const no = (error: string, code = "refused"): BulkResult => ({ id: i.leadId, ok: false, error, code });
  const lead = await prisma.interestedLead.findUnique({ where: { id: i.leadId } });
  if (!lead) return no("Lead not found", "not_found");
  if (lead.deletedAt) return no("This lead was deleted.", "lead_deleted");
  try {
    const e = await evaluate(lead, i, { s: o.s, fresh: false, actor: o.actor, now: o.now, sentToday: o.sentToday, dnc: o.dnc });
    const block = e.blocks.find((b) => !TIME_RULES.includes(b.code));
    if (block) return no(block.reason, block.code);
    const { count } = await prisma.interestedLead.updateMany({
      where: { id: lead.id, deletedAt: null, status: { in: SENDABLE } },
      data: { status: "scheduled", scheduledAt: o.at, scheduledByEmail: o.actor.email, copyId: e.copy!.id, listingId: e.listing?.id ?? null, reason: null },
    });
    return count ? { id: lead.id, ok: true } : no("This lead changed meanwhile: reload and try again.", "changed");
  } catch (err) {
    if (err instanceof InterestedLeadsError) return no(err.message);
    throw err;
  }
}

/** Back to a person: never to "new", where Full auto could pick it up. */
async function release(where: { id?: string | { in: string[] } }, reason: string): Promise<number> {
  const { count } = await prisma.interestedLead.updateMany({
    where: { ...where, status: "scheduled" },
    data: { status: "needs_review", scheduledAt: null, scheduledByEmail: null, reason: reason.slice(0, 300) },
  });
  return count;
}

/** "Cancel schedule" on the picked leads. One the worker already took is not cancelled. */
export async function cancelSchedules(ids: string[], actor: Actor): Promise<{ cancelled: number }> {
  const unique = checkedItems(ids.map((leadId) => ({ leadId }))).map((i) => i.leadId);
  const cancelled = await release({ id: { in: unique } }, `Schedule cancelled by ${actor.email}`);
  if (cancelled) await logEvent({ type: "schedule_cancelled", newValue: `${cancelled} lead(s)`, detail: "WhatsApp", actor });
  return { cancelled };
}

/** The worker's part: at most ONE message per tick, with the gap. Returns what was sent and why the rest waits. */
export async function runDueFollowUps(now: Date): Promise<{ sent: number; held: string | null }> {
  const due = await prisma.interestedLead.findMany({
    where: { status: "scheduled", deletedAt: null, scheduledAt: { lte: now } },
    orderBy: [{ scheduledAt: "asc" }, { createdAt: "asc" }],
    take: SCHEDULE_SCAN,
  });
  for (const lead of due) {
    if (now.getTime() - lead.scheduledAt!.getTime() > SCHEDULE_LATE_MS) {
      await release({ id: lead.id }, "Not sent: it could not go out at its time and waited too long. Check it and send again.");
      continue;
    }
    const s = await getSettings();
    if (s.nextAutoSendAt && s.nextAutoSendAt > now) return { sent: 0, held: "Waiting for the gap between messages" };
    try {
      await sendFollowUp(lead.id, { copyId: lead.copyId, listingId: lead.listingId }, { id: "", email: lead.scheduledByEmail ?? "" }, { scheduledAt: lead.scheduledAt!, now });
    } catch (err) {
      if (!(err instanceof InterestedLeadsError)) throw err;
      const d = err.details as { blocks?: Block[]; metaUnreachable?: boolean } | undefined;
      // Not yet (the hours, today's cap), or Meta can't be asked right now: this one and the rest wait.
      if (d?.blocks?.every((b) => TIME_RULES.includes(b.code) || (d.metaUnreachable && b.code === "template_not_approved"))) return { sent: 0, held: d.blocks[0]!.reason };
      // Refused by a rule: back to a person with the reason. (A queue error already marked the lead failed.)
      await release({ id: lead.id }, err.message);
      logger.info({ leadId: lead.id, reason: err.message }, "call follow-ups: a scheduled message was not sent");
      continue;
    }
    const gap = s.gapMinSec + deps().rand() * Math.max(0, s.gapMaxSec - s.gapMinSec);
    await prisma.interestedLeadSettings.update({ where: { id: s.id }, data: { nextAutoSendAt: new Date(now.getTime() + gap * 1000) } });
    return { sent: 1, held: null };
  }
  return { sent: 0, held: null };
}
