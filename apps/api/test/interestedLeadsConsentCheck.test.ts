import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callFlowDefinition, type AiCallLanguage, type CallFlowDefinition, type CallFlowTextBlock } from "@dispatch/shared";

// The WhatsApp consent question, checked end to end on this side (the AI agent's compiled flow, then the call
// analysis):
//   1. wiring: INTERESTED_LEADS_CONSENT_QUESTION (unset, "en", "en,ta", spaces / capitals, "all", garbage) × Interested
//      leads mode (Off, Review first, Shadow) → which languages' compiled agents carry the question
//   2. placement: the block is the last rules block, after the call length; it says when to ask (after interest,
//      before any goodbye, never in the opening or to a non-customer) and what to do on yes / no / maybe / silence /
//      "send it another way"; and it names itself the exception to the "never send / never promise" rules
//   3. capture (the real analysis parsing and the engine's statuses, the AI's JSON mocked): yes → consent, the
//      customer's line verified word for word, New (AI-qualified only at or above the threshold); "no thanks" →
//      Dismissed "Declined WhatsApp on the call"; unclear → Needs review; a Tamil yes
//   4. a "Yeah, sure" that answers ANOTHER question (a demo) is never WhatsApp consent, even when the AI says it is
// The compiled flow uses the voice backend's own built-in executive fixtures. No network.

// The feature's tables from the in-memory fake; anything else the agent compiler reads (knowledge, …) is empty.
vi.mock("../src/prisma.js", async () => {
  const { db } = await import("./fakePrismaInterestedLeads.js");
  const none = { findUnique: async () => null, findFirst: async () => null, findMany: async () => [], count: async () => 0 };
  return { prisma: new Proxy(db as Record<string, unknown>, { get: (t, k: string) => t[k] ?? none }) };
});

const root = new URL("../../../", import.meta.url);
const builtinExecutive = async (language: AiCallLanguage) => {
  const { withoutNullOptionalSettings } = await import("../src/http/routes/callFlows.js");
  return withoutNullOptionalSettings(JSON.parse(readFileSync(fileURLToPath(new URL(`kagzso-voice-backend-english/tests/fixtures/catalog/${language}.json`, root)), "utf8")).flows.executive);
};
const agent = (language: AiCallLanguage) =>
  ({
    id: `agent-${language}`,
    language,
    name: "Billing agent",
    mode: "AUTONOMOUS",
    objective: "Introduce restaurant billing automation and find out whether they want details.",
    contactName: "Kavin",
    contactGender: "male",
    contactPhone: "+910000000001",
    executiveName: null,
    companyName: null,
    callbackNumber: null,
    personality: "friendly",
    instructions: "Ask whether they run a restaurant and how they bill today. Then ask whether they decide on this or someone else should join.",
    targetDurationSec: 180,
    maxDurationSec: 300,
    guidedFlowId: null,
    voiceId: null,
    voiceGender: null,
  }) as never;
const consentBlock = (d: CallFlowDefinition) => d.blocks.find((b) => b.id === "whatsapp_consent") as CallFlowTextBlock | undefined;

const saved = process.env.INTERESTED_LEADS_CONSENT_QUESTION;
afterEach(() => {
  if (saved === undefined) delete process.env.INTERESTED_LEADS_CONSENT_QUESTION;
  else process.env.INTERESTED_LEADS_CONSENT_QUESTION = saved;
});

/* ================================================================== 1. wiring */

