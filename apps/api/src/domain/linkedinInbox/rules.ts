// LinkedIn Inbox — the rules, as pure functions (no database, no clock unless passed in). Unit-tested in
// test/linkedinInboxRules.test.ts. Everything that decides WHAT may happen next lives here; store.ts only reads and
// writes rows.

import {
  dayKeyIn,
  hhmmToMinutes,
  LINKEDIN_TEMPLATE_VARIABLES,
  linkedInCharCount,
  linkedInUnknownVariables,
  renderLinkedInTemplate,
  startOfTodayIn,
  zonedTimeToDate,
} from "@dispatch/shared";
import { CONNECTION_NOTE_MAX, LIMITS, RUN_DM_FALLBACK_MAX, RUN_DM_LIMITS, RUN_DM_URL_MAX } from "../../config/linkedinInbox.js";

/* ------------------------------------------------------------------ profile URLs */

/**
 * A LinkedIn profile link in one canonical form: "https://www.linkedin.com/in/<slug>" (slug lower-cased, no query,
 * no trailing slash, no sub-page). Accepts country hosts (in.linkedin.com), missing scheme, "/in/<slug>/details/…",
 * mobile "/mwlite/in/<slug>" and the old "/pub/<name>/a/b/c" form. Anything else (company pages, Sales Navigator,
 * other sites) → null.
 */
export function normalizeProfileUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s.replace(/^\/+/, "")}`;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== "linkedin.com" && !host.endsWith(".linkedin.com")) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  const at = parts[0] === "mwlite" ? 1 : 0;
  if (parts[at] === "in" && parts[at + 1]) return `https://www.linkedin.com/in/${cleanSlug(parts[at + 1])}`;
  if (parts[at] === "pub" && parts[at + 1]) return `https://www.linkedin.com/pub/${parts.slice(at + 1).map(cleanSlug).join("/")}`;
  return null;
}

function cleanSlug(seg: string): string {
  let s = seg;
  try {
    s = decodeURIComponent(seg);
  } catch {
    /* keep as written */
  }
  return encodeURIComponent(s.trim().toLowerCase()).replace(/%2D/gi, "-");
}

/* ------------------------------------------------------------------ variables (shared with the page) */

export const TEMPLATE_VARIABLES = LINKEDIN_TEMPLATE_VARIABLES;
export const unknownVariables = linkedInUnknownVariables;
export const renderTemplate = renderLinkedInTemplate;
export const charCount = linkedInCharCount;

/** Null when the note is fine; otherwise why it can't be saved / sent. */
export function connectionNoteProblem(note: string | null | undefined): string | null {
  if (note == null || note === "") return null;
  if (charCount(note) > CONNECTION_NOTE_MAX) return `The connection request note is ${charCount(note)} characters; LinkedIn allows at most ${CONNECTION_NOTE_MAX}.`;
  return null;
}

/* ------------------------------------------------------------------ statuses and branching */

export const CONNECTION_STATUSES = ["connected", "not_connected", "request_pending", "unknown"] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];
export const MESSAGE_STATUSES = ["queued", "sent", "skipped", "failed", "replied"] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];
export type ActionKind = "dm" | "request";
/** waiting = a DM held until the connection request is accepted. */
export type ActionStatus = "waiting" | "queued" | "in_progress" | "sent" | "skipped" | "failed";
export const OPEN_STATUSES: readonly ActionStatus[] = ["waiting", "queued", "in_progress"];

/**
 * What "Add to queue" does for one contact + template:
 *   connected        → a DM (text + media), queued
 *   request_pending  → the DM, waiting for the request to be accepted (no second invitation)
 *   not_connected / unknown → a connection request with the short note (no media); the DM follows on acceptance
 * Unknown is treated as not connected: in Assisted mode the card has both "Mark sent" and "Mark request sent", and in
 * Full auto the runner sees the profile's Message button and reports "already connected" instead of inviting.
 */
export function planFor(status: string): { kind: ActionKind; status: "queued" | "waiting" } {
  if (status === "connected") return { kind: "dm", status: "queued" };
  if (status === "request_pending") return { kind: "dm", status: "waiting" };
  return { kind: "request", status: "queued" };
}

