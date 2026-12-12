import { afterEach, describe, expect, it } from "vitest";
import { consentQuestionLanguages, DEFAULTS } from "../src/config/interestedLeads.js";
import { AnalysisError, buildPrompt, parseAnalysis } from "../src/domain/interestedLeads/analysis.js";
import { CONSENT_QUESTION, consentQuestionBlock, consentQuestionText } from "../src/domain/interestedLeads/consentQuestion.js";
import {
  aiQualifies,
  interestTagLabel,
  rateOf,
  fullAutoGate,
  hasCustomerEvidence,
  isOptOutText,
  manualConsentProblem,
  parseMessagingTier,
  resultOf,
  settingsProblems,
  shadowDecisionOf,
  shadowReadiness,
  templateFor,
  transcriptLines,
  verifyEvidence,
  windowState,
  type GateInput,
  type SettingsInput,
} from "../src/domain/interestedLeads/rules.js";

// Interested leads (Phase 1) — the pure rules: the Full auto gate that Shadow runs (one case per rule), consent
// evidence, Shadow → Full auto readiness, Meta's messaging limit, settings validation, the AI answer check, the fixed
// consent question.

const NOON_IST = new Date("2026-12-11T12:00:00+05:30");
const NIGHT_IST = new Date("2026-12-11T22:00:00+05:30");
const win = (now: Date) => windowState({ startTime: DEFAULTS.startTime, endTime: DEFAULTS.endTime, timezone: "Asia/Kolkata", startDate: null, endDate: null }, now);

const pass = (over: Partial<GateInput> = {}, lead: Partial<GateInput["lead"]> = {}): GateInput => ({
  now: NOON_IST,
  fullAutoActive: true,
  lead: { analysisError: null, interested: true, whatsappConsent: true, confidence: 0.92, field: "Website", waPhone: "919876543210", ...lead },
  consentEvidence: true,
  threshold: 0.85,
  allowedFields: ["Website", "CRM"],
  templateId: "t1",
  templateApproved: true,
  templateProblem: null,
  blockedReason: null,
  alreadyReceived: false,
  window: win(NOON_IST),
  sentToday: 0,
  dailyCap: 50,
  nextSendAt: null,
  ...over,
});

const TRANSCRIPT = [
  "Agent: Hello, this is Nila from Kagzso.",
  "Customer: Yes, I want a website for my shop.",
  "Agent: May I send the details on WhatsApp?",
  "Customer: Yes please, send it on WhatsApp.",
  "Agent: Thank you!",
].join("\n");

