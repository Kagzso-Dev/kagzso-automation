// Interested leads — automatic sending is HELD: it is ON, but nothing goes out right now, and why. Information only:
// nothing here decides whether a message may be sent (autoSend.pauseCheck and emailFollowups/tick.ts do, unchanged).
//
//   WhatsApp   a pause (settings.pausedAt: quality YELLOW / RED, opt-out rate, failures in a row, a template no longer
//              approved, an admin): stays until an admin presses Resume. Its log entries are auto_paused / auto_resumed.
//              Or a wait that ends by itself: the quality rating or the templates' approval can't be read from Meta.
//   Email      emails are waiting for the gap, the sending hours, tomorrow's limit, or an industry to be switched on.
//
// A wait is logged ONCE when it starts and once when it ends (never per tick), in the feature's own event log: the API,
// another process than the worker, reads it from there. Each waiting lead gets ONE note per hold, for its Timeline.

import type { InterestedLeadSettings } from "@prisma/client";
import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import type { AutoChannel, AutoSkip } from "./autoSkip.js";
import { effectiveMode, logEvent } from "./store.js";

export const HOLD_STARTED = "auto_hold_started";
export const HOLD_ENDED = "auto_hold_ended";
/** On a lead: it was waiting during this hold. */
export const HOLD_NOTE = "auto_hold_note";

export const HOLD_CODES = [
  // WhatsApp, until an admin presses Resume
  "quality_yellow",
  "quality_red",
  "opt_out_rate",
  "failures",
  "template_lost",
  "paused",
  // WhatsApp, ends by itself
  "quality_unreadable",
  "templates_unchecked",
  // Email, ends by itself
  "gap",
  "hours",
  "cap",
  "no_industry",
  // Email, until a person turns it ON again
  "email_failures",
] as const;
export type HoldCode = (typeof HOLD_CODES)[number];

/** The start of the log's detail when automatic email turned itself OFF (emailFollowups/tick.ts). */
export const EMAIL_OFF_BY_ITSELF = "Turned OFF by itself";

export interface Hold {
  code: HoldCode;
  /** The figures or Meta's error, in English and without secrets; null when the code says it all. */
  detail: string | null;
  since: Date;
  /** Only a person ends it (Resume; for email: turn it ON). */
  resume: boolean;
}

/** An error text that may be shown to everybody: no token, link, long id or trace, and short. */
export function safeReason(text: string | null | undefined): string | null {
  const t = (text ?? "")
    .replace(/\s*\[[^\]]*\]\s*$/, "") // Meta's subcode and trace id
    .replace(/https?:\/\/\S+/gi, "…")
    .replace(/\bBearer\s+\S+/gi, "…")
    .replace(/\b((?:access_?|verify_?)?token|secret|password|api_?key|appsecret_proof)(\s*[=:]\s*)\S+/gi, "$1$2…")
    .replace(/\bEAA[A-Za-z0-9]+/g, "…")
    .replace(/[A-Za-z0-9_-]{30,}/g, "…")
    .replace(/\d{10,}/g, "…")
    .replace(/\s+/g, " ")
    .trim();
  return t ? (t.length > 160 ? `${t.slice(0, 159)}…` : t) : null;
}

/** What a saved pause reason (autoSend.pauseCheck's own words, or an admin's) is about. */
export function pauseCode(reason: string | null): HoldCode {
  const r = reason ?? "";
  const q = /^WhatsApp quality rating is (YELLOW|RED)\b/.exec(r)?.[1];
  if (q) return q === "RED" ? "quality_red" : "quality_yellow";
  if (/^Opt-out rate /.test(r)) return "opt_out_rate";
  if (/^The last \d+ auto messages all failed/.test(r)) return "failures";
  return /no longer approved in Meta/.test(r) ? "template_lost" : "paused";
}

export function pauseHold(s: Pick<InterestedLeadSettings, "pausedAt" | "pausedReason">): Hold | null {
  if (!s.pausedAt) return null;
  const code = pauseCode(s.pausedReason);
  return { code, detail: code.startsWith("quality_") ? null : safeReason(s.pausedReason), since: s.pausedAt, resume: true };
}

/* ================================================================== the log */

/** This process's last known hold per channel; undefined = not read yet (a restart: the log says). */
const known: Partial<Record<AutoChannel, Hold | null>> = {};
/** Tests only (a worker restart). */
export function resetHoldState() {
  delete known.whatsapp;
  delete known.email;
}

