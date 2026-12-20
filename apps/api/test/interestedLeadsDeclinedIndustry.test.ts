import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fakePrismaInterestedLeads.js";

// Interested leads (0058) — one case per rule, table-driven where the rule is pure:
//   A. a plain "no" to WhatsApp → the lead is Dismissed ("Declined WhatsApp on the call") and NEVER the opt-out list;
//      a later call where the customer agrees makes a new lead. Only a stop request on the call (verified line) or a
//      person's "Add to opt-out" puts a number on the list — the stop request only with
//      INTERESTED_LEADS_STOP_AUTO_OPTOUT on; off, it is flagged for a person.
//   3. a person may confirm consent the AI did not find ONLY when WhatsApp was offered and the customer neither said no
//      nor asked to stop, with ticked lines verified word for word; logged with who did it.
//   B. the business named on the call: used when the contact record has none (before the topic); when it points to a
//      different industry than the record, the call's industry is used, the lead goes to Needs review with both and is
//      not auto-tagged. The contact record is never written.
//   5. the one-time clean-up: dry run reads only; --apply touches only the given rows, re-checked right before, through
//      removeLeadFromOptOut (logged).
// No network.

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaInterestedLeads.js")).db }));

const realFetch = globalThis.fetch;
const outbound = vi.fn(async () => {
  throw new Error("no network in these tests");
});
let server: Server;
let base = "";
const B = "/api/interested-leads";
const NOON_IST = new Date("2026-12-12T12:00:00+05:30");
const MIN = 60_000;
const SWITCH = "INTERESTED_LEADS_STOP_AUTO_OPTOUT";

