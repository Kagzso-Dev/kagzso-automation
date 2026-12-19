// LinkedIn Outreach (manual assistant) — the pure rules: filling a template, the note limit, which status change is
// allowed from where, when a follow-up is due, the WhatsApp link and "today" in a time zone. No database, no network.

import { greetingFor, linkedInCharCount, normalizeMadam } from "@dispatch/shared";
import { ASSISTANT_NOTE_MAX, ASSISTANT_NOTE_WARN, FOLLOW_UP_MAX_DAYS, FOLLOW_UP_MIN_DAYS, MAX_FOLLOW_UPS } from "../../config/linkedinAssistant.js";

/* ------------------------------------------------------------------ variables */

export const ASSISTANT_VARIABLES = ["first_name", "last_name", "company", "role", "greeting"] as const;
export type AssistantVariable = (typeof ASSISTANT_VARIABLES)[number];
/** Also accepted, as another name for {{role}} (LinkedIn Inbox templates say {{position}}). */
const ALIASES: Record<string, AssistantVariable> = { position: "role" };
const VAR_RE = /\{\{\s*([A-Za-z_]+)\s*\}\}/g;

const variableOf = (raw: string): AssistantVariable | null => {
  const name = raw.toLowerCase();
  if ((ASSISTANT_VARIABLES as readonly string[]).includes(name)) return name as AssistantVariable;
  return ALIASES[name] ?? null;
};

/** Variables in `text` that aren't known (as written, without braces), each once. */
export function unknownVariables(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(VAR_RE)) if (!variableOf(m[1])) out.add(m[1]);
  return [...out];
}

/** A "{{" or "}}" that isn't part of a variable. */
export const hasStrayBraces = (text: string) => /\{\{|\}\}/.test(text.replace(VAR_RE, ""));

export interface ContactValues {
  firstName?: string | null;
  lastName?: string | null;
  company?: string | null;
  role?: string | null;
  /** For {{greeting}}: Sir / Mam, or neither when not known. */
  gender?: string | null;
}

export interface Filled {
  /** The text with every known variable filled. A missing value is NOT left blank: it shows as "[company missing]". */
  text: string;
  /** Variables without a value (each once). The text isn't ready to send until this is empty. */
  missing: AssistantVariable[];
  ready: boolean;
}

export const missingMarker = (v: AssistantVariable) => `[${v.replace("_", " ")} missing]`;

export function fillTemplate(text: string, c: ContactValues): Filled {
  const values: Record<AssistantVariable, string> = {
    first_name: normalizeMadam((c.firstName ?? "").trim()),
    last_name: normalizeMadam((c.lastName ?? "").trim()),
    company: (c.company ?? "").trim(),
    role: (c.role ?? "").trim(),
    greeting: greetingFor({ name: c.firstName || c.lastName, gender: c.gender }),
  };
  const missing = new Set<AssistantVariable>();
  const filled = normalizeMadam(text).replace(VAR_RE, (whole, raw: string) => {
    const v = variableOf(raw);
    if (!v) return whole;
    if (!values[v]) {
      missing.add(v);
      return missingMarker(v);
    }
    return values[v];
  });
  return { text: filled.trim(), missing: [...missing], ready: missing.size === 0 };
}

/* ------------------------------------------------------------------ the connection note */

export const charCount = linkedInCharCount; // code points: an emoji is one

export interface NoteCheck {
  length: number;
  /** Over ASSISTANT_NOTE_MAX: can't be used. */
  tooLong: boolean;
  /** Over ASSISTANT_NOTE_WARN: allowed, but LinkedIn may cut it on some accounts. */
  warn: boolean;
}

export function noteCheck(text: string): NoteCheck {
  const length = charCount(text);
  return { length, tooLong: length > ASSISTANT_NOTE_MAX, warn: length > ASSISTANT_NOTE_WARN };
}

/** The longest a template's note can get once filled: every variable as a long sample value. */
const LONG_SAMPLE: ContactValues = { firstName: "Alexandra", lastName: "Krishnamurthy", company: "Northwind Consulting Group", role: "Head of Business Development", gender: "male" };

/** Problems that stop a template being saved (field → message). */
export function templateProblems(t: { name: string; note: string; followUp1?: string | null; followUp2?: string | null }): Record<string, string> {
  const out: Record<string, string> = {};
  if (!t.name.trim()) out.name = "Give the template a name.";
  if (!t.note.trim()) out.note = "Write the connection note.";
  for (const key of ["note", "followUp1", "followUp2"] as const) {
    const text = t[key];
    if (!text || out[key]) continue;
    const unknown = unknownVariables(text);
    if (unknown.length) out[key] = `Unknown variable${unknown.length > 1 ? "s" : ""}: ${unknown.map((u) => `{{${u}}}`).join(", ")}. Use {{first_name}}, {{last_name}}, {{company}}, {{role}} or {{greeting}}.`;
    else if (hasStrayBraces(text)) out[key] = "There is a stray “{{” or “}}” that isn't a variable.";
  }
  if (!out.note) {
    const sample = noteCheck(fillTemplate(t.note, LONG_SAMPLE).text);
    if (sample.tooLong) out.note = `With longer names this note reaches ${sample.length} characters; the limit is ${ASSISTANT_NOTE_MAX}. Shorten it.`;
  }
  return out;
}