describe("Full auto gate (run by Shadow in Phase 1)", () => {
  it("sends only when every rule passes", () => {
    expect(fullAutoGate(pass())).toEqual({ action: "send" });
  });

  // One case per rule: a rule about the lead → Needs review (never sent); a timing rule → waits in the queue.
  const cases: [string, GateInput, "review" | "wait", string][] = [
    ["Full auto paused / off", pass({ fullAutoActive: false }), "review", "not_active"],
    ["analysis failed", pass({}, { analysisError: "invalid answer" }), "review", "analysis_failed"],
    ["not interested", pass({}, { interested: false }), "review", "not_interested"],
    ["no consent", pass({}, { whatsappConsent: false }), "review", "no_consent"],
    ["consent unknown", pass({}, { whatsappConsent: null }), "review", "no_consent"],
    ["no consent evidence", pass({ consentEvidence: false }), "review", "no_consent_evidence"],
    ["low confidence", pass({}, { confidence: 0.84 }), "review", "low_confidence"],
    ["no confidence", pass({}, { confidence: null }), "review", "low_confidence"],
    ["no WhatsApp number", pass({}, { waPhone: null }), "review", "no_phone"],
    ["field not allowed", pass({}, { field: "Plumbing" }), "review", "field_not_allowed"],
    ["opt-out / do-not-contact", pass({ blockedReason: "On a do-not-contact / opt-out list" }), "review", "opted_out"],
    ["missing template", pass({ templateId: null }), "review", "no_template"],
    ["template not approved", pass({ templateApproved: false }), "review", "template_not_approved"],
    ["template variable empty", pass({ templateProblem: "needs {{business_name}}" }), "review", "template_variables"],
    ["duplicate template", pass({ alreadyReceived: true }), "review", "duplicate_template"],
    ["outside window", pass({ now: NIGHT_IST, window: win(NIGHT_IST) }), "wait", "outside_window"],
    ["cap reached", pass({ sentToday: 50 }), "wait", "cap_reached"],
    ["gap not over", pass({ nextSendAt: new Date(NOON_IST.getTime() + 30_000) }), "wait", "gap"],
  ];
  it.each(cases)("%s → %s", (_name, input, action, code) => {
    const g = fullAutoGate(input);
    expect(g.action).toBe(action);
    expect(g.action !== "send" && g.code).toBe(code);
  });

  it('"no template" is the reason when the field + language has none', () => {
    expect(fullAutoGate(pass({ templateId: null }))).toMatchObject({ reason: "no template" });
  });

  it("consent and its evidence are checked before anything that could let a lead through", () => {
    expect(fullAutoGate(pass({ threshold: 0 }, { whatsappConsent: false, confidence: 1 }))).toMatchObject({ action: "review", code: "no_consent" });
    expect(fullAutoGate(pass({ threshold: 0, consentEvidence: false }, { confidence: 1 }))).toMatchObject({ action: "review", code: "no_consent_evidence" });
  });

  it("outside the 9:00-21:00 IST window it waits until 9:00 the next day", () => {
    const g = fullAutoGate(pass({ now: NIGHT_IST, window: win(NIGHT_IST) }));
    expect(g.action === "wait" && g.until?.toISOString()).toBe(new Date("2026-12-12T09:00:00+05:30").toISOString());
  });

  it("Shadow logs the verdict as would send / would queue / would review", () => {
    expect(shadowDecisionOf(fullAutoGate(pass()))).toMatchObject({ decision: "would_send", code: null });
    expect(shadowDecisionOf(fullAutoGate(pass({ sentToday: 50 })))).toMatchObject({ decision: "would_queue", code: "cap_reached" });
    expect(shadowDecisionOf(fullAutoGate(pass({ templateId: null })))).toMatchObject({ decision: "would_review", code: "no_template", reason: "no template" });
  });

  it("templateFor matches the field case-insensitively, per language", () => {
    const map = { Website: { en: "t-en", ta: "t-ta" } };
    expect(templateFor(map, "website", "ta")).toBe("t-ta");
    expect(templateFor(map, "Website", "hi")).toBeNull();
    expect(templateFor(map, null, "en")).toBeNull();
  });
});

