// The Contacts pages' stats bar: GET /api/contacts/stats?channel=… (apps/api/src/domain/contactStats.ts).
// One channel per request; every number counts that channel's own table only.

import { isSendScheduleChannel, type SendScheduleChannel } from "./sendSchedule.js";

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
 */
export type ContactStatsNextRunState = "off" | "none" | "paused" | "running" | "open_now" | "scheduled" | "never";

export interface ContactStats {
  channel: ContactStatsChannel;
  /** COUNT(*) of this channel's contacts table (calls: that language, deleted ones left out). No search or filter. */
  total: number;
  /** This channel's contacts that have not got the saved schedule's template yet; null = no schedule (or switch off). */
  pending: number | null;
  /** Sent today (the time zone's day) on this channel: emails sent, WhatsApp messages sent, calls placed. */
  sentToday: number;
  /** Of those, sent by this channel's schedule. */
  scheduledSentToday: number;
  /** The day's time zone: the saved schedule's, else IST. */
  timezone: string;
  nextRun: { state: ContactStatsNextRunState; at: string | null; endsAt: string | null };
}