export type ExistingAction = { kind: ActionKind; status: string };

/**
 * Why a contact is NOT queued for a template, or null when it may be. Never the same person twice with the same
 * template: any row for (contact, template, kind) that isn't skipped/failed blocks it, and a sent DM blocks
 * everything for that template. Someone who replied is never queued again.
 */
export function queueBlocker(
  contact: { connectionStatus: string; messageStatus: string | null },
  existing: ExistingAction[],
  plan: { kind: ActionKind },
): "replied" | "already_sent" | "already_queued" | "request_pending" | null {
  if (contact.messageStatus === "replied") return "replied";
  if (existing.some((a) => a.kind === "dm" && a.status === "sent")) return "already_sent";
  const same = existing.find((a) => a.kind === plan.kind);
  if (same && same.status === "sent") return "already_sent";
  if (same && (OPEN_STATUSES as readonly string[]).includes(same.status)) return "already_queued";
  if (plan.kind === "request" && existing.some((a) => a.kind === "dm" && (OPEN_STATUSES as readonly string[]).includes(a.status))) return "already_queued";
  if (plan.kind === "request" && existing.some((a) => a.kind === "request" && a.status === "sent")) return "request_pending";
  return null;
}

/* ------------------------------------------------------------------ settings */

export interface InboxLimits {
  dailyDmCap: number;
  dailyRequestCap: number;
  weeklyRequestCap: number;
  gapMinSeconds: number;
  gapMaxSeconds: number;
}

export interface InboxWindow {
  startTime: string;
  endTime: string;
  timezone: string;
  startDate: string | null;
  endDate: string | null;
}

/** Problems with a settings save, by field (empty = fine). */
export function settingsProblems(s: InboxLimits & InboxWindow): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(LIMITS) as (keyof typeof LIMITS)[]) {
    const v = s[key];
    const { min, max } = LIMITS[key];
    if (!Number.isInteger(v) || v < min || v > max) out[key] = `Must be a whole number from ${min} to ${max}.`;
  }
  if (!out.gapMinSeconds && !out.gapMaxSeconds && s.gapMinSeconds > s.gapMaxSeconds) out.gapMaxSeconds = "Must be at least the minimum gap.";
  if (!out.weeklyRequestCap && !out.dailyRequestCap && s.weeklyRequestCap < s.dailyRequestCap)
    out.weeklyRequestCap = "Must be at least the daily request cap.";
  const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!hhmm.test(s.startTime)) out.startTime = "Use HH:mm.";
  if (!hhmm.test(s.endTime)) out.endTime = "Use HH:mm.";
  if (!out.startTime && !out.endTime && s.startTime === s.endTime) out.endTime = "End time must differ from the start time.";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: s.timezone });
  } catch {
    out.timezone = "Unknown time zone.";
  }
  const date = /^\d{4}-\d{2}-\d{2}$/;
  if (s.startDate != null && !date.test(s.startDate)) out.startDate = "Use YYYY-MM-DD.";
  if (s.endDate != null && !date.test(s.endDate)) out.endDate = "Use YYYY-MM-DD.";
  if (!out.startDate && !out.endDate && s.startDate && s.endDate && s.endDate < s.startDate) out.endDate = "End date must be on or after the start date.";
  return out;
}

/** Settings → Run DM (migration 0051): Run DM's own keys. The helper token is set separately (never in this body). */
export interface RunDmSettingsInput extends InboxLimits {
  enabled: boolean;
  helperUrl: string | null;
  startTime: string;
  endTime: string;
  timezone: string;
  fallbackCompany: string | null;
  fallbackPosition: string | null;
}

