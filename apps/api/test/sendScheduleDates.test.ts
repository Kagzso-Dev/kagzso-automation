import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  dateRangePhrase,
  dayKeyIn,
  isDateKey,
  nextRunPhrase,
  nextScheduleWindow,
  scheduleDateErrors,
  scheduleNextRun,
  sendScheduleInputSchema,
  whenPhrase,
  type SendScheduleConfig,
} from "@dispatch/shared";

// Start date / End date on Scheduled sending (every channel shares this code), Weekly 1–2 days, Monthly kept only
// for schedules already saved as Monthly. The scheduler's tick runs against in-memory settings and runs.

const mem = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
  runs: [] as Record<string, unknown>[],
  started: [] as { occurrenceKey: string; windowEndAt: Date }[],
}));

vi.mock("../src/domain/settings.js", () => ({
  getSetting: vi.fn(async (key: string, fallback: unknown) => (mem.settings.has(key) ? structuredClone(mem.settings.get(key)) : fallback)),
  setSetting: vi.fn(async (key: string, value: unknown) => {
    mem.settings.set(key, structuredClone(value));
  }),
}));

vi.mock("../src/prisma.js", () => ({
  prisma: {
    scheduledSendRun: {
      findMany: vi.fn(async () => mem.runs.filter((r) => r.status === "running")),
      findFirst: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const run = { id: `run-${mem.runs.length + 1}`, startedAt: new Date(), batchId: null, ...data };
        mem.runs.push(run);
        mem.started.push({ occurrenceKey: data.occurrenceKey as string, windowEndAt: data.windowEndAt as Date });
        return run;
      }),
    },
    scheduledSendLedger: { updateMany: vi.fn(async () => ({ count: 0 })) },
  },
}));

const adapter = vi.hoisted(() => ({
  validate: async () => undefined,
  start: async (run: unknown) => run,
  batchState: async () => "RUNNING" as const,
  closeBatch: async () => ({ sent: 0, failed: 0, skipped: 0 }),
  pendingLeft: async () => 0,
}));
vi.mock("../src/domain/sendScheduleEmail.js", () => ({ emailScheduleAdapter: adapter }));
vi.mock("../src/domain/sendScheduleWhatsApp.js", () => ({ whatsappScheduleAdapter: adapter }));
vi.mock("../src/domain/sendScheduleCalls.js", () => ({ callScheduleAdapter: adapter }));

const {
  channelTick,
  findDueOccurrence,
  getSendSchedule,
  nextOccurrenceInDates,
  saveSendSchedule,
  setSendScheduleEnabled,
  stopReason,
  SendScheduleError,
} = await import("../src/domain/sendSchedule.js");

const IST = "Asia/Kolkata";
/** An instant from a wall-clock time in IST (UTC+5:30, no DST). */
const ist = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);

const input = {
  frequency: "daily" as const,
  daysOfWeek: [] as number[],
  dayOfMonth: null,
  windowStart: "08:00",
  windowEnd: "09:00",
  timezone: IST,
  templateId: "t1",
  listId: null,
  gapSeconds: null,
  contactsPerRun: 50,
  gapMinSeconds: 20,
  gapMaxSeconds: 60,
};

/** Every window start (as "YYYY-MM-DD HH:mm" IST) from `from` until nextScheduleWindow says none. */
function allWindows(v: Parameters<typeof nextScheduleWindow>[0], from: Date, max = 60): string[] {
  const out: string[] = [];
  let at = from;
  for (let i = 0; i < max; i++) {
    const w = nextScheduleWindow(v, at);
    if (!w) break;
    out.push(`${dayKeyIn(IST, w.start)} ${w.start.toLocaleTimeString("en-GB", { timeZone: IST, hour: "2-digit", minute: "2-digit" })}`);
    at = new Date(w.end.getTime() + 1000);
  }
  return out;
}

beforeEach(() => {
  mem.settings.clear();
  mem.runs.length = 0;
  mem.started.length = 0;
});