describe("consent evidence", () => {
  it("numbers the transcript lines and tells the customer from the agent", () => {
    const lines = transcriptLines(TRANSCRIPT);
    expect(lines).toHaveLength(5);
    expect(lines[1]).toEqual({ index: 1, speaker: "customer", text: "Customer: Yes, I want a website for my shop." });
    expect(lines[2].speaker).toBe("agent");
  });

  it("keeps only quoted lines that are really in the transcript (prefix and quote marks may differ)", () => {
    const v = verifyEvidence(TRANSCRIPT, ["Agent: May I send the details on WhatsApp?", "“Yes please, send it on WhatsApp.”", "Customer: Sure, WhatsApp me."]);
    expect(v.map((l) => l.text)).toEqual(["Agent: May I send the details on WhatsApp?", "Customer: Yes please, send it on WhatsApp."]);
    expect(hasCustomerEvidence(v)).toBe(true);
  });

  it("a made-up line, or only the agent's question, is no evidence", () => {
    expect(verifyEvidence(TRANSCRIPT, ["Customer: Yes, WhatsApp is fine"])).toEqual([]);
    expect(hasCustomerEvidence(verifyEvidence(TRANSCRIPT, ["Agent: May I send the details on WhatsApp?"]))).toBe(false);
    expect(verifyEvidence(TRANSCRIPT, ["ok"])).toEqual([]);
    expect(verifyEvidence(null, ["Customer: Yes please, send it on WhatsApp."])).toEqual([]);
  });

  it("manual send: saved or ticked evidence is needed; the AI's NO can't be overridden", () => {
    expect(manualConsentProblem(true, true, false)).toBeNull();
    expect(manualConsentProblem(null, false, true)).toBeNull();
    expect(manualConsentProblem(true, false, false)).toMatch(/No consent evidence/);
    expect(manualConsentProblem(null, false, false)).toMatch(/No consent evidence/);
    expect(manualConsentProblem(false, true, true)).toMatch(/can't be overridden/);
  });
});

describe("Shadow → Full auto", () => {
  const start = new Date("2026-12-01T09:00:00Z");
  const at = (days: number) => new Date(start.getTime() + days * 86_400_000);
  it("needs 7 days OR 50 decisions in the latest Shadow run", () => {
    expect(shadowReadiness({ startedAt: start, endedAt: null, decisions: 10 }, 7, 50, at(6.9)).ready).toBe(false);
    expect(shadowReadiness({ startedAt: start, endedAt: null, decisions: 10 }, 7, 50, at(7))).toMatchObject({ ready: true, days: 7, decisions: 10 });
    expect(shadowReadiness({ startedAt: start, endedAt: null, decisions: 50 }, 7, 50, at(1)).ready).toBe(true);
  });
  it("an ended run counts up to its end; no run at all is never ready", () => {
    expect(shadowReadiness({ startedAt: start, endedAt: at(3), decisions: 5 }, 7, 50, at(30))).toMatchObject({ ready: false, days: 3 });
    expect(shadowReadiness({ startedAt: null, endedAt: null, decisions: 0 }, 7, 50, at(30))).toMatchObject({ ready: false, days: 0 });
  });
});

describe("WhatsApp messaging limit (Meta)", () => {
  it("reads Meta's tiers; unknown values stay unknown", () => {
    expect(parseMessagingTier("TIER_250")).toEqual({ tier: "TIER_250", perDay: 250, unlimited: false });
    expect(parseMessagingTier("TIER_2K")).toMatchObject({ perDay: 2000 });
    expect(parseMessagingTier("TIER_100K")).toMatchObject({ perDay: 100_000 });
    expect(parseMessagingTier("TIER_UNLIMITED")).toMatchObject({ perDay: null, unlimited: true });
    expect(parseMessagingTier("TIER_NOT_SET")).toMatchObject({ perDay: null, unlimited: false });
    expect(parseMessagingTier(null)).toEqual({ tier: null, perDay: null, unlimited: false });
  });
});

describe("settings validation", () => {
  const ok: SettingsInput = { ...DEFAULTS, fields: ["Website"], templateMap: { Website: { en: "t1" } } };
  it("the defaults are valid (0.85, 50/day, 20-60 s, 9:00-21:00 IST, 3 %, 3 failures, 7 days / 50 decisions)", () => {
    expect(settingsProblems(ok)).toEqual({});
    expect(DEFAULTS).toMatchObject({
      mode: "off",
      confidenceThreshold: 0.85,
      dailyCap: 50,
      gapMinSec: 20,
      gapMaxSec: 60,
      startTime: "09:00",
      endTime: "21:00",
      timezone: "Asia/Kolkata",
      optOutPausePct: 3,
      failurePauseCount: 3,
      shadowMinDays: 7,
      shadowMinDecisions: 50,
    });
  });
  it("threshold minimum 0.7, cap maximum 200, gap order, time zone, fields, templates, Shadow numbers", () => {
    expect(settingsProblems({ ...ok, confidenceThreshold: 0.69 })).toHaveProperty("confidenceThreshold");
    expect(settingsProblems({ ...ok, dailyCap: 201 })).toHaveProperty("dailyCap");
    expect(settingsProblems({ ...ok, gapMinSec: 70, gapMaxSec: 60 })).toHaveProperty("gap");
    expect(settingsProblems({ ...ok, timezone: "Mars/Base" })).toHaveProperty("timezone");
    expect(settingsProblems({ ...ok, fields: ["Website", "website"] })).toHaveProperty("fields");
    expect(settingsProblems({ ...ok, templateMap: { CRM: { en: "t1" } } })).toHaveProperty("templateMap");
    expect(settingsProblems({ ...ok, templateMap: { Website: { xx: "t1" } } })).toHaveProperty("templateMap");
    expect(settingsProblems({ ...ok, shadowMinDays: 0 })).toHaveProperty("shadowMinDays");
    expect(settingsProblems({ ...ok, shadowMinDecisions: 1.5 })).toHaveProperty("shadowMinDecisions");
  });
  it("the daily cap can never be above WhatsApp's messaging limit when it is known", () => {
    expect(settingsProblems({ ...ok, dailyCap: 60 }, 50).dailyCap).toMatch(/messaging limit \(50 a day\)/);
    expect(settingsProblems({ ...ok, dailyCap: 50 }, 50)).toEqual({});
    expect(settingsProblems({ ...ok, dailyCap: 200 }, null)).toEqual({});
  });
});

describe("the AI answer", () => {
  const good = { interested: true, whatsapp_consent: true, confidence: 0.9, field: "website", evidence: "I want a website", consent_lines: ["Customer: Yes please, send it on WhatsApp."] };
  it("a valid answer is kept, with the field as the admin wrote it and the verified consent lines", () => {
    const a = parseAnalysis(good, ["Website"], TRANSCRIPT);
    expect(a).toMatchObject({ interested: true, whatsappConsent: true, confidence: 0.9, field: "Website", snippet: "I want a website" });
    expect(a.evidence.map((l) => l.text)).toEqual(["Customer: Yes please, send it on WhatsApp."]);
  });
  it("no consent → no evidence kept, whatever the AI quoted; a missing list is an empty list", () => {
    expect(parseAnalysis({ ...good, whatsapp_consent: false }, ["Website"], TRANSCRIPT).evidence).toEqual([]);
    expect(parseAnalysis({ ...good, consent_lines: undefined }, ["Website"], TRANSCRIPT).evidence).toEqual([]);
  });
  it("an unknown field becomes null; consent without interest is not consent", () => {
    expect(parseAnalysis({ ...good, field: "Plumbing" }, ["Website"], TRANSCRIPT).field).toBeNull();
    expect(parseAnalysis({ ...good, interested: false }, ["Website"], TRANSCRIPT).whatsappConsent).toBe(false);
  });
  it.each([
    ["not an object", "yes"],
    ["an array", [good]],
    ["missing consent", { ...good, whatsapp_consent: undefined }],
    ["consent as a string", { ...good, whatsapp_consent: "yes" }],
    ["confidence above 1", { ...good, confidence: 1.4 }],
    ["confidence as text", { ...good, confidence: "high" }],
    ["consent lines not a list", { ...good, consent_lines: "Customer: yes" }],
  ])("invalid (%s) → AnalysisError", (_n, raw) => {
    expect(() => parseAnalysis(raw, ["Website"], TRANSCRIPT)).toThrow(AnalysisError);
  });
  it("the prompt lists the allowed fields, asks for exact consent lines and never to guess consent", () => {
    const p = buildPrompt("customer: yes send on WhatsApp", ["Website", "CRM"], "ta");
    expect(p).toContain('"Website", "CRM"');
    expect(p).toContain("Tamil");
    expect(p).toContain("consent_lines");
    expect(p).toContain("Never guess consent");
  });
});

describe("the fixed consent question in agent prompts", () => {
  const saved = process.env.INTERESTED_LEADS_CONSENT_QUESTION;
  afterEach(() => {
    if (saved === undefined) delete process.env.INTERESTED_LEADS_CONSENT_QUESTION;
    else process.env.INTERESTED_LEADS_CONSENT_QUESTION = saved;
  });
  it("off by default: no language gets it", () => {
    delete process.env.INTERESTED_LEADS_CONSENT_QUESTION;
    expect(consentQuestionLanguages().size).toBe(0);
    expect(consentQuestionBlock("en")).toBeNull();
  });
  it("only the listed languages (or all) get it, word for word", () => {
    process.env.INTERESTED_LEADS_CONSENT_QUESTION = "en, xx";
    expect([...consentQuestionLanguages()]).toEqual(["en"]);
    expect(consentQuestionBlock("ta")).toBeNull();
    expect(consentQuestionBlock("en")).toContain('"May I send the details on WhatsApp?"');
    process.env.INTERESTED_LEADS_CONSENT_QUESTION = "all";
    expect(consentQuestionBlock("ta")).toContain(CONSENT_QUESTION.ta);
  });
  it("every call language has its own fixed line, asked once and only when interested", () => {
    for (const q of Object.values(CONSENT_QUESTION)) expect(q.trim().length).toBeGreaterThan(5);
    const t = consentQuestionText("hi");
    expect(t).toContain(CONSENT_QUESTION.hi);
    expect(t).toMatch(/ONCE/);
    expect(t).toMatch(/As soon as the customer has shown interest/); // only when interested (reworded with the exception, 2026-12-12)
    expect(t).toMatch(/never to a customer who said no, is not interested/);
  });
});

describe("results", () => {
  it("opted out > replied > read > delivered > sent > failed", () => {
    expect(resultOf({ status: "read", repliedAt: new Date(), optedOutAt: new Date() })).toBe("opted_out");
    expect(resultOf({ status: "read", repliedAt: new Date() })).toBe("replied");
    expect(resultOf({ status: "delivered" })).toBe("delivered");
    expect(resultOf({ status: "skipped" })).toBe("failed");
    expect(resultOf({ status: "queued" })).toBe("queued");
  });
  it("opt-out words in a short reply", () => {
    expect(isOptOutText("STOP")).toBe(true);
    expect(isOptOutText("Stop promotions")).toBe(true);
    expect(isOptOutText("please unsubscribe me")).toBe(true);
    expect(isOptOutText("Yes interested, what is the price?")).toBe(false);
    expect(isOptOutText(null)).toBe(false);
  });
});

describe("Phase 2a: tag, qualification, rates", () => {
  it("tags 'Interested: <field>' (Other when no field), tidied and at most 80 characters", () => {
    expect(interestTagLabel("Restaurant")).toBe("Interested: Restaurant");
    expect(interestTagLabel("  Private   school ")).toBe("Interested: Private school");
    expect(interestTagLabel(null)).toBe("Interested: Other");
    expect(interestTagLabel("")).toBe("Interested: Other");
    expect(interestTagLabel("x".repeat(200))).toHaveLength(80);
  });

  it("the AI alone qualifies a lead only with interest, consent, evidence and confidence at or above the threshold", () => {
    const ok = { interested: true, whatsappConsent: true, hasEvidence: true, confidence: 0.85 };
    expect(aiQualifies(ok, 0.85)).toBe(true);
    expect(aiQualifies({ ...ok, confidence: 0.849 }, 0.85)).toBe(false);
    expect(aiQualifies({ ...ok, confidence: null }, 0.85)).toBe(false);
    expect(aiQualifies({ ...ok, confidence: Number.NaN }, 0.85)).toBe(false);
    expect(aiQualifies({ ...ok, hasEvidence: false }, 0.5)).toBe(false);
    expect(aiQualifies({ ...ok, whatsappConsent: null }, 0.5)).toBe(false);
    expect(aiQualifies({ ...ok, interested: false }, 0.5)).toBe(false);
  });

  it("a rate is n of d, or null with nothing to measure", () => {
    expect(rateOf(1, 4)).toBe(0.25);
    expect(rateOf(0, 3)).toBe(0);
    expect(rateOf(0, 0)).toBeNull();
  });
});