/** Problems with a Run DM settings save, by field (empty = fine). Same rules as the page shows. */
export function runDmSettingsProblems(s: RunDmSettingsInput): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(RUN_DM_LIMITS) as (keyof typeof RUN_DM_LIMITS)[]) {
    const v = s[key];
    const { min, max } = RUN_DM_LIMITS[key];
    if (!Number.isInteger(v) || v < min || v > max) out[key] = `Must be a whole number from ${min} to ${max}.`;
  }
  if (!out.gapMinSeconds && !out.gapMaxSeconds && s.gapMinSeconds > s.gapMaxSeconds) out.gapMaxSeconds = "Must be at least the minimum gap.";
  if (!out.weeklyRequestCap && !out.dailyRequestCap && s.weeklyRequestCap < s.dailyRequestCap)
    out.weeklyRequestCap = "Must be at least the daily request cap.";
  const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!hhmm.test(s.startTime)) out.startTime = "Use HH:mm.";
  if (!hhmm.test(s.endTime)) out.endTime = "Use HH:mm.";
  if (!out.startTime && !out.endTime && s.endTime <= s.startTime) out.endTime = "End time must be after the start time.";
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: s.timezone });
  } catch {
    out.timezone = "Unknown time zone.";
  }
  const urlProblem = helperUrlProblem(s.helperUrl);
  if (urlProblem) out.helperUrl = urlProblem;
  for (const key of ["fallbackCompany", "fallbackPosition"] as const) {
    const v = s[key];
    if (v == null) continue;
    if (v.length > RUN_DM_FALLBACK_MAX) out[key] = `At most ${RUN_DM_FALLBACK_MAX} characters.`;
    else if (/[{}]/.test(v)) out[key] = "Can't contain { or }.";
  }
  return out;
}

/** The helper's address: empty, or an http(s) address without a user name or password, at most RUN_DM_URL_MAX long. */
export function helperUrlProblem(v: string | null): string | null {
  if (v == null || v === "") return null;
  if (v.length > RUN_DM_URL_MAX) return `At most ${RUN_DM_URL_MAX} characters.`;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return "Use an address like http://127.0.0.1:8765";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "Must start with http:// or https://";
  if (u.username || u.password) return "Leave out any user name or password.";
  return null;
}

/* ------------------------------------------------------------------ the working window */

export type WindowState =
  | { open: true; closesAt: Date }
  | { open: false; reason: "before_start_date" | "after_end_date" | "outside_hours"; opensAt: Date | null };

/**
 * Whether actions may happen now: inside start time → end time (a hard stop) in the time zone, on a day between the
 * start date and end date (both optional, inclusive). An end time before the start time means the window runs past
 * midnight (it belongs to the day it starts on).
 */
export function windowState(w: InboxWindow, now = new Date()): WindowState {
  const tz = w.timezone;
  const today = dayKeyIn(tz, now);
  const start = hhmmToMinutes(w.startTime);
  const end = hhmmToMinutes(w.endTime);
  const overnight = end <= start;
  const at = (day: string, minutes: number) => {
    const [y, m, d] = day.split("-").map(Number);
    return zonedTimeToDate(y, m, d, Math.floor(minutes / 60), minutes % 60, tz);
  };
  const addDays = (day: string, n: number) => {
    const [y, m, d] = day.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
  };
  const inDates = (day: string) => (!w.startDate || day >= w.startDate) && (!w.endDate || day <= w.endDate);

  // The windows that could contain `now`: today's, and (overnight) yesterday's.
  const candidates = overnight ? [addDays(today, -1), today] : [today];
  for (const day of candidates) {
    const open = at(day, start);
    const close = overnight ? at(addDays(day, 1), end) : at(day, end);
    if (now >= open && now < close && inDates(day)) return { open: true, closesAt: close };
  }
  if (w.endDate && today > w.endDate && !(overnight && addDays(today, -1) === w.endDate && now < at(today, end)))
    return { open: false, reason: "after_end_date", opensAt: null };
  // Next opening: the first day from today (or the start date) whose window starts after now.
  let day = w.startDate && w.startDate > today ? w.startDate : today;
  for (let i = 0; i < 400; i++, day = addDays(day, 1)) {
    if (w.endDate && day > w.endDate) return { open: false, reason: "after_end_date", opensAt: null };
    const open = at(day, start);
    if (open > now && inDates(day))
      return { open: false, reason: w.startDate && today < w.startDate ? "before_start_date" : "outside_hours", opensAt: open };
  }
  return { open: false, reason: "outside_hours", opensAt: null };
}

/* ------------------------------------------------------------------ caps and gaps */

export interface SentCounts {
  /** DMs sent since midnight in the settings' time zone. */
  dmToday: number;
  /** Connection requests sent since midnight. */
  requestsToday: number;
  /** Connection requests sent in the last 7 days (rolling). */
  requestsThisWeek: number;
}

