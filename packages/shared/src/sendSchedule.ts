// Scheduled sending: the schedule's shape, its validation and the cron it becomes. One independent schedule per
// channel: email (ENABLE_SEND_SCHEDULE), WhatsApp (ENABLE_WHATSAPP_SCHEDULE) and AI calls, one per language
// (ENABLE_CALL_SCHEDULE). Shared so each page's card shows the same cron the API saves. Pure: no I/O, no clock.

import { z } from "zod";
import { AI_CALL_LANGUAGES, type AiCallLanguage } from "./aiCallLanguages.js";

/** email | whatsapp | calls-<language> (calls-en, calls-ta, ...). */
export type SendScheduleChannel = "email" | "whatsapp" | `calls-${AiCallLanguage}`;

export function isSendScheduleChannel(v: string): v is SendScheduleChannel {
  if (v === "email" || v === "whatsapp") return true;
  return v.startsWith("calls-") && (AI_CALL_LANGUAGES as readonly string[]).includes(v.slice(6));
}

/** The call language of a calls-<lang> channel, else null. */
export function callLanguageOfChannel(channel: SendScheduleChannel): AiCallLanguage | null {
  return channel.startsWith("calls-") ? (channel.slice(6) as AiCallLanguage) : null;
}

export const SEND_SCHEDULE_FREQUENCIES = ["daily", "weekly", "monthly"] as const;
export type SendScheduleFrequency = (typeof SEND_SCHEDULE_FREQUENCIES)[number];
/**
 * What the card offers for a NEW schedule. "monthly" is no longer offered: a schedule already saved as Monthly keeps
 * running as saved (the API still accepts it when the saved schedule is Monthly) and the card shows it read-only.
 */
export const SEND_SCHEDULE_OFFERED_FREQUENCIES = ["daily", "weekly"] as const satisfies readonly SendScheduleFrequency[];
/** Weekly: at least 1 and at most this many weekdays. */
export const SEND_SCHEDULE_MAX_WEEKLY_DAYS = 2;

/** 0 = Sunday … 6 = Saturday (cron's numbering). */
export const WEEKDAYS = [
  { value: 1, short: "Mon", label: "Monday" },
  { value: 2, short: "Tue", label: "Tuesday" },
  { value: 3, short: "Wed", label: "Wednesday" },
  { value: 4, short: "Thu", label: "Thursday" },
  { value: 5, short: "Fri", label: "Friday" },
  { value: 6, short: "Sat", label: "Saturday" },
  { value: 0, short: "Sun", label: "Sunday" },
] as const;

export const SEND_SCHEDULE_DEFAULT_START = "08:00";
export const SEND_SCHEDULE_DEFAULT_END = "09:00";
/** The card's time zone when nothing is saved yet (India), not the server's UTC. */
export const SEND_SCHEDULE_DEFAULT_TIMEZONE = "Asia/Kolkata";
/** WhatsApp "Contacts per run": default, bounds and the quick-pick chips. */
export const SEND_SCHEDULE_DEFAULT_LIMIT = 50;
export const SEND_SCHEDULE_LIMIT_MIN = 1;
export const SEND_SCHEDULE_LIMIT_MAX = 500;
export const SEND_SCHEDULE_LIMIT_CHIPS = [25, 50, 100, 200] as const;
/** WhatsApp random gap between messages, seconds. */
export const SEND_SCHEDULE_DEFAULT_GAP_MIN = 20;
export const SEND_SCHEDULE_DEFAULT_GAP_MAX = 60;
export const SEND_SCHEDULE_GAP_FLOOR = 5;
export const SEND_SCHEDULE_GAP_CEILING = 3600;
/**
 * AI calls "Calls per run" (stored in the same contactsPerRun field): the card's default for a fresh schedule. A saved
 * call schedule without a value (null, e.g. saved before this field) has NO limit, exactly as before. Bounds as above.
 */
export const SEND_SCHEDULE_DEFAULT_CALLS_PER_RUN = 20;
/**
 * Calls "Gap between calls": default and bounds. The AI call service refuses a gap under AI_CALLS_MIN_GAP_SEC
 * (default 10), so the schedule never accepts less: a lower gap used to save fine, then every run failed with
 * "Not started: Gap between calls must be at least 10 seconds". The server raises the floor further if
 * AI_CALLS_MIN_GAP_SEC is set higher.
 */
