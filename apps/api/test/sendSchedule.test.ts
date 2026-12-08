import { describe, expect, it } from "vitest";
import {
  alreadyRunMessage,
  dayBoundsIn,
  dayKeyIn,
  emailWindowCapacity,
  explainRunNote as explainNote,
  formatWindowLength,
  nextWarmupAllowance,
  stopReasonForStatus,
  warmupStart,
  windowCrossesMidnight,
  nextRunPhrase,
  scheduleNextRun,
  buildSendScheduleCron,
  describeSendSchedule,
  sendScheduleInputSchema,
  windowLengthMinutes,
} from "@dispatch/shared";
import {
  findDueOccurrence,
  isValidTimezone,
  itemsForWindow,
  scheduleKey,
  splitCandidates,
  stopReason,
} from "../src/domain/sendSchedule.js";
import { scheduledKey } from "../src/domain/sendScheduleEmail.js";
import { callLanguageOfChannel, isSendScheduleChannel } from "@dispatch/shared";

const base = {
  daysOfWeek: [] as number[],
  dayOfMonth: null as number | null,
  windowStart: "08:00",
  windowEnd: "09:00",
  timezone: "Asia/Kolkata",
  templateId: "t1",
  listId: "l1",
  gapSeconds: null,
};

describe("cron from the card", () => {
  it("daily / weekly / monthly", () => {
    expect(buildSendScheduleCron({ ...base, frequency: "daily" })).toBe("0 8 * * *");
    expect(buildSendScheduleCron({ ...base, frequency: "weekly", daysOfWeek: [5, 1, 3, 1], windowStart: "07:30" })).toBe("30 7 * * 1,3,5");
    expect(buildSendScheduleCron({ ...base, frequency: "monthly", dayOfMonth: 15 })).toBe("0 8 15 * *");
  });

  it("validation: weekly needs a day, monthly a date, start ≠ end", () => {
    expect(sendScheduleInputSchema.safeParse({ ...base, frequency: "weekly" }).success).toBe(false);
    expect(sendScheduleInputSchema.safeParse({ ...base, frequency: "monthly" }).success).toBe(false);
    expect(sendScheduleInputSchema.safeParse({ ...base, frequency: "daily", windowEnd: "08:00" }).success).toBe(false);
    expect(sendScheduleInputSchema.safeParse({ ...base, frequency: "daily", windowStart: "8:00" }).success).toBe(false);
    expect(sendScheduleInputSchema.safeParse({ ...base, frequency: "daily" }).success).toBe(true);
  });

  it("window length wraps past midnight", () => {
    expect(windowLengthMinutes("08:00", "09:00")).toBe(60);
    expect(windowLengthMinutes("23:00", "01:30")).toBe(150);
    expect(describeSendSchedule({ ...base, frequency: "daily", windowStart: "23:00", windowEnd: "01:00" })).toContain("next day");
  });

  it("time zones", () => {
    expect(isValidTimezone("Asia/Kolkata")).toBe(true);
    expect(isValidTimezone("Mars/Base")).toBe(false);
  });
});

describe("when a run starts", () => {
  const cron = "0 8 * * *"; // 08:00 Asia/Kolkata = 02:30 UTC
  const tz = "Asia/Kolkata";

  it("starts at the window's start", () => {
    const now = new Date("2026-12-08T02:30:05Z");
    const r = findDueOccurrence(cron, tz, new Date("2026-12-07T12:00:00Z"), now, 60);
    expect(r.due?.occurrence.toISOString()).toBe("2026-12-08T02:30:00.000Z");
    expect(r.due?.windowEndAt.toISOString()).toBe("2026-12-08T03:30:00.000Z");
  });

  it("a late start inside the window still runs; after the end it is missed", () => {
    const cursor = new Date("2026-12-07T12:00:00Z");
    expect(findDueOccurrence(cron, tz, cursor, new Date("2026-12-08T03:20:00Z"), 60).due).not.toBeNull();
    const late = findDueOccurrence(cron, tz, cursor, new Date("2026-12-08T03:30:00Z"), 60);
    expect(late.due).toBeNull();
    expect(late.missed).toBe(1);
  });

  it("nothing before the start; the cursor stops a second start of the same occurrence", () => {
    expect(findDueOccurrence(cron, tz, new Date("2026-12-07T12:00:00Z"), new Date("2026-12-08T02:29:00Z"), 60).due).toBeNull();
    const first = findDueOccurrence(cron, tz, new Date("2026-12-07T12:00:00Z"), new Date("2026-12-08T02:31:00Z"), 60);
    const again = findDueOccurrence(cron, tz, first.cursor, new Date("2026-12-08T02:31:15Z"), 60);
    expect(again.due).toBeNull();
  });

  it("weekly only on the chosen days", () => {
    // 2026-12-08 is a Tuesday; the schedule is Mon + Wed.
    const r = findDueOccurrence("0 8 * * 1,3", tz, new Date("2026-12-07T12:00:00Z"), new Date("2026-12-08T02:31:00Z"), 60);
    expect(r.due).toBeNull();
  });
});

