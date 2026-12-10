import { describe, expect, it } from "vitest";
import {
  actionProblem,
  dayKey,
  fillTemplate,
  followUpState,
  missingMarker,
  noteCheck,
  startOfDay,
  templateProblems,
  unknownVariables,
  whatsappLink,
  whatsappNumberProblem,
} from "../src/domain/linkedinAssistant/rules.js";

// LinkedIn Outreach (manual assistant): the pure rules — filling, the 300-character note limit, statuses, follow-ups,
// the WhatsApp link and "today" in a time zone.

const DAY = 24 * 60 * 60 * 1000;

describe("filling a template", () => {
  it("fills {{first_name}}, {{company}}, {{role}} (and {{position}} as another name for role)", () => {
    const f = fillTemplate("Hi {{first_name}}, {{ role }} at {{company}} — {{position}}", { firstName: "Priya", company: "Acme", role: "CTO" });
    expect(f).toEqual({ text: "Hi Priya, CTO at Acme — CTO", missing: [], ready: true });
  });

  it("flags a missing value instead of leaving it blank", () => {
    const f = fillTemplate("Hi {{first_name}}, how is {{company}}?", { firstName: "Priya", company: "  " });
    expect(f.ready).toBe(false);
    expect(f.missing).toEqual(["company"]);
    expect(f.text).toBe(`Hi Priya, how is ${missingMarker("company")}?`);
    expect(f.text).toContain("[company missing]");
    expect(f.text).not.toContain("how is ?");
  });

  it("lists each missing variable once", () => {
    expect(fillTemplate("{{first_name}} {{first_name}} {{role}}", {}).missing).toEqual(["first_name", "role"]);
  });

  it("finds unknown variables", () => {
    expect(unknownVariables("Hi {{first_name}} {{city}} {{ Company }}")).toEqual(["city"]);
  });
});

describe("the 300-character connection note", () => {
  it("is fine to 200, warns above 200, refuses above 300", () => {
    expect(noteCheck("a".repeat(200))).toEqual({ length: 200, tooLong: false, warn: false });
    expect(noteCheck("a".repeat(201))).toEqual({ length: 201, tooLong: false, warn: true });
    expect(noteCheck("a".repeat(300))).toEqual({ length: 300, tooLong: false, warn: true });
    expect(noteCheck("a".repeat(301))).toEqual({ length: 301, tooLong: true, warn: true });
  });

  it("counts an emoji as one character", () => {
    expect(noteCheck("👋".repeat(300)).tooLong).toBe(false);
  });

  it("refuses a template whose note can pass 300 once long names are filled in", () => {
    const note = `Hi {{first_name}} at {{company}}, ${"x".repeat(260)}`;
    expect(noteCheck(note).tooLong).toBe(false);
    expect(templateProblems({ name: "T", note }).note).toMatch(/limit is 300/);
    expect(templateProblems({ name: "T", note: "x".repeat(301) }).note).toMatch(/limit is 300/);
    expect(templateProblems({ name: "T", note: "Hi {{first_name}}" })).toEqual({});
  });

  it("refuses unknown variables and stray braces", () => {
    expect(templateProblems({ name: "T", note: "Hi {{city}}" }).note).toMatch(/Unknown variable/);
    expect(templateProblems({ name: "T", note: "Hi", followUp1: "Hi {{first_name}" }).followUp1).toMatch(/stray/);
    expect(templateProblems({ name: " ", note: "" })).toMatchObject({ name: expect.any(String), note: expect.any(String) });
  });
});

describe("status buttons", () => {
  it("allows only the sensible next steps", () => {
    expect(actionProblem("sent", "new", 0)).toBeNull();
    expect(actionProblem("accepted", "sent", 0)).toBeNull();
    expect(actionProblem("replied", "accepted", 0)).toBeNull();
    expect(actionProblem("whatsapp", "replied", 0)).toBeNull();
    expect(actionProblem("sent", "sent", 0)).toMatch(/isn't possible/);
    expect(actionProblem("accepted", "new", 0)).toMatch(/isn't possible/);
    expect(actionProblem("sent", "not_interested", 0)).toMatch(/isn't possible/);
    expect(actionProblem("skip", "not_interested", 0)).toMatch(/isn't possible/);
  });

  it("stops after 2 follow-ups", () => {
    expect(actionProblem("follow_up", "accepted", 1)).toBeNull();
    expect(actionProblem("follow_up", "accepted", 2)).toMatch(/2 follow-ups/);
    expect(actionProblem("follow_up", "sent", 0)).toMatch(/isn't possible/);
  });
});

describe("follow-up reminders", () => {
  const sentAt = new Date("2026-12-01T10:00:00Z");
  const at = (days: number) => new Date(sentAt.getTime() + days * DAY);

  it("waits while the request is still pending", () => {
    expect(followUpState({ status: "sent", sentAt, lastFollowUpAt: null, followUps: 0 }, at(9))).toEqual({ state: "pending_request", days: 9 });
  });

  it("is due 5 to 7 days after the last touch, overdue after 7, done after 2", () => {
    const c = { status: "accepted", sentAt, lastFollowUpAt: null as Date | null, followUps: 0 };
    expect(followUpState(c, at(4))).toMatchObject({ state: "waiting", number: 1 });
    expect(followUpState(c, at(5))).toMatchObject({ state: "due", number: 1 });
    expect(followUpState(c, at(7))).toMatchObject({ state: "due" });
    expect(followUpState(c, at(8))).toMatchObject({ state: "overdue" });
    expect(followUpState({ ...c, followUps: 1, lastFollowUpAt: at(8) }, at(10))).toMatchObject({ state: "waiting", number: 2 });
    expect(followUpState({ ...c, followUps: 1, lastFollowUpAt: at(8) }, at(13))).toMatchObject({ state: "due", number: 2 });
    expect(followUpState({ ...c, followUps: 2, lastFollowUpAt: at(13) }, at(30))).toMatchObject({ state: "done" });
  });

  it("stops once they replied or moved on", () => {
    for (const status of ["replied", "whatsapp", "not_interested", "no_response", "new"])
      expect(followUpState({ status, sentAt, lastFollowUpAt: null, followUps: 0 }, at(6))).toEqual({ state: "none" });
  });
});

describe("WhatsApp link", () => {
  it("builds a wa.me link with the prefilled text", () => {
    expect(whatsappLink("919092490661", "Hi, I'm Priya & co")).toBe("https://wa.me/919092490661?text=Hi%2C%20I'm%20Priya%20%26%20co");
    expect(whatsappLink("919092490661", " ")).toBe("https://wa.me/919092490661");
  });
  it("accepts digits with the country code only", () => {
    expect(whatsappNumberProblem("919092490661")).toBeNull();
    expect(whatsappNumberProblem("+91 90924 90661")).not.toBeNull();
    expect(whatsappNumberProblem("123")).not.toBeNull();
  });
});

describe("today in a time zone", () => {
  it("uses the local day", () => {
    const now = new Date("2026-12-09T20:00:00Z"); // 01:30 on the 10th in India
    expect(dayKey("Asia/Kolkata", now)).toBe("2026-12-10");
    expect(dayKey("UTC", now)).toBe("2026-12-09");
    expect(startOfDay("Asia/Kolkata", now).toISOString()).toBe("2026-12-09T18:30:00.000Z");
    expect(startOfDay("UTC", now).toISOString()).toBe("2026-12-09T00:00:00.000Z");
  });
});
