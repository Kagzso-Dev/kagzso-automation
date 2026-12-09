import { describe, expect, it } from "vitest";
import {
  capsLeft,
  connectionNoteProblem,
  gateNext,
  normalizeProfileUrl,
  planFor,
  queueBlocker,
  randomGapSeconds,
  renderTemplate,
  settingsProblems,
  unknownVariables,
  warningPauseReason,
  windowState,
  type InboxLimits,
  type InboxWindow,
} from "../src/domain/linkedinInbox/rules.js";
import { isLinkedInFullAutoEnabled, isLinkedInInboxEnabled, LIMITS } from "../src/config/linkedinInbox.js";

// LinkedIn Inbox rules (pure): profile links, variables, the 200-character note, connected vs not-connected branching,
// "never twice", the daily / weekly caps, the random gap, the working window, and the default-off switches.

const LIMITS_DEFAULT: InboxLimits = { dailyDmCap: 20, dailyRequestCap: 10, weeklyRequestCap: 60, gapMinSeconds: 60, gapMaxSeconds: 180 };
const IST: InboxWindow = { startTime: "10:00", endTime: "18:00", timezone: "Asia/Kolkata", startDate: null, endDate: null };
/** 2026-12-09 at hh:mm in India (UTC+5:30). */
const ist = (hhmm: string, day = "2026-12-09") => new Date(`${day}T${hhmm}:00+05:30`);

describe("profile links", () => {
  it.each([
    ["https://www.linkedin.com/in/john-doe-123/", "https://www.linkedin.com/in/john-doe-123"],
    ["linkedin.com/in/John-Doe-123", "https://www.linkedin.com/in/john-doe-123"],
    ["http://in.linkedin.com/in/johndoe?trk=abc#x", "https://www.linkedin.com/in/johndoe"],
    ["https://www.linkedin.com/in/johndoe/details/experience/", "https://www.linkedin.com/in/johndoe"],
    ["https://www.linkedin.com/mwlite/in/johndoe", "https://www.linkedin.com/in/johndoe"],
    ["  www.linkedin.com/in/j%C3%B6rg  ", "https://www.linkedin.com/in/j%C3%B6rg"],
    ["https://www.linkedin.com/in/jörg", "https://www.linkedin.com/in/j%C3%B6rg"],
  ])("%s → %s", (raw, want) => expect(normalizeProfileUrl(raw)).toBe(want));

  it.each(["", "not a url", "https://www.linkedin.com/company/acme", "https://www.linkedin.com/sales/lead/ACwAA", "https://example.com/in/john", "https://linkedin.com.evil.io/in/x", null, 42])(
    "rejects %s",
    (raw) => expect(normalizeProfileUrl(raw)).toBeNull(),
  );
});

describe("variables", () => {
  const contact = { firstName: "Priya", lastName: "Raman", company: "Acme", position: "CTO" };

  it("fills all four variables, any case and spacing", () => {
    const r = renderTemplate("Hi {{first_name}} {{ LAST_NAME }}, how is {{company}}? As {{Position}} you…", contact);
    expect(r).toEqual({ text: "Hi Priya Raman, how is Acme? As CTO you…", missing: [] });
  });

  it("a missing value leaves no double space or space before punctuation, and is reported", () => {
    const r = renderTemplate("Hi {{first_name}} {{last_name}}, love what {{company}} does.", { firstName: "Priya" });
    expect(r.text).toBe("Hi Priya, love what does.");
    expect(r.missing).toEqual(["last_name", "company"]);
  });

  it("keeps unknown variables as written and lists them", () => {
    expect(renderTemplate("Hi {{nickname}}", contact).text).toBe("Hi {{nickname}}");
    expect(unknownVariables("Hi {{first_name}} {{nickname}} {{ city }}")).toEqual(["nickname", "city"]);
    expect(unknownVariables("Hi {{first_name}}")).toEqual([]);
  });
});

describe("connection request note", () => {
  it("allows up to 200 characters, counted as LinkedIn does (an emoji is one)", () => {
    expect(connectionNoteProblem(null)).toBeNull();
    expect(connectionNoteProblem("")).toBeNull();
    expect(connectionNoteProblem("a".repeat(200))).toBeNull();
    expect(connectionNoteProblem("😀".repeat(200))).toBeNull();
    expect(connectionNoteProblem("a".repeat(201))).toMatch(/201 characters.*at most 200/);
  });
});

