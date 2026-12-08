import { describe, expect, it } from "vitest";
import {
  alreadyRunMessage,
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
    expect(alreadyRunMessage(new Date("2026-12-07T02:30:00Z"), "Asia/Kolkata")).toMatch(/^This data was already run on 7 Dec 2026, 08:00\. Skipped\.$/);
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