describe("date-range validation", () => {
  const today = "2026-12-09";

  it("start defaults are checked: no past start, end required, end ≥ start", () => {
    expect(scheduleDateErrors({ startDate: "2026-12-09", endDate: "2026-12-15" }, today)).toEqual({ startDate: null, endDate: null });
    expect(scheduleDateErrors({ startDate: "2026-12-09", endDate: "2026-12-09" }, today)).toEqual({ startDate: null, endDate: null });
    expect(scheduleDateErrors({ startDate: "2026-12-08", endDate: "2026-12-15" }, today).startDate).toBe("The start date can't be in the past.");
    expect(scheduleDateErrors({ startDate: "2026-12-09", endDate: null }, today).endDate).toBe("Pick an end date.");
    expect(scheduleDateErrors({ startDate: null, endDate: "2026-12-15" }, today).startDate).toBe("Pick a start date.");
    expect(scheduleDateErrors({ startDate: "2026-12-12", endDate: "2026-12-11" }, today).endDate).toBe(
      "The end date must be on or after the start date.",
    );
  });

  it("only real calendar days", () => {
    expect(isDateKey("2026-12-09")).toBe(true);
    expect(isDateKey("2026-02-31")).toBe(false);
    expect(isDateKey("9/12/2026")).toBe(false);
    expect(sendScheduleInputSchema.safeParse({ ...input, startDate: "2026-02-31", endDate: "2026-03-05" }).success).toBe(false);
  });

  it("the API schema: end before start and more than 2 weekdays are refused; no dates still parses (old clients)", () => {
    expect(sendScheduleInputSchema.safeParse({ ...input, startDate: "2026-12-12", endDate: "2026-12-11" }).success).toBe(false);
    expect(sendScheduleInputSchema.safeParse({ ...input, frequency: "weekly", daysOfWeek: [1, 3, 5] }).success).toBe(false);
    expect(sendScheduleInputSchema.safeParse({ ...input, frequency: "weekly", daysOfWeek: [1, 4] }).success).toBe(true);
    expect(sendScheduleInputSchema.parse(input)).toMatchObject({ startDate: null, endDate: null });
  });

  it("Save & Start: past start, missing end and end < start are refused with clear messages", async () => {
    const now = ist("2026-12-09", "10:00");
    await expect(saveSendSchedule("whatsapp", { ...input, startDate: "2026-12-08", endDate: "2026-12-15" }, null, now)).rejects.toThrow(
      "The start date can't be in the past",
    );
    await expect(saveSendSchedule("whatsapp", { ...input, startDate: "2026-12-09" }, null, now)).rejects.toThrow("Pick an end date");
    await expect(saveSendSchedule("whatsapp", { ...input, startDate: "2026-12-12", endDate: "2026-12-11" }, null, now)).rejects.toThrow();
    expect(mem.settings.has("sendSchedule.whatsapp")).toBe(false);
  });

  it("Save & Start: an empty start date is today in the schedule's time zone (IST, not the server's UTC)", async () => {
    // 9 Dec 00:30 IST is still 8 Dec in UTC.
    const cfg = await saveSendSchedule("whatsapp", { ...input, endDate: "2026-12-11" }, null, ist("2026-12-09", "00:30"));
    expect(cfg).toMatchObject({ startDate: "2026-12-09", endDate: "2026-12-11", completedAt: null });
    expect((mem.settings.get("sendSchedule.whatsapp") as SendScheduleConfig).startDate).toBe("2026-12-09");
  });
});

describe("Daily within the dates (9 Dec – 11 Dec, 8:00–9:00 AM IST)", () => {
  const v = { ...input, startDate: "2026-12-09", endDate: "2026-12-11" };

  it("runs on 9, 10 and 11 Dec only", () => {
    expect(allWindows(v, ist("2026-12-01", "00:00"))).toEqual(["2026-12-09 08:00", "2026-12-10 08:00", "2026-12-11 08:00"]);
  });

  it("start date in the future: the first run is the start date at the start time", () => {
    const now = ist("2026-12-05", "12:00");
    const w = nextScheduleWindow(v, now)!;
    expect(w.start.toISOString()).toBe(ist("2026-12-09", "08:00").toISOString());
    expect(nextRunPhrase(scheduleNextRun({ ...v, enabled: true }, [], now), IST, now)).toBe("Wed 9 Dec, 8:00 AM");
    expect(nextOccurrenceInDates({ ...v, cron: "0 8 * * *", completedAt: null }, now)?.toISOString()).toBe(ist("2026-12-09", "08:00").toISOString());
  });

  it("start date is today but the window has passed: the next valid day", () => {
    const now = ist("2026-12-09", "10:00");
    expect(nextScheduleWindow(v, now)!.start.toISOString()).toBe(ist("2026-12-10", "08:00").toISOString());
  });

  it("the scheduler's tick: before the start date nothing starts; inside the dates a run starts", async () => {
    await saveSendSchedule("whatsapp", v, null, ist("2026-12-08", "07:00"));
    expect(await channelTick("whatsapp", ist("2026-12-08", "08:10"))).toBeNull(); // the day before the start date
    expect(mem.started).toHaveLength(0);
    const run = await channelTick("whatsapp", ist("2026-12-09", "08:10"));
    expect(run).not.toBeNull();
    expect(mem.started[0]!.occurrenceKey).toBe(ist("2026-12-09", "08:00").toISOString());
    expect(mem.started[0]!.windowEndAt.toISOString()).toBe(ist("2026-12-09", "09:00").toISOString());
  });

  it("findDueOccurrence passes over days the dates say no to (not due, not counted as missed)", () => {
    const allow = (d: Date) => dayKeyIn(IST, d) >= "2026-12-09";
    const r = findDueOccurrence("0 8 * * *", IST, ist("2026-12-07", "12:00"), ist("2026-12-08", "08:10"), 60, allow);
    expect(r.due).toBeNull();
    expect(r.missed).toBe(0);
  });
});

