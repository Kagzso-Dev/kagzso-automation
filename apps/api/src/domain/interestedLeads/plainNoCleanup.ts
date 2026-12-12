// Interested leads — ONE-TIME clean-up of numbers put on the opt-out list (reason Opted out) by a person's click when the
// call only showed a plain "no" to WhatsApp (before 0058 the list said "Said no to WhatsApp" for any missing consent).
// Run by an admin through apps/api/scripts/il-remove-plain-no-optouts.ts:
//
//   listOptOutCandidates()        READ ONLY: every Opted out row, with what speaks for and against removing it, and the
//                                 stop-style words found in the customer's lines of the call transcript (shown so the
//                                 admin can leave those rows out — they never decide on their own).
//   applyOptOutCleanup(ids, me)   ONLY the row ids given. Each one is checked again right before it is touched; then the
//                                 existing removeLeadFromOptOut removes it (logged: who, when, number masked). Nothing
//                                 is restored: dismissed leads stay dismissed, contacts and tags are not changed.
//
// A row qualifies only when: a person added it (not the automatic opt-out after a message), its lead has no WhatsApp
// consent and no stop request on the call, no message of this feature to the number was opted out of, and the number
// sent no STOP-style WhatsApp reply.

import { maskPhone } from "@dispatch/shared";
import { prisma } from "../../prisma.js";
import { removeLeadFromOptOut, suppressionKey } from "./contacts.js";
import { isOptOutText, transcriptLines } from "./rules.js";
import type { Actor } from "./store.js";

/** Stop-style phrases in the call languages (en, ta, hi, kn). A plain "no" / "வேண்டாம்" alone is NOT one. */
export const CALL_STOP_PHRASES: readonly RegExp[] = [
  /\bstop\b/i,
  /\bunsubscribe\b/i,
  /\bdon'?t (call|message|contact|disturb|send)\b/i,
  /\bdo not (call|message|contact|disturb|send)\b/i,
  /\bnever (call|message|contact)\b/i,
  /\bremove (my|this) number\b/i,
  /\bno more (calls|messages)\b/i,
  /நிறுத்த/u, // stop
  /(அனுப்ப|கால் பண்ண|கூப்பிட|போன் பண்ண|தொடர்பு கொள்ள)\s*வேண்டாம்/u, // don't send / call / contact
  /(அனுப்பா|பண்ணா|கூப்பிடா)தீங்க/u, // don't send / call (spoken)
  /தொந்தரவு/u, // disturb
  /मत (भेज|करो|कीजिए|कर)/u, // don't send / do
  /(कॉल|फोन|फ़ोन|मैसेज) मत/u, // no calls / messages
  /परेशान/u, // disturb
  /बंद करो/u, // stop it
  /ಮಾಡಬೇಡಿ|ಕಳಿಸಬೇಡಿ|ಕಳುಹಿಸಬೇಡಿ/u, // don't call / send
  /ನಿಲ್ಲಿಸಿ/u, // stop
  /ತೊಂದರೆ/u, // disturb
];

/** The stop-style phrases found in the customer's lines (lines without a speaker count too), as found. */
export function stopWordsIn(transcript: string | null | undefined): string[] {
  const found = new Set<string>();
  for (const l of transcriptLines(transcript)) {
    if (l.speaker === "agent") continue;
    for (const re of CALL_STOP_PHRASES) {
      const m = re.exec(l.text);
      if (m) found.add(m[0].toLowerCase());
    }
  }
  return [...found];
}

export interface CleanupRow {
  rowId: string;
  phone: string; // masked
  addedAt: Date;
  addedBy: "person" | "auto";
  leadId: string | null;
  consent: boolean | null;
  declined: boolean | null;
  stopOnCall: boolean;
  optOutAfterSend: number;
  stopReplies: number;
  transcriptStopWords: string[];
  eligible: boolean;
  /** Why it does NOT qualify (null when it does). */
  why: string | null;
}

type SuppressionRow = { id: string; phone: string; reason: string; leadId: string | null; addedByEmail: string | null; addedAt: Date };