describe("1. wiring: the variable × the mode → which compiled agents carry the question", () => {
  const LANGS: AiCallLanguage[] = ["en", "ta", "hi", "kn"];
  const CASES: [string | undefined, AiCallLanguage[]][] = [
    [undefined, []],
    ["", []],
    ["en", ["en"]],
    ["en,ta", ["en", "ta"]],
    ["  EN , Ta  ", ["en", "ta"]],
    ["en ta", ["en", "ta"]],
    ["ALL", ["en", "ta", "hi", "kn"]],
    ["garbage", []],
    ["en;ta", []], // one unknown word: nothing
    ["true", []], // not "all": a yes/no value switches nothing on
    ["false", []],
  ];
  it.each(CASES)("INTERESTED_LEADS_CONSENT_QUESTION=%j → languages %j", async (value, langs) => {
    const { consentQuestionLanguages } = await import("../src/config/interestedLeads.js");
    if (value === undefined) delete process.env.INTERESTED_LEADS_CONSENT_QUESTION;
    else process.env.INTERESTED_LEADS_CONSENT_QUESTION = value;
    expect(LANGS.filter((l) => consentQuestionLanguages().has(l))).toEqual(langs);
  });

  it.each(["off", "review_first", "shadow"])("compiled flows (en, ta, hi, kn) with mode %s", async (mode) => {
    const { fake } = await import("./fakePrismaInterestedLeads.js");
    const { compileAgent } = await import("../src/domain/aiAgents.js");
    const { CONSENT_QUESTION } = await import("../src/domain/interestedLeads/consentQuestion.js");
    for (const [value, langs] of CASES) {
      fake.reset();
      fake.seed("interestedLeadSettings", { id: "default", mode });
      if (value === undefined) delete process.env.INTERESTED_LEADS_CONSENT_QUESTION;
      else process.env.INTERESTED_LEADS_CONSENT_QUESTION = value;
      for (const l of LANGS) {
        const flow = await compileAgent(agent(l), await builtinExecutive(l));
        expect(callFlowDefinition.safeParse(flow).success).toBe(true);
        const block = consentBlock(flow);
        const expected = mode !== "off" && langs.includes(l);
        expect(!!block, `${mode} ${JSON.stringify(value)} ${l}`).toBe(expected);
        if (expected) expect(block!.text).toContain(`"${CONSENT_QUESTION[l]}"`);
      }
    }
  });
});

/* ================================================================== 2. placement and wording */

describe("2. placement and wording", () => {
  beforeEach(async () => {
    const { fake } = await import("./fakePrismaInterestedLeads.js");
    fake.reset();
    fake.seed("interestedLeadSettings", { id: "default", mode: "review_first" });
    process.env.INTERESTED_LEADS_CONSENT_QUESTION = "en,ta,hi,kn";
  });

  it("the fixed question per language, as compiled", async () => {
    const { CONSENT_QUESTION } = await import("../src/domain/interestedLeads/consentQuestion.js");
    expect({ en: CONSENT_QUESTION.en, ta: CONSENT_QUESTION.ta, hi: CONSENT_QUESTION.hi, kn: CONSENT_QUESTION.kn }).toEqual({
      en: "May I send the details on WhatsApp?",
      ta: "விவரங்களை வாட்ஸ்அப்பில் அனுப்பலாமா?",
      hi: "क्या मैं डिटेल्स व्हाट्सऐप पर भेज दूँ?",
      kn: "ವಿವರಗಳನ್ನು ವಾಟ್ಸಾಪ್‌ನಲ್ಲಿ ಕಳುಹಿಸಲೇ?",
    });
  });

  it("the block is the last one, after CALL LENGTH, and after the admin's instructions and the closings", async () => {
    const { compileAgent } = await import("../src/domain/aiAgents.js");
    const flow = await compileAgent(agent("en"), await builtinExecutive("en"));
    const ids = flow.blocks.map((b) => b.id);
    expect(ids.at(-1)).toBe("whatsapp_consent");
    expect(ids.indexOf("call_length")).toBe(ids.length - 2);
    for (const before of ["ai_instructions", "not_interested", "end_call_request", "busy"]) expect(ids.indexOf(before)).toBeLessThan(ids.length - 1);
  });

  it("it says WHEN: after interest, before any goodbye (also a closing for the call length), never in the opening or to a non-customer", async () => {
    const { consentQuestionText } = await import("../src/domain/interestedLeads/consentQuestion.js");
    const t = consentQuestionText("en");
    expect(t).toMatch(/shown interest/);
    expect(t).toMatch(/before (you say|your) goodbye/i);
    expect(t).toMatch(/call length/i);
    expect(t).toMatch(/never in the opening/i);
    expect(t).toMatch(/not the customer/i);
    expect(t).toMatch(/decides|someone else/i); // before handing over to / asking about a decision maker
  });

  it("it says WHAT TO DO on yes, no, maybe, silence and “send it another way”", async () => {
    const { consentQuestionText } = await import("../src/domain/interestedLeads/consentQuestion.js");
    const t = consentQuestionText("en");
    expect(t).toMatch(/yes.*thank them briefly/i);
    expect(t).toMatch(/no.*(unsure|maybe).*do not ask again/is);
    expect(t).toMatch(/no answer|silen/i);
    expect(t).toMatch(/email|another way/i);
  });

  it("it names itself the exception to the rules that forbid sending, promising WhatsApp and asking for contact details", async () => {
    const { compileAgent } = await import("../src/domain/aiAgents.js");
    const flow = await compileAgent(agent("en"), await builtinExecutive("en"));
    const all = flow.blocks.map((b) => ("text" in b ? b.text : "")).join("\n");
    // The rules it has to override are really there…
    expect(all).toMatch(/WhatsApp, email, details, a demo, a meeting or a callback\*\* - you cannot send or book anything/);
    expect(all).toMatch(/Never claim to check, look up, note, send or book anything/);
    // …and the consent block says so.
    expect(consentBlock(flow)!.text).toMatch(/exception/i);
    expect(consentBlock(flow)!.text).toMatch(/HONEST ANSWERS|WHAT YOU CAN AND CANNOT DO/);
  });

  it("the voice backend's agent-only test fixture is this wording, en and ta (tamil_agent_only.agent_prompt keeps the block)", async () => {
    const { consentQuestionText } = await import("../src/domain/interestedLeads/consentQuestion.js");
    const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("kagzso-voice-backend-english/tests/fixtures/consent_block.json", root)), "utf8"));
    expect(fixture).toEqual({ en: consentQuestionText("en"), ta: consentQuestionText("ta") });
  });
});