describe("connected vs not connected", () => {
  it("connected → DM; pending → DM waits; not connected / unknown → request", () => {
    expect(planFor("connected")).toEqual({ kind: "dm", status: "queued" });
    expect(planFor("request_pending")).toEqual({ kind: "dm", status: "waiting" });
    expect(planFor("not_connected")).toEqual({ kind: "request", status: "queued" });
    expect(planFor("unknown")).toEqual({ kind: "request", status: "queued" });
  });
});

describe("never twice with the same template", () => {
  const c = (connectionStatus: string, messageStatus: string | null = null) => ({ connectionStatus, messageStatus });
  it("blocks a sent DM, an open row, and someone who replied", () => {
    expect(queueBlocker(c("connected"), [{ kind: "dm", status: "sent" }], { kind: "dm" })).toBe("already_sent");
    expect(queueBlocker(c("not_connected"), [{ kind: "dm", status: "sent" }], { kind: "request" })).toBe("already_sent");
    expect(queueBlocker(c("connected"), [{ kind: "dm", status: "queued" }], { kind: "dm" })).toBe("already_queued");
    expect(queueBlocker(c("connected"), [{ kind: "dm", status: "in_progress" }], { kind: "dm" })).toBe("already_queued");
    expect(queueBlocker(c("not_connected"), [{ kind: "request", status: "sent" }], { kind: "request" })).toBe("already_sent");
    expect(queueBlocker(c("not_connected"), [{ kind: "dm", status: "waiting" }], { kind: "request" })).toBe("already_queued");
    expect(queueBlocker(c("connected", "replied"), [], { kind: "dm" })).toBe("replied");
  });
  it("lets a skipped or failed one be queued again, and a fresh contact through", () => {
    expect(queueBlocker(c("connected"), [], { kind: "dm" })).toBeNull();
    expect(queueBlocker(c("connected"), [{ kind: "dm", status: "skipped" }], { kind: "dm" })).toBeNull();
    expect(queueBlocker(c("connected"), [{ kind: "dm", status: "failed" }], { kind: "dm" })).toBeNull();
  });
});

describe("settings limits", () => {
  const ok = { ...LIMITS_DEFAULT, ...IST };
  it("defaults are valid and match the spec", () => {
    expect(settingsProblems(ok)).toEqual({});
    expect(LIMITS.dailyDmCap).toMatchObject({ default: 20, max: 50 });
    expect(LIMITS.dailyRequestCap).toMatchObject({ default: 10, max: 25 });
    expect(LIMITS.weeklyRequestCap.default).toBe(60);
    expect([LIMITS.gapMinSeconds.default, LIMITS.gapMaxSeconds.default]).toEqual([60, 180]);
  });
  it("refuses values over the maximums and odd combinations", () => {
    const p = settingsProblems({ ...ok, dailyDmCap: 51, dailyRequestCap: 26, gapMinSeconds: 10, endTime: "10:00", timezone: "Mars/Base" });
    expect(Object.keys(p).sort()).toEqual(["dailyDmCap", "dailyRequestCap", "endTime", "gapMinSeconds", "timezone"]);
    expect(settingsProblems({ ...ok, gapMinSeconds: 200, gapMaxSeconds: 100 })).toHaveProperty("gapMaxSeconds");
    expect(settingsProblems({ ...ok, weeklyRequestCap: 5 })).toHaveProperty("weeklyRequestCap");
    expect(settingsProblems({ ...ok, startDate: "2026-12-10", endDate: "2026-12-09" })).toHaveProperty("endDate");
  });
});

describe("working window (India time)", () => {
  it("open inside start → end, closed before and at the end time (hard stop)", () => {
    expect(windowState(IST, ist("10:00")).open).toBe(true);
    expect(windowState(IST, ist("17:59")).open).toBe(true);
    const at6 = windowState(IST, ist("18:00"));
    expect(at6).toMatchObject({ open: false, reason: "outside_hours" });
    if (!at6.open) expect(at6.opensAt?.toISOString()).toBe(ist("10:00", "2026-12-10").toISOString());
    const early = windowState(IST, ist("09:00"));
    if (!early.open) expect(early.opensAt?.toISOString()).toBe(ist("10:00").toISOString());
  });
  it("overnight window belongs to the day it starts", () => {
    const night = { ...IST, startTime: "22:00", endTime: "02:00" };
    expect(windowState(night, ist("23:00")).open).toBe(true);
    expect(windowState(night, ist("01:30", "2026-12-10")).open).toBe(true);
    expect(windowState(night, ist("03:00", "2026-12-10")).open).toBe(false);
  });
  it("start date and end date", () => {
    expect(windowState({ ...IST, startDate: "2026-12-11" }, ist("12:00"))).toMatchObject({ open: false, reason: "before_start_date" });
    expect(windowState({ ...IST, endDate: "2026-12-08" }, ist("12:00"))).toMatchObject({ open: false, reason: "after_end_date", opensAt: null });
    expect(windowState({ ...IST, startDate: "2026-12-09", endDate: "2026-12-09" }, ist("12:00")).open).toBe(true);
  });
});

