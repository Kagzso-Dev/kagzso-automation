// Interested leads, Phase D — the "Auto-sent" review tab: every lead Full auto picked (interested_leads_auto), what it
// decided and why, the message's result, and a person's feedback ("Good", "Wrong lead", "Add to opt-out"). Read by
// ADMIN and EDITOR; the number is masked unless the reader is an admin (list and CSV alike). Feedback "Wrong lead" and
// "Add to opt-out" are the existing lead actions (contacts.ts), recorded on the row too so the warnings and the opt-out
// pause see them.

import { maskPhone, startOfTodayIn } from "@dispatch/shared";
import type { InterestedLeadAuto, Prisma } from "@prisma/client";
import { OPT_OUT_PAUSE_MIN_SENDS } from "../../config/interestedLeads.js";
import { prisma } from "../../prisma.js";
import { AUTO_STATES, type AutoState } from "./autoSend.js";
import { addLeadToOptOut, markWrongLead } from "./contacts.js";
import { getSettings, InterestedLeadsError, leadIdsForSearch, logEvent, type Actor } from "./store.js";

export const AUTO_FEEDBACK = ["good", "wrong_lead", "opted_out"] as const;
export type AutoFeedback = (typeof AUTO_FEEDBACK)[number];

/** A false-positive share (Wrong lead of auto-sent) at or above this, with at least WARN_MIN_SENT sent, is warned about. */
export const FP_WARN_PCT = 5;
export const WARN_MIN_SENT = 10;