/* ================================================================== 3 + 4. capture through the real engine */

describe("3 + 4. capture: the real analysis parsing and the engine's statuses", () => {
  const MIN = 60_000;
  const NOON_IST = new Date("2026-12-12T12:00:00+05:30");
  let answer: Record<string, unknown> = {};
  const generate = vi.fn(async () => ({ industry_confidence: 0.95, ...(answer as object) }));

  const OPEN = ["Agent: Hello, this is Maya from Acme Billing. Am I speaking with Kavin?", "Customer: Yes, tell me.", "Agent: We help restaurants automate billing. How do you bill today?", "Customer: By hand. I want to automate my restaurant billing."];
  const WA_Q = "Agent: May I send the details on WhatsApp?";
  const base = { interested: true, field: null, evidence: "I want to automate my restaurant billing", topic: "billing", stated_business: "restaurant" };

  async function run(lines: string[], ai: Record<string, unknown>, language = "en", threshold = 0.85) {
    const { fake } = await import("./fakePrismaInterestedLeads.js");
    fake.reset();
    vi.setSystemTime(NOON_IST);
    fake.seed("interestedLeadSettings", { id: "default", mode: "review_first", confidenceThreshold: threshold, templateMapConvertedAt: new Date(), scanFrom: new Date(NOON_IST.getTime() - 60 * MIN), scanCursor: new Date(NOON_IST.getTime() - 60 * MIN) });
    // Phase C: a matched industry with an approved copy in the call's language, so only the consent decides the status.
    const ind = fake.seed("followUpIndustry", { name: "Restaurant", keywords: ["restaurant", "billing"] }).id as string;
    fake.seed("whatsAppTemplate", { id: "tpl", name: "tpl", providerTemplateName: "tpl_rest", languageCode: language, body: "Hi {{first_name}}", variables: ["first_name"] });
    fake.seed("followUpTemplateCopy", {
      name: "Restaurant intro",
      kind: "industry",
      industryId: ind,
      language,
      sourceTemplateId: "tpl",
      metaTemplateName: "tpl_rest",
      metaLanguageCode: language,
      body: "Hi {{first_name}}",
      placeholders: ["first_name"],
      approvalAtCopy: "approved",
      approvalStatus: "approved",
      placeholderMap: { first_name: "contact.first_name" },
    });
    fake.seed("aiCallLog", {
      runId: "run-1",
      position: 1,
      phone: "+910000000001",
      customerName: "Kavin",
      status: "COMPLETED",
      outcome: "interested",
      providerCallId: "call-1",
      transcript: lines.join("\n"),
      startedAt: new Date(NOON_IST.getTime() - 10 * MIN),
      endedAt: new Date(NOON_IST.getTime() - 5 * MIN),
    });
    if (language !== "en") fake.seed("aiCallRunFlow", { runId: "run-1", flowVersion: { flow: { language } } });
    answer = ai;
    const engine = await import("../src/domain/interestedLeads/engine.js");
    engine.resetEngineState();
    await engine.interestedLeadsTick(new Date());
    return fake.tables.interestedLead[0]!;
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { setInterestedLeadsDeps } = await import("../src/domain/interestedLeads/deps.js");
    setInterestedLeadsDeps({
      generate,
      templateStatus: async () => ({ approved: true, detail: "APPROVED" }),
      messagingLimitTier: async () => "TIER_250",
      doNotCallPhones: async () => new Set<string>(),
      businessFor: async () => null,
      createSendBatch: async () => {
        throw new Error("nothing is sent in these tests");
      },
      rand: () => 0,
    });
    const { setFollowUpDeps } = await import("../src/domain/callFollowups/deps.js");
    setFollowUpDeps({ agentForCall: async () => null, createBatch: async () => { throw new Error("nothing is sent"); } });
  });
  afterEach(async () => {
    vi.useRealTimers();
    (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps();
    (await import("../src/domain/callFollowups/deps.js")).setFollowUpDeps();
  });

  it("the analysis prompt's rules: consent only to a WhatsApp question, never a guessed or invented line", async () => {
    const { buildPrompt } = await import("../src/domain/interestedLeads/analysis.js");
    const p = buildPrompt("Agent: hi\nCustomer: hello", [], "en");
    expect(p).toMatch(/"whatsapp_consent": true only if the CUSTOMER clearly agreed, on this call, to receive details on WhatsApp/);
    expect(p).toMatch(/A yes to any other question .* is NOT WhatsApp consent/);
    expect(p).toMatch(/Never guess consent\. Never write a consent line that is not in the transcript\./);
  });

  it("English yes: consent, the customer's line verified word for word, New and AI-qualified at or above the threshold", async () => {
    const lines = [...OPEN, WA_Q, "Customer: Yeah, sure.", "Agent: Thank you, Kavin."];
    const ai = { ...base, whatsapp_consent: true, confidence: 0.9, consent_lines: [WA_Q, "Customer: Yeah, sure."], whatsapp_offered: true, whatsapp_declined: false };
    const lead = await run(lines, ai);
    expect(lead).toMatchObject({ status: "new", whatsappConsent: true, whatsappDeclined: false, qualifiedBy: "ai", reason: null });
    expect(lead.consentLines).toEqual([WA_Q, "Customer: Yeah, sure."]);
    expect(lines).toContain((lead.consentLines as string[]).find((l) => l.startsWith("Customer:")));
    // below the threshold: still New (a person clicks), not AI-qualified
    const low = await run(lines, { ...ai, confidence: 0.7 });
    expect(low).toMatchObject({ status: "new", whatsappConsent: true, qualifiedBy: null });
  });

  it("“no thanks”: Dismissed, “Declined WhatsApp on the call”, no consent lines, never the opt-out list", async () => {
    const { fake } = await import("./fakePrismaInterestedLeads.js");
    const lead = await run([...OPEN, WA_Q, "Customer: No thanks."], { ...base, whatsapp_consent: false, confidence: 0.9, consent_lines: [], whatsapp_offered: true, whatsapp_declined: true });
    expect(lead).toMatchObject({ status: "dismissed", reason: "Declined WhatsApp on the call", whatsappDeclined: true, whatsappConsent: false });
    expect(lead.consentLines ?? null).toBeNull();
    expect(fake.tables.interestedLeadSuppression).toEqual([]);
  });

  it("an unclear answer: Needs review “No clear WhatsApp consent on the call”", async () => {
    const lead = await run([...OPEN, WA_Q, "Customer: Hmm, let me see."], { ...base, whatsapp_consent: false, confidence: 0.6, consent_lines: [], whatsapp_offered: true, whatsapp_declined: false });
    expect(lead).toMatchObject({ status: "needs_review", reason: "No clear WhatsApp consent on the call", whatsappDeclined: false });
  });

  it("a Tamil yes to the Tamil question: consent, New", async () => {
    const TA_Q = "Agent: விவரங்களை வாட்ஸ்அப்பில் அனுப்பலாமா?";
    const lines = ["Agent: வணக்கம், நான் மாயா, Acme Billing-ல இருந்து பேசுறேன்.", "Customer: சொல்லுங்க.", "Customer: ரெஸ்டாரண்ட் பில்லிங் ஆட்டோமேட் பண்ணணும்.", TA_Q, "Customer: சரி, அனுப்புங்க."];
    const lead = await run(lines, { ...base, whatsapp_consent: true, confidence: 0.9, consent_lines: [TA_Q, "Customer: சரி, அனுப்புங்க."], whatsapp_offered: true, whatsapp_declined: false }, "ta");
    expect(lead).toMatchObject({ status: "new", whatsappConsent: true, qualifiedBy: "ai", language: "ta" });
    expect(lead.consentLines).toEqual([TA_Q, "Customer: சரி, அனுப்புங்க."]);
  });

  it("the customer asks for WhatsApp themselves: their own line is the evidence", async () => {
    const own = "Customer: Send me the details on WhatsApp please.";
    const lead = await run([...OPEN, "Agent: Would you like to know more?", own], { ...base, whatsapp_consent: true, confidence: 0.9, consent_lines: [own], whatsapp_offered: false, whatsapp_declined: false });
    expect(lead).toMatchObject({ status: "new", whatsappConsent: true });
  });

  /* ---------------------------------------------------------------- 4. the real call's lesson */

  const REAL_LIKE = [
    "Agent: Hello, am I speaking with Kavin?",
    "Customer: Aa ya ya still meet",
    "Agent: This is Maya from Acme Billing. Is this a good time?",
    "Customer: Please tell me, I am Kavan",
    "Agent: We automate restaurant billing. Shall I arrange a short demo for you?",
    "Customer: Yeah, sure.",
    "Agent: Are you the one who decides on this, or should someone else join?",
  ];

  it("4. “Yeah, sure” to a DEMO question, the AI wrongly calls it consent: no consent evidence, Needs review, not qualified", async () => {
    const lead = await run(REAL_LIKE, {
      ...base,
      whatsapp_consent: true,
      confidence: 0.92,
      consent_lines: ["Agent: We automate restaurant billing. Shall I arrange a short demo for you?", "Customer: Yeah, sure."],
      whatsapp_offered: false,
      whatsapp_declined: false,
    });
    expect(lead.status).toBe("needs_review");
    expect(lead.reason).toBe("The customer's yes is not an answer to a WhatsApp question: check the call");
    expect(lead.consentLines ?? null).toBeNull();
    expect(lead.qualifiedBy).toBeNull();
  });

  it("4. a WhatsApp question that got a maybe, then “Yeah, sure” to a demo: the AI pairs them wrongly → still no consent", async () => {
    const lines = [...OPEN, WA_Q, "Customer: Maybe later.", "Agent: Shall I arrange a short demo instead?", "Customer: Yeah, sure."];
    const lead = await run(lines, { ...base, whatsapp_consent: true, confidence: 0.9, consent_lines: [WA_Q, "Customer: Yeah, sure."], whatsapp_offered: true, whatsapp_declined: false });
    expect(lead).toMatchObject({ status: "needs_review", reason: "The customer's yes is not an answer to a WhatsApp question: check the call", qualifiedBy: null });
  });

  it("4. every language's fixed question is recognised as a WhatsApp question (so its yes can count)", async () => {
    const { CONSENT_QUESTION } = await import("../src/domain/interestedLeads/consentQuestion.js");
    const { mentionsWhatsApp } = await import("../src/domain/interestedLeads/rules.js");
    for (const [lang, q] of Object.entries(CONSENT_QUESTION)) expect(mentionsWhatsApp(q), lang).toBe(true);
    for (const other of ["Shall I arrange a demo?", "Is this a good time?", "Can I explain the price?", "What's up?"]) expect(mentionsWhatsApp(other), other).toBe(false);
  });

  it("4. the same rule on the pure function: a customer line counts only after a WhatsApp question or naming WhatsApp itself", async () => {
    const { consentAnswersWhatsApp, verifyEvidence } = await import("../src/domain/interestedLeads/rules.js");
    const t = [...OPEN, WA_Q, "Customer: Sure.", "Customer: Go ahead.", "Agent: Shall I book a demo?", "Customer: Sure, okay.", "Customer: Also put it on WhatsApp."].join("\n");
    const ok = (q: string) => consentAnswersWhatsApp(t, verifyEvidence(t, [q]));
    expect(ok("Customer: Sure.")).toBe(true);
    expect(ok("Customer: Go ahead.")).toBe(true); // the same customer turn, after the WhatsApp question
    expect(ok("Customer: Sure, okay.")).toBe(false); // answered the demo question
    expect(ok("Customer: Also put it on WhatsApp.")).toBe(true); // names WhatsApp itself
    expect(ok(WA_Q)).toBe(false); // the agent's question alone is no consent
    for (const [q, a] of [
      ["Agent: விவரங்களை வாட்ஸ்அப்பில் அனுப்பலாமா?", "Customer: சரி"],
      ["Agent: क्या मैं डिटेल्स व्हाट्सऐप पर भेज दूँ?", "Customer: हाँ ठीक है"],
      ["Agent: ವಿವರಗಳನ್ನು ವಾಟ್ಸಾಪ್‌ನಲ್ಲಿ ಕಳುಹಿಸಲೇ?", "Customer: ಹೌದು"],
      ["Agent: Can I share it on whats app?", "Customer: ok"],
    ]) {
      const tt = `${q}\n${a}`;
      expect(consentAnswersWhatsApp(tt, verifyEvidence(tt, [a])), q).toBe(true);
    }
  });
});