describe("caps and the gate", () => {
  const open = windowState(IST, ist("12:00"));
  const base = { paused: false, pauseReason: null, nextActionAt: null, window: open, limits: LIMITS_DEFAULT };
  const now = ist("12:00");

  it("daily DM cap stops DMs but requests go on; both full → caps_reached", () => {
    expect(gateNext({ ...base, counts: { dmToday: 19, requestsToday: 0, requestsThisWeek: 0 } }, now)).toEqual({ ok: true, kinds: ["dm", "request"] });
    expect(gateNext({ ...base, counts: { dmToday: 20, requestsToday: 0, requestsThisWeek: 0 } }, now)).toEqual({ ok: true, kinds: ["request"] });
    expect(gateNext({ ...base, counts: { dmToday: 20, requestsToday: 10, requestsThisWeek: 10 } }, now)).toMatchObject({ ok: false, reason: "caps_reached" });
  });
  it("weekly request cap counts too", () => {
    expect(capsLeft(LIMITS_DEFAULT, { dmToday: 0, requestsToday: 2, requestsThisWeek: 59 })).toMatchObject({ request: 1, requestDaily: 8, requestWeekly: 1 });
    expect(gateNext({ ...base, counts: { dmToday: 0, requestsToday: 0, requestsThisWeek: 60 } }, now)).toEqual({ ok: true, kinds: ["dm"] });
  });
  it("pause beats everything; then the window; then the gap", () => {
    const counts = { dmToday: 0, requestsToday: 0, requestsThisWeek: 0 };
    expect(gateNext({ ...base, counts, paused: true, pauseReason: "CAPTCHA" }, now)).toMatchObject({ ok: false, reason: "paused", message: "CAPTCHA" });
    expect(gateNext({ ...base, counts, window: windowState(IST, ist("19:00")) }, ist("19:00"))).toMatchObject({ ok: false, reason: "outside_hours" });
    const later = new Date(now.getTime() + 90_000);
    expect(gateNext({ ...base, counts, nextActionAt: later }, now)).toMatchObject({ ok: false, reason: "gap", until: later });
    expect(gateNext({ ...base, counts, nextActionAt: new Date(now.getTime() - 1) }, now).ok).toBe(true);
  });
  it("random gap stays within min…max", () => {
    expect(randomGapSeconds(60, 180, () => 0)).toBe(60);
    expect(randomGapSeconds(60, 180, () => 0.999999)).toBe(180);
    for (let i = 0; i < 200; i++) {
      const g = randomGapSeconds(60, 180);
      expect(g).toBeGreaterThanOrEqual(60);
      expect(g).toBeLessThanOrEqual(180);
    }
  });
});

describe("warnings and switches", () => {
  it("a warning reason says the run is paused", () => {
    expect(warningPauseReason("captcha", "  please verify  ")).toMatch(/^LinkedIn showed a CAPTCHA\. The run was paused.*\(please verify\)$/);
  });
  it("both switches are off unless set", () => {
    const saved = [process.env.ENABLE_LINKEDIN_INBOX, process.env.LINKEDIN_FULL_AUTO_ENABLED];
    delete process.env.ENABLE_LINKEDIN_INBOX;
    delete process.env.LINKEDIN_FULL_AUTO_ENABLED;
    expect(isLinkedInInboxEnabled()).toBe(false);
    expect(isLinkedInFullAutoEnabled()).toBe(false);
    process.env.LINKEDIN_FULL_AUTO_ENABLED = "nope";
    expect(isLinkedInFullAutoEnabled()).toBe(false);
    process.env.LINKEDIN_FULL_AUTO_ENABLED = "true";
    expect(isLinkedInFullAutoEnabled()).toBe(true);
    [process.env.ENABLE_LINKEDIN_INBOX, process.env.LINKEDIN_FULL_AUTO_ENABLED] = saved;
    if (saved[0] === undefined) delete process.env.ENABLE_LINKEDIN_INBOX;
    if (saved[1] === undefined) delete process.env.LINKEDIN_FULL_AUTO_ENABLED;
  });
});