type Who = "ADMIN" | "EDITOR";
let testSeq = 0;
const token = (who: Who) => jwt.sign({ sub: `dc-${who}-${testSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);
async function call(method: string, path: string, who: Who = "ADMIN", body?: unknown) {
  const h: Record<string, string> = { Authorization: `Bearer ${token(who)}` };
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await realFetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: (await res.json().catch(() => null)) as any };
}

/* ------------------------------------------------------------------ calls and the AI's answers, faked */

const Q = "Agent: May I send the details on WhatsApp?";
const OLD = { interested: true, confidence: 0.92, field: null, evidence: "I want it" }; // the keys every answer had before 0058
const CALLS: Record<string, { lines: string[]; answer: Record<string, unknown> }> = {
  DECLINED: { lines: [Q, "Customer: No, not on WhatsApp"], answer: { ...OLD, whatsapp_consent: false, consent_lines: [], whatsapp_offered: true, whatsapp_declined: true, stop_request: false, stop_lines: [] } },
  LATERYES: {
    lines: [Q, "Customer: LATERYES yes please, send it on WhatsApp"],
    answer: { ...OLD, whatsapp_consent: true, consent_lines: [Q, "Customer: LATERYES yes please, send it on WhatsApp"], whatsapp_offered: true, whatsapp_declined: false, stated_business: "restaurant" },
  },
  STOPEN: { lines: [Q, "Customer: please don't message me again"], answer: { ...OLD, whatsapp_consent: false, consent_lines: [], stop_request: true, stop_lines: ["Customer: please don't message me again"] } },
  STOPFAKE: { lines: [Q, "Customer: maybe later"], answer: { ...OLD, whatsapp_consent: false, consent_lines: [], stop_request: true, stop_lines: ["Customer: never contact me"] } },
  STOPTA: { lines: [Q, "Customer: எனக்கு மெசேஜ் அனுப்ப வேண்டாம்"], answer: { ...OLD, whatsapp_consent: false, consent_lines: [], stop_request: true, stop_lines: ["Customer: எனக்கு மெசேஜ் அனுப்ப வேண்டாம்"] } },
  OLDNO: { lines: [Q, "Customer: hmm"], answer: { ...OLD, whatsapp_consent: false, consent_lines: [] } },
  OFFERED: { lines: [Q, "Customer: hmm, let me think", "Customer: OFFERED ok you can send it there"], answer: { ...OLD, whatsapp_consent: false, consent_lines: [], whatsapp_offered: true, whatsapp_declined: false } },
  CONFLICT: {
    lines: ["Customer: Actually I run a restaurant", Q, "Customer: CONFLICT yes please, send it on WhatsApp"],
    answer: { ...OLD, whatsapp_consent: true, consent_lines: [Q, "Customer: CONFLICT yes please, send it on WhatsApp"], whatsapp_offered: true, stated_business: "restaurant" },
  },
  STATED: {
    lines: ["Customer: I have a restaurant", Q, "Customer: STATED yes please, send it on WhatsApp"],
    answer: { ...OLD, whatsapp_consent: true, consent_lines: [Q, "Customer: STATED yes please, send it on WhatsApp"], stated_business: "restaurant", topic: "HMS" },
  },
  SAMEIND: {
    lines: [Q, "Customer: SAMEIND yes please, send it on WhatsApp"],
    answer: { ...OLD, whatsapp_consent: true, consent_lines: [Q, "Customer: SAMEIND yes please, send it on WhatsApp"], stated_business: "real estate" },
  },
};
const business = vi.hoisted(() => ({ byPhone: new Map<string, string>() }));
const generate = vi.fn(async (prompt: string) => {
  const key = Object.keys(CALLS).find((k) => prompt.includes(`Hello ${k}.`));
  if (!key) throw new Error("unknown call in the test prompt");
  return { industry_confidence: 0.95, ...(CALLS[key]!.answer as object) };
});

let callSeq = 0;
function seedCall(phone: string, key: keyof typeof CALLS) {
  callSeq++;
  return fake.seed("aiCallLog", {
    runId: "run-en",
    position: callSeq,
    phone,
    customerName: `Customer ${callSeq}`,
    status: "COMPLETED",
    outcome: "interested",
    providerCallId: `plivo-${callSeq}`,
    transcript: [`Agent: Hello ${key}.`, ...CALLS[key]!.lines].join("\n"),
    startedAt: new Date(Date.now() - 2 * MIN),
    endedAt: new Date(Date.now() + MIN),
  });
}

let tickFn: (now?: Date) => Promise<unknown>;
let resetEngine: () => void;
async function calls(...list: [string, keyof typeof CALLS][]) {
  for (const [p, k] of list) seedCall(p, k);
  vi.setSystemTime(new Date(Date.now() + 4 * MIN));
  resetEngine();
  await tickFn(new Date());
}

const IND = { rest: "", re: "", hosp: "" };
async function setup() {
  IND.rest = fake.seed("followUpIndustry", { name: "Restaurant", keywords: [] }).id as string;
  IND.re = fake.seed("followUpIndustry", { name: "Real estate", keywords: ["flat"] }).id as string;
  IND.hosp = fake.seed("followUpIndustry", { name: "Hospital", keywords: ["HMS"] }).id as string;
  for (const [ind, tpl] of [
    [IND.rest, "tpl-rest"],
    [IND.re, "tpl-re"],
    [IND.hosp, "tpl-hosp"],
  ] as const) {
    fake.seed("whatsAppTemplate", { id: tpl, name: tpl, providerTemplateName: tpl.replace("-", "_"), languageCode: "en", body: "Hi {{first_name}}", variables: ["first_name"] });
    fake.seed("followUpTemplateCopy", {
      name: tpl,
      kind: "industry",
      industryId: ind,
      language: "en",
      sourceTemplateId: tpl,
      metaTemplateName: tpl.replace("-", "_"),
      metaLanguageCode: "en",
      body: "Hi {{first_name}}",
      placeholders: ["first_name"],
      approvalAtCopy: "approved",
      approvalStatus: "approved",
      placeholderMap: { first_name: "contact.first_name" },
    });
  }
  fake.seed("interestedLeadSettings", { id: "default", templateMapConvertedAt: new Date() });
  const settings = {
    confidenceThreshold: 0.85,
    dailyCap: 50,
    gapMinSec: 20,
    gapMaxSec: 60,
    startTime: "09:00",
    endTime: "21:00",
    timezone: "Asia/Kolkata",
    fields: ["Restaurant", "Real estate", "Hospital"],
    templateMap: {},
    optOutPausePct: 3,
    failurePauseCount: 3,
    shadowMinDays: 7,
    shadowMinDecisions: 50,
  };
  expect((await call("PUT", `${B}/settings`, "ADMIN", settings)).status).toBe(200);
  expect((await call("PUT", `${B}/mode`, "ADMIN", { mode: "review_first" })).status).toBe(200);
}

const leadsOf = (phone: string) => fake.tables.interestedLead.filter((l) => l.phone === phone);
const leadOf = (phone: string) => leadsOf(phone)[0]!;
const rowOf = (digits: string) => fake.tables.interestedLeadSuppression.find((s) => s.phone === digits);
const events = (type: string) => fake.tables.interestedLeadEvent.filter((e) => e.type === type);
const digits = (p: string) => p.replace(/\D/g, "");

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOON_IST);
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const engine = await import("../src/domain/interestedLeads/engine.js");
  tickFn = engine.interestedLeadsTick;
  resetEngine = engine.resetEngineState;
  const { setInterestedLeadsDeps } = await import("../src/domain/interestedLeads/deps.js");
  setInterestedLeadsDeps({
    generate,
    templateStatus: async () => ({ approved: true, detail: "APPROVED" }),
    messagingLimitTier: async () => "TIER_250",
    doNotCallPhones: async () => new Set<string>(),
    businessFor: async (_log, phone) => business.byPhone.get(phone) ?? null,
    createSendBatch: async () => {
      throw new Error("nothing is sent in these tests");
    },
    rand: () => 0,
  });
  const { setCatalogDeps } = await import("../src/domain/callFollowups/catalog.js");
  setCatalogDeps({ templateCheck: async () => ({ checked: true, approved: true, detail: "APPROVED", headerType: null }) });
  const { setFollowUpDeps } = await import("../src/domain/callFollowups/deps.js");
  setFollowUpDeps({
    agentForCall: async () => null,
    createBatch: async () => {
      throw new Error("nothing is sent in these tests");
    },
  });
});
afterAll(async () => {
  server?.close();
  vi.useRealTimers();
  (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps();
  (await import("../src/domain/callFollowups/catalog.js")).setCatalogDeps();
  (await import("../src/domain/callFollowups/deps.js")).setFollowUpDeps();
});
beforeEach(async () => {
  testSeq++;
  fake.reset();
  (await import("../src/domain/interestedLeads/store.js")).resetStoreState();
  vi.setSystemTime(NOON_IST);
  delete process.env[SWITCH];
  business.byPhone.clear();
  generate.mockClear();
  outbound.mockClear();
  globalThis.fetch = outbound as unknown as typeof fetch;
});
afterEach(() => {
  delete process.env[SWITCH];
  expect(outbound).not.toHaveBeenCalled();
  // The contact record is never written: only a NEW WhatsApp contact for a qualified lead (Phase 2a) is allowed.
  expect(fake.foreignWrites().filter((w) => w !== "whatsAppContact.create")).toEqual([]);
  globalThis.fetch = realFetch;
});

/* ================================================================== pure rules */

describe("parseAnalysis: the 0058 keys (an older answer reads as before)", () => {
  const T = [Q, "Customer: No, not on WhatsApp", "Customer: please don't message me again"].join("\n");
  it.each([
    ["older answer (no new keys), no consent", { whatsapp_consent: false }, { whatsappDeclined: null, stopRequested: false, stopLine: null, stopUnverified: false, statedBusiness: null }],
    ["older answer with consent", { whatsapp_consent: true }, { whatsappConsent: true, whatsappDeclined: null }],
    ["an older answer can never open the override (no 'offered' reported)", { whatsapp_consent: false, whatsapp_declined: false }, { whatsappDeclined: null }],
    ["offered, said no", { whatsapp_consent: false, whatsapp_offered: true, whatsapp_declined: true }, { whatsappDeclined: true }],
    ["offered, no clear yes or no", { whatsapp_consent: false, whatsapp_offered: true, whatsapp_declined: false }, { whatsappDeclined: false }],
    ["never offered", { whatsapp_consent: false, whatsapp_offered: false, whatsapp_declined: false }, { whatsappDeclined: null }],
    [
      "stop request, the customer's line verified",
      { whatsapp_consent: false, stop_request: true, stop_lines: ["Customer: please don't message me again"] },
      { stopRequested: true, stopLine: "Customer: please don't message me again", stopUnverified: false },
    ],
    ["stop request, quoted line not in the transcript", { whatsapp_consent: false, stop_request: true, stop_lines: ["Customer: never call"] }, { stopRequested: false, stopLine: null, stopUnverified: true }],
    ["stop request quoting only the agent", { whatsapp_consent: false, stop_request: true, stop_lines: [Q] }, { stopRequested: false, stopUnverified: true }],
    [
      "a verified stop request outweighs a consent",
      { whatsapp_consent: true, consent_lines: [Q], stop_request: true, stop_lines: ["Customer: please don't message me again"] },
      { whatsappConsent: false, stopRequested: true, evidence: [] },
    ],
    ["stated business trimmed", { whatsapp_consent: false, stated_business: "  restaurant \n" }, { statedBusiness: "restaurant" }],
  ])("%s", async (_n, extra, want) => {
    const { parseAnalysis } = await import("../src/domain/interestedLeads/analysis.js");
    expect(parseAnalysis({ ...OLD, consent_lines: [], ...extra }, [], T)).toMatchObject(want);
  });

  it("the prompt asks for the new keys", async () => {
    const { buildPrompt } = await import("../src/domain/interestedLeads/analysis.js");
    const p = buildPrompt("Customer: hi", [], "ta");
    for (const k of ["whatsapp_offered", "whatsapp_declined", "stop_request", "stop_lines", "stated_business"]) expect(p).toContain(`"${k}"`);
  });
});

describe("manualConsentProblem: who may confirm a consent the AI did not find", () => {
  it.each([
    ["AI consent with saved lines (unchanged)", [true, true, false, {}], null],
    ["AI unsure (null) with ticked lines (unchanged)", [null, false, true, {}], null],
    ["said no", [false, false, true, { declined: true, pickedVerified: true }], /said no to WhatsApp.*can't be overridden/],
    ["stop request", [false, false, true, { declined: false, stopRequested: true, pickedVerified: true }], /not to be messaged or contacted.*can't be overridden/],
    ["never offered / read before 0058", [false, false, true, { declined: null, pickedVerified: true }], /did not agree.*can't be overridden/],
    ["older call site (3 arguments): still blocked", [false, false, true], /can't be overridden/],
    ["offered, ticked lines verified word for word", [false, false, true, { declined: false, pickedVerified: true }], null],
    ["offered, ticked lines NOT verified", [false, false, true, { declined: false, pickedVerified: false }], /tick the transcript line/],
    ["offered, nothing ticked", [false, false, false, { declined: false }], /tick the transcript line/],
    ["offered, lines saved by an earlier override", [false, true, false, { declined: false }], null],
  ])("%s", async (_n, args, want) => {
    const { manualConsentProblem } = await import("../src/domain/interestedLeads/rules.js");
    const r = (manualConsentProblem as (...a: unknown[]) => string | null)(...(args as unknown[]));
    if (want === null) expect(r).toBeNull();
    else expect(r).toMatch(want as RegExp);
  });
});

describe("matchIndustry: the business named on the call", () => {
  const LIST = [
    { id: "i-rest", name: "Restaurant", keywords: ["hotel", "biryani"] },
    { id: "i-re", name: "Real estate", keywords: ["flat"] },
    { id: "i-hosp", name: "Hospital", keywords: ["HMS", "clinic"] },
  ];
  it.each([
    ["record only (unchanged)", { business: "Real estate business" }, "Real estate", "business", false],
    ["record and call differ → the call's, with a conflict", { business: "Real estate business", stated: "restaurant" }, "Restaurant", "stated_conflict", true],
    ["record and call agree → the record's", { business: "Real estate business", stated: "real estate agency" }, "Real estate", "business", false],
    ["no record → the call's, ahead of the topic", { business: null, stated: "restaurant", topic: "HMS" }, "Restaurant", "stated", false],
    ["the call's business is a tie → the record's", { business: "Real estate business", stated: "hotel and clinic" }, "Real estate", "business", false],
    ["the call's business matches nothing → the record's", { business: "Real estate business", stated: "textiles" }, "Real estate", "business", false],
    ["no record, call business a tie → the topic", { business: null, stated: "hotel and clinic", topic: "HMS" }, "Hospital", "topic", false],
    ["no call business (older lead) → unchanged", { business: null, topic: "HMS" }, "Hospital", "topic", false],
  ])("%s", async (_n, input, industry, by, conflict) => {
    const { matchIndustry } = await import("../src/domain/callFollowups/rules.js");
    const m = matchIndustry(input, LIST);
    expect(m.industry?.name ?? null).toBe(industry);
    expect(m.matchedBy).toBe(by);
    expect(!!m.conflict).toBe(conflict);
    if (conflict) {
      expect(m.conflict).toEqual({ contactIndustry: "Real estate", contactBusiness: "Real estate business", callIndustry: "Restaurant", callBusiness: "restaurant" });
      expect(m.reason).toBe("Industry differs from contact record: contact record Real estate (“Real estate business”), call Restaurant (“restaurant”)");
    }
  });
});

describe("stopWordsIn (the clean-up's transcript column)", () => {
  it.each([
    ["English stop", "Customer: please stop calling me", ["stop"]],
    ["English don't message", "Customer: Don't message me", ["don't message"]],
    ["Tamil don't send", "Customer: மெசேஜ் அனுப்ப வேண்டாம்", ["அனுப்ப வேண்டாம்"]],
    ["Tamil plain no is NOT a stop word", "Customer: வேண்டாம்", []],
    ["English plain no", "Customer: No, not on WhatsApp", []],
    ["Hindi don't call", "Customer: कॉल मत करो", ["कॉल मत", "मत करो"]],
    ["Kannada don't call", "Customer: ಕರೆ ಮಾಡಬೇಡಿ", ["ಮಾಡಬೇಡಿ"]],
    ["the agent's words don't count", "Agent: you can say stop at any time", []],
  ])("%s", async (_n, transcript, want) => {
    const { stopWordsIn } = await import("../src/domain/interestedLeads/plainNoCleanup.js");
    expect(stopWordsIn(transcript).sort()).toEqual([...want].sort());
  });
});

/* ================================================================== A. a plain "no" vs a stop request (the worker) */

describe("A. a plain no never opts out; a stop request does only as the switch says", () => {
  it("a plain no → Dismissed 'Declined WhatsApp', no opt-out row; a later call with consent makes a new lead", async () => {
    await setup();
    await calls(["+919876500001", "DECLINED"]);
    expect(leadOf("+919876500001")).toMatchObject({ status: "dismissed", reason: "Declined WhatsApp on the call", whatsappDeclined: true, whatsappConsent: false });
    expect(rowOf("919876500001")).toBeUndefined();
    expect(events("suppressed")).toEqual([]);
    expect(fake.tables.whatsAppContact).toEqual([]);

    await calls(["+919876500001", "LATERYES"]);
    const all = leadsOf("+919876500001");
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({ status: "new", whatsappConsent: true, qualifiedBy: "ai" });
  });

  it.each([
    ["switch off (default): flagged for a person, no opt-out row", undefined, "STOPEN", false],
    ["switch on: the opt-out list, the line in the note", "true", "STOPEN", true],
    ["switch on, Tamil stop line", "true", "STOPTA", true],
  ] as const)("stop request on the call — %s", async (_n, sw, key, listed) => {
    if (sw) process.env[SWITCH] = sw;
    await setup();
    await calls(["+919876500002", key]);
    const line = CALLS[key]!.answer.stop_lines as string[];
    const l = leadOf("+919876500002");
    expect(l).toMatchObject({ stopRequested: true, stopLine: line[0], whatsappConsent: false });
    expect(events("stop_request")).toEqual([expect.objectContaining({ leadId: l.id, newValue: listed ? "opted_out" : "flagged" })]);
    if (!listed) {
      expect(l.status).toBe("needs_review");
      expect(l.reason).toBe(`Asked not to be contacted on the call: “${line[0]}”. Confirm it with “Add to opt-out”.`);
      expect(rowOf("919876500002")).toBeUndefined();
    } else {
      expect(rowOf("919876500002")).toMatchObject({ reason: "opted_out", leadId: l.id, addedByEmail: null, note: `Asked on the call not to be contacted: “${line[0]}”` });
      expect(l.status).toBe("dismissed");
      expect(events("suppressed")[0]!.detail).toContain("automatically (stop request on the call)");
    }
  });

  it("switch on, but the quoted stop line is not in the transcript → no opt-out row, a person checks", async () => {
    process.env[SWITCH] = "true";
    await setup();
    await calls(["+919876500003", "STOPFAKE"]);
    expect(leadOf("+919876500003")).toMatchObject({ status: "needs_review", stopRequested: false, stopLine: null });
    expect(leadOf("+919876500003").reason).toMatch(/quoted line is not in the transcript/);
    expect(rowOf("919876500003")).toBeUndefined();
  });

  it("an older answer (no new keys) → Needs review exactly as before", async () => {
    await setup();
    await calls(["+919876500004", "OLDNO"]);
    expect(leadOf("+919876500004")).toMatchObject({ status: "needs_review", reason: "No clear WhatsApp consent on the call", whatsappDeclined: null, stopRequested: false, statedBusiness: null });
  });

  it("a person's 'Add to opt-out' on a declined lead still lists the number (unchanged)", async () => {
    await setup();
    await calls(["+919876500005", "DECLINED"]);
    const l = leadOf("+919876500005");
    expect((await call("POST", `${B}/leads/${l.id}/opt-out`, "EDITOR", { reason: "opted_out" })).status).toBe(200);
    expect(rowOf("919876500005")).toMatchObject({ reason: "opted_out", addedByEmail: "editor@test" });
  });
});

/* ================================================================== 3. confirming a consent the AI did not find */

describe("consent override", () => {
  it("WhatsApp offered, no clear yes or no: an admin approves with ticked lines → logged with who", async () => {
    await setup();
    await calls(["+919876500006", "OFFERED"]);
    const l = leadOf("+919876500006");
    expect(l).toMatchObject({ status: "needs_review", whatsappDeclined: false });
    const view = (await call("GET", `${B}/leads?tab=needs_review`)).data.items.find((x: any) => x.id === l.id);
    expect(view).toMatchObject({ canOverrideConsent: true, whatsappDeclined: false, stopRequested: false });

    const lines = (await call("GET", `${B}/leads/${l.id}/transcript`)).data.lines as { index: number; text: string }[];
    const yes = lines.find((x) => x.text.includes("OFFERED ok"))!.index;
    const r = await call("POST", `${B}/leads/${l.id}/approve`, "ADMIN", { consentLines: [yes], consentConfirmed: true });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(fake.tables.interestedLead.find((x) => x.id === l.id)).toMatchObject({ consentSource: "person", consentByEmail: "admin@test", qualifiedBy: "person" });
    expect(events("consent_override")).toEqual([expect.objectContaining({ leadId: l.id, userEmail: "admin@test", newValue: "person" })]);
  });

  it.each([
    ["said no", { whatsappDeclined: true }, /said no to WhatsApp/, false],
    ["stop request", { whatsappDeclined: false, stopRequested: true }, /not to be messaged or contacted/, false],
    ["never offered / before 0058", { whatsappDeclined: null }, /did not agree/, false],
    ["offered, a line that can't be verified word for word", { whatsappDeclined: false, tooShort: true }, /tick the transcript line/, false],
    ["offered, a real customer line", { whatsappDeclined: false }, null, true],
  ])("ticked lines — %s", async (_n, over, problem, override) => {
    const { tooShort, ...cols } = over as Record<string, unknown>;
    const log = fake.seed("aiCallLog", { runId: "run-en", phone: "+919876500007", status: "COMPLETED", transcript: [Q, tooShort ? "Customer: k" : "Customer: ok send it there"].join("\n") });
    const lead = fake.seed("interestedLead", { callLogId: log.id, phone: "+919876500007", waPhone: "919876500007", status: "needs_review", whatsappConsent: false, consentLines: null, ...cols });
    const { consentFromPerson } = await import("../src/domain/interestedLeads/store.js");
    const run = consentFromPerson(lead as any, [1], { id: "u1", email: "admin@test" }, true);
    if (problem) await expect(run).rejects.toThrow(problem as RegExp);
    else expect((await run).override).toBe(override);
  });
});

/* ================================================================== B. industry: the business named on the call */

describe("B. industry conflict", () => {
  it("record says Real estate, the call says restaurant → Restaurant, Needs review with both, not tagged, record untouched", async () => {
    await setup();
    business.byPhone.set("+919876500008", "Real estate business");
    await calls(["+919876500008", "CONFLICT"]);
    const l = leadOf("+919876500008");
    expect(l).toMatchObject({ status: "needs_review", industryId: IND.rest, matchedBy: "stated_conflict", statedBusiness: "restaurant", qualifiedAt: null, qualifiedBy: null });
    expect(l.reason).toBe("Industry differs from contact record: contact record Real estate (“Real estate business”), call Restaurant (“restaurant”)");
    expect(fake.tables.whatsAppContact).toEqual([]);
    expect(fake.tables.whatsAppContactTag).toEqual([]);
    expect(events("matched")[0]!.detail).toContain("Industry differs from contact record");
  });

  it("no business on the record → the call's (ahead of the topic), qualified and tagged as usual", async () => {
    await setup();
    await calls(["+919876500009", "STATED"]);
    expect(leadOf("+919876500009")).toMatchObject({ status: "new", industryId: IND.rest, matchedBy: "stated", qualifiedBy: "ai" });
    expect(fake.tables.whatsAppContactTag).toEqual([expect.objectContaining({ label: "Interested: Restaurant" })]);
  });

  it("record and call agree → the record's, no review", async () => {
    await setup();
    business.byPhone.set("+919876500010", "Real estate business");
    await calls(["+919876500010", "SAMEIND"]);
    expect(leadOf("+919876500010")).toMatchObject({ status: "new", industryId: IND.re, matchedBy: "business", qualifiedBy: "ai" });
  });
});

/* ================================================================== 5. the one-time clean-up */

describe("clean-up of opt-outs added for a plain no", () => {
  function seedRow(phone: string, o: { by?: string | null; lead?: Record<string, unknown>; transcript?: string; stopReply?: boolean; sendOptOut?: boolean } = {}) {
    const log = fake.seed("aiCallLog", { runId: "run-en", phone: `+${phone}`, status: "COMPLETED", transcript: o.transcript ?? [Q, "Customer: No, not on WhatsApp"].join("\n") });
    const lead = fake.seed("interestedLead", { callLogId: log.id, phone: `+${phone}`, waPhone: phone, status: "dismissed", whatsappConsent: false, ...o.lead });
    if (o.stopReply) fake.seed("whatsAppInboundMessage", { phone, sentAt: new Date(), body: "STOP", replyPayload: null });
    if (o.sendOptOut) fake.seed("interestedLeadSend", { leadId: lead.id, attempt: 1, via: "manual", status: "delivered", optedOutAt: new Date() });
    return fake.seed("interestedLeadSuppression", { phone, reason: "opted_out", leadId: lead.id, addedByEmail: o.by === undefined ? "editor@test" : o.by, addedAt: new Date() });
  }

  it("dry run: reads only; one verdict per rule; transcript stop words shown", async () => {
    const rows = {
      plainNo: seedRow("919800000001"),
      auto: seedRow("919800000002", { by: null }),
      consent: seedRow("919800000003", { lead: { whatsappConsent: true } }),
      stopReply: seedRow("919800000004", { stopReply: true }),
      sendOptOut: seedRow("919800000005", { sendOptOut: true }),
      stopWords: seedRow("919800000006", { transcript: [Q, "Customer: please stop calling me"].join("\n") }),
      stopOnCall: seedRow("919800000007", { lead: { stopRequested: true } }),
    };
    const { listOptOutCandidates } = await import("../src/domain/interestedLeads/plainNoCleanup.js");
    const list = await listOptOutCandidates();
    expect(fake.writes).toEqual([]);
    const v = (id: string) => list.find((r) => r.rowId === id)!;
    expect(v(rows.plainNo.id as string)).toMatchObject({ eligible: true, why: null, phone: "91******0001", addedBy: "person", transcriptStopWords: [] });
    expect(v(rows.auto.id as string).why).toMatch(/automatically/);
    expect(v(rows.consent.id as string).why).toMatch(/has WhatsApp consent/);
    expect(v(rows.stopReply.id as string).why).toMatch(/STOP-style WhatsApp reply/);
    expect(v(rows.sendOptOut.id as string).why).toMatch(/opted out of/);
    expect(v(rows.stopWords.id as string)).toMatchObject({ eligible: true, transcriptStopWords: ["stop"] });
    expect(v(rows.stopOnCall.id as string).why).toMatch(/asked on the call/);
    expect(JSON.stringify(list)).not.toContain("919800000001");
  });

  it("apply: only the given rows, re-checked right before, removed through the logged Remove action", async () => {
    const a = seedRow("919800000011");
    const b = seedRow("919800000012");
    const later = seedRow("919800000013");
    // After the dry run, the number behind `later` replies STOP: the re-check catches it.
    fake.seed("whatsAppInboundMessage", { phone: "919800000013", sentAt: new Date(), body: "Stop / நிறுத்து", replyPayload: null });
    const { applyOptOutCleanup } = await import("../src/domain/interestedLeads/plainNoCleanup.js");
    const r = await applyOptOutCleanup([a.id as string, later.id as string, "no-such-row"], { id: "u1", email: "admin@test" });
    expect(r).toEqual([
      { rowId: a.id, phone: "91******0011", result: "removed", why: null },
      { rowId: later.id, phone: "91******0013", result: "skipped", why: "the number sent a STOP-style WhatsApp reply" },
      { rowId: "no-such-row", phone: null, result: "skipped", why: "not on the opt-out list (any more)" },
    ]);
    expect(fake.tables.interestedLeadSuppression.map((s) => s.id).sort()).toEqual([b.id, later.id].sort()); // b was not given
    expect(events("unsuppressed")).toEqual([expect.objectContaining({ userEmail: "admin@test", newValue: "91******0011", oldValue: "opted_out" })]);
    // Nothing restored: the lead stays dismissed.
    expect(fake.tables.interestedLead.find((l) => l.id === (a as { leadId?: string }).leadId)!.status).toBe("dismissed");
  });
});
