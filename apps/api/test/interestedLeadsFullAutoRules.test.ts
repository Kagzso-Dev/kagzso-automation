import { describe, expect, it } from "vitest";
import { FULL_AUTO_BUILT, FULL_AUTO_MIN_THRESHOLD, fullAutoThreshold, LIMITS, OPT_OUT_PAUSE_MIN_SENDS, DEFAULTS } from "../src/config/interestedLeads.js";
import { copyNeedsListing, headerProblem } from "../src/domain/interestedLeads/autoRules.js";
import { cleanAllowlist } from "../src/domain/interestedLeads/autoSend.js";
import { fullAutoGate, type GateInput } from "../src/domain/interestedLeads/rules.js";

// Phase D's pure rules: the 0.85 floor, the extended-rule slot in the gate (after consent, before the template), the
// total cap, the header check (LOCATION and every header parameter), the listing need and the allowlist.

const NOW = new Date("2026-12-11T12:00:00+05:30");
const base = (o: Partial<GateInput> = {}): GateInput => ({
  now: NOW,
  fullAutoActive: true,
  lead: { analysisError: null, interested: true, whatsappConsent: true, confidence: 0.93, field: "Restaurant", waPhone: "919876500001" },
  consentEvidence: true,
  threshold: fullAutoThreshold(0.7),
  allowedFields: ["Restaurant"],
  templateId: "tpl",
  templateApproved: true,
  templateProblem: null,
  blockedReason: null,
  alreadyReceived: false,
  window: { open: true, closesAt: new Date(NOW.getTime() + 3_600_000) },
  sentToday: 0,
  dailyCap: 20,
  nextSendAt: null,
  ...o,
});

describe("config", () => {
  it("built, floor 0.85; manual minimum stays 0.7; opt-out pause from 30 sends; safe defaults", () => {
    expect(FULL_AUTO_BUILT).toBe(true);
    expect(FULL_AUTO_MIN_THRESHOLD).toBe(0.85);
    expect(LIMITS.threshold.min).toBe(0.7);
    expect(OPT_OUT_PAUSE_MIN_SENDS).toBe(30);
    expect(DEFAULTS).toMatchObject({ mode: "off", autoDailyCap: 20, testMode: true });
    expect(fullAutoThreshold(0.7)).toBe(0.85);
    expect(fullAutoThreshold(0.85)).toBe(0.85);
    expect(fullAutoThreshold(0.9)).toBe(0.9);
    expect(fullAutoThreshold(Number.NaN)).toBe(1);
  });
});

describe("fullAutoGate, Phase D", () => {
  it("0.84 with a saved 0.70 threshold: low confidence (the floor); 0.85: passes", () => {
    expect(fullAutoGate(base({ lead: { ...base().lead, confidence: 0.84 } }))).toMatchObject({ action: "review", code: "low_confidence" });
    expect(fullAutoGate(base({ lead: { ...base().lead, confidence: 0.85 } }))).toEqual({ action: "send" });
  });

  it("consent and its evidence are checked BEFORE an extended rule; an extended rule before the template", () => {
    const extraReview = { code: "industry_auto_off" as const, reason: "Auto-send is off for Restaurant" };
    expect(fullAutoGate(base({ consentEvidence: false, extraReview }))).toMatchObject({ code: "no_consent_evidence" });
    expect(fullAutoGate(base({ lead: { ...base().lead, whatsappConsent: false }, extraReview }))).toMatchObject({ code: "no_consent" });
    expect(fullAutoGate(base({ extraReview, templateApproved: false }))).toMatchObject({ action: "review", code: "industry_auto_off" });
    expect(fullAutoGate(base({ extraReview: null }))).toEqual({ action: "send" });
  });

  it("the total cap (manual + auto) waits like the auto cap; omitted, it is not judged (as before Phase D)", () => {
    expect(fullAutoGate(base({ totalSentToday: 50, totalCap: 50 }))).toMatchObject({ action: "wait", code: "cap_reached" });
    expect(fullAutoGate(base({ sentToday: 20, dailyCap: 20 }))).toMatchObject({ action: "wait", code: "cap_reached" });
    expect(fullAutoGate(base({ totalSentToday: 49, totalCap: 50 }))).toEqual({ action: "send" });
  });
});

describe("headerProblem: LOCATION and every header parameter", () => {
  it.each([
    ["LOCATION", null, null],
    [null, "LOCATION", null],
    [null, null, "LOCATION"],
    [null, null, "IMAGE"],
    [null, null, "VIDEO"],
    [null, null, "DOCUMENT"],
    [null, null, "location"],
    ["TEXT", null, null],
    [null, "TEXT", null],
    ["IMAGE", null, null],
  ])("copy %s, Meta %s, template %s → never auto-sent", (copy, meta, tpl) => {
    expect(headerProblem(copy, meta, tpl)).toMatch(/never sent by Full auto/);
  });
  it("no header, or a static TEXT header on the template: no problem", () => {
    expect(headerProblem(null, null, null)).toBeNull();
    expect(headerProblem(null, null, "TEXT")).toBeNull();
  });
});

describe("copyNeedsListing", () => {
  const copy = (o: Record<string, unknown>) => ({ listingId: null, placeholders: ["first_name", "title"], placeholderMap: { first_name: "contact.first_name", title: "listing.title" }, ...o }) as never;
  it("a listing placeholder without the copy's own listing needs one; with its own listing or none mapped, not", () => {
    expect(copyNeedsListing(copy({}))).toBe(true);
    expect(copyNeedsListing(copy({ listingId: "l1" }))).toBe(false);
    expect(copyNeedsListing(copy({ placeholderMap: { first_name: "contact.first_name", title: "industry.name" } }))).toBe(false);
    expect(copyNeedsListing(null)).toBe(false);
  });
});

describe("cleanAllowlist", () => {
  it("normalises, de-duplicates, refuses a bad number (masked in the message) and more than 20", () => {
    expect(cleanAllowlist(["+91 98765 00001", "919876500001", " ", "+919876500002"])).toEqual({ numbers: ["919876500001", "919876500002"], problem: null });
    const bad = cleanAllowlist(["12"]);
    expect(bad.problem).toMatch(/not a valid WhatsApp number/);
    expect(cleanAllowlist(Array.from({ length: 21 }, (_, i) => `+9198765${10000 + i}`)).problem).toMatch(/At most 20/);
  });
});