export const SEND_SCHEDULE_CALL_GAP_DEFAULT = 30;
export const SEND_SCHEDULE_CALL_GAP_MIN = 10;
export const SEND_SCHEDULE_CALL_GAP_MAX = 600;
/** The call length the fit hint assumes when this language has no finished calls yet. */
export const SEND_SCHEDULE_FALLBACK_CALL_SECONDS = 120;
/**
 * Email "Daily limit (optional)": most emails this schedule sends per day (the schedule's time zone, from 12:00 AM),
 * across all its runs that day. null = no limit. Quick-pick chips on the card.
 */
export const SEND_SCHEDULE_DAILY_LIMIT_MIN = 1;
export const SEND_SCHEDULE_DAILY_LIMIT_MAX = 2000;
export const SEND_SCHEDULE_DAILY_LIMIT_CHIPS = [25, 50, 100, 200] as const;
/** Email "Auto increase" warm-up: day 1 allows 25 (or the daily limit if lower), then +10% per day the schedule sent. */
export const SEND_SCHEDULE_WARMUP_START = 25;
export const SEND_SCHEDULE_WARMUP_STEP = 0.1;

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** "2026-12-09" that is a real calendar day (not 2026-02-31). */
export function isDateKey(v: unknown): v is string {
  if (typeof v !== "string" || !YMD.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number);
  const t = new Date(Date.UTC(y!, m! - 1, d!));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m! - 1 && t.getUTCDate() === d;
}

const dateKey = z.string().refine(isDateKey, "Use a date like 2026-12-09");

/** What the Contacts card sends on Save & Start. */
export const sendScheduleInputSchema = z
  .object({
    frequency: z.enum(SEND_SCHEDULE_FREQUENCIES),
    daysOfWeek: z.array(z.number().int().min(0).max(6)).max(7).default([]),
    dayOfMonth: z.number().int().min(1).max(31).nullable().default(null),
    windowStart: z.string().regex(HHMM, "Use HH:MM (24-hour)"),
    windowEnd: z.string().regex(HHMM, "Use HH:MM (24-hour)"),
    timezone: z.string().min(1).max(64),
    /** Email / WhatsApp template id, or the call flow id (null = the English default agent). */
    templateId: z.string().min(1).max(191).nullable(),
    /** Email only: the list whose contacts are sent to. */
    listId: z.string().min(1).max(191).nullable().default(null),
    /** Calls only: seconds between the end of one call and the next (the run's gap). */
    gapSeconds: z
      .number()
      .int("Whole seconds")
      .min(SEND_SCHEDULE_CALL_GAP_MIN, `Gap between calls must be at least ${SEND_SCHEDULE_CALL_GAP_MIN} seconds`)
      .max(SEND_SCHEDULE_CALL_GAP_MAX, `Gap between calls must be at most ${SEND_SCHEDULE_CALL_GAP_MAX} seconds`)
      .nullable()
      .default(null),
    /** WhatsApp only: most contacts one run sends to (null = only the window limits it, as before 0047). */
    contactsPerRun: z.number().int().min(SEND_SCHEDULE_LIMIT_MIN).max(SEND_SCHEDULE_LIMIT_MAX).nullable().default(null),
    /** WhatsApp only: the random gap between messages, seconds (null = the server's WHATSAPP_MIN/MAX_DELAY_SEC). */
    gapMinSeconds: z.number().int().min(SEND_SCHEDULE_GAP_FLOOR).max(SEND_SCHEDULE_GAP_CEILING).nullable().default(null),
    gapMaxSeconds: z.number().int().min(SEND_SCHEDULE_GAP_FLOOR).max(SEND_SCHEDULE_GAP_CEILING).nullable().default(null),
    /** Email only: most emails per day from this schedule (null = no limit). Never 0. */
    dailyLimit: z
      .number()
      .int("Whole numbers only")
      .min(SEND_SCHEDULE_DAILY_LIMIT_MIN, `Daily limit must be at least ${SEND_SCHEDULE_DAILY_LIMIT_MIN}`)
      .max(SEND_SCHEDULE_DAILY_LIMIT_MAX, `Daily limit must be at most ${SEND_SCHEDULE_DAILY_LIMIT_MAX}`)
      .nullable()
      .default(null),
    /** Email only: warm up from 25 a day, +10% per sending day, up to the daily limit. */
    autoIncrease: z.boolean().default(false),
    /** Email only: the user confirmed that an end time earlier than the start means "past midnight". */
    overnightConfirmed: z.boolean().default(false),
    /**
     * "Remove contact from list after send" (calls: "after Interested / Not interested"). Default OFF. When on, a
     * successful scheduled send (calls: an Interested / Not interested result) archives the contact (migration 0048).
     * Each channel and each call language has its own switch.
     */
    removeAfterSend: z.boolean().default(false),
    /**
     * The schedule's dates, "YYYY-MM-DD" in its time zone, both days included: no run starts before startDate or
     * after endDate, and a run on endDate never sends past midnight. null startDate = no lower bound (a schedule saved
     * before dates existed: read as its saved day). null endDate = no end (only schedules saved before dates existed;
     * Save & Start requires one). Save & Start fills an empty startDate with today.
     */
    startDate: dateKey.nullable().default(null),
    endDate: dateKey.nullable().default(null),
  })
  .superRefine((v, ctx) => {
    if (v.frequency === "weekly" && v.daysOfWeek.length === 0) {
      ctx.addIssue({ code: "custom", path: ["daysOfWeek"], message: "Pick at least one day of the week" });
    }
    if (v.frequency === "weekly" && new Set(v.daysOfWeek).size > SEND_SCHEDULE_MAX_WEEKLY_DAYS) {
      ctx.addIssue({ code: "custom", path: ["daysOfWeek"], message: `Pick at most ${SEND_SCHEDULE_MAX_WEEKLY_DAYS} days of the week` });
    }
    if (v.startDate && v.endDate && v.endDate < v.startDate) {
      ctx.addIssue({ code: "custom", path: ["endDate"], message: "The end date must be on or after the start date" });
    }
    if (v.frequency === "monthly" && v.dayOfMonth == null) {
      ctx.addIssue({ code: "custom", path: ["dayOfMonth"], message: "Pick a day of the month" });
    }
    if (v.windowStart === v.windowEnd) {
      ctx.addIssue({ code: "custom", path: ["windowEnd"], message: "The end time must differ from the start time" });
    }
    if ((v.gapMinSeconds == null) !== (v.gapMaxSeconds == null)) {
      ctx.addIssue({ code: "custom", path: ["gapMaxSeconds"], message: "Give both the minimum and the maximum gap" });
    } else if (v.gapMinSeconds != null && v.gapMaxSeconds != null && v.gapMinSeconds > v.gapMaxSeconds) {
      ctx.addIssue({ code: "custom", path: ["gapMaxSeconds"], message: "The maximum gap must be at least the minimum" });
    }
  });
