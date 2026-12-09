// The Contacts pages' stats bar: GET /api/contacts/stats?channel=… (apps/api/src/domain/contactStats.ts).
// One channel per request; every number counts that channel's own table only.

import {
  formatHHMM12,
  formatNextRun,
  isSendScheduleChannel,
  formatDateKey,
  scheduleIsOver,
  upcomingScheduleWindow,
  type ScheduleDates,
  type SendScheduleChannel,
  type SendScheduleInput,
} from "./sendSchedule.js";

/** email | whatsapp | calls-<language> (calls-en, calls-ta, …): the same allow-list as scheduled sending. */
export type ContactStatsChannel = SendScheduleChannel;

export function isContactStatsChannel(v: string): v is ContactStatsChannel {
  return isSendScheduleChannel(v);
}

/**
 * off       the channel's scheduled sending switch (.env) is off
 * none      no schedule saved yet
 * paused    saved, switched off on the card
 * running   a run is going now (endsAt = its window's end)
 * open_now  the window is open and its run is about to start (endsAt = the window's end)
 * scheduled the next window starts at `at`
 * never     saved, but it never fires (e.g. Weekly with no day picked)
 * completed its end date has passed: it stopped by itself (at = null, endsAt = null)
 */
export type ContactStatsNextRunState = "off" | "none" | "paused" | "running" | "open_now" | "scheduled" | "never" | "completed";

export interface ContactStats {
  channel: ContactStatsChannel;
  /** COUNT(*) of this channel's active contacts (archived left out; calls: that language, deleted left out too). No filter. */
  total: number;
  /** Archived contacts ("Remove contact from list after send"): left out of `total`, shown as "<n> archived". */
  archived: number;
  /** This channel's contacts that have not got the saved schedule's template yet; null = no schedule (or switch off). */
  pending: number | null;
  /** Sent today (the time zone's day) on this channel: emails sent, WhatsApp messages sent, calls placed. */
  sentToday: number;
  /** Of those, sent by this channel's schedule. */
  scheduledSentToday: number;
  /** The day's time zone: the saved schedule's, else IST. */
  timezone: string;
  nextRun: { state: ContactStatsNextRunState; at: string | null; endsAt: string | null; endDate?: string | null };
  /** Email only: the schedule's daily limit today (null when the channel has none or the switch is off). */
  daily?: EmailDailyState | null;
}

/**
 * Email schedule's day (its time zone, from 12:00 AM): what it may send today and has sent. limit = today's allowance
 * (the warm-up's while "Auto increase" is on), configured = the "Daily limit" field; both null = no limit.
 */
export interface EmailDailyState {
  limit: number | null;
  configured: number | null;
  sentToday: number;
  remaining: number | null;
  warmingUp: boolean;
}

type NextRunSchedule = Pick<SendScheduleInput, "frequency" | "daysOfWeek" | "dayOfMonth" | "windowStart" | "windowEnd" | "timezone"> &
  ScheduleDates & {
    enabled: boolean;
    savedAt?: string | Date | null;
    completedAt?: string | null;
  };
type NextRunRun = { status: string; startedAt: string | Date; endedAt?: string | Date | null; note?: string | null; windowEndAt: string | Date };

/**
 * THE "next run" rule: the NEXT RUN stats card (via the API) and the schedule card's summary both use it, so they
 * always say the same thing. A run going now → running; paused → paused; else the next window (an open window whose
 * run already happened counts as used; one that never started before the last save is retried).
 */
export function scheduleNextRun(schedule: NextRunSchedule | null, runs: ReadonlyArray<NextRunRun>, now = new Date()): ContactStats["nextRun"] {
  if (!schedule) return { state: "none", at: null, endsAt: null };
  const running = runs.find((r) => r.status === "running");
  if (running) return { state: "running", at: null, endsAt: new Date(running.windowEndAt).toISOString() };
  // The end date has passed: Completed (whether or not the scheduler has marked it yet), never "Paused".
  if (scheduleIsOver(schedule, now)) return { state: "completed", at: null, endsAt: null, endDate: schedule.endDate ?? null };
  if (!schedule.enabled) return { state: "paused", at: null, endsAt: null };
  const w = upcomingScheduleWindow(schedule, runs, now, schedule.savedAt ?? null);
  if (!w) return { state: "never", at: null, endsAt: null };
  return { state: w.openNow ? "open_now" : "scheduled", at: w.start.toISOString(), endsAt: w.end.toISOString() };
}

/** "9:00 AM": a moment's clock time in the time zone. */
export function formatClockIn(at: Date, tz: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
    const h = parts.find((p) => p.type === "hour")?.value ?? "00";
    const m = parts.find((p) => p.type === "minute")?.value ?? "00";
    return formatHHMM12(`${h}:${m}`);
  } catch {
    return formatHHMM12(`${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`);
  }
}

/** "Running now (window open until 9:00 AM)" / "Tomorrow 8:00 AM" / "Paused" …: the card's words for a next-run state. */
export function nextRunPhrase(n: ContactStats["nextRun"], tz: string, now = new Date()): string | null {
  switch (n.state) {
    case "running":
    case "open_now":
      return n.endsAt ? `Running now (window open until ${formatClockIn(new Date(n.endsAt), tz)})` : "Running now";
    case "scheduled":
      return n.at ? formatNextRun(new Date(n.at), tz, now) : null;
    case "paused":
      return "Paused";
    case "never":
      return "Never (check the days)";
    case "completed":
      return n.endDate ? `Completed (ended ${formatDateKey(n.endDate)})` : "Completed";
    default:
      return null;
  }
}
