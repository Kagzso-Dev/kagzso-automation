import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, fake } from "./fakePrismaInterestedLeads.js";

// Interested leads — after the decision-flow review (docs: "Decision flow (migration 0058)"):
//   A. STOP-type replies after this feature's message in Tamil, Hindi and Kannada (plus English, unchanged); a bare
//      "no" in any language never counts.
//   B. INTERESTED_LEADS_STOP_AUTO_OPTOUT on: a verified stop request on the call also sets Do not call on the call's AI
//      Call Customer (off: nothing is written); an admin may undo it only when this feature set it and nobody changed
//      the customer since; the earlier stage comes back.
//   C. ticked consent lines need "I confirm this line shows the customer agreed to WhatsApp" — for consent found but its
//      lines not in the transcript, and for the "no consent found" override; an old screen gets a clear message.
//   D. a failed opt-out write after a stop request is logged as what happened (not "analysis failed").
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
const CONFIRM = "I confirm this line shows the customer agreed to WhatsApp";

type Who = "ADMIN" | "EDITOR";
let testSeq = 0;
const token = (who: Who) => jwt.sign({ sub: `sd-${who}-${testSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);
async function call(method: string, path: string, who: Who = "ADMIN", body?: unknown) {
  const h: Record<string, string> = { Authorization: `Bearer ${token(who)}` };
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await realFetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: (await res.json().catch(() => null)) as any };
}

const Q = "Agent: May I send the details on WhatsApp?";
const OLD = { interested: true, confidence: 0.92, field: null, evidence: "I want it" };
const STOP_LINE = "Customer: please don't message me again";
const CALLS: Record<string, { lines: string[]; answer: Record<string, unknown> }> = {
  STOPEN: { lines: [Q, STOP_LINE], answer: { ...OLD, whatsapp_consent: false, consent_lines: [], stop_request: true, stop_lines: [STOP_LINE] } },
  OFFERED: { lines: [Q, "Customer: hmm, let me think", "Customer: OFFERED ok you can send it there"], answer: { ...OLD, whatsapp_consent: false, consent_lines: [], whatsapp_offered: true, whatsapp_declined: false } },
  // Consent found, but the line the AI quotes is not in the transcript → Needs review "No consent evidence".
  NOEVID: { lines: [Q, "Customer: NOEVID sure, send it there"], answer: { ...OLD, whatsapp_consent: true, consent_lines: ["Customer: yes WhatsApp is fine"], whatsapp_offered: true } },
};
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
async function tick() {
  vi.setSystemTime(new Date(Date.now() + 4 * MIN));
  resetEngine();
  await tickFn(new Date());
}

async function setup() {
  fake.seed("interestedLeadSettings", { id: "default", templateMapConvertedAt: new Date() });
  const settings = {
    confidenceThreshold: 0.85,
    dailyCap: 50,
    gapMinSec: 20,
    gapMaxSec: 60,
    startTime: "09:00",
    endTime: "21:00",
    timezone: "Asia/Kolkata",
    fields: ["Restaurant"],
    templateMap: {},
    optOutPausePct: 3,
    failurePauseCount: 3,
    shadowMinDays: 7,
    shadowMinDecisions: 50,
  };
  expect((await call("PUT", `${B}/settings`, "ADMIN", settings)).status).toBe(200);
  expect((await call("PUT", `${B}/mode`, "ADMIN", { mode: "review_first" })).status).toBe(200);
}

const leadOf = (phone: string) => fake.tables.interestedLead.find((l) => l.phone === phone)!;
const events = (type: string) => fake.tables.interestedLeadEvent.filter((e) => e.type === type);
const customerOf = (id: string) => fake.tables.aiCallCustomer.find((c) => c.id === id)!;
const viewOf = async (id: string) => (await call("GET", `${B}/leads?tab=all`)).data.items.find((x: any) => x.id === id);

/** A saved AI Call Customer for the call (linked like a call from the customer list), with a pending follow-up. */
function seedCustomer(phone: string, logId: string | null, over: Record<string, unknown> = {}) {
  const c = fake.seed("aiCallCustomer", { phone, activePhone: phone, language: "en", stage: "INTERESTED", ...over });
  if (logId) fake.seed("aiCallCustomerCall", { logId, customerId: c.id });
  fake.seed("aiCallFollowup", { customerId: c.id, channel: "CALL", status: "PENDING_APPROVAL" });
  return c;
}

let allowed: string[] = [];
let warn: ReturnType<typeof vi.spyOn>;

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
    businessFor: async () => null,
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
  generate.mockClear();
  outbound.mockClear();
  globalThis.fetch = outbound as unknown as typeof fetch;
  allowed = [];
  const { logger } = await import("../src/logger.js");
  warn = vi.spyOn(logger, "warn");
});
afterEach(() => {
  delete process.env[SWITCH];
  vi.restoreAllMocks();
  expect(outbound).not.toHaveBeenCalled();
  // Outside this feature's own tables: only a new WhatsApp contact for a qualified lead, and — B only — the AI Call
  // Customer's Do not call, its timeline and its follow-ups.
  expect(fake.foreignWrites(["whatsAppContact", ...allowed]).filter((w) => w !== "whatsAppContact.create")).toEqual([]);
  globalThis.fetch = realFetch;
});

/* ================================================================== A. multilingual STOP replies */

describe("A. STOP-type replies in English, Tamil, Hindi and Kannada", () => {
  it.each([
    ["English (unchanged)", "STOP", "en", false],
    ["English, Meta's button", "Stop promotions", "en", false],
    ["the Stop / நிறுத்து button", "Stop / நிறுத்து", "en", false],
    ["Tamil: don't send messages", "மெசேஜ் அனுப்ப வேண்டாம்", "ta", false],
    ["Tamil: stop", "நிறுத்துங்க", "ta", false],
    ["Hindi: don't send messages", "मैसेज मत भेजो", "hi", false],
    ["Kannada: don't send messages", "ಮೆಸೇಜ್ ಕಳಿಸಬೇಡಿ", "kn", false],
    ["Tamil, romanised", "Anuppa vendam!", "ta", true],
    ["Hindi, romanised", "mat bhejo please", "hi", true],
    ["Kannada, romanised", "message beda", "kn", true],
  ])("%s → a STOP", async (_n, text, language, romanised) => {
    const { optOutPhraseIn } = await import("../src/domain/interestedLeads/optOutPhrases.js");
    expect(optOutPhraseIn(text)).toMatchObject({ language, romanised });
  });

  const PLAIN = ["no", "No.", "NO!", "nope", "no thanks", "not interested", "வேண்டாம்", "வேண்டாம்.", "வேணாம்", "இல்லை", "இல்ல", "vendam", "venam", "illa", "नहीं", "ना", "नहीं चाहिए", "nahi", "nahin", "ಬೇಡ", "ಇಲ್ಲ", "beda"];
  it.each(PLAIN)("a plain no — %s — is never a STOP", async (text) => {
    const { optOutPhraseIn, isOptOutText } = await Promise.all([import("../src/domain/interestedLeads/optOutPhrases.js"), import("../src/domain/interestedLeads/rules.js")]).then(([a, b]) => ({ ...a, ...b }));
    expect(optOutPhraseIn(text)).toBeNull();
    expect(isOptOutText(text)).toBe(false);
  });

  it("every plain-no word is covered above, and no listed phrase is itself a plain no", async () => {
    const m = await import("../src/domain/interestedLeads/optOutPhrases.js");
    for (const w of m.PLAIN_NO_WORDS) expect(m.optOutPhraseIn(w), w).toBeNull();
    const all = [...m.OPT_OUT_PHRASES_TA, ...m.OPT_OUT_PHRASES_HI, ...m.OPT_OUT_PHRASES_KN, ...Object.values(m.OPT_OUT_PHRASES_ROMANISED).flat()];
    const plain = new Set(m.PLAIN_NO_WORDS.map(m.normaliseReply));
    for (const p of all) expect(plain.has(m.normaliseReply(p)), p).toBe(false);
  });

  it.each([
    ["a phrase inside a longer word does not count", "unstoppable"],
    ["a long Tamil message is not a STOP reply", `${"இந்த வீடு பற்றி இன்னும் கொஞ்சம் சொல்லுங்கள் ".repeat(3)}அனுப்ப வேண்டாம்`],
    ["Hindi 'don't' alone", "मत"],
  ])("%s", async (_n, text) => {
    const { optOutPhraseIn } = await import("../src/domain/interestedLeads/optOutPhrases.js");
    expect(optOutPhraseIn(text)).toBeNull();
  });

  function seedSent(phone: string) {
    const digits = phone.replace(/\D/g, "");
    const log = fake.seed("aiCallLog", { runId: "run-en", phone, status: "COMPLETED", transcript: "Customer: yes" });
    const sentAt = new Date(Date.now() - 5 * MIN);
    const lead = fake.seed("interestedLead", { callLogId: log.id, phone, waPhone: digits, status: "sent", sentAt, whatsappConsent: true });
    const ws = fake.seed("whatsAppSend", { status: "DELIVERED", sentAt, deliveredAt: sentAt });
    fake.seed("interestedLeadSend", { leadId: lead.id, attempt: 1, via: "manual", status: "delivered", whatsappSendId: ws.id, sentAt, deliveredAt: sentAt });
    return { lead, digits };
  }

  it("worker: a Tamil 'don't send' reply → the opt-out list, the phrase in the note", async () => {
    await setup();
    const { lead, digits } = seedSent("+919876501001");
    fake.seed("whatsAppInboundMessage", { phone: digits, sentAt: new Date(), body: "எனக்கு மெசேஜ் அனுப்ப வேண்டாம்" });
    await tick();
    expect(fake.tables.interestedLeadSend[0]).toMatchObject({ optedOutAt: expect.any(Date) });
    expect(fake.tables.interestedLeadSuppression).toEqual([
      expect.objectContaining({ phone: digits, reason: "opted_out", leadId: lead.id, addedByEmail: null, note: "Opted out after the message: replied “அனுப்ப வேண்டாம்” (ta)" }),
    ]);
  });

  it("worker: a bare 'வேண்டாம்' reply is only a reply — no opt-out", async () => {
    await setup();
    const { digits } = seedSent("+919876501002");
    fake.seed("whatsAppInboundMessage", { phone: digits, sentAt: new Date(), body: "வேண்டாம்" });
    await tick();
    expect(fake.tables.interestedLeadSend[0]).toMatchObject({ repliedAt: expect.any(Date), optedOutAt: null });
    expect(fake.tables.interestedLeadSuppression).toEqual([]);
  });
});

/* ================================================================== B. stop request → Do not call, and the admin undo */

describe("B. a verified stop request sets Do not call (switch on only)", () => {
  it("switch off (default): flagged only — no AI Call Customer is written", async () => {
    await setup();
    const log = seedCall("+919876502001", "STOPEN");
    const c = seedCustomer("+919876502001", log.id as string);
    await tick();
    const l = leadOf("+919876502001");
    expect(l).toMatchObject({ status: "needs_review", stopRequested: true });
    expect(customerOf(c.id as string)).toMatchObject({ doNotCall: false, stage: "INTERESTED" });
    expect(fake.tables.aiCallFollowup[0]).toMatchObject({ status: "PENDING_APPROVAL" });
    expect(events("do_not_call_set")).toEqual([]);
    expect(fake.tables.aiCallCustomerEvent).toEqual([]);
    expect((await viewOf(l.id)).doNotCall).toBeNull();
  });

  it("switch on: opt-out row, Do not call + stage, follow-ups cancelled, both logs", async () => {
    process.env[SWITCH] = "true";
    allowed = ["aiCallCustomer", "aiCallCustomerEvent", "aiCallFollowup"];
    await setup();
    const log = seedCall("+919876502002", "STOPEN");
    const c = seedCustomer("+919876502002", log.id as string);
    await tick();
    const l = leadOf("+919876502002");
    expect(fake.tables.interestedLeadSuppression).toEqual([expect.objectContaining({ phone: "919876502002", reason: "opted_out", leadId: l.id })]);
    expect(customerOf(c.id as string)).toMatchObject({ doNotCall: true, stage: "DO_NOT_CALL" });
    expect(fake.tables.aiCallFollowup[0]).toMatchObject({ status: "CANCELLED" });
    expect(fake.tables.aiCallCustomerEvent.find((e) => e.type === "do_not_call")).toMatchObject({
      customerId: c.id,
      refId: l.id,
      actorEmail: null,
      detail: `Set automatically by Interested leads: asked on the call not to be contacted (“${STOP_LINE}”)`,
    });
    expect(events("do_not_call_set")).toEqual([expect.objectContaining({ leadId: l.id, oldValue: "INTERESTED", newValue: c.id })]);
    expect(events("do_not_call_set")[0]!.detail).not.toContain("9876502002"); // number masked
    expect((await viewOf(l.id)).doNotCall).toMatchObject({ state: "set" });
  });

  it("switch on, the customer is found by number in the call's list when the call has no link", async () => {
    process.env[SWITCH] = "true";
    allowed = ["aiCallCustomer", "aiCallCustomerEvent", "aiCallFollowup"];
    await setup();
    seedCall("+919876502003", "STOPEN");
    const c = seedCustomer("+919876502003", null);
    await tick();
    expect(customerOf(c.id as string)).toMatchObject({ doNotCall: true, stage: "DO_NOT_CALL" });
  });

  it("switch on, no AI Call Customer record → nothing set, logged; the lead stays flagged", async () => {
    process.env[SWITCH] = "true";
    await setup();
    seedCall("+919876502004", "STOPEN");
    await tick();
    const l = leadOf("+919876502004");
    expect(events("do_not_call_skipped")).toEqual([expect.objectContaining({ leadId: l.id, newValue: "no_customer" })]);
    expect(events("do_not_call_skipped")[0]!.detail).toMatch(/No AI Call Customer record for \+91\*+2004 in the en list/);
    expect(events("do_not_call_skipped")[0]!.detail).not.toContain("9876502004"); // number masked
    expect((await viewOf(l.id)).doNotCall).toMatchObject({ state: "not_set" });
  });

  it("switch on, no WhatsApp number: no opt-out row, but Do not call is still set", async () => {
    process.env[SWITCH] = "true";
    allowed = ["aiCallCustomer", "aiCallCustomerEvent", "aiCallFollowup"];
    await setup();
    const log = seedCall("12345", "STOPEN");
    const c = seedCustomer("12345", log.id as string);
    await tick();
    const l = leadOf("12345");
    expect(l.waPhone).toBeNull();
    expect(l).toMatchObject({ status: "needs_review", stopRequested: true });
    expect(events("stop_request")).toEqual([expect.objectContaining({ newValue: "flagged" })]);
    expect(fake.tables.interestedLeadSuppression).toEqual([]);
    expect(customerOf(c.id as string)).toMatchObject({ doNotCall: true, stage: "DO_NOT_CALL" });
  });

  it("switch on, the customer is already Do not call → nothing changed", async () => {
    process.env[SWITCH] = "true";
    await setup();
    const log = seedCall("+919876502005", "STOPEN");
    const c = seedCustomer("+919876502005", log.id as string, { doNotCall: true, stage: "DO_NOT_CALL" });
    await tick();
    expect(events("do_not_call_skipped")).toEqual([expect.objectContaining({ newValue: "already" })]);
    expect(fake.tables.aiCallCustomerEvent).toEqual([]);
    expect(customerOf(c.id as string).stage).toBe("DO_NOT_CALL");
  });

  async function stopWithDnc(phone: string, over: Record<string, unknown> = {}) {
    process.env[SWITCH] = "true";
    allowed = ["aiCallCustomer", "aiCallCustomerEvent", "aiCallFollowup"];
    await setup();
    const log = seedCall(phone, "STOPEN");
    const c = seedCustomer(phone, log.id as string, over);
    await tick();
    return { lead: leadOf(phone), c };
  }

  it("admin undo: the earlier stage comes back, logged with who and when (here and on the customer)", async () => {
    const { lead, c } = await stopWithDnc("+919876502006");
    vi.setSystemTime(new Date(Date.now() + MIN));
    const r = await call("POST", `${B}/leads/${lead.id}/undo-do-not-call`, "ADMIN");
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toEqual({ restoredStage: "INTERESTED", stillOnDoNotCallList: false });
    expect(customerOf(c.id as string)).toMatchObject({ doNotCall: false, stage: "INTERESTED" });
    expect(fake.tables.aiCallCustomerEvent.at(-1)).toMatchObject({ type: "stage_changed", stage: "INTERESTED", actorEmail: "admin@test" });
    expect(events("do_not_call_undone")).toEqual([expect.objectContaining({ leadId: lead.id, userEmail: "admin@test", oldValue: "DO_NOT_CALL", newValue: "INTERESTED", createdAt: expect.any(Date) })]);
    expect(fake.tables.aiCallFollowup[0]).toMatchObject({ status: "CANCELLED" }); // not restored
    expect((await viewOf(lead.id)).doNotCall).toMatchObject({ state: "undone", byEmail: "admin@test" });
    // Twice: refused.
    expect((await call("POST", `${B}/leads/${lead.id}/undo-do-not-call`, "ADMIN")).data.error).toMatch(/already undone/);
  });

  it("undo is admin only", async () => {
    const { lead, c } = await stopWithDnc("+919876502007");
    expect((await call("POST", `${B}/leads/${lead.id}/undo-do-not-call`, "EDITOR")).status).toBe(403);
    expect(customerOf(c.id as string).doNotCall).toBe(true);
  });

  it.each([
    ["a person changed the customer afterwards", (cid: string) => fake.seed("aiCallCustomerEvent", { customerId: cid, type: "edited", actorEmail: "other@test", createdAt: new Date(Date.now() + MIN) }), /changed after.*edited by other@test/],
    ["someone marked Do not call again afterwards", (cid: string) => fake.seed("aiCallCustomerEvent", { customerId: cid, type: "do_not_call", actorEmail: "other@test", createdAt: new Date(Date.now() + MIN) }), /changed after/],
    ["the stage is no longer Do not call", (cid: string) => Object.assign(customerOf(cid), { stage: "REJECTED" }), /changed after/],
  ])("undo refused: %s", async (_n, change, msg) => {
    const { lead, c } = await stopWithDnc("+919876502008");
    change(c.id as string);
    const r = await call("POST", `${B}/leads/${lead.id}/undo-do-not-call`, "ADMIN");
    expect(r.status).toBe(409);
    expect(r.data.error).toMatch(msg);
    expect(customerOf(c.id as string).doNotCall).toBe(true);
    expect(events("do_not_call_undone")).toEqual([]);
  });

  it("undo refused when this feature did not set Do not call", async () => {
    await setup();
    seedCall("+919876502009", "STOPEN");
    await tick();
    const r = await call("POST", `${B}/leads/${leadOf("+919876502009").id}/undo-do-not-call`, "ADMIN");
    expect(r.status).toBe(409);
    expect(r.data.error).toMatch(/did not set Do not call/);
  });

  it("a transient stage before (Calling) is restored as Not called", async () => {
    const { lead, c } = await stopWithDnc("+919876502010", { stage: "CALLING" });
    const r = await call("POST", `${B}/leads/${lead.id}/undo-do-not-call`, "ADMIN");
    expect(r.data.restoredStage).toBe("NOT_CALLED");
    expect(customerOf(c.id as string).stage).toBe("NOT_CALLED");
  });
});

/* ================================================================== C. the confirmation tick */

describe("C. ticked consent lines need the confirmation", () => {
  async function ticked(phone: string, key: "NOEVID" | "OFFERED", text: string) {
    await setup();
    seedCall(phone, key);
    await tick();
    const l = leadOf(phone);
    const lines = (await call("GET", `${B}/leads/${l.id}/transcript`)).data.lines as { index: number; text: string }[];
    return { l, line: lines.find((x) => x.text.includes(text))!.index };
  }

  it.each([
    ["consent found, lines not in the transcript", "NOEVID", "NOEVID sure", "lines_not_found", "No consent evidence"],
    ["the 'no consent found' override", "OFFERED", "OFFERED ok", "no_consent", "No clear WhatsApp consent"],
  ] as const)("%s: an old screen (no answer) and an unticked box are refused; ticked → approved and logged", async (_n, key, text, oldValue, reason) => {
    const { l, line } = await ticked(`+91987650300${key === "NOEVID" ? 1 : 2}`, key, text);
    expect(l.status).toBe("needs_review");
    expect(l.reason).toContain(reason);

    const old = await call("POST", `${B}/leads/${l.id}/approve`, "ADMIN", { consentLines: [line] });
    expect(old.status).toBe(400);
    expect(old.data.error).toBe(`This page is out of date: reload it, tick the line(s) again and tick “${CONFIRM}”.`);
    expect(old.data.details).toEqual({ consentConfirmed: "missing" });

    const no = await call("POST", `${B}/leads/${l.id}/approve`, "ADMIN", { consentLines: [line], consentConfirmed: false });
    expect(no.status).toBe(400);
    expect(no.data.error).toBe(`Tick “${CONFIRM}” to use the ticked line(s).`);

    const ok = await call("POST", `${B}/leads/${l.id}/approve`, "ADMIN", { consentLines: [line], consentConfirmed: true });
    expect(ok.status, JSON.stringify(ok.data)).toBe(200);
    const saved = fake.tables.interestedLead.find((x) => x.id === l.id)!;
    expect(saved).toMatchObject({ consentSource: "person", consentByEmail: "admin@test" });
    expect(saved.consentLines).toEqual([expect.stringContaining(text)]);
    expect(events("consent_confirmed")).toEqual([expect.objectContaining({ leadId: l.id, userEmail: "admin@test", oldValue, newValue: "person" })]);
    expect(events("consent_confirmed")[0]!.detail).toContain(`admin@test ticked “${CONFIRM}” for: “`);
    expect(events("consent_confirmed")[0]!.detail).toContain(text);
    expect(events("consent_override")).toHaveLength(key === "OFFERED" ? 1 : 0);
    const view = await viewOf(l.id);
    expect(view.consentConfirmed).toMatchObject({ byEmail: "admin@test" });
    expect(view.consent.lines).toEqual(saved.consentLines);
  });

  it("the send path: the preview shows the same refusal as a block", async () => {
    const { l, line } = await ticked("+919876503003", "NOEVID", "NOEVID sure");
    const r = await call("POST", `/api/call-followups/leads/${l.id}/preview`, "ADMIN", { consentLines: [line] });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.blocks).toContainEqual(expect.objectContaining({ code: "no_consent_evidence", reason: expect.stringContaining("This page is out of date") }));
    const ok = await call("POST", `/api/call-followups/leads/${l.id}/preview`, "ADMIN", { consentLines: [line], consentConfirmed: true });
    expect(ok.data.blocks.map((b: { code: string }) => b.code)).not.toContain("no_consent_evidence");
  });

  it("saved evidence needs no tick (nothing ticked)", async () => {
    const log = fake.seed("aiCallLog", { runId: "run-en", phone: "+919876503004", status: "COMPLETED", transcript: [Q, "Customer: yes"].join("\n") });
    const lead = fake.seed("interestedLead", { callLogId: log.id, phone: "+919876503004", status: "new", whatsappConsent: true, consentLines: [Q, "Customer: yes"] });
    const { consentFromPerson } = await import("../src/domain/interestedLeads/store.js");
    await expect(consentFromPerson(lead as any, undefined, { id: "u1", email: "admin@test" })).resolves.toMatchObject({ picked: [] });
  });
});

/* ================================================================== D. the log after a failed opt-out write */

describe("D. a failed write after the analysis is logged as what happened", () => {
  it("opt-out write fails: logged as such, the lead stays flagged in Needs review, Do not call still set", async () => {
    process.env[SWITCH] = "true";
    allowed = ["aiCallCustomer", "aiCallCustomerEvent", "aiCallFollowup"];
    await setup();
    const log = seedCall("+919876504001", "STOPEN");
    const c = seedCustomer("+919876504001", log.id as string);
    vi.spyOn(db.interestedLeadSuppression!, "create").mockRejectedValueOnce(new Error("db down"));
    await tick();
    const l = leadOf("+919876504001");
    expect(l).toMatchObject({ status: "needs_review", analysisError: null, reason: `Asked not to be contacted on the call: “${STOP_LINE}”. Confirm it with “Add to opt-out”.` });
    expect(fake.tables.interestedLeadSuppression).toEqual([]);
    const messages = warn.mock.calls.map((a) => a[1]);
    expect(messages).toContain("interested leads: stop request on the call — opt-out write failed; lead stays in Needs review (flagged), a person must use Add to opt-out");
    expect(messages.some((m) => String(m).includes("analysis failed"))).toBe(false);
    expect(events("stop_request").map((e) => e.newValue)).toEqual(["opted_out", "optout_failed"]);
    expect(customerOf(c.id as string).doNotCall).toBe(true);
  });

  it("any other failure after the result was saved: 'the lead kept the status', not 'analysis failed'", async () => {
    await setup();
    seedCall("+919876504002", "STOPEN");
    const create = db.interestedLeadEvent!.create;
    let once = true;
    vi.spyOn(db.interestedLeadEvent!, "create").mockImplementation((async (a: any) => {
      if (once && a.data.type === "stop_request") {
        once = false;
        throw new Error("event log down");
      }
      return create(a);
    }) as any);
    await tick();
    expect(leadOf("+919876504002")).toMatchObject({ status: "needs_review", analysisError: null });
    const messages = warn.mock.calls.map((a) => a[1]);
    expect(messages).toContain("interested leads: a step after the analysis failed — the lead kept the status the analysis gave it");
    expect(messages).not.toContain("interested leads: analysis failed — lead moved to Needs review");
  });

  it("the analysis itself failing still says 'analysis failed'", async () => {
    await setup();
    seedCall("+919876504003", "STOPEN");
    generate.mockRejectedValueOnce(new Error("AI unreachable"));
    await tick();
    expect(leadOf("+919876504003")).toMatchObject({ status: "needs_review", reason: "Analysis failed: AI unreachable" });
    expect(warn.mock.calls.map((a) => a[1])).toContain("interested leads: analysis failed — lead moved to Needs review");
  });
});