describe("hard stop at the window's end", () => {
  const end = new Date("2026-12-08T03:30:00Z");
  it("before each email", () => {
    expect(stopReason(new Date("2026-12-08T03:29:59Z"), end, true)).toBeNull();
    expect(stopReason(end, end, true)).toEqual({ status: "stopped_window", note: "Stopped: window ended" });
    expect(stopReason(new Date("2026-12-08T03:00:00Z"), end, false)?.status).toBe("stopped_disabled");
  });

  it("a run holds only what fits in the window", () => {
    expect(itemsForWindow(60, 30)).toBe(121);
    expect(itemsForWindow(60, 0)).toBe(2000);
    expect(itemsForWindow(1, 600)).toBe(2);
  });
});

describe("no duplicates", () => {
  const t0 = new Date("2026-12-07T02:30:00Z"); // last run
  const old = new Date("2026-12-01T00:00:00Z");
  const fresh = new Date("2026-12-07T10:00:00Z"); // uploaded after the last run
  const m = (id: string, addedAt: Date, updatedAt = addedAt) => ({ contactId: id, addedAt, updatedAt, email: `${id}@x.com`, name: null });
  const row = (id: string, status: string) => ({ contactId: id, status, sentAt: old, updatedAt: old });

  it("new contacts are pending; sent ones re-uploaded are shown once as duplicates; the rest stay out", () => {
    const members = [m("new", fresh), m("sentOld", old), m("sentReup", old, fresh), m("failedReup", fresh), m("failedOld", old), m("busy", fresh)];
    const ledger = new Map([
      ["sentOld", row("sentOld", "sent")],
      ["sentReup", row("sentReup", "sent")],
      ["failedReup", row("failedReup", "failed")],
      ["failedOld", row("failedOld", "failed")],
      ["busy", row("busy", "sending")],
    ]);
    const { pending, duplicate } = splitCandidates(members, ledger, t0);
    expect(pending.map((p) => p.contactId)).toEqual(["new", "failedReup"]);
    expect(duplicate.map((d) => d.member.contactId)).toEqual(["sentReup"]);
  });

  it("the email key has no time stamp", () => {
    expect(scheduledKey("t1", "c1")).toBe("sched:t1:c1");
    expect(scheduledKey("t1", "c1")).toBe(scheduledKey("t1", "c1"));
  });

  it("the skip message", () => {
    expect(alreadyRunMessage(new Date("2026-12-07T02:30:00Z"), "Asia/Kolkata")).toBe("This data was already run on 7 Dec 2026, 8:00 AM. Skipped.");
  });
});

describe("each channel on its own", () => {
  it("channels", () => {
    for (const c of ["email", "whatsapp", "calls-en", "calls-ta"]) expect(isSendScheduleChannel(c)).toBe(true);
    for (const c of ["sms", "calls-xx", "calls-", ""]) expect(isSendScheduleChannel(c)).toBe(false);
    expect(callLanguageOfChannel("calls-ta")).toBe("ta");
    expect(callLanguageOfChannel("whatsapp")).toBeNull();
  });

  it("separate saved schedules (email keeps its key)", () => {
    expect(scheduleKey("email")).toBe("sendSchedule");
    expect(scheduleKey("whatsapp")).toBe("sendSchedule.whatsapp");
    expect(scheduleKey("calls-ta")).toBe("sendSchedule.calls-ta");
    expect(new Set([scheduleKey("calls-en"), scheduleKey("calls-ta")]).size).toBe(2);
  });

  it("a call flow is optional only for the English default agent (null template)", () => {
    expect(sendScheduleInputSchema.safeParse({ ...base, frequency: "daily", templateId: null, listId: null, gapSeconds: 30 }).success).toBe(true);
    expect(sendScheduleInputSchema.safeParse({ ...base, frequency: "daily", gapSeconds: 2 }).success).toBe(false);
  });
});

