// Interested leads — Auto WhatsApp per call stage (migration 0067). Pure functions, no database.
//
//   The boxes   Settings → Full auto has one box per stage a CALL can end in (AUTO_STAGES). Saved as { stage: ON since };
//               null (nothing saved yet) = Interested only, as before 0067. Only calls read after a box was turned ON are
//               ever sent. Do not call has no box, and the stages that are not a call result can't be ticked.
//   A lead      lead.stage null = it came in as an Interested lead: the call's outcome OR its insights say interested
//               (also when the stage is Follow-up needed or Callback requested). It belongs to the Interested box, and
//               everything about it is as before 0067. Set = a lead of another stage, or one a person added
//               ("Add to follow-ups", addedByEmail), which is never sent automatically.
//   Never sent  a call nobody spoke on, a customer who hung up without speaking, a wrong person: whatever the boxes say.

import type { InterestedLead, InterestedLeadSettings } from "@prisma/client";
import { AI_CALL_STAGE_LABELS, stageForCallResult, type AiCallStage } from "@dispatch/shared";
import { STOP_HEARD_REASON } from "../../config/interestedLeads.js";

export const AUTO_STAGES = ["INTERESTED", "FOLLOW_UP_NEEDED", "CALLBACK_REQUESTED", "NOT_INTERESTED", "NO_ANSWER", "FAILED"] as const;
export type AutoStage = (typeof AUTO_STAGES)[number];
export const isAutoStage = (s: string): s is AutoStage => (AUTO_STAGES as readonly string[]).includes(s);
export const stageLabel = (s: string) => AI_CALL_STAGE_LABELS[s as AiCallStage] ?? s;

/** The ticked stages, each with its ON-since time (null = no time of its own: since Full auto was chosen). */
export function autoStagesOf(s: Pick<InterestedLeadSettings, "autoStages">): Map<AutoStage, Date | null> {
  const raw = s.autoStages;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return new Map([["INTERESTED", null]]);
  const saved = raw as Record<string, unknown>;
  const out = new Map<AutoStage, Date | null>();
  for (const stage of AUTO_STAGES) {
    if (!(stage in saved)) continue;
    const at = typeof saved[stage] === "string" ? new Date(saved[stage] as string) : null;
    const since = at && !Number.isNaN(at.getTime()) ? at : null;
    // Another stage without a readable time counts as OFF: it could otherwise reach older calls.
    if (since || stage === "INTERESTED") out.set(stage, since);
  }
  return out;
}

type StageOf = Pick<InterestedLead, "stage" | "callOutcome">;

/** An Interested lead: every lead from before 0067, and one added by hand from a call that ended Interested. */
export const isInterestedLead = (lead: Pick<InterestedLead, "stage">): boolean => !lead.stage || lead.stage === "INTERESTED";
/** The stage the call ended in, as shown in the rows, the popups and the Timeline. */
export const leadStage = (lead: StageOf): AiCallStage => (lead.stage as AiCallStage | null) ?? stageForCallResult("COMPLETED", lead.callOutcome);
/** The box that decides about this lead. */
export const leadBox = (lead: Pick<InterestedLead, "stage">): string => lead.stage ?? "INTERESTED";

export type CallProblemCode = "nobody_spoke" | "hung_up" | "wrong_person";
export interface CallProblem {
  code: CallProblemCode;
  reason: string;
}
export const CALL_PROBLEM: Record<CallProblemCode, string> = {
  nobody_spoke: "No consent: nobody spoke on this call",
  hung_up: "Never sent: the customer hung up without speaking",
  wrong_person: "Never sent: someone else answered (wrong person)",
};
const problem = (code: CallProblemCode): CallProblem => ({ code, reason: CALL_PROBLEM[code] });

/** Why nobody on this call can ever get a message, or null. */
export function callProblem(stage: string, outcome: string | null | undefined): CallProblem | null {
  if (stage === "NO_ANSWER" || stage === "FAILED") return problem("nobody_spoke");
  if (outcome === "hung_up_early") return problem("hung_up");
  return outcome === "wrong_person" ? problem("wrong_person") : null;
}
export const leadProblem = (lead: StageOf): CallProblem | null => (lead.stage ? callProblem(lead.stage, lead.callOutcome) : null);

/** The final statuses of a call. */
export const FINISHED = ["COMPLETED", "NO_ANSWER", "BUSY", "FAILED"] as const;
/** Answered, but its result is not in yet: nothing is decided about it. */
export const noResultYet = (log: { status: string; outcome: string | null }) => log.status === "COMPLETED" && !log.outcome;

/** The AI heard "do not contact me" but its quoted line is not in the transcript: a person checks, nothing is sent. */
export const stopHeard = (lead: Pick<InterestedLead, "reason">): boolean => (lead.reason ?? "").includes(STOP_HEARD_REASON);

/** { stage: ON since } to save. A box that stays ON keeps its time; one turned ON now starts now. */
export function nextAutoStages(s: Pick<InterestedLeadSettings, "autoStages">, ticked: readonly AutoStage[], now: Date) {
  const before = autoStagesOf(s);
  const value: Record<string, string | null> = {};
  for (const stage of AUTO_STAGES) if (ticked.includes(stage)) value[stage] = (before.has(stage) ? before.get(stage)! : now)?.toISOString() ?? null;
  return {
    value,
    turnedOn: AUTO_STAGES.filter((x) => ticked.includes(x) && !before.has(x)),
    turnedOff: AUTO_STAGES.filter((x) => !ticked.includes(x) && before.has(x)),
  };
}