export type SendScheduleInput = z.infer<typeof sendScheduleInputSchema>;

/** The saved schedule (Setting key sendSchedule[.channel]). Field names follow the request: cron, window_start, … */
export interface SendScheduleConfig extends SendScheduleInput {
  channel: SendScheduleChannel;
  cron: string;
  enabled: boolean;
  savedAt: string; // ISO
  savedBy: string | null; // email
  /** Set by the scheduler once the end date has passed: the schedule stopped by itself ("Completed"). */
  completedAt?: string | null;
}

/** "08:00" → 480. */
export function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** Minutes from the start time to the end time; an end at or before the start means the next day. */
export function windowLengthMinutes(windowStart: string, windowEnd: string): number {
  const diff = hhmmToMinutes(windowEnd) - hhmmToMinutes(windowStart);
  return diff > 0 ? diff : diff + 24 * 60;
}

/** The cron expression that fires at the window's start on the chosen days ("minute hour day-of-month month weekday"). */
export function buildSendScheduleCron(v: Pick<SendScheduleInput, "frequency" | "daysOfWeek" | "dayOfMonth" | "windowStart">): string {
  const [h, m] = v.windowStart.split(":").map(Number);
  const time = `${m} ${h}`;
  if (v.frequency === "weekly") {
    const days = [...new Set(v.daysOfWeek)].sort((a, b) => a - b);
    return `${time} * * ${days.join(",")}`;
  }
  if (v.frequency === "monthly") return `${time} ${v.dayOfMonth ?? 1} * *`;
  return `${time} * * *`;
}

/** "Every Mon, Wed, 8:00 AM–9:00 AM" (12-hour). */
export function describeSendSchedule(v: Pick<SendScheduleInput, "frequency" | "daysOfWeek" | "dayOfMonth" | "windowStart" | "windowEnd">): string {
  const window = `${formatHHMM12(v.windowStart)}–${formatHHMM12(v.windowEnd)}${hhmmToMinutes(v.windowEnd) <= hhmmToMinutes(v.windowStart) ? " (next day)" : ""}`;
  if (v.frequency === "weekly") {
    const names = WEEKDAYS.filter((d) => v.daysOfWeek.includes(d.value)).map((d) => d.short);
    return `Every ${names.join(", ")}, ${window}`;
  }
  if (v.frequency === "monthly") {
    const d = v.dayOfMonth ?? 1;
    return `Monthly on day ${d}, ${window}${d > 28 ? " (months without that day are skipped)" : ""}`;
  }
  return `Every day, ${window}`;
}