/** The hold that is open in the log, or null. */
async function readHold(channel: AutoChannel): Promise<Hold | null> {
  const last = (type: string) => prisma.interestedLeadEvent.findFirst({ where: { type, oldValue: channel }, orderBy: { createdAt: "desc" } });
  const [started, ended] = [await last(HOLD_STARTED), await last(HOLD_ENDED)];
  if (!started || !(HOLD_CODES as readonly string[]).includes(started.newValue ?? "")) return null;
  // One hold can end and the next start within the same millisecond: then only its own end counts.
  if (ended && (ended.createdAt > started.createdAt || (ended.createdAt.getTime() === started.createdAt.getTime() && ended.newValue === started.newValue))) return null;
  return { code: started.newValue as HoldCode, detail: started.detail, since: started.createdAt, resume: false };
}

/**
 * The worker says what holds a channel now (null = nothing). Logged only when that changes, or when Auto was turned ON
 * again (`from`) since it started. Never throws.
 */
export async function trackHold(channel: AutoChannel, next: { code: HoldCode; detail?: string | null } | null, from: Date | null = null): Promise<Hold | null> {
  try {
    const cached = known[channel];
    const open = cached === undefined ? await readHold(channel) : cached;
    if (open?.code === next?.code && !(open && from && open.since < from)) return (known[channel] = open ?? null);
    if (open) await logEvent({ type: HOLD_ENDED, oldValue: channel, newValue: open.code });
    known[channel] = null;
    if (!next) return null;
    const hold: Hold = { code: next.code, detail: next.detail ?? null, since: new Date(), resume: false };
    await logEvent({ type: HOLD_STARTED, oldValue: channel, newValue: hold.code, detail: hold.detail });
    return (known[channel] = hold);
  } catch (err) {
    delete known[channel];
    logger.warn({ channel, err: err instanceof Error ? err.message : String(err) }, "interested leads: the hold could not be logged");
    return null;
  }
}
/** What this process last tracked, without asking the database. */
export const trackedHold = (channel: AutoChannel): Hold | null => known[channel] ?? null;

/** One note per lead and hold: "it waited because of this". Never throws. */
export async function noteHeld(channel: AutoChannel, hold: Hold | null, leadIds: string[]): Promise<void> {
  if (!hold || !leadIds.length) return;
  try {
    const noted = new Set((await notesOf(channel, hold, leadIds)).map((e) => e.leadId));
    for (const leadId of new Set(leadIds)) if (!noted.has(leadId)) await logEvent({ type: HOLD_NOTE, leadId, oldValue: channel, newValue: hold.code, detail: hold.detail });
  } catch (err) {
    logger.warn({ channel, err: err instanceof Error ? err.message : String(err) }, "interested leads: the waiting leads could not be noted");
  }
}

const notesOf = (channel: AutoChannel, hold: Hold, leadIds: string[]) =>
  prisma.interestedLeadEvent.findMany({ where: { type: HOLD_NOTE, leadId: { in: leadIds }, oldValue: channel, newValue: hold.code, createdAt: { gte: hold.since } }, select: { leadId: true } });

/* ================================================================== for the pages (read only) */

/** What holds this channel's automatic sending now, or null (also while it is OFF). Never throws. */
export async function currentHold(channel: AutoChannel, s: InterestedLeadSettings): Promise<Hold | null> {
  try {
    const from = channel === "whatsapp" ? s.autoFromAt : s.emailAutoFromAt;
    if (channel === "whatsapp" && effectiveMode(s) !== "full_auto") return null;
    if (channel === "email" && !s.emailAutoEnabled) {
      const last = await prisma.interestedLeadEvent.findFirst({ where: { type: "email_auto" }, orderBy: { createdAt: "desc" } });
      return last?.newValue === "off" && last.detail?.startsWith(EMAIL_OFF_BY_ITSELF) ? { code: "email_failures", detail: null, since: last.createdAt, resume: true } : null;
    }
    const paused = channel === "whatsapp" ? pauseHold(s) : null;
    if (paused) return paused;
    const hold = await readHold(channel);
    // One left open from before Auto was last turned ON says nothing about now.
    return hold && from && hold.since < from ? null : hold;
  } catch (err) {
    logger.warn({ channel, err: err instanceof Error ? err.message : String(err) }, "interested leads: the hold could not be read");
    return null;
  }
}

export const heldSkip = (code: HoldCode): AutoSkip => ({ code: "held", industry: null, hold: code });

/** The rows' "why" lines (autoSkip.skipsOf), with the hold on the leads that wait for it now. Never throws. */
export async function withHeld(channel: AutoChannel, s: InterestedLeadSettings, leadIds: string[], skips: Map<string, AutoSkip>): Promise<Map<string, AutoSkip>> {
  if (!leadIds.length) return skips;
  const hold = await currentHold(channel, s);
  if (!hold) return skips;
  const waiting = await notesOf(channel, hold, leadIds).catch(() => []);
  return new Map([...skips, ...waiting.map((e) => [e.leadId!, heldSkip(hold.code)] as const)]);
}