export function capsLeft(limits: InboxLimits, c: SentCounts): { dm: number; request: number; requestDaily: number; requestWeekly: number } {
  const requestDaily = Math.max(0, limits.dailyRequestCap - c.requestsToday);
  const requestWeekly = Math.max(0, limits.weeklyRequestCap - c.requestsThisWeek);
  return { dm: Math.max(0, limits.dailyDmCap - c.dmToday), request: Math.min(requestDaily, requestWeekly), requestDaily, requestWeekly };
}

/** Bounds for counting: midnight today in the time zone, and 7 days ago. */
export function countBounds(tz: string, now = new Date()): { todayStart: Date; weekStart: Date } {
  return { todayStart: startOfTodayIn(tz, now), weekStart: new Date(now.getTime() - 7 * 24 * 3_600_000) };
}

/** A random gap in whole seconds, min…max inclusive. `rand` is injectable for tests. */
export function randomGapSeconds(min: number, max: number, rand: () => number = Math.random): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return lo + Math.floor(rand() * (hi - lo + 1));
}

/* ------------------------------------------------------------------ what may happen next */

export type Gate =
  | { ok: true; kinds: ActionKind[] }
  | { ok: false; reason: "paused" | "before_start_date" | "after_end_date" | "outside_hours" | "gap" | "caps_reached"; message: string; until: Date | null };

/**
 * The one check every next action goes through, Assisted and Full auto alike: paused → never; outside the window →
 * wait; inside the random gap → wait; then which kinds still have cap left (DMs and requests are capped separately,
 * so a full request cap still lets DMs through).
 */
export function gateNext(
  input: { paused: boolean; pauseReason: string | null; nextActionAt: Date | null; window: WindowState; limits: InboxLimits; counts: SentCounts },
  now = new Date(),
): Gate {
  if (input.paused) return { ok: false, reason: "paused", message: input.pauseReason || "The run is paused.", until: null };
  const w = input.window;
  if (!w.open) {
    const message =
      w.reason === "after_end_date"
        ? "The end date has passed. Change the dates in Settings to continue."
        : w.reason === "before_start_date"
          ? "The start date hasn't come yet."
          : "Outside working hours.";
    return { ok: false, reason: w.reason, message, until: w.opensAt };
  }
  if (input.nextActionAt && input.nextActionAt > now)
    return { ok: false, reason: "gap", message: "Waiting the gap between actions.", until: input.nextActionAt };
  const left = capsLeft(input.limits, input.counts);
  const kinds: ActionKind[] = [];
  if (left.dm > 0) kinds.push("dm");
  if (left.request > 0) kinds.push("request");
  if (kinds.length === 0) return { ok: false, reason: "caps_reached", message: "Today's limits are reached. The queue continues tomorrow.", until: null };
  return { ok: true, kinds };
}

/* ------------------------------------------------------------------ LinkedIn warnings */

/**
 * Text or addresses that mean LinkedIn is warning the account: stop at once (pause), never retry. Used by the runner
 * reports and by "Report a LinkedIn warning" in Assisted mode.
 */
export const WARNING_KINDS = ["captcha", "identity_check", "restriction", "warning", "limit", "logged_out", "other"] as const;
export type WarningKind = (typeof WARNING_KINDS)[number];

export function warningPauseReason(kind: WarningKind, text: string | null | undefined): string {
  const label: Record<WarningKind, string> = {
    captcha: "LinkedIn showed a CAPTCHA",
    identity_check: "LinkedIn asked to verify the account's identity",
    restriction: "LinkedIn showed a restriction notice",
    warning: "LinkedIn showed a warning",
    limit: "LinkedIn says a limit was reached",
    logged_out: "LinkedIn signed the browser out",
    other: "A LinkedIn problem was reported",
  };
  const extra = (text ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  return `${label[kind]}. The run was paused; nothing will be sent until an admin resumes it.${extra ? ` (${extra})` : ""}`;
}

/** Today's key in the settings' time zone ("2026-12-09"). */
export const todayIn = (tz: string, now = new Date()) => dayKeyIn(tz, now);
