// Interested leads — which SWITCH kept automatic sending from a lead, as a short code the page says in the reader's
// language ("Restaurant auto-send is OFF"). It is information only: nothing that sends ever reads it. Saved in the event
// log with the "not sent" entry (autoTimeline.noteNotSent): oldValue = the code, newValue = the industry's name.
// The lead's own problem ("No clear WhatsApp consent on the call") is a separate line and stays where it was.
// Only the first switch is named, in this order: the channel's Auto, the call stage's box (0067, WhatsApp), the
// industry's auto-send, test mode.

import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import type { HoldCode } from "./holds.js";
import { leadStage, stageLabel } from "./stages.js";

export type AutoChannel = "whatsapp" | "email";
export const NOT_SENT: Record<AutoChannel, string> = { whatsapp: "auto_not_sent", email: "email_auto_not_sent" };

const CODES = ["auto_off", "stage_off", "industry_off", "test_mode"] as const;
export type SkipCode = (typeof CODES)[number];
export interface AutoSkip {
  /** "held": nothing is off, but automatic sending waits (holds.ts); never saved as a "not sent" entry. */
  code: SkipCode | "held";
  /** The industry whose switch is off (industry_off only). */
  industry: string | null;
  /** The call stage whose box is off (stage_off only, 0067). */
  stage?: string;
  /** What it waits for (held only). */
  hold?: HoldCode;
}
export const AUTO_OFF: AutoSkip = { code: "auto_off", industry: null };
export const TEST_MODE: AutoSkip = { code: "test_mode", industry: null };
export const stageOff = (stage: string): AutoSkip => ({ code: "stage_off", industry: null, stage });
export const industryOff = (industry: string): AutoSkip => ({ code: "industry_off", industry });

/** The English text, kept in the log's detail; the page has its own translated one. */
export function skipText(channel: AutoChannel, s: AutoSkip): string {
  if (s.code === "auto_off") return `Auto ${channel === "email" ? "Email" : "WhatsApp"} is OFF`;
  if (s.code === "stage_off") return `Auto for ${stageLabel(s.stage ?? "")} is OFF`;
  if (s.code === "industry_off") return `${s.industry ?? "Industry"} auto-send is OFF`;
  return `Test mode: ${channel === "email" ? "address" : "number"} not in the allowlist`;
}

const SEP = " · ";
/** The log's detail: the lead's own problem, then the switch. */
export const skipDetail = (channel: AutoChannel, own: string | null, skip: AutoSkip | null) => [own, skip && skipText(channel, skip)].filter(Boolean).join(SEP);

/** A "not sent" log entry read back: its switch (null on an entry from before the codes) and the lead's own problem. */
export function readSkip(channel: AutoChannel, e: { oldValue: string | null; newValue: string | null; detail: string | null }): { skip: AutoSkip | null; own: string | null } {
  const code = CODES.find((c) => c === e.oldValue);
  if (!code) return { skip: null, own: e.detail };
  const skip: AutoSkip = code === "stage_off" ? stageOff(e.newValue ?? "") : { code, industry: code === "industry_off" ? e.newValue : null };
  const text = skipText(channel, skip);
  const d = e.detail ?? "";
  return { skip, own: d === text ? null : d.endsWith(SEP + text) ? d.slice(0, -(SEP + text).length) : d || null };
}

/** The stage whose box is named: a lead that came in as Interested has the Interested box, whatever its call stage. */
export const skipStage = (lead: { stage?: string | null; callOutcome?: string | null } | undefined): string => (lead?.stage ? leadStage({ stage: lead.stage, callOutcome: lead.callOutcome ?? null }) : "INTERESTED");

/** The switch behind a Full auto decision (interested_leads_auto), or null when it was something else. */
export function autoRowSkip(a: { state: string; code: string | null }, industry: string | null, stage = "INTERESTED"): AutoSkip | null {
  if (a.state === "test_skipped") return TEST_MODE;
  if (a.code === "stage_off") return stageOff(stage);
  return a.code === "industry_auto_off" ? { code: "industry_off", industry } : null;
}

/**
 * The line shown in the row of these leads (the caller gives only leads that are not sent yet), newest entry first. Once
 * Full auto took a lead up, its decision counts, not what was logged before. Never throws: the list works without it.
 */
export async function skipsOf(channel: AutoChannel, leads: readonly { id: string; field: string | null; stage?: string | null; callOutcome?: string | null }[]): Promise<Map<string, AutoSkip>> {
  const out = new Map<string, AutoSkip>();
  if (!leads.length) return out;
  try {
    const ids = leads.map((l) => l.id);
    const events = await prisma.interestedLeadEvent.findMany({ where: { leadId: { in: ids }, type: NOT_SENT[channel] }, orderBy: { createdAt: "asc" } });
    for (const e of events) {
      const { skip } = readSkip(channel, e);
      if (skip) out.set(e.leadId!, skip);
      else out.delete(e.leadId!);
    }
    if (channel === "email") return out;
    const rows = await prisma.interestedLeadAuto.findMany({ where: { leadId: { in: ids } }, select: { leadId: true, state: true, code: true } });
    for (const a of rows) {
      const lead = leads.find((l) => l.id === a.leadId);
      const skip = autoRowSkip(a, lead?.field ?? null, skipStage(lead));
      if (skip) out.set(a.leadId, skip);
      else out.delete(a.leadId);
    }
    return out;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "interested leads: why automatic sending passed leads by could not be read");
    return new Map();
  }
}