describe("WhatsApp card upgrade (migration 0047)", () => {
  it("contacts per run and the gap: bounds, both-or-neither, max ≥ min", async () => {
    const { sendScheduleInputSchema: s } = await import("@dispatch/shared");
    const ok = { ...base, frequency: "daily" as const, contactsPerRun: 50, gapMinSeconds: 20, gapMaxSeconds: 60 };
    expect(s.safeParse(ok).success).toBe(true);
    expect(s.safeParse({ ...ok, contactsPerRun: 0 }).success).toBe(false);
    expect(s.safeParse({ ...ok, contactsPerRun: 501 }).success).toBe(false);
    expect(s.safeParse({ ...ok, gapMinSeconds: 70 }).success).toBe(false);
    expect(s.safeParse({ ...ok, gapMaxSeconds: null }).success).toBe(false);
    // A schedule saved before 0047 (no new fields) still parses: no limit, server gaps.
    const old = s.parse({ ...base, frequency: "daily" });
    expect([old.contactsPerRun, old.gapMinSeconds, old.gapMaxSeconds]).toEqual([null, null, null]);
  });

  it("stop reasons: limit | deadline | completed", async () => {
    const { stopReasonForStatus } = await import("@dispatch/shared");
    expect(stopReasonForStatus("stopped_limit")).toBe("limit");
    expect(stopReasonForStatus("stopped_window")).toBe("deadline");
    expect(stopReasonForStatus("done")).toBe("completed");
    expect(stopReasonForStatus("stopped_disabled")).toBe("paused");
    expect(stopReasonForStatus("running")).toBeNull();
  });

  it("does it fit in the window", async () => {
    const { windowFit } = await import("@dispatch/shared");
    expect(windowFit(50, 20, 60, 60)).toMatchObject({ avgSeconds: 40, needMinutes: 33, fits: true });
    const tight = windowFit(200, 20, 60, 60);
    expect(tight.fits).toBe(false);
    expect(tight.fitCount).toBe(90);
  });

  it("next run in IST: today, tomorrow, open now, weekly, monthly", async () => {
    const { nextScheduleWindow, formatNextRun, formatHHMM12, windowPhrase } = await import("@dispatch/shared");
    const v = { ...base, frequency: "daily" as const };
    // 06:00 IST = 00:30 UTC
    const early = new Date("2026-12-08T00:30:00Z");
    const n1 = nextScheduleWindow(v, early)!;
    expect(n1.start.toISOString()).toBe("2026-12-08T02:30:00.000Z"); // 08:00 IST
    expect(n1.openNow).toBe(false);
    expect(formatNextRun(n1.start, "Asia/Kolkata", early)).toBe("Today 8:00 AM");
    // 08:30 IST: window open
    const inside = new Date("2026-12-08T03:00:00Z");
    expect(nextScheduleWindow(v, inside)!.openNow).toBe(true);
    // 10:00 IST: tomorrow
    const late = new Date("2026-12-08T04:30:00Z");
    const n2 = nextScheduleWindow(v, late)!;
    expect(formatNextRun(n2.start, "Asia/Kolkata", late)).toBe("Tomorrow 8:00 AM");
    // weekly Mon only (2026-12-08 is a Tuesday) → next Monday 14 Dec
    const w = nextScheduleWindow({ ...v, frequency: "weekly", daysOfWeek: [1] }, late)!;
    expect(w.start.toISOString()).toBe("2026-12-14T02:30:00.000Z");
    // monthly day 5 → 5 Jan
    const m = nextScheduleWindow({ ...v, frequency: "monthly", dayOfMonth: 5 }, late)!;
    expect(m.start.toISOString()).toBe("2027-01-05T02:30:00.000Z");
    expect(formatHHMM12("00:05")).toBe("12:05 AM");
    expect(formatHHMM12("20:30")).toBe("8:30 PM");
    expect(windowPhrase(v)).toBe("8:00 AM–9:00 AM IST");
  });

  it("an overnight window opened yesterday is still open after midnight", async () => {
    const { nextScheduleWindow } = await import("@dispatch/shared");
    const v = { ...base, frequency: "daily" as const, windowStart: "23:00", windowEnd: "01:00" };
    const afterMidnight = new Date("2026-12-08T19:00:00Z"); // 00:30 IST on the 9th
    const n = nextScheduleWindow(v, afterMidnight)!;
    expect(n.openNow).toBe(true);
    expect(n.start.toISOString()).toBe("2026-12-08T17:30:00.000Z");
  });
});