describe("Weekly with 1 and 2 days (1 Dec – 31 Dec 2026)", () => {
  const range = { startDate: "2026-12-01", endDate: "2026-12-31" };

  it("1 day: Mondays only", () => {
    const v = { ...input, ...range, frequency: "weekly" as const, daysOfWeek: [1] };
    expect(allWindows(v, ist("2026-11-25", "00:00")).map((s) => s.slice(0, 10))).toEqual(["2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"]);
  });

  it("2 days: Mondays and Thursdays only", () => {
    const v = { ...input, ...range, frequency: "weekly" as const, daysOfWeek: [1, 4] };
    expect(allWindows(v, ist("2026-11-25", "00:00")).map((s) => s.slice(0, 10))).toEqual([
      "2026-12-03",
      "2026-12-07",
      "2026-12-10",
      "2026-12-14",
      "2026-12-17",
      "2026-12-21",
      "2026-12-24",
      "2026-12-28",
      "2026-12-31",
    ]);
  });

  it("the summary lists the chosen days and the dates", () => {
    const v = { ...input, ...range, frequency: "weekly" as const, daysOfWeek: [1, 4] };
    expect(whenPhrase(v)).toBe("Every Mon, Thu, 8:00 AM–9:00 AM IST, from 1 Dec 2026 to 31 Dec 2026");
    expect(whenPhrase({ ...input, startDate: "2026-12-09", endDate: "2026-12-15" })).toBe("Every day, 8:00 AM–9:00 AM IST, from 9 Dec 2026 to 15 Dec 2026");
  });

  it("Save & Start keeps the 2 days, refuses 3", async () => {
    const now = ist("2026-12-01", "07:00");
    const cfg = await saveSendSchedule("email", { ...input, ...range, frequency: "weekly", daysOfWeek: [4, 1] }, null, now);
    expect(cfg.daysOfWeek).toEqual([1, 4]);
    expect(cfg.cron).toBe("0 8 * * 1,4");
    await expect(saveSendSchedule("email", { ...input, ...range, frequency: "weekly", daysOfWeek: [1, 3, 5] }, null, now)).rejects.toThrow();
  });
});