/** One run's summary as the API returns it (scheduled_send_runs). */
export interface SendScheduleRunView {
  id: string;
  status: string;
  startedAt: string;
  endedAt: string | null;
  windowEndAt: string;
  processed: number;
  sent: number;
  failed: number;
  skipped: number;
  pendingLeft: number;
  stoppedByDeadline: boolean;
  note: string | null;
  batchId: string | null;
  /** Why it ended: limit | deadline | completed | paused | cancelled | daily_cap | failed | nothing_to_do | ... */
  stopReason: string | null;
  /** WhatsApp "Contacts per run" the run started with (null = no limit). */
  runLimit: number | null;
  /** While running: done so far / to send in this run (null when the channel can't tell). */
  progress: { sent: number; failed: number; toSend: number } | null;
}

/** The stats row above a page's contact table (WhatsApp). "Today" is in the schedule's time zone. */
export interface SendScheduleStats {
  totalContacts: number;
  sentToday: number;
  scheduledSentToday: number;
}

/** A run's status → its stop reason (migration 0047). A finished run that was cut short by its limit is "limit". */
export function stopReasonForStatus(status: string): string | null {
  switch (status) {
    case "stopped_window":
      return "deadline";
    case "stopped_limit":
      return "limit";
    case "done":
      return "completed";
    case "stopped_disabled":
      return "paused";
    case "stopped_daily_cap":
      return "daily_cap";
    case "stopped_daily_limit":
      return "daily_limit";
    case "skipped_overlap":
      return "overlap";
    case "running":
      return null;
    default:
      return status; // cancelled | failed | nothing_to_do | not_started
  }
}

/** Which channels' schedules the API offers (each has its own .env switch). */
export interface SendScheduleFlags {
  email: boolean;
  whatsapp: boolean;
  calls: boolean;
}

/** The message a contact already emailed by the schedule gets when it comes round again (a re-upload). */
export function alreadyRunMessage(sentAt: Date | string, timezone: string): string {
  const d = typeof sentAt === "string" ? new Date(sentAt) : sentAt;
  let when: string;
  try {
    // "7 Dec 2026, 8:00 AM": 12-hour like every schedule time (ICU's narrow space before AM/PM made plain).
    const date = d.toLocaleDateString("en-GB", { timeZone: timezone, dateStyle: "medium" });
    const time = d.toLocaleTimeString("en-US", { timeZone: timezone, hour: "numeric", minute: "2-digit" }).replace(/\s/g, " ");
    when = `${date}, ${time}`;
  } catch {
    when = d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
  return `This data was already run on ${when}. Skipped.`;
}


/* ------------------------------------------------------------------ the card's live summary (pure, tested) */

type ZonedParts = { y: number; m: number; d: number; h: number; mi: number };

function zonedParts(at: Date, tz: string): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour") % 24, mi: get("minute") };
}

/** The instant a wall-clock time in `tz` happens (DST-safe for the usual one-hour shifts). */
export function zonedTimeToDate(y: number, m: number, d: number, h: number, mi: number, tz: string): Date {
  const want = Date.UTC(y, m - 1, d, h, mi);
  let guess = want;
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(new Date(guess), tz);
    const diff = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - want;
    if (diff === 0) break;
    guess -= diff;
  }
  return new Date(guess);
}

/** Midnight today in `tz`. */
export function startOfTodayIn(tz: string, now = new Date()): Date {
  const p = zonedParts(now, tz);
  return zonedTimeToDate(p.y, p.m, p.d, 0, 0, tz);
}

/**
 * The next window of a schedule: the one open right now (openNow) or the next to start. Null for a bad time zone or
 * a schedule that never fires (e.g. Weekly with no day picked).
 */