describe("calls per run + 12-hour times", () => {
  it("calls per run: empty (null) = no limit; 1–500 only", async () => {
    const { sendScheduleInputSchema: schema } = await import("@dispatch/shared");
    const ok = (n: number | null) => schema.safeParse({ ...base, frequency: "daily", contactsPerRun: n }).success;
    expect(ok(null)).toBe(true);
    expect(ok(1)).toBe(true);
    expect(ok(500)).toBe(true);
    expect(ok(0)).toBe(false);
    expect(ok(501)).toBe(false);
    expect(ok(2.5)).toBe(false);
  });

  it("call fit hint: calls × (average call + gap)", async () => {
    const { callWindowFit, formatDurationShort } = await import("@dispatch/shared");
    expect(callWindowFit(20, 120, 30, 60)).toMatchObject({ perCallSeconds: 150, needMinutes: 50, fits: true });
    expect(callWindowFit(30, 120, 30, 60)).toMatchObject({ needMinutes: 75, fits: false, fitCount: 24 });
    expect(formatDurationShort(130)).toBe("2 min 10 s");
    expect(formatDurationShort(120)).toBe("2 min");
    expect(formatDurationShort(45)).toBe("45 s");
  });

  it("times are shown 12-hour; an end before the start is the next day", async () => {
    const { windowPhrase, alreadyRunMessage } = await import("@dispatch/shared");
    expect(windowPhrase({ windowStart: "08:00", windowEnd: "09:00", timezone: "Asia/Kolkata" })).toBe("8:00 AM–9:00 AM IST");
    expect(windowPhrase({ windowStart: "22:00", windowEnd: "02:00", timezone: "Asia/Kolkata" })).toBe("10:00 PM–2:00 AM (next day) IST");
    expect(describeSendSchedule({ ...base, frequency: "daily", windowStart: "13:30", windowEnd: "14:00" })).toContain("1:30 PM–2:00 PM");
    expect(alreadyRunMessage("2026-12-08T09:15:00Z", "Asia/Kolkata")).toBe("This data was already run on 8 Dec 2026, 2:45 PM. Skipped.");
  });

  it("start = end is refused; an overnight window is allowed", () => {
    expect(sendScheduleInputSchema.safeParse({ ...base, frequency: "daily", windowStart: "09:00", windowEnd: "09:00" }).success).toBe(false);
    expect(sendScheduleInputSchema.safeParse({ ...base, frequency: "daily", windowStart: "22:00", windowEnd: "02:00" }).success).toBe(true);
  });
});

