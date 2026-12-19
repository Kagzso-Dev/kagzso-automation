// LinkedIn Inbox → Run DM: the pure decisions (no database). Step 1 "Write in inbox" checks the template and each
// contact's filled-in text before anything is sent; runCapacity() says how many contacts today's limits still allow.

import {
  LINKEDIN_NOTE_MAX,
  LINKEDIN_RUN_STEPS,
  linkedInCharCount,
  linkedInGreetingLines,
  linkedInLeftoverBraces,
  type LinkedInRunStepKey,
} from "@dispatch/shared";
import { capsLeft, renderTemplate, unknownVariables, type InboxLimits, type SentCounts } from "./rules.js";

export { LINKEDIN_RUN_STEPS, LINKEDIN_RUN_STEP_KEYS, LINKEDIN_RUN_RESULTS, type LinkedInRunResult, type LinkedInRunStepKey } from "@dispatch/shared";

export const RUN_ACTIVE_STATUSES = ["waiting_helper", "logging_in", "running"] as const;
export type RunStatus = (typeof RUN_ACTIVE_STATUSES)[number] | "paused" | "finished";

/** Why a run ended. "finished" ones are normal ends; the rest are pauses (a banner on the page). */
export const RUN_END_REASONS = {
  queue_empty: "finished",
  count_reached: "finished",
  cap_reached: "finished",
  outside_window: "finished",
  stopped: "paused",
  browser_closed: "paused",
  login_timeout: "paused",
  login_lost: "paused",
  warning: "paused",
  failures: "paused",
  selectors: "paused",
  helper_lost: "paused",
  helper_not_started: "paused",
  inbox_paused: "paused",
  mode_changed: "paused",
  run_dm_off: "paused", // Settings → Run DM switched off
  error: "paused",
} as const satisfies Record<string, "finished" | "paused">;
export type RunEndReason = keyof typeof RUN_END_REASONS;

export const stepLabel = (key: LinkedInRunStepKey) => {
  const s = LINKEDIN_RUN_STEPS.find((x) => x.key === key)!;
  return `Step ${s.n} - ${s.name}`;
};

type TemplateText = { body: string; connectionNote: string | null };
type ContactValues = { firstName: string | null; lastName: string | null; company: string | null; position: string | null };

/** The sample used to find stray braces in the template itself (every variable filled). */
const SAMPLE: ContactValues = { firstName: "Sample", lastName: "Person", company: "Sample Co", position: "Manager" };

/**
 * Step 1, template level: anything here stops the run from starting.
 *   - an unknown variable, or a stray "{{" / "}}" left after the variables are filled
 *   - more than one greeting line in the message ("Hi {{first_name}}," twice, or "Hi …" then "Hello …")
 *   - no connection note while the run may send connection requests
 *   - an attachment whose file is missing on the server
 */
export function templateRunProblems(t: TemplateText, opts: { needsNote: boolean; missingFiles: string[] }): string[] {
  const out: string[] = [];
  const unknown = [...new Set([...unknownVariables(t.body), ...unknownVariables(t.connectionNote ?? "")])];
  if (unknown.length) out.push(`Unknown variable${unknown.length > 1 ? "s" : ""}: ${unknown.map((u) => `{{${u}}}`).join(", ")}. Use {{first_name}}, {{last_name}}, {{company}}, {{position}} or {{greeting}}.`);
  if (linkedInLeftoverBraces(renderTemplate(t.body, SAMPLE).text)) out.push("The message has a stray “{{” or “}}” that isn't a variable.");
  if (t.connectionNote && linkedInLeftoverBraces(renderTemplate(t.connectionNote, SAMPLE).text)) out.push("The connection note has a stray “{{” or “}}” that isn't a variable.");
  const greetings = linkedInGreetingLines(t.body);
  if (greetings.length > 1) out.push(`The message greets twice (“${greetings[0]}” and “${greetings[1]}”). Keep one greeting line.`);
  if (opts.needsNote && !t.connectionNote?.trim()) out.push("Add a connection note to the template: contacts who aren't connected get a connection request with it (Step 5B).");
  for (const f of opts.missingFiles) out.push(`The attachment “${f}” is missing on the server. Delete it and upload it again.`);
  return out;
}

/**
 * Step 1, contact level: this contact can't get this template as it stands (it is skipped, with the reason, and the
 * run goes on). Checks the message and the note: a variable with no value for this contact, braces left over, a note
 * over 200 characters once filled in.
 */
export function contactRunProblems(t: TemplateText, c: ContactValues): string[] {
  const out: string[] = [];
  const msg = renderTemplate(t.body, c);
  const note = t.connectionNote ? renderTemplate(t.connectionNote, c) : null;
  const missing = [...new Set([...msg.missing, ...(note?.missing ?? [])])];
  if (missing.length) out.push(`No value for ${missing.map((m) => `{{${m}}}`).join(", ")}.`);
  if (linkedInLeftoverBraces(msg.text) || (note && linkedInLeftoverBraces(note.text))) out.push("Braces are left in the text after filling in the variables.");
  if (note && linkedInCharCount(note.text) > LINKEDIN_NOTE_MAX) out.push(`The connection note is ${linkedInCharCount(note.text)} characters once filled in (LinkedIn allows ${LINKEDIN_NOTE_MAX}).`);
  return out;
}

/** How many more actions today's limits allow: messages left + connection requests left (daily and 7-day). */
export function runCapacity(limits: InboxLimits, counts: SentCounts): { total: number; dm: number; request: number } {
  const left = capsLeft(limits, counts);
  return { total: left.dm + left.request, dm: left.dm, request: left.request };
}