export function nextScheduleWindow(
  v: Pick<SendScheduleInput, "frequency" | "daysOfWeek" | "dayOfMonth" | "windowStart" | "windowEnd" | "timezone"> & ScheduleDates,
  now = new Date(),
): { start: Date; end: Date; openNow: boolean } | null {
  let today: ZonedParts;
  try {
    today = zonedParts(now, v.timezone);
  } catch {
    return null;
  }
  const [h, mi] = v.windowStart.split(":").map(Number);
  const minutes = windowLengthMinutes(v.windowStart, v.windowEnd);
  // The dates: no window before the start date, none after the end date, and the end date's window stops at midnight.
  const endsAt = scheduleEndsAt(v);
  if (endsAt && now >= endsAt) return null;
  const todayUtc = Date.UTC(today.y, today.m - 1, today.d);
  const startOffset = isDateKey(v.startDate) ? Math.max(-1, Math.round((dateKeyToUtc(v.startDate) - todayUtc) / 86_400_000)) : -1;
  // From yesterday (a window past midnight may still be open) up to ~13 months ahead (day 31 skips short months).
  for (let k = startOffset; k <= startOffset + 401; k++) {
    const day = new Date(Date.UTC(today.y, today.m - 1, today.d + k));
    const key = utcDayKey(day);
    if (!dayInScheduleRange(key, v)) {
      if (v.endDate && key > v.endDate) return null;
      continue;
    }
    const weekday = day.getUTCDay();
    const dom = day.getUTCDate();
    const fires =
      v.frequency === "daily" ||
      (v.frequency === "weekly" && v.daysOfWeek.includes(weekday)) ||
      (v.frequency === "monthly" && dom === (v.dayOfMonth ?? 1));
    if (!fires) continue;
    const start = zonedTimeToDate(day.getUTCFullYear(), day.getUTCMonth() + 1, dom, h ?? 0, mi ?? 0, v.timezone);
    const fullEnd = new Date(start.getTime() + minutes * 60_000);
    const end = endsAt && endsAt < fullEnd ? endsAt : fullEnd;
    if (end > now) return { start, end, openNow: start <= now };
  }
  return null;
}

/* ------------------------------------------------------------------ start date / end date */

/** The dates part of a schedule. Both optional: schedules saved before dates existed have neither. */
export type ScheduleDates = { startDate?: string | null; endDate?: string | null };

function dateKeyToUtc(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return Date.UTC(y!, m! - 1, d!);
}

function utcDayKey(day: Date): string {
  return `${day.getUTCFullYear()}-${String(day.getUTCMonth() + 1).padStart(2, "0")}-${String(day.getUTCDate()).padStart(2, "0")}`;
}

/** Is the day "YYYY-MM-DD" inside the schedule's dates (both included)? No start / no end = open on that side. */
export function dayInScheduleRange(day: string, v: ScheduleDates): boolean {
  if (v.startDate && day < v.startDate) return false;
  if (v.endDate && day > v.endDate) return false;
  return true;
}

/** Midnight after the end date in the schedule's time zone: nothing is sent from then on. null = no end date. */
export function scheduleEndsAt(v: ScheduleDates & { timezone: string }): Date | null {
  if (!isDateKey(v.endDate)) return null;
  try {
    return dayBoundsIn(v.endDate, v.timezone).end;
  } catch {
    return null;
  }
}