describe("calls: gap between calls, plain-language run history, estimate", () => {
  it("gap: 10–600 s only (a lower gap used to save, then every run failed to start)", () => {
    const gap = (g: number) => sendScheduleInputSchema.safeParse({ ...base, frequency: "daily", templateId: null, gapSeconds: g });
    expect(gap(5).success).toBe(false);
    expect(gap(9).success).toBe(false);
    expect(gap(10).success).toBe(true);
    expect(gap(600).success).toBe(true);
    expect(gap(601).success).toBe(false);
    const msg = gap(5);
    expect(!msg.success && msg.error.issues[0]?.message).toBe("Gap between calls must be at least 10 seconds");
  });

  it("run notes in plain language, with how to fix", async () => {
    const { explainRunNote } = await import("@dispatch/shared");
    // What the call service writes, and what the runner writes for a saved schedule below the floor.
    for (const note of [
      "Not started: Gap between calls must be at least 10 seconds",
      "Not started: Gap between calls must be at least 10 seconds (this schedule has 5 s)",
    ]) {
      expect(explainRunNote("not_started", note)).toEqual({
        reason: "Not started: gap between calls is too low.",
        fix: "Set “Gap between calls” to 10 seconds or more, then Save & Start.",
      });
    }
    expect(explainRunNote("not_started", "Not started: daily AI call limit reached")?.reason).toMatch(/today's AI call limit/);
    expect(explainRunNote("not_started", "Not started: Another Tamil AI call run is still in progress — wait for it to finish or cancel it first")?.fix).toMatch(/overlap/);
    expect(explainRunNote("not_started", "Not started: Tamil AI calls are switched off (Settings → AI call languages)")?.fix).toMatch(/Settings → AI call languages/);
    expect(explainRunNote("nothing_to_do", "No customers waiting to be called")?.fix).toMatch(/next run picks them up/);
    expect(explainRunNote("done", null)).toBeNull();
    expect(explainRunNote("stopped_limit", "Stopped: calls-per-run limit reached — the rest wait for the next run")).toBeNull();
  });

  it("a run that never started: 0 attempted", async () => {
    const { runNeverStarted } = await import("@dispatch/shared");
    expect(runNeverStarted("not_started")).toBe(true);
    expect(runNeverStarted("nothing_to_do")).toBe(true);
    expect(runNeverStarted("failed", "Could not start: boom")).toBe(true);
    expect(runNeverStarted("failed", "The email template was deleted")).toBe(false);
    expect(runNeverStarted("stopped_window")).toBe(false);
  });

  it("estimate: waiting (capped by calls per run) × (average call + gap)", async () => {
    const { callRunEstimate, formatMinutesRange } = await import("@dispatch/shared");
    const e = callRunEstimate(9, null, 0, 30, 60); // the spec's example: 9 × 30 s = 4.5 min
    expect(formatMinutesRange(e.minMinutes, e.maxMinutes)).toBe("4–5 min");
    const real = callRunEstimate(9, null, 120, 30, 60); // with a 2 min call each
    expect(real).toMatchObject({ calls: 9, minMinutes: 22, maxMinutes: 23, fits: true });
    expect(callRunEstimate(100, 20, 120, 30, 30)).toMatchObject({ calls: 20, fits: false, fitCount: 12 });
    expect(formatMinutesRange(0, 1)).toBe("about 1 min");
  });
});

describe("next run: one rule for the summary and the NEXT RUN card", () => {
  // 8:00–9:00 AM IST daily; "now" = 8:20 AM IST on 8 Dec 2026 (02:50 UTC).
  const sched = { ...base, frequency: "daily" as const, enabled: true, savedAt: "2026-12-07T10:00:00.000Z" };
  const now = new Date("2026-12-08T02:50:00.000Z");
  const winEnd = "2026-12-08T03:30:00.000Z";

  it("window open, schedule active, nothing ran yet → Running now (window open until 9:00 AM)", () => {
    const n = scheduleNextRun(sched, [], now);
    expect(n.state).toBe("open_now");
    expect(nextRunPhrase(n, "Asia/Kolkata", now)).toBe("Running now (window open until 9:00 AM)");
  });

  it("a run going now → the same words", () => {
    const n = scheduleNextRun(sched, [{ status: "running", startedAt: "2026-12-08T02:30:00.000Z", windowEndAt: winEnd }], now);
    expect(nextRunPhrase(n, "Asia/Kolkata", now)).toBe("Running now (window open until 9:00 AM)");
  });

  it("today's run already finished → tomorrow 8:00 AM", () => {
    const runs = [{ status: "stopped_window", startedAt: "2026-12-08T02:30:00.000Z", endedAt: "2026-12-08T02:45:00.000Z", note: null, windowEndAt: winEnd }];
    expect(nextRunPhrase(scheduleNextRun(sched, runs, now), "Asia/Kolkata", now)).toBe("Tomorrow 8:00 AM");
  });

  it("today's run could not start (gap too low), then the schedule was fixed and saved → runs again now", () => {
    const runs = [
      {
        status: "not_started",
        startedAt: "2026-12-08T02:30:00.000Z",
        endedAt: "2026-12-08T02:30:01.000Z",
        note: "Not started: Gap between calls must be at least 10 seconds (this schedule has 5 s)",
        windowEndAt: winEnd,
      },
    ];
    // Before the fix (saved yesterday): the window is used up, both places say Tomorrow.
    expect(nextRunPhrase(scheduleNextRun(sched, runs, now), "Asia/Kolkata", now)).toBe("Tomorrow 8:00 AM");
    // Saved again at 8:40 AM IST: both places say Running now.
    const fixed = { ...sched, savedAt: "2026-12-08T02:40:00.000Z" };
    expect(nextRunPhrase(scheduleNextRun(fixed, runs, now), "Asia/Kolkata", now)).toBe("Running now (window open until 9:00 AM)");
  });

  it("paused / no schedule", () => {
    expect(scheduleNextRun({ ...sched, enabled: false }, [], now).state).toBe("paused");
    expect(scheduleNextRun(null, [], now).state).toBe("none");
  });

  it("before the window → Today 8:00 AM", () => {
    const early = new Date("2026-12-08T01:00:00.000Z"); // 6:30 AM IST
    expect(nextRunPhrase(scheduleNextRun(sched, [], early), "Asia/Kolkata", early)).toBe("Today 8:00 AM");
  });
});

describe("email: optional list, daily limit, warm-up, midnight check", () => {
  const email = { ...base, frequency: "daily" as const, listId: null };

  it("daily limit: empty = null (never 0), whole numbers 1–2,000", () => {
    expect(sendScheduleInputSchema.parse(email).dailyLimit).toBeNull();
    expect(sendScheduleInputSchema.parse({ ...email, dailyLimit: 50 }).dailyLimit).toBe(50);
    for (const bad of [0, -5, 2001, 12.5]) expect(() => sendScheduleInputSchema.parse({ ...email, dailyLimit: bad })).toThrow();
    expect(sendScheduleInputSchema.parse({ ...email, dailyLimit: 2000 }).dailyLimit).toBe(2000);
  });

  it("the list is optional", () => {
    expect(sendScheduleInputSchema.parse(email).listId).toBeNull();
  });

  it("warm-up: 25, then +10% per day the schedule sent, never above the daily limit", () => {
    expect(warmupStart(200)).toBe(25);
    expect(warmupStart(10)).toBe(10);
    const days: number[] = [warmupStart(200)];
    for (let i = 0; i < 6; i++) days.push(nextWarmupAllowance(days[days.length - 1]!, true, 200));
    expect(days).toEqual([25, 28, 31, 35, 39, 43, 48]);
    expect(nextWarmupAllowance(31, false, 200)).toBe(31); // a day with no sends: no jump
    expect(nextWarmupAllowance(195, true, 200)).toBe(200);
    expect(nextWarmupAllowance(80, true, 50)).toBe(50); // limit lowered since
    expect(nextWarmupAllowance(5, true, 200)).toBe(6); // at least +1
  });

  it("window: length, crossing midnight", () => {
    expect(windowCrossesMidnight("18:00", "11:10")).toBe(true);
    expect(windowCrossesMidnight("08:00", "09:00")).toBe(false);
    expect(formatWindowLength(windowLengthMinutes("18:00", "11:10"))).toBe("17 h 10 m");
    expect(formatWindowLength(60)).toBe("1 h");
    expect(formatWindowLength(45)).toBe("45 m");
  });

  it("the IST day resets at 12:00 AM", () => {
    // 8 Dec 2026, 11:59 PM IST = 18:29 UTC; 9 Dec 12:01 AM IST = 18:31 UTC.
    expect(dayKeyIn("Asia/Kolkata", new Date("2026-12-08T18:29:00Z"))).toBe("2026-12-08");
    expect(dayKeyIn("Asia/Kolkata", new Date("2026-12-08T18:31:00Z"))).toBe("2026-12-09");
    const b = dayBoundsIn("2026-12-09", "Asia/Kolkata");
    expect(b.start.toISOString()).toBe("2026-12-08T18:30:00.000Z");
    expect(b.end.toISOString()).toBe("2026-12-09T18:30:00.000Z");
  });

  it("capacity: window fits about 90 emails at ~40 s; a higher daily limit means the window is the real limit", () => {
    expect(emailWindowCapacity(20, 60, 60, null)).toEqual({ avgSeconds: 40, fits: 90, windowIsTheLimit: false });
    expect(emailWindowCapacity(20, 60, 60, 200).windowIsTheLimit).toBe(true);
    expect(emailWindowCapacity(20, 60, 60, 50).windowIsTheLimit).toBe(false);
  });

  it("stop reason daily_limit, explained in plain words", () => {
    expect(stopReasonForStatus("stopped_daily_limit")).toBe("daily_limit");
    expect(explainNote("stopped_daily_limit", "Stopped: daily limit reached (50 emails today)")?.reason).toMatch(/daily limit/);
  });
});
