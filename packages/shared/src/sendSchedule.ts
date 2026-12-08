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

/** "Every Mon, Wed at 08:00–09:00" — for the card's summary line. */
export function describeSendSchedule(v: Pick<SendScheduleInput, "frequency" | "daysOfWeek" | "dayOfMonth" | "windowStart" | "windowEnd">): string {
  const window = `${v.windowStart}–${v.windowEnd}${hhmmToMinutes(v.windowEnd) <= hhmmToMinutes(v.windowStart) ? " (next day)" : ""}`;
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
    when = d.toLocaleString("en-GB", { timeZone: timezone, dateStyle: "medium", timeStyle: "short" });
  } catch {
    when = d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
  return `This data was already run on ${when}. Skipped.`;
}