describe("nothing is sent after the end date", () => {
  const v = { ...input, startDate: "2026-12-09", endDate: "2026-12-11" };

  it("after the end date: no window, Next run says Completed", () => {
    const now = ist("2026-12-11", "10:00");
    expect(nextScheduleWindow(v, now)).toBeNull();
    const n = scheduleNextRun({ ...v, enabled: true }, [], ist("2026-12-12", "00:00"));
    expect(n.state).toBe("completed");
    expect(nextRunPhrase(n, IST)).toBe("Completed (ended 11 Dec 2026)");
  });

  it("the tick marks the schedule Completed (switched off) and starts nothing, even inside the usual window", async () => {
    await saveSendSchedule("whatsapp", v, null, ist("2026-12-09", "07:00"));
    expect(await channelTick("whatsapp", ist("2026-12-12", "08:10"))).toBeNull();
    expect(mem.started).toHaveLength(0);
    const stored = mem.settings.get("sendSchedule.whatsapp") as SendScheduleConfig;
    expect(stored.enabled).toBe(false);
    expect(stored.completedAt).toBe(ist("2026-12-12", "08:10").toISOString());
    // Later ticks stay quiet.
    expect(await channelTick("whatsapp", ist("2026-12-13", "08:10"))).toBeNull();
    expect(mem.started).toHaveLength(0);
  });

  it("Resume is refused once completed; Save & Start with new dates starts it again", async () => {
    await saveSendSchedule("whatsapp", v, null, ist("2026-12-09", "07:00"));
    await channelTick("whatsapp", ist("2026-12-12", "08:10"));
    await expect(setSendScheduleEnabled("whatsapp", true, null, ist("2026-12-12", "09:00"))).rejects.toBeInstanceOf(SendScheduleError);
    const again = await saveSendSchedule("whatsapp", { ...v, startDate: "2026-12-14", endDate: "2026-12-15" }, null, ist("2026-12-12", "09:00"));
    expect(again).toMatchObject({ enabled: true, completedAt: null });
  });

  it("a window on the end date that runs past midnight stops at midnight", async () => {
    const late = { ...v, windowStart: "23:00", windowEnd: "01:00" };
    await saveSendSchedule("whatsapp", late, null, ist("2026-12-09", "07:00"));
    await channelTick("whatsapp", ist("2026-12-11", "23:10"));
    expect(mem.started[0]!.windowEndAt.toISOString()).toBe(ist("2026-12-12", "00:00").toISOString());
    expect(nextScheduleWindow(late, ist("2026-12-11", "23:10"))!.end.toISOString()).toBe(ist("2026-12-12", "00:00").toISOString());
  });

  it("the check before each message also stops at the end date (hard stop still first)", () => {
    const endsAt = ist("2026-12-12", "00:00");
    const windowEnd = ist("2026-12-12", "01:00");
    expect(stopReason(ist("2026-12-11", "23:59"), windowEnd, true, endsAt)).toBeNull();
    expect(stopReason(ist("2026-12-12", "00:00"), windowEnd, true, endsAt)).toEqual({ status: "stopped_window", note: "Stopped: end date passed" });
    expect(stopReason(ist("2026-12-12", "01:00"), windowEnd, true, endsAt)?.note).toBe("Stopped: window ended");
  });
});

describe("existing schedules without dates still run", () => {
  // Saved before dates existed: no startDate / endDate / completedAt keys at all.
  const legacy = {
    ...input,
    removeAfterSend: false,
    dailyLimit: null,
    autoIncrease: false,
    overnightConfirmed: false,
    channel: "whatsapp",
    cron: "0 8 * * *",
    enabled: true,
    savedAt: ist("2026-11-20", "10:00").toISOString(),
    savedBy: "admin@example.com",
  };

  it("read as start = the day it was saved, no end date", async () => {
    mem.settings.set("sendSchedule.whatsapp", legacy);
    expect(await getSendSchedule("whatsapp")).toMatchObject({ startDate: "2026-11-20", endDate: null, completedAt: null });
    expect(dateRangePhrase({ startDate: "2026-11-20", endDate: null })).toBe("from 20 Nov 2026, no end date");
  });

  it("the tick starts its run as before, and keeps going years later", async () => {
    mem.settings.set("sendSchedule.whatsapp", legacy);
    expect(await channelTick("whatsapp", ist("2026-12-09", "08:10"))).not.toBeNull();
    mem.runs[0]!.status = "done"; // that run finished
    expect(await channelTick("whatsapp", ist("2029-06-01", "08:10"))).not.toBeNull();
    expect(mem.started).toHaveLength(2);
    expect((mem.settings.get("sendSchedule.whatsapp") as SendScheduleConfig).completedAt).toBeUndefined(); // never marked
  });

  it("Monthly: a saved Monthly schedule keeps running and may be saved again (day kept); a new one is refused", async () => {
    const now = ist("2026-12-09", "07:00");
    await expect(
      saveSendSchedule("email", { ...input, frequency: "monthly", dayOfMonth: 15, startDate: "2026-12-09", endDate: "2027-03-31" }, null, now),
    ).rejects.toThrow("Monthly is no longer offered");
    const monthly = { ...legacy, channel: "email", frequency: "monthly", dayOfMonth: 15, cron: "0 8 15 * *" };
    mem.settings.set("sendSchedule", monthly);
    expect(await channelTick("email", ist("2026-12-15", "08:10"))).not.toBeNull();
    const resaved = await saveSendSchedule(
      "email",
      { ...input, frequency: "monthly", dayOfMonth: 3, startDate: "2026-12-09", endDate: "2027-03-31" },
      null,
      now,
    );
    expect(resaved).toMatchObject({ frequency: "monthly", dayOfMonth: 15, cron: "0 8 15 * *", endDate: "2027-03-31" });
  });
});