async function evaluateRow(row: SuppressionRow): Promise<CleanupRow & { lead: { id: string; waPhone: string | null } | null }> {
  const lead = row.leadId ? await prisma.interestedLead.findUnique({ where: { id: row.leadId } }) : null;
  const leadsOfNumber = await prisma.interestedLead.findMany({ where: { waPhone: row.phone }, select: { id: true, callLogId: true } });
  const sends = leadsOfNumber.length
    ? await prisma.interestedLeadSend.findMany({ where: { leadId: { in: leadsOfNumber.map((l) => l.id) } }, select: { optedOutAt: true } })
    : [];
  const optOutAfterSend = sends.filter((s) => s.optedOutAt).length;
  const replies = await prisma.whatsAppInboundMessage.findMany({ where: { phone: row.phone }, select: { body: true, replyPayload: true } });
  const stopReplies = replies.filter((m) => isOptOutText(m.body) || isOptOutText(m.replyPayload)).length;
  const callIds = [...new Set([...(lead ? [lead.callLogId] : []), ...leadsOfNumber.map((l) => l.callLogId)])];
  const logs = callIds.length ? await prisma.aiCallLog.findMany({ where: { id: { in: callIds } }, select: { transcript: true } }) : [];
  const transcriptStopWords = [...new Set(logs.flatMap((l) => stopWordsIn(l.transcript)))];

  const why =
    row.reason !== "opted_out"
      ? `reason is ${row.reason}, not Opted out`
      : !row.addedByEmail
        ? "added automatically (an opt-out after a message), not by a person"
        : !lead
          ? "no lead for this row"
          : suppressionKey(lead) !== row.phone
            ? "the lead's WhatsApp number differs from the row"
            : lead.whatsappConsent !== false
              ? "the lead has WhatsApp consent (or was never analysed)"
              : lead.stopRequested
                ? "the customer asked on the call not to be contacted"
                : optOutAfterSend
                  ? "a message of this feature to this number was opted out of"
                  : stopReplies
                    ? "the number sent a STOP-style WhatsApp reply"
                    : null;
  return {
    rowId: row.id,
    phone: maskPhone(row.phone),
    addedAt: row.addedAt,
    addedBy: row.addedByEmail ? "person" : "auto",
    leadId: row.leadId,
    consent: lead?.whatsappConsent ?? null,
    declined: lead?.whatsappDeclined ?? null,
    stopOnCall: lead?.stopRequested === true,
    optOutAfterSend,
    stopReplies,
    transcriptStopWords,
    eligible: !why,
    why,
    lead: lead ? { id: lead.id, waPhone: lead.waPhone } : null,
  };
}

/** READ ONLY: every Opted out row, oldest first, with its evaluation. */
export async function listOptOutCandidates(): Promise<CleanupRow[]> {
  const rows = await prisma.interestedLeadSuppression.findMany({ where: { reason: "opted_out" }, orderBy: { addedAt: "asc" } });
  const out: CleanupRow[] = [];
  for (const r of rows) {
    const { lead: _lead, ...view } = await evaluateRow(r);
    out.push(view);
  }
  return out;
}

export interface CleanupResult {
  rowId: string;
  phone: string | null;
  result: "removed" | "skipped";
  why: string | null;
}

/** Remove ONLY the given rows, each re-checked right before (see the top of this file). Never throws per row. */
export async function applyOptOutCleanup(rowIds: readonly string[], actor: Actor): Promise<CleanupResult[]> {
  const out: CleanupResult[] = [];
  for (const rowId of [...new Set(rowIds)]) {
    const row = await prisma.interestedLeadSuppression.findUnique({ where: { id: rowId } });
    if (!row) {
      out.push({ rowId, phone: null, result: "skipped", why: "not on the opt-out list (any more)" });
      continue;
    }
    const e = await evaluateRow(row);
    if (!e.eligible || !e.lead) {
      out.push({ rowId, phone: e.phone, result: "skipped", why: e.why ?? "no lead for this row" });
      continue;
    }
    try {
      await removeLeadFromOptOut(e.lead.id, actor);
      out.push({ rowId, phone: e.phone, result: "removed", why: null });
    } catch (err) {
      out.push({ rowId, phone: e.phone, result: "skipped", why: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}