/** Has the schedule finished for good: marked Completed, or its end date is over in its time zone? */
export function scheduleIsOver(v: ScheduleDates & { timezone: string; completedAt?: string | null }, now = new Date()): boolean {
  if (v.completedAt) return true;
  const endsAt = scheduleEndsAt(v);
  return endsAt != null && now >= endsAt;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-09" → "9 Dec 2026". */
export function formatDateKey(day: string): string {
  if (!isDateKey(day)) return day;
  const [y, m, d] = day.split("-").map(Number);
  return `${d} ${MONTHS[m! - 1]} ${y}`;
}

/** "from 9 Dec 2026 to 15 Dec 2026" / "from 9 Dec 2026, no end date" / "" (no dates). */
export function dateRangePhrase(v: ScheduleDates): string {
  const from = isDateKey(v.startDate) ? formatDateKey(v.startDate) : null;
  const to = isDateKey(v.endDate) ? formatDateKey(v.endDate) : null;
  if (from && to) return from === to ? `on ${from} only` : `from ${from} to ${to}`;
  if (from) return `from ${from}, no end date`;
  if (to) return `until ${to}`;
  return "";
}

/**
 * The card's and Save & Start's date checks. `today` = today's "YYYY-MM-DD" in the schedule's time zone. The start
 * date may not be in the past; the end date is required and may not be before the start date.
 */
export function scheduleDateErrors(v: ScheduleDates, today: string): { startDate: string | null; endDate: string | null } {
  let startDate: string | null = null;
  let endDate: string | null = null;
  if (!v.startDate) startDate = "Pick a start date.";
  else if (!isDateKey(v.startDate)) startDate = "Use a real date.";
  else if (v.startDate < today) startDate = "The start date can't be in the past.";
  if (!v.endDate) endDate = "Pick an end date.";
  else if (!isDateKey(v.endDate)) endDate = "Use a real date.";
  else if (v.endDate < today) endDate = "The end date can't be in the past.";
  else if (isDateKey(v.startDate) && v.endDate < v.startDate) endDate = "The end date must be on or after the start date.";
  return { startDate, endDate };
}

/**
 * The window to show as "next run": like nextScheduleWindow, but a window that is open now and already had its run
 * (finished, stopped, cancelled) is skipped, so the next one is shown instead of "now".
 */
export function upcomingScheduleWindow(
  v: Pick<SendScheduleInput, "frequency" | "daysOfWeek" | "dayOfMonth" | "windowStart" | "windowEnd" | "timezone"> & ScheduleDates,
  runs: ReadonlyArray<{ status: string; startedAt: string | Date; endedAt?: string | Date | null; note?: string | null }>,
  now = new Date(),
  /** The schedule's savedAt: a run that never started and ended before it doesn't use the window up (it is retried). */
  savedAt?: string | Date | null,
): { start: Date; end: Date; openNow: boolean } | null {
  const w = nextScheduleWindow(v, now);
  if (!w?.openNow) return w;
  const saved = savedAt ? new Date(savedAt).getTime() : null;
  const ranAlready = runs.some((r) => {
    if (r.status === "running" || r.status === "skipped_overlap") return false;
    if (new Date(r.startedAt).getTime() < w.start.getTime() - 60_000) return false;
    const retried = saved != null && runNeverStarted(r.status, r.note ?? null) && r.endedAt != null && new Date(r.endedAt).getTime() < saved;
    return !retried;
  });
  return ranAlready ? nextScheduleWindow(v, new Date(w.end.getTime() + 1000)) : w;
}

/** "08:00" → "8:00 AM", "20:30" → "8:30 PM". */
export function formatHHMM12(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  const hour = h ?? 0;
  return `${hour % 12 === 0 ? 12 : hour % 12}:${String(m ?? 0).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}

/** "Asia/Kolkata" → "IST"; others → the short name the browser knows ("UTC", "GMT+4"), else the id. */
export function timezoneLabel(tz: string, at = new Date()): string {
  if (tz === "Asia/Kolkata" || tz === "Asia/Calcutta") return "IST";
  try {
    const name = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" })
      .formatToParts(at)
      .find((p) => p.type === "timeZoneName")?.value;
    return name ?? tz;
  } catch {
    return tz;
  }
}

/** "Today 8:00 AM" / "Tomorrow 8:00 AM" / "Mon 15 Dec, 8:00 AM", in the schedule's time zone. */
export function formatNextRun(start: Date, tz: string, now = new Date()): string {
  const a = zonedParts(start, tz);
  const b = zonedParts(now, tz);
  const days = Math.round((Date.UTC(a.y, a.m - 1, a.d) - Date.UTC(b.y, b.m - 1, b.d)) / 86_400_000);
  const time = formatHHMM12(`${String(a.h).padStart(2, "0")}:${String(a.mi).padStart(2, "0")}`);
  if (days === 0) return `Today ${time}`;
  if (days === 1) return `Tomorrow ${time}`;
  const date = new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(start);
  return `${date}, ${time}`;
}

/** "Every day" / "Every Mon, Wed, Fri" / "Monthly on day 5". */
export function frequencyPhrase(v: Pick<SendScheduleInput, "frequency" | "daysOfWeek" | "dayOfMonth">): string {
  if (v.frequency === "weekly") {
    const names = WEEKDAYS.filter((d) => v.daysOfWeek.includes(d.value)).map((d) => d.short);
    return names.length === 7 ? "Every day" : names.length ? `Every ${names.join(", ")}` : "Weekly (pick a day)";
  }
  if (v.frequency === "monthly") return `Monthly on day ${v.dayOfMonth ?? 1}`;
  return "Every day";
}

/** "Every day, 8:00 AM–9:00 AM IST, from 9 Dec 2026 to 15 Dec 2026": the summary's first sentence, without the dot. */
export function whenPhrase(v: Pick<SendScheduleInput, "frequency" | "daysOfWeek" | "dayOfMonth" | "windowStart" | "windowEnd" | "timezone"> & ScheduleDates): string {
  const dates = dateRangePhrase(v);
  return `${frequencyPhrase(v)}, ${windowPhrase(v)}${dates ? `, ${dates}` : ""}`;
}

/** "8:00 AM–9:00 AM IST" (+ " (next day)" when the end is past midnight). */
export function windowPhrase(v: Pick<SendScheduleInput, "windowStart" | "windowEnd" | "timezone">): string {
  const nextDay = hhmmToMinutes(v.windowEnd) <= hhmmToMinutes(v.windowStart) ? " (next day)" : "";
  return `${formatHHMM12(v.windowStart)}–${formatHHMM12(v.windowEnd)}${nextDay} ${timezoneLabel(v.timezone)}`;
}

/**
 * Calls: does "calls × (average call length + gap)" fit inside the window? Same shape as windowFit.
 */
export function callWindowFit(calls: number, avgCallSeconds: number, gapSeconds: number, windowMinutes: number) {
  const perCall = Math.max(1, avgCallSeconds + gapSeconds);
  const needMinutes = Math.max(1, Math.round((calls * perCall) / 60));
  const fitCount = Math.max(1, Math.floor((windowMinutes * 60) / perCall));
  return { perCallSeconds: perCall, needMinutes, windowMinutes, fits: calls * perCall <= windowMinutes * 60, fitCount };
}

/**
 * Calls: how long a run takes for `waiting` customers (capped by calls per run), each "average call + gap" (the gap
 * runs from the end of one call to the next), and whether it fits the window. Minutes as a range: 4.5 → 4–5.
 */
export function callRunEstimate(waiting: number, limit: number | null, avgCallSeconds: number, gapSeconds: number, windowMinutes: number) {
  const calls = Math.max(0, limit == null ? waiting : Math.min(waiting, limit));
  const perCall = Math.max(1, avgCallSeconds + gapSeconds);
  const exact = (calls * perCall) / 60;
  const fitCount = Math.max(0, Math.floor((windowMinutes * 60) / perCall));
  return {
    calls,
    perCallSeconds: perCall,
    minMinutes: Math.floor(exact),
    maxMinutes: Math.ceil(exact),
    windowMinutes,
    fits: calls * perCall <= windowMinutes * 60,
    fitCount,
  };
}

/** "4–5 min", "about 1 min", "under 1 min". */
export function formatMinutesRange(min: number, max: number): string {
  if (max <= 0) return "under 1 min";
  if (min === max || min === 0) return `about ${Math.max(1, max)} min`;
  return `${min}–${max} min`;
}

/**
 * A run's note in plain language, with what to do about it. Null = nothing to explain (a normal finish).
 * Matches the notes the schedule and the AI call service actually write.
 */
export function explainRunNote(status: string, note: string | null): { reason: string; fix: string } | null {
  const n = note ?? "";
  const gap = /gap between calls must be at least (\d+)/i.exec(n);
  if (gap) {
    return { reason: "Not started: gap between calls is too low.", fix: `Set “Gap between calls” to ${gap[1]} seconds or more, then Save & Start.` };
  }
  if (/daily AI call limit/i.test(n)) {
    return { reason: "Not started: today's AI call limit was reached.", fix: "The next run tries again. To call more per day, ask an admin to raise the daily call limit." };
  }
  if (/AI call run is still in progress/i.test(n)) {
    return {
      reason: "Not started: another call run was still going (only one call run at a time, in any language).",
      fix: "Move this window so it doesn't overlap the other run, or let that run finish first.",
    };
  }
  if (/calls can't connect|can't reach the|voice backend is not configured/i.test(n)) {
    return { reason: "Not started: the voice service couldn't be reached.", fix: "Ask an admin to check the voice backend is running and reachable; the next run tries again." };
  }
  if (/AI calls are switched off/i.test(n)) {
    return { reason: "Not started: calls in this language are switched off.", fix: "Switch the language on in Settings → AI call languages." };
  }
  if (/pick a .* call flow|call flow .* (not|no) .*published|does not exist any more/i.test(n)) {
    return { reason: "Not started: the call flow (AI agent) can't be used.", fix: "Edit the schedule, pick a published call flow, then Save & Start." };
  }
  if (/WhatsApp is not set up/i.test(n)) {
    return { reason: "Not started: WhatsApp is not set up.", fix: "Fill in Settings → WhatsApp, then the next run sends." };
  }
  if (/template was deleted|list was deleted|has no Meta template name/i.test(n)) {
    return { reason: `Not started: ${n.replace(/ — save the schedule again$/, "").toLowerCase()}.`, fix: "Edit the schedule, pick another one, then Save & Start." };
  }
  if (status === "skipped_overlap") {
    return { reason: "Not started: the previous run of this schedule was still going.", fix: "Shorten the runs (fewer per run) or space the windows further apart." };
  }
  if (status === "nothing_to_do") {
    return { reason: "Nothing to do: nobody was waiting.", fix: "Add or import contacts; the next run picks them up automatically." };
  }
  if (status === "stopped_window") {
    return { reason: "Stopped at the end time; the rest wait for the next run.", fix: "If many are left each time, widen the window or shorten the gap." };
  }
  if (status === "stopped_daily_limit") {
    return { reason: "Stopped: this schedule's daily limit was reached; the rest continue tomorrow.", fix: "Raise “Daily limit” if you want to send more per day." };
  }
  if (status === "stopped_daily_cap") {
    return { reason: "Stopped: today's call limit was reached; the rest wait for the next run.", fix: "Ask an admin to raise the daily call limit if this happens often." };
  }
  if (status === "not_started" || status === "failed") {
    return { reason: n || "The run could not start.", fix: "Check the settings above, then Save & Start again; the next run tries again." };
  }
  return null;
}

/** Runs that never started: nothing was attempted, everyone is still pending. */
export function runNeverStarted(status: string, note: string | null = null): boolean {
  if (status === "not_started" || status === "skipped_overlap" || status === "nothing_to_do") return true;
  return status === "failed" && /^(Could not start|Interrupted while starting)/.test(note ?? "");
}

/** 130 → "2 min 10 s", 120 → "2 min", 45 → "45 s". */
export function formatDurationShort(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m === 0) return `${r} s`;
  return r ? `${m} min ${r} s` : `${m} min`;
}

/**
 * Does "contacts × average gap" fit inside the window? needMinutes uses the average of the random gap, as the card's
 * hint says ("50 contacts at ~40 s each needs ~33 min"). fitCount = about how many fit.
 */
export function windowFit(contacts: number, gapMin: number, gapMax: number, windowMinutes: number) {
  const avg = (gapMin + gapMax) / 2;
  const needMinutes = Math.max(1, Math.round((contacts * avg) / 60));
  const fitCount = Math.max(1, Math.floor((windowMinutes * 60) / Math.max(1, avg)));
  return { avgSeconds: Math.round(avg), needMinutes, windowMinutes, fits: contacts * avg <= windowMinutes * 60, fitCount };
}

/* ------------------------------------------------------------------ email: window, daily limit, warm-up */

/** An end time earlier than the start: the window runs past midnight. */
export function windowCrossesMidnight(windowStart: string, windowEnd: string): boolean {
  return hhmmToMinutes(windowEnd) < hhmmToMinutes(windowStart);
}

/** 1030 → "17 h 10 m", 60 → "1 h", 45 → "45 m". */
export function formatWindowLength(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} m`;
  return m ? `${h} h ${m} m` : `${h} h`;
}

/** "2026-12-08": the calendar day of `at` in `tz` (the daily limit's day, resetting at 12:00 AM there). */
export function dayKeyIn(tz: string, at = new Date()): string {
  const p = zonedParts(at, tz);
  return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

/** Midnight at the start of a "YYYY-MM-DD" day in `tz`, and of the day after. */
export function dayBoundsIn(day: string, tz: string): { start: Date; end: Date } {
  const [y, m, d] = day.split("-").map(Number);
  const start = zonedTimeToDate(y!, m!, d!, 0, 0, tz);
  const next = new Date(Date.UTC(y!, m! - 1, d! + 1));
  const end = zonedTimeToDate(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, tz);
  return { start, end };
}

/** Warm-up: the first day's allowance (25, or the daily limit if lower). */
export function warmupStart(dailyLimit: number): number {
  return Math.max(1, Math.min(dailyLimit, SEND_SCHEDULE_WARMUP_START));
}

/**
 * Warm-up: the next day's allowance. +10% (at least +1) after a day the schedule actually sent; unchanged after a day
 * it didn't (paused, nothing to send), so a quiet week never jumps ahead. Never above the daily limit.
 */
export function nextWarmupAllowance(previous: number, sentThatDay: boolean, dailyLimit: number): number {
  const prev = Math.min(previous, dailyLimit);
  if (!sentThatDay) return Math.max(1, prev);
  return Math.min(dailyLimit, Math.max(prev + 1, Math.ceil(prev * (1 + SEND_SCHEDULE_WARMUP_STEP))));
}

/**
 * Email: how many emails the window fits at the average random gap ("Window fits about 90 emails at ~40 s each"), and
 * whether the daily limit is above that (then the window is the real limit).
 */
export function emailWindowCapacity(gapMin: number, gapMax: number, windowMinutes: number, dailyLimit: number | null) {
  const avgSeconds = Math.max(1, Math.round((gapMin + gapMax) / 2));
  const fits = Math.max(1, Math.floor((windowMinutes * 60) / avgSeconds));
  return { avgSeconds, fits, windowIsTheLimit: dailyLimit != null && dailyLimit > fits };
}