export interface AutoFilters {
  state?: AutoState;
  from?: string;
  to?: string;
  /** The search box: the lead's name, phone or business (store.leadSearchWhere). The list only; the CSV ignores it. */
  search?: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function whereOf(f: AutoFilters): Prisma.InterestedLeadAutoWhereInput {
  const w: Prisma.InterestedLeadAutoWhereInput = {};
  if (f.state && (AUTO_STATES as readonly string[]).includes(f.state)) w.state = f.state;
  const range: Prisma.DateTimeFilter = {};
  if (f.from && DATE_RE.test(f.from)) range.gte = new Date(`${f.from}T00:00:00.000Z`);
  if (f.to && DATE_RE.test(f.to)) range.lte = new Date(`${f.to}T23:59:59.999Z`);
  if (range.gte || range.lte) w.claimedAt = range;
  return w;
}

async function rowsView(rows: InterestedLeadAuto[], admin: boolean) {
  const leadIds = rows.map((r) => r.leadId);
  const ids = (k: "industryId" | "copyId" | "listingId") => [...new Set(rows.map((r) => r[k]).filter((x): x is string => !!x))];
  const [leads, industries, copies, listings, sends] = await Promise.all([
    leadIds.length ? prisma.interestedLead.findMany({ where: { id: { in: leadIds } } }) : [],
    ids("industryId").length ? prisma.followUpIndustry.findMany({ where: { id: { in: ids("industryId") } }, select: { id: true, name: true } }) : [],
    ids("copyId").length ? prisma.followUpTemplateCopy.findMany({ where: { id: { in: ids("copyId") } }, select: { id: true, name: true } }) : [],
    ids("listingId").length ? prisma.followUpListing.findMany({ where: { id: { in: ids("listingId") } }, select: { id: true, title: true } }) : [],
    rows.some((r) => r.sendId) ? prisma.interestedLeadSend.findMany({ where: { id: { in: rows.map((r) => r.sendId).filter((x): x is string => !!x) } } }) : [],
  ]);
  const by = <T extends { id: string }>(list: T[]) => new Map(list.map((x) => [x.id, x]));
  const L = by(leads);
  const I = by(industries);
  const C = by(copies);
  const Li = by(listings);
  const S = by(sends);
  return rows.map((r) => {
    const lead = L.get(r.leadId);
    const send = r.sendId ? S.get(r.sendId) : undefined;
    const number = lead ? (lead.waPhone ? `+${lead.waPhone}` : lead.phone) : null;
    return {
      id: r.id,
      leadId: r.leadId,
      claimedAt: r.claimedAt,
      finishedAt: r.finishedAt,
      state: r.state,
      code: r.code,
      reason: r.reason,
      waitUntil: r.waitUntil,
      testMode: r.testMode,
      customerName: lead?.customerName ?? null,
      phone: number ? (admin ? number : maskPhone(number)) : null,
      language: r.language,
      industry: r.industryId ? (I.get(r.industryId)?.name ?? null) : null,
      template: r.copyId ? (C.get(r.copyId)?.name ?? null) : null,
      listing: r.listingId ? (Li.get(r.listingId)?.title ?? null) : null,
      confidence: r.confidence,
      threshold: r.threshold,
      sendStatus: send?.status ?? null,
      result: lead?.result ?? null,
      leadStatus: lead?.status ?? null,
      wrongLead: !!lead?.wrongLeadAt,
      feedback: r.feedback,
      feedbackByEmail: r.feedbackByEmail,
      feedbackAt: r.feedbackAt,
    };
  });
}

/** The counters and warnings above the list. */
export async function autoSummary(now = new Date()) {
  const s = await getSettings();
  const today = startOfTodayIn(s.timezone, now);
  const day = new Date(now.getTime() - 24 * 3_600_000);
  const countState = (state: AutoState, gte?: Date) => prisma.interestedLeadAuto.count({ where: { state, ...(gte ? { claimedAt: { gte } } : {}) } });
  const [sentToday, testSkippedToday, reviewToday, waiting, failedToday, interrupted, sentAll, wrongAll, sends24, opted24] = await Promise.all([
    countState("sent", today),
    countState("test_skipped", today),
    countState("review", today),
    countState("waiting"),
    countState("failed", today),
    countState("interrupted"),
    prisma.interestedLeadAuto.count({ where: { state: "sent" } }),
    prisma.interestedLeadAuto.count({ where: { state: "sent", feedback: "wrong_lead" } }),
    prisma.interestedLeadSend.count({ where: { via: "auto", createdAt: { gte: day }, status: { not: "cancelled" } } }),
    prisma.interestedLeadSend.count({ where: { via: "auto", createdAt: { gte: day }, status: { not: "cancelled" }, optedOutAt: { not: null } } }),
  ]);
  const fpPct = sentAll ? (wrongAll / sentAll) * 100 : 0;
  const optPct = sends24 ? (opted24 / sends24) * 100 : 0;
  const warnings: string[] = [];
  if (sentAll >= WARN_MIN_SENT && fpPct >= FP_WARN_PCT) warnings.push(`${fpPct.toFixed(1)}% of auto-sent leads were marked Wrong lead (${wrongAll} of ${sentAll}).`);
  if (sends24 >= WARN_MIN_SENT && optPct >= s.optOutPausePct / 2)
    warnings.push(
      `${optPct.toFixed(1)}% of auto messages in the last 24 h opted out (${opted24} of ${sends24}); Full auto pauses above ${s.optOutPausePct}% once ${OPT_OUT_PAUSE_MIN_SENDS} were sent.`,
    );
  if (s.pausedAt) warnings.unshift(`Full auto is PAUSED: ${s.pausedReason ?? ""}`);
  return {
    today: { sent: sentToday, testSkipped: testSkippedToday, review: reviewToday, failed: failedToday },
    waiting,
    interrupted,
    autoDailyCap: s.autoDailyCap,
    testMode: s.testMode,
    paused: s.pausedAt ? { at: s.pausedAt, reason: s.pausedReason, byEmail: s.pausedByEmail } : null,
    falsePositive: { pct: fpPct, wrongLead: wrongAll, sent: sentAll },
    optOut24h: { pct: optPct, optedOut: opted24, sent: sends24 },
    warnings,
  };
}

export async function listAuto(f: AutoFilters, page: number, pageSize: number, admin: boolean) {
  const found = await leadIdsForSearch(f.search);
  const where: Prisma.InterestedLeadAutoWhereInput = found ? { AND: [whereOf(f), { leadId: { in: found } }] } : whereOf(f);
  const [total, rows] = await Promise.all([
    prisma.interestedLeadAuto.count({ where }),
    prisma.interestedLeadAuto.findMany({ where, orderBy: [{ claimedAt: "desc" }, { id: "desc" }], skip: (page - 1) * pageSize, take: pageSize }),
  ]);
  return { total, items: await rowsView(rows, admin), summary: await autoSummary() };
}

const csvCell = (v: unknown) => {
  const t = v instanceof Date ? v.toISOString() : v === null || v === undefined ? "" : String(v);
  return /[",\n\r]/.test(t) || /^[=+\-@]/.test(t) ? `"${(/^[=+\-@]/.test(t) ? `'${t}` : t).replace(/"/g, '""')}"` : t;
};

/** At most 5,000 rows, newest first. The number masked unless the reader is an admin. */
export async function autoCsv(f: AutoFilters, admin: boolean): Promise<string> {
  const rows = await prisma.interestedLeadAuto.findMany({ where: whereOf(f), orderBy: [{ claimedAt: "desc" }, { id: "desc" }], take: 5000 });
  const view = await rowsView(rows, admin);
  const cols = ["claimedAt", "state", "code", "reason", "testMode", "customerName", "phone", "language", "industry", "template", "listing", "confidence", "threshold", "sendStatus", "result", "feedback", "feedbackByEmail"] as const;
  return [cols.join(","), ...view.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\r\n") + "\r\n";
}

/**
 * A person's feedback on an auto-sent lead: "good", or "wrong_lead" / "opted_out", which run the existing lead actions
 * (the false-positive flag + the opt-out list, or the opt-out list). Logged.
 */
export async function setAutoFeedback(id: string, feedback: string, actor: Actor, admin: boolean) {
  if (!(AUTO_FEEDBACK as readonly string[]).includes(feedback)) throw new InterestedLeadsError(400, `feedback must be one of ${AUTO_FEEDBACK.join(", ")}`);
  const row = await prisma.interestedLeadAuto.findUnique({ where: { id } });
  if (!row) throw new InterestedLeadsError(404, "Auto-sent row not found");
  if (row.state !== "sent") throw new InterestedLeadsError(409, "Only a lead Full auto sent can be given feedback.");
  if (feedback === "wrong_lead") {
    await markWrongLead(row.leadId, { note: "Auto-sent review: wrong lead" }, actor).catch((err) => {
      if (!(err instanceof InterestedLeadsError && err.status === 409)) throw err; // already a wrong lead: fine
    });
  }
  if (feedback === "opted_out") await addLeadToOptOut(row.leadId, { reason: "opted_out", note: "Auto-sent review: opted out" }, actor);
  await prisma.interestedLeadAuto.update({ where: { id }, data: { feedback, feedbackByEmail: actor.email, feedbackAt: new Date() } });
  await logEvent({ type: "auto_feedback", leadId: row.leadId, oldValue: row.feedback, newValue: feedback, actor });
  const [view] = await rowsView([(await prisma.interestedLeadAuto.findUnique({ where: { id } }))!], admin);
  return view;
}
