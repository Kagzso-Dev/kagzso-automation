// LinkedIn Inbox — the parts the API and the page must agree on: template variables and how they are filled, and the
// connection request note limit. Pure; used by apps/api/src/domain/linkedinInbox/rules.ts and the page's live preview.

import { greetingFor, normalizeMadam } from "./salutation.js";

/** LinkedIn's limit for the note on a connection request. */
export const LINKEDIN_NOTE_MAX = 200;

export const LINKEDIN_TEMPLATE_VARIABLES = ["first_name", "last_name", "company", "position", "greeting"] as const;
export type LinkedInTemplateVariable = (typeof LINKEDIN_TEMPLATE_VARIABLES)[number];
export type LinkedInVariableValues = { firstName?: string | null; lastName?: string | null; company?: string | null; position?: string | null; gender?: string | null };

const VAR_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g;
const isKnown = (name: string): name is LinkedInTemplateVariable => (LINKEDIN_TEMPLATE_VARIABLES as readonly string[]).includes(name);

/** Variables written in `text` that are not one of the supported ones. */
export function linkedInUnknownVariables(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(VAR_RE)) {
    const name = m[1] ?? "";
    if (!isKnown(name.toLowerCase())) out.add(name);
  }
  return [...out];
}

/**
 * Fill {{first_name}} {{last_name}} {{company}} {{position}} {{greeting}} (case and spaces inside the braces don't matter). A
 * missing value becomes empty and the gap it leaves is tidied ("Hi  ," → "Hi,"); `missing` lists those variables.
 */
export function renderLinkedInTemplate(text: string, v: LinkedInVariableValues): { text: string; missing: LinkedInTemplateVariable[] } {
  const values: Record<LinkedInTemplateVariable, string> = {
    first_name: normalizeMadam((v.firstName ?? "").trim()),
    last_name: normalizeMadam((v.lastName ?? "").trim()),
    company: (v.company ?? "").trim(),
    position: (v.position ?? "").trim(),
    greeting: greetingFor({ name: v.firstName || v.lastName, gender: v.gender }), // "Hi Priya Mam", "Hi Alex", "Hello"
  };
  const missing = new Set<LinkedInTemplateVariable>();
  const filled = normalizeMadam(text).replace(VAR_RE, (whole, rawName: string) => {
    const name = rawName.toLowerCase();
    if (!isKnown(name)) return whole;
    if (!values[name]) missing.add(name);
    return values[name];
  });
  const tidy = filled
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").replace(/ +([,.!?;:])/g, "$1").replace(/[ \t]+$/g, ""))
    .join("\n")
    .trim();
  return { text: tidy, missing: [...missing] };
}

/** Characters as LinkedIn counts them (code points, so an emoji is one). */
export const linkedInCharCount = (s: string) => [...s].length;

/* ------------------------------------------------------------------ Run DM (Full auto) */

/**
 * The Run DM flow, in order. `key` is what the run log stores; `n` is the box number on the page's flow chart (5A and
 * 5B are the two branches of step 5). The helper on the admin's PC runs these one contact at a time.
 */
export const LINKEDIN_RUN_STEPS = [
  { key: "write", n: "1", name: "Write in inbox", hint: "text, image, video" },
  { key: "open_linkedin", n: "2", name: "Click Open LinkedIn", hint: "you log in, incl. 2FA" },
  { key: "messaging", n: "3", name: "Messaging page", hint: "pick business contacts" },
  { key: "connected", n: "4", name: "Already connected?", hint: "connected / not connected / pending" },
  { key: "send_dm", n: "5A", name: "Send DM", hint: "text + image or video" },
  { key: "send_request", n: "5B", name: "Send connect request", hint: "short note, no media" },
  { key: "limits", n: "6", name: "Limit check", hint: "daily cap, random gap" },
  { key: "log", n: "7", name: "Log result", hint: "sent, pending, replied" },
  { key: "next", n: "8", name: "Next contact, or stop", hint: "queue empty, cap, window, Stop" },
] as const;
export type LinkedInRunStepKey = (typeof LINKEDIN_RUN_STEPS)[number]["key"];
export const LINKEDIN_RUN_STEP_KEYS = LINKEDIN_RUN_STEPS.map((s) => s.key) as readonly LinkedInRunStepKey[];

/** What Step 7 writes for a contact. */
export const LINKEDIN_RUN_RESULTS = ["sent", "request_sent", "skipped", "request_pending", "failed", "replied"] as const;
export type LinkedInRunResult = (typeof LINKEDIN_RUN_RESULTS)[number];

/** Braces left in a text after the variables were filled: "{{", "}}", or a half-written variable. */
export const linkedInLeftoverBraces = (text: string) => /\{\{|\}\}/.test(text);

const GREETING_RE = /^\s*(hi|hello|hey|hiya|dear|greetings|good\s+(morning|afternoon|evening)|vanakkam|namaste)\b/i;

/** Lines that open with a greeting ("Hi …", "Hello …", "Dear …"). More than one means the greeting is duplicated. */
export function linkedInGreetingLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => GREETING_RE.test(l));
}
