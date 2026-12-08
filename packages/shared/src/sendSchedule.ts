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
/** The call length the fit hint assumes when this language has no finished calls yet. */
export const SEND_SCHEDULE_FALLBACK_CALL_SECONDS = 120;

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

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
    gapSeconds: z.number().int().min(5).max(3600).nullable().default(null),
    /** WhatsApp only: most contacts one run sends to (null = only the window limits it, as before 0047). */
    contactsPerRun: z.number().int().min(SEND_SCHEDULE_LIMIT_MIN).max(SEND_SCHEDULE_LIMIT_MAX).nullable().default(null),
    /** WhatsApp only: the random gap between messages, seconds (null = the server's WHATSAPP_MIN/MAX_DELAY_SEC). */
    gapMinSeconds: z.number().int().min(SEND_SCHEDULE_GAP_FLOOR).max(SEND_SCHEDULE_GAP_CEILING).nullable().default(null),
    gapMaxSeconds: z.number().int().min(SEND_SCHEDULE_GAP_FLOOR).max(SEND_SCHEDULE_GAP_CEILING).nullable().default(null),
  })
  .superRefine((v, ctx) => {
    if (v.frequency === "weekly" && v.daysOfWeek.length === 0) {
      ctx.addIssue({ code: "custom", path: ["daysOfWeek"], message: "Pick at least one day of the week" });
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
  v: Pick<SendScheduleInput, "frequency" | "daysOfWeek" | "dayOfMonth" | "windowStart" | "windowEnd" | "timezone">,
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
  // From yesterday (a window past midnight may still be open) up to ~13 months ahead (day 31 skips short months).
  for (let k = -1; k <= 400; k++) {
    const day = new Date(Date.UTC(today.y, today.m - 1, today.d + k));
    const weekday = day.getUTCDay();
    const dom = day.getUTCDate();
    const fires =
      v.frequency === "daily" ||
      (v.frequency === "weekly" && v.daysOfWeek.includes(weekday)) ||
      (v.frequency === "monthly" && dom === (v.dayOfMonth ?? 1));
    if (!fires) continue;
    const start = zonedTimeToDate(day.getUTCFullYear(), day.getUTCMonth() + 1, dom, h ?? 0, mi ?? 0, v.timezone);
    const end = new Date(start.getTime() + minutes * 60_000);
    if (end > now) return { start, end, openNow: start <= now };
  }
  return null;
}

/**
 * The window to show as "next run": like nextScheduleWindow, but a window that is open now and already had its run
 * (finished, stopped, cancelled) is skipped, so the next one is shown instead of "now".
 */
export function upcomingScheduleWindow(
  v: Pick<SendScheduleInput, "frequency" | "daysOfWeek" | "dayOfMonth" | "windowStart" | "windowEnd" | "timezone">,
  runs: ReadonlyArray<{ status: string; startedAt: string | Date }>,
  now = new Date(),
): { start: Date; end: Date; openNow: boolean } | null {
  const w = nextScheduleWindow(v, now);
  if (!w?.openNow) return w;
  const ranAlready = runs.some(
    (r) => r.status !== "running" && r.status !== "skipped_overlap" && new Date(r.startedAt).getTime() >= w.start.getTime() - 60_000,
  );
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