/* ------------------------------------------------------------------ statuses */

export const CONTACT_STATUSES = ["new", "sent", "accepted", "replied", "whatsapp", "not_interested", "no_response"] as const;
export type ContactStatus = (typeof CONTACT_STATUSES)[number];

/** What a button does: the statuses it may be pressed from, and the status it leaves (null = unchanged). */
export const ACTIONS = {
  sent: { from: ["new"], to: "sent" },
  accepted: { from: ["sent"], to: "accepted" },
  replied: { from: ["sent", "accepted"], to: "replied" },
  whatsapp: { from: ["sent", "accepted", "replied"], to: "whatsapp" },
  not_interested: { from: ["new", "sent", "accepted", "replied"], to: "not_interested" },
  skip: { from: ["new"], to: null },
  follow_up: { from: ["accepted"], to: null },
  no_response: { from: ["sent", "accepted"], to: "no_response" },
} as const satisfies Record<string, { from: readonly ContactStatus[]; to: ContactStatus | null }>;
export type AssistantAction = keyof typeof ACTIONS;
export const ASSISTANT_ACTIONS = Object.keys(ACTIONS) as AssistantAction[];

/** Null when `action` may be pressed for a contact in `status`; otherwise why not. */
export function actionProblem(action: AssistantAction, status: ContactStatus, followUps: number): string | null {
  const rule = ACTIONS[action];
  if (!(rule.from as readonly string[]).includes(status)) return `“${LABELS[action]}” isn't possible for a contact that is ${STATUS_LABELS[status].toLowerCase()}.`;
  if (action === "follow_up" && followUps >= MAX_FOLLOW_UPS) return `${MAX_FOLLOW_UPS} follow-ups were already sent; no more are suggested.`;
  return null;
}

export const LABELS: Record<AssistantAction, string> = {
  sent: "Sent",
  accepted: "Accepted",
  replied: "Replied",
  whatsapp: "Moved to WhatsApp",
  not_interested: "Not interested",
  skip: "Skip",
  follow_up: "Follow-up sent",
  no_response: "No response",
};
export const STATUS_LABELS: Record<ContactStatus, string> = {
  new: "New",
  sent: "Sent",
  accepted: "Accepted",
  replied: "Replied",
  whatsapp: "Moved to WhatsApp",
  not_interested: "Not interested",
  no_response: "No response",
};

/* ------------------------------------------------------------------ follow-ups */

const DAY = 24 * 60 * 60 * 1000;

export type FollowUpState =
  | { state: "pending_request"; days: number } // request sent, not accepted yet: LinkedIn only allows messages to connections
  | { state: "waiting"; days: number; dueAt: Date; number: number }
  | { state: "due"; days: number; number: number }
  | { state: "overdue"; days: number; number: number }
  | { state: "done"; days: number } // MAX_FOLLOW_UPS sent, no reply
  | { state: "none" };

/**
 * Follow-ups are for people who accepted and haven't replied: suggested FOLLOW_UP_MIN_DAYS after the last touch (the
 * request, then each follow-up), overdue after FOLLOW_UP_MAX_DAYS, and never more than MAX_FOLLOW_UPS.
 */
export function followUpState(c: { status: string; sentAt: Date | null; lastFollowUpAt: Date | null; followUps: number }, now: Date): FollowUpState {
  if (!c.sentAt) return { state: "none" };
  const since = (d: Date) => Math.floor((now.getTime() - d.getTime()) / DAY);
  if (c.status === "sent") return { state: "pending_request", days: since(c.sentAt) };
  if (c.status !== "accepted") return { state: "none" };
  const last = c.lastFollowUpAt ?? c.sentAt;
  const days = since(last);
  if (c.followUps >= MAX_FOLLOW_UPS) return { state: "done", days };
  const number = c.followUps + 1;
  if (days < FOLLOW_UP_MIN_DAYS) return { state: "waiting", days, dueAt: new Date(last.getTime() + FOLLOW_UP_MIN_DAYS * DAY), number };
  return days > FOLLOW_UP_MAX_DAYS ? { state: "overdue", days, number } : { state: "due", days, number };
}

/* ------------------------------------------------------------------ WhatsApp, settings, days */

export const whatsappNumberProblem = (v: string) => (/^\d{8,15}$/.test(v) ? null : "Digits only, with the country code (8 to 15 digits), e.g. 919092490661.");

/** https://wa.me/<number>?text=<the prefilled text>. */
export function whatsappLink(number: string, text: string): string {
  const t = text.trim();
  return `https://wa.me/${number}${t ? `?text=${encodeURIComponent(t)}` : ""}`;
}

export function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** "YYYY-MM-DD" of `d` in `tz`. */
export function dayKey(tz: string, d: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** The instant today (in `tz`) began. */
export function startOfDay(tz: string, now: Date): Date {
  const [y, m, d] = dayKey(tz, now).split("-").map(Number);
  // The zone's offset at this moment: local wall-clock time minus UTC.
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  const offset = wall - Math.floor(now.getTime() / 1000) * 1000;
  return new Date(Date.UTC(y, m - 1, d) - offset);
}
