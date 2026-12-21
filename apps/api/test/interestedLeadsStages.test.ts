import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fakePrismaInterestedLeads.js";

// Auto WhatsApp per call stage, the random delay, and a person's send for every stage (migration 0067), over HTTP and the
// worker's tick, on the in-memory Prisma:
//   - the boxes: Interested only by default; each one ON and OFF; locked stages; only calls read after a box was turned ON
//   - what no box can override: consent, nobody spoke, hung up, wrong person, opt-out, "don't contact me", test mode, …
//   - the message follows the business, for every stage; the default message; a saved business name alone is not enough
//   - the random delay: one stored time, the sending hours, a restart, Cancel, Stop all now, never two messages
//   - "Add to follow-ups" and a person's send for a lead of any stage; admin and editor; the Timeline
//   - no network, no Meta, no write to the real send queue

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaInterestedLeads.js")).db }));

const realFetch = globalThis.fetch;
const outbound = vi.fn(async () => {
  throw new Error("these tests must not make network calls");
});

let server: Server;
let base = "";
const C = "/api/call-followups";
const IL = "/api/interested-leads";
const DM = `${C}/default-message`;
const NOON_IST = new Date("2026-12-11T12:00:00+05:30");
const SEC = 1000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const A = "+919876500001";
const B = "+919876500002";
const D = "+919876500003";
const E4 = "+919876500004";

type Who = "ADMIN" | "EDITOR";
let testSeq = 0;
const token = (who: Who) => jwt.sign({ sub: `st-${who}-${testSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);
async function call(method: string, path: string, who: Who = "ADMIN", body?: unknown) {
  const res = await realFetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token(who)}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, data: (type.includes("json") ? await res.json() : await res.text()) as any };
}
const okCall = async (...a: Parameters<typeof call>) => {
  const r = await call(...a);
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  return r.data;
};

/* ------------------------------------------------------------------ the outside world, faked */

const QUESTION = "Agent: May I send the details on WhatsApp?";
const ok = (key: string, o: Record<string, unknown> = {}) => ({
  interested: false, // most calls of the other stages: consent stands on its own there
  whatsapp_consent: true,
  confidence: 0.93,
  field: "Restaurant",
  topic: "KOT billing",
  evidence: "",
  consent_lines: [QUESTION, `Customer: ${key} yes please, send it on WhatsApp`],
  location: null,
  budget: null,
  industry_confidence: 0.95,
  ...o,
});
const ANSWERS: Record<string, unknown> = {
  "TX-YES": ok("TX-YES"),
  "TX-KEEN": ok("TX-KEEN", { interested: true, evidence: "keen" }),
  "TX-ESTATE": ok("TX-ESTATE", { interested: true, evidence: "keen", field: "Real estate", topic: "villa" }),
  "TX-CLINIC": ok("TX-CLINIC", { field: "Doctor", topic: "clinic" }),
  "TX-PRICE": ok("TX-PRICE", { field: null, topic: "pricing", industry_confidence: null }),
  "TX-NOASK": ok("TX-NOASK", { whatsapp_consent: false, consent_lines: [] }),
  "TX-FAKEYES": ok("TX-FAKEYES", { consent_lines: ["Customer: a line that was never said"] }),
  "TX-STOP": ok("TX-STOP", { stop_request: true, stop_lines: ["Customer: TX-STOP never contact me"] }),
  "TX-HEARD": ok("TX-HEARD", { interested: true, evidence: "keen", stop_request: true, stop_lines: ["Customer: not a line of this call"] }),
  "TX-BROKEN": { nonsense: true },
};
const env = {
  dnc: new Set<string>(),
  approved: new Set<string>(),
  business: null as string | null,
  rand: 0,
  batches: [] as any[],
};
const generate = vi.fn(async (prompt: string) => {
  const key = Object.keys(ANSWERS).find((k) => prompt.includes(k));
  if (!key) throw new Error("unexpected transcript");
  return ANSWERS[key];
});

async function installDeps() {
  (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps({
    generate,
    templateStatus: async () => ({ approved: false, detail: "not used" }),
    messagingLimitTier: async () => "TIER_250",
    qualityRating: async () => "GREEN",
    doNotCallPhones: async () => env.dnc,
    businessFor: async () => env.business,
    createSendBatch: async () => {
      throw new Error("the existing send path is never used here");
    },
    rand: () => env.rand,
  });
  (await import("../src/domain/callFollowups/catalog.js")).setCatalogDeps({
    templateCheck: async (id) => ({ checked: true, approved: env.approved.has(id), detail: env.approved.has(id) ? "APPROVED" : "REJECTED", headerType: null }),
  });
  (await import("../src/domain/callFollowups/deps.js")).setFollowUpDeps({
    agentForCall: async () => null,
    createBatch: async (m) => {
      env.batches.push(m);
      const batch = fake.seed("whatsAppSendBatch", { templateId: m.templateId, minDelaySec: 0, maxDelaySec: 0, total: 1 });
      fake.seed("whatsAppSend", { batchId: batch.id, templateId: m.templateId, phone: m.phone, name: m.name, body: m.body, status: "QUEUED" });
      return batch.id;
    },
  });
}

/* ------------------------------------------------------------------ helpers */

const at = (d: Date) => vi.setSystemTime(d);
const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
let tickFn: (now?: Date) => Promise<any>;
let resetEngine: () => void;
/** One tick, `ms` later. The engine's memory is cleared first: every tick is as after a restart. */
const tick = async (ms = 0) => {
  advance(ms);
  resetEngine();
  return tickFn(new Date());
};
const spin = async (n = 4, ms = 2 * MIN) => {
  for (let i = 0; i < n; i++) await tick(ms);
};

type Stage = "INTERESTED" | "FOLLOW_UP_NEEDED" | "CALLBACK_REQUESTED" | "NOT_INTERESTED" | "NO_ANSWER" | "FAILED";
const CALL: Record<Stage, { status: string; outcome: string }> = {
  INTERESTED: { status: "COMPLETED", outcome: "interested" },
  FOLLOW_UP_NEEDED: { status: "COMPLETED", outcome: "completed" },
  CALLBACK_REQUESTED: { status: "COMPLETED", outcome: "callback_requested" },
  NOT_INTERESTED: { status: "COMPLETED", outcome: "not_interested" },
  NO_ANSWER: { status: "NO_ANSWER", outcome: "no_answer" },
  FAILED: { status: "FAILED", outcome: "call_failed" },
};
const LABEL: Record<Stage, string> = { INTERESTED: "Interested", FOLLOW_UP_NEEDED: "Follow-up needed", CALLBACK_REQUESTED: "Callback requested", NOT_INTERESTED: "Not interested", NO_ANSWER: "No answer", FAILED: "Failed" };

let callSeq = 0;
/** A finished call of `stage` and its Voicecall customer. */
function seedCall(phone: string, stage: Stage, tx = "TX-YES", o: Record<string, unknown> = {}) {
  callSeq++;
  const log: any = fake.seed("aiCallLog", {
    runId: "run-ta",
    position: callSeq,
    phone,
    customerName: `Customer ${callSeq}`,
    ...CALL[stage],
    providerCallId: `plivo-${callSeq}`,
    transcript: ["Agent: வணக்கம், Kayal here.", `Customer: details ${tx}`, QUESTION, `Customer: ${tx} yes please, send it on WhatsApp`, `Customer: ${tx} never contact me`].join("\n"),
    startedAt: new Date(Date.now() - 2 * MIN),
    endedAt: new Date(Date.now() + SEC),
    ...o,
  });
  const customer: any = fake.seed("aiCallCustomer", { phone, activePhone: phone, customerName: `Customer ${callSeq}`, businessName: null, language: "ta", stage, archivedAt: null, lastCalledAt: new Date() });
  fake.seed("aiCallCustomerCall", { logId: log.id, customerId: customer.id });
  return { log, customer };
}
const leadOf = (phone: string): any => fake.tables.interestedLead!.find((l) => l.phone === phone);
const autoOf = (phone: string): any => fake.tables.interestedLeadAuto!.find((r) => r.leadId === leadOf(phone)?.id);
const settingsRow = (): any => fake.tables.interestedLeadSettings!.find((r) => r.id === "default");
const events = (type: string): any[] => fake.tables.interestedLeadEvent!.filter((e) => e.type === type);
const sentTo = () => env.batches.map((b) => `+${String(b.phone).replace(/^\+/, "")}`);
async function results(phone: string) {
  const { automaticResults } = await import("../src/domain/interestedLeads/autoTimeline.js");
  const log = fake.tables.aiCallLog!.find((l) => l.phone === phone)!;
  return (await automaticResults([log.id])).filter((r) => r.type.startsWith("auto_whatsapp"));
}
const rowOf = async (phone: string, query = "tab=all") => (await okCall("GET", `${IL}/leads?${query}`, "EDITOR")).items.find((l: any) => l.phone === phone);

const ids: Record<string, string> = {};
function template(id: string, body: string, copy: Record<string, unknown>) {
  fake.seed("whatsAppTemplate", { id, name: id, providerTemplateName: id.replace("-", "_"), languageCode: "ta", body, variables: ["first_name"] });
  env.approved.add(id);
  return fake.seed("followUpTemplateCopy", {
    name: id,
    language: "ta",
    sourceTemplateId: id,
    metaTemplateName: id.replace("-", "_"),
    metaLanguageCode: "ta",
    body,
    placeholders: ["first_name"],
    approvalAtCopy: "approved",
    approvalStatus: "approved",
    placeholderMap: { first_name: "contact.first_name" },
    ...copy,
  }).id as string;
}
/** Restaurant and Real estate have an approved Tamil template, Doctor has none, and there is one Generic template. */
function catalog() {
  const industry = (name: string, keywords: string[]) => fake.seed("followUpIndustry", { name, keywords, autoSend: true }).id as string;
  Object.assign(ids, { rest: industry("Restaurant", ["KOT", "hotel"]), re: industry("Real estate", ["villa"]), doc: industry("Doctor", ["clinic"]) });
  template("tpl-rest", "Menu {{first_name}}", { kind: "industry", industryId: ids.rest });
  template("tpl-re", "Villa {{first_name}}", { kind: "industry", industryId: ids.re });
  ids.generic = template("tpl-gen", "Hello {{first_name}}", { kind: "company" });
}

const setStages = (stages: string[], who: Who = "ADMIN", confirmStages = true) => call("PUT", `${IL}/auto/settings`, who, { stages, ...(confirmStages ? { confirmStages } : {}) });
/** Full auto running with these boxes, test mode OFF unless `test`. */
async function run(stages: Stage[] | null, o: { test?: boolean; delay?: [number, number] } = {}) {
  await okCall("PUT", `${IL}/mode`, "ADMIN", { mode: "full_auto", overrideShadow: true, confirmRisks: true });
  if (!o.test) await okCall("PUT", `${IL}/auto/settings`, "ADMIN", { testMode: false, confirmTestModeOff: true });
  if (stages) expect((await setStages(stages)).status).toBe(200);
  if (o.delay) await okCall("PUT", `${IL}/auto/settings`, "ADMIN", { randomDelayEnabled: true, randomDelayMinSec: o.delay[0], randomDelayMaxSec: o.delay[1] });
  advance(SEC);
}
const defaults = async (o: { missing?: boolean; unclear?: boolean }) => {
  await okCall("PUT", `${DM}/template`, "ADMIN", { language: "ta", copyId: ids.generic });
  for (const [k, v] of Object.entries(o)) await okCall("PUT", `${DM}/options`, "ADMIN", { channel: "whatsapp", language: "ta", confirm: true, [k]: v });
};
/** What the Voicecall page writes when a person sets a stage (null: a call result set it). */
function personSets(phone: string, stage: "NOT_INTERESTED" | "REJECTED" | "DO_NOT_CALL", actorEmail: string | null = "asha@test") {
  const c = fake.tables.aiCallCustomer!.find((x) => x.phone === phone)!;
  Object.assign(c, { stage, doNotCall: stage === "DO_NOT_CALL" });
  fake.seed("aiCallCustomerEvent", { customerId: c.id, type: stage === "DO_NOT_CALL" ? "do_not_call" : "stage_changed", stage, actorEmail });
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOON_IST);
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const engine = await import("../src/domain/interestedLeads/engine.js");
  const store = await import("../src/domain/interestedLeads/store.js");
  const { resetAutoState } = await import("../src/domain/interestedLeads/autoSend.js");
  tickFn = engine.interestedLeadsTick;
  resetEngine = () => {
    engine.resetEngineState();
    store.resetStoreState();
    resetAutoState();
  };
  await installDeps();
});
afterAll(async () => {
  server?.close();
  vi.useRealTimers();
  delete process.env.INTERESTED_LEADS_FULL_AUTO_ENABLED;
  (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps();
  (await import("../src/domain/callFollowups/catalog.js")).setCatalogDeps();
  (await import("../src/domain/callFollowups/deps.js")).setFollowUpDeps();
});
beforeEach(() => {
  testSeq++;
  fake.reset();
  resetEngine();
  at(NOON_IST);
  process.env.INTERESTED_LEADS_FULL_AUTO_ENABLED = "true";
  Object.assign(env, { dnc: new Set(), approved: new Set(), business: null, rand: 0, batches: [] });
  generate.mockClear();
  outbound.mockClear();
  globalThis.fetch = outbound as unknown as typeof fetch;
  fake.seed("aiCallRunFlow", { runId: "run-ta", flowVersion: { flow: { language: "ta" } } });
  fake.seed("interestedLeadSettings", { id: "default", templateMapConvertedAt: new Date() });
  catalog();
});
afterEach(() => {
  expect(outbound).not.toHaveBeenCalled();
  // The customers and the calls are only read; a WhatsApp contact may be created, an own queued message cancelled.
  expect(fake.foreignWrites().filter((w) => !["whatsAppContact.create", "whatsAppSend.updateMany", "whatsAppSendBatch.updateMany"].includes(w))).toEqual([]);
  globalThis.fetch = realFetch;
});

/* ================================================================== the boxes */

describe("the stage boxes", () => {
  it("start with Interested only; a call of another stage is not read and the Timeline says its box is OFF", async () => {
    const s = await okCall("GET", `${IL}/settings`);
    expect(s.autoStages.map((b: any) => [b.stage, b.on])).toEqual([["INTERESTED", true], ["FOLLOW_UP_NEEDED", false], ["CALLBACK_REQUESTED", false], ["NOT_INTERESTED", false], ["NO_ANSWER", false], ["FAILED", false]]);
    expect(s).toMatchObject({ randomDelayEnabled: false, randomDelayMinSec: 30, randomDelayMaxSec: 180, testMode: true });
    await run(null);
    seedCall(A, "INTERESTED", "TX-KEEN");
    seedCall(B, "CALLBACK_REQUESTED");
    await spin();
    expect(sentTo()).toEqual([A]);
    expect(leadOf(A)).toMatchObject({ stage: null, status: "sending", sentVia: "auto" });
    expect(leadOf(B)).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await results(B)).toEqual([expect.objectContaining({ type: "auto_whatsapp_not_sent", callStage: "CALLBACK_REQUESTED", skip: { code: "stage_off", industry: null, stage: "CALLBACK_REQUESTED" } })]);
  });

  it.each(["FOLLOW_UP_NEEDED", "CALLBACK_REQUESTED", "NOT_INTERESTED"] as const)("%s: ON sends once to a clear yes, OFF sends nothing", async (stage) => {
    await run(["INTERESTED", stage]);
    seedCall(A, stage);
    await spin();
    expect(sentTo()).toEqual([A]);
    expect(leadOf(A)).toMatchObject({ stage, status: "sending", sentVia: "auto", interested: false });
    // Not an interested customer: no "Interested" tag, no WhatsApp contact.
    expect(fake.tables.whatsAppContactTag).toEqual([]);
    expect(leadOf(A).qualifiedAt).toBeNull();
    expect(events("auto_sent")[0].detail).toContain(`; ${LABEL[stage]}`);
    expect(await results(A)).toEqual([expect.objectContaining({ type: "auto_whatsapp_queued", callStage: stage, detail: "Restaurant template" })]);

    expect((await setStages(["INTERESTED"])).status).toBe(200);
    seedCall(B, stage);
    await spin();
    expect(sentTo()).toEqual([A]);
    expect(leadOf(B)).toBeUndefined();
  });

  it("Interested OFF: its leads stay New for a person, with the reason in the row", async () => {
    await run(["CALLBACK_REQUESTED"]);
    seedCall(A, "INTERESTED", "TX-KEEN");
    await spin();
    expect(sentTo()).toEqual([]);
    expect(await rowOf(A)).toMatchObject({ status: "new", stage: "INTERESTED", interestedLead: true, autoSkip: { code: "stage_off", stage: "INTERESTED" } });
  });

  it("a call the insights rate as interested belongs to the Interested box, also when its stage is Callback requested", async () => {
    await run(null);
    seedCall(A, "CALLBACK_REQUESTED", "TX-KEEN", { insights: { interest: "interested" } });
    await spin();
    expect(sentTo()).toEqual([A]);
    expect(leadOf(A).stage).toBeNull();
    expect(await rowOf(A)).toMatchObject({ stage: "CALLBACK_REQUESTED", interestedLead: true });
  });

  it("only calls that ended after the box was turned ON", async () => {
    await run(null);
    seedCall(A, "CALLBACK_REQUESTED");
    await spin(2);
    expect((await setStages(["INTERESTED", "CALLBACK_REQUESTED"])).status).toBe(200);
    seedCall(B, "CALLBACK_REQUESTED");
    await spin();
    expect(leadOf(A)).toBeUndefined();
    expect(sentTo()).toEqual([B]);
    // OFF and ON again: its time starts again.
    const since = settingsRow().autoStages.CALLBACK_REQUESTED;
    await setStages(["INTERESTED"]);
    advance(MIN);
    await setStages(["INTERESTED", "CALLBACK_REQUESTED"]);
    expect(new Date(settingsRow().autoStages.CALLBACK_REQUESTED).getTime()).toBeGreaterThan(new Date(since).getTime());
  });

  it("an Interested lead read while its box was OFF is not sent when the box is turned ON again", async () => {
    await run(["CALLBACK_REQUESTED"]);
    seedCall(A, "INTERESTED", "TX-KEEN");
    await spin(2);
    advance(SEC);
    await setStages(["INTERESTED", "CALLBACK_REQUESTED"]);
    await spin();
    expect(sentTo()).toEqual([]);
    expect(leadOf(A).status).toBe("new");
  });

  it("an admin only; ON must be confirmed; who changed it and when is logged; a stage that is not a call result can't be ticked", async () => {
    expect((await setStages(["INTERESTED", "FOLLOW_UP_NEEDED"], "EDITOR")).status).toBe(403);
    const ask = await setStages(["INTERESTED", "FOLLOW_UP_NEEDED"], "ADMIN", false);
    expect(ask.status).toBe(400);
    expect(ask.data.details).toEqual({ confirmStages: "required" });
    for (const locked of ["DO_NOT_CALL", "NOT_CALLED", "QUEUED", "CALLING", "APPROVED", "REJECTED", "ARCHIVED", "nonsense"]) {
      const r = await setStages(["INTERESTED", locked]);
      expect([locked, r.status]).toEqual([locked, 400]);
    }
    expect(settingsRow().autoStages).toBeNull();
    expect((await setStages(["INTERESTED", "FOLLOW_UP_NEEDED"])).status).toBe(200);
    expect((await setStages(["INTERESTED"], "ADMIN", false)).status).toBe(200); // OFF needs no confirmation
    expect(events("setting_changed").map((e) => [e.newValue, e.userEmail])).toEqual([
      ["auto Follow-up needed: on", "admin@test"],
      ["auto Follow-up needed: off", "admin@test"],
    ]);
  });
});

/* ================================================================== what no box can override */

describe("rules no box can override", () => {
  const ALL: Stage[] = ["INTERESTED", "FOLLOW_UP_NEEDED", "CALLBACK_REQUESTED", "NOT_INTERESTED", "NO_ANSWER", "FAILED"];
  const NOBODY = "No consent: nobody spoke on this call";

  it.each([
    ["No answer", "NO_ANSWER", {}, NOBODY],
    ["busy", "NO_ANSWER", { status: "BUSY", outcome: "busy" }, NOBODY],
    ["voicemail", "NO_ANSWER", { status: "COMPLETED", outcome: "voicemail" }, NOBODY],
    ["Failed", "FAILED", {}, NOBODY],
    ["hung up without speaking", "FOLLOW_UP_NEEDED", { outcome: "hung_up_early" }, "Never sent: the customer hung up without speaking"],
    ["wrong person", "FOLLOW_UP_NEEDED", { outcome: "wrong_person" }, "Never sent: someone else answered (wrong person)"],
  ] as [string, Stage, Record<string, unknown>, string][])("%s, every box ON: never sent, the AI is not asked, the reason is in the row and on the Timeline", async (_n, stage, o, reason) => {
    await run(ALL);
    seedCall(A, stage, "TX-YES", o);
    await spin();
    expect(sentTo()).toEqual([]);
    expect(generate).not.toHaveBeenCalled();
    expect(await rowOf(A)).toMatchObject({ status: "dismissed", reason, stage });
    expect(await results(A)).toEqual([expect.objectContaining({ type: "auto_whatsapp_not_sent", detail: reason, callStage: stage })]);
  });

  it("no result yet: nothing is decided until it is there", async () => {
    await run(ALL);
    const { log } = seedCall(A, "FOLLOW_UP_NEEDED", "TX-YES", { outcome: null });
    await spin(2);
    expect(leadOf(A)).toBeUndefined();
    log.outcome = "completed";
    await spin();
    expect(sentTo()).toEqual([A]);
  });

  it.each([
    ["WhatsApp was never asked", "TX-NOASK", "dismissed", /No clear WhatsApp consent on the call/],
    ["the quoted yes is not in the transcript", "TX-FAKEYES", "dismissed", /No consent evidence/],
    ["asked not to be contacted", "TX-STOP", "needs_review", /never contact me/],
    ["heard it but could not quote it", "TX-HEARD", "needs_review", /The AI heard a request not to be contacted/],
  ] as [string, string, string, RegExp][])("%s: not sent, with the reason", async (_n, tx, status, reason) => {
    await run(ALL);
    seedCall(A, "CALLBACK_REQUESTED", tx);
    await spin();
    expect(sentTo()).toEqual([]);
    expect(leadOf(A)).toMatchObject({ status, reason: expect.stringMatching(reason) });
    expect((await results(A))[0]).toMatchObject({ type: "auto_whatsapp_not_sent", detail: expect.stringMatching(reason) });
  });

  it("the AI analysis failed: not sent", async () => {
    await run(ALL);
    seedCall(A, "FOLLOW_UP_NEEDED", "TX-BROKEN");
    await spin(6, 10 * MIN);
    expect(sentTo()).toEqual([]);
    expect(leadOf(A).analysisError).toBeTruthy();
  });

  it("opt-out list, do-not-contact list and Do not call: no lead at all", async () => {
    await run(ALL);
    fake.seed("interestedLeadSuppression", { phone: A.slice(1), reason: "asked_to_stop" });
    env.dnc = new Set([B]);
    seedCall(A, "CALLBACK_REQUESTED");
    seedCall(B, "CALLBACK_REQUESTED");
    seedCall(D, "FOLLOW_UP_NEEDED", "TX-YES", { outcome: "do_not_call" });
    await spin();
    expect(sentTo()).toEqual([]);
    expect(fake.tables.interestedLead).toEqual([]);
  });

  it("opted out while it waits: not sent", async () => {
    await run(ALL, { delay: [60, 60] });
    seedCall(A, "CALLBACK_REQUESTED");
    await tick(3 * MIN);
    expect(autoOf(A)).toMatchObject({ state: "waiting" });
    env.dnc = new Set([A]);
    await spin();
    expect(sentTo()).toEqual([]);
    expect(leadOf(A).status).toBe("needs_review");
  });

  it("test mode: only the allowlist; the same template earlier blocks; the daily cap holds", async () => {
    await run(ALL, { test: true });
    await okCall("PUT", `${IL}/auto/settings`, "ADMIN", { testAllowlist: [B, D], autoDailyCap: 1 });
    fake.seed("whatsAppSend", { templateId: "tpl-rest", phone: B.slice(1), status: "READ", sentAt: new Date(Date.now() - 48 * HOUR) });
    seedCall(A, "CALLBACK_REQUESTED");
    seedCall(B, "CALLBACK_REQUESTED");
    seedCall(D, "CALLBACK_REQUESTED");
    await spin();
    expect(sentTo()).toEqual([D]);
    expect(await rowOf(A)).toMatchObject({ status: "new", autoSkip: { code: "test_mode" } });
    expect(autoOf(B)).toMatchObject({ state: "review", reason: expect.stringMatching(/already received/i) });
    seedCall(E4, "CALLBACK_REQUESTED");
    await okCall("PUT", `${IL}/auto/settings`, "ADMIN", { testMode: false, confirmTestModeOff: true });
    await spin();
    expect(sentTo()).toEqual([D]);
    expect(autoOf(E4)).toMatchObject({ state: "waiting", reason: expect.stringMatching(/cap/i) });
  });
});

/* ================================================================== the message follows the business */

describe("the message follows the business", () => {
  it.each(["INTERESTED", "FOLLOW_UP_NEEDED", "CALLBACK_REQUESTED", "NOT_INTERESTED"] as const)("%s: the template of the industry heard on the call", async (stage) => {
    await run(["INTERESTED", stage]);
    seedCall(A, stage, "TX-ESTATE");
    await spin();
    expect(env.batches.map((b) => b.templateId)).toEqual(["tpl-re"]);
    expect((await results(A))[0]).toMatchObject({ detail: "Real estate template", callStage: stage });
  });

  it.each([
    ["template missing, (a) OFF", "TX-CLINIC", {}, null, /No approved template for Doctor.*Default message is OFF/],
    ["template missing, (a) ON", "TX-CLINIC", { missing: true }, "missing", null],
    ["template missing, only (b) ON", "TX-CLINIC", { unclear: true }, null, /No approved template for Doctor/],
    ["industry unclear, (b) OFF", "TX-PRICE", {}, null, /./],
    ["industry unclear, (b) ON", "TX-PRICE", { unclear: true }, "unclear", null],
    ["industry unclear, only (a) ON", "TX-PRICE", { missing: true }, null, /./],
  ] as [string, string, Record<string, boolean>, string | null, RegExp | null][])("%s", async (_n, tx, on, used, reason) => {
    await run(["INTERESTED", "FOLLOW_UP_NEEDED"]);
    await defaults(on);
    seedCall(A, "FOLLOW_UP_NEEDED", tx);
    await spin();
    expect(env.batches.map((b) => b.templateId)).toEqual(used ? ["tpl-gen"] : []);
    if (used) expect((await results(A))[0]).toMatchObject({ defaultUsed: used, callStage: "FOLLOW_UP_NEEDED" });
    else {
      expect(leadOf(A)).toMatchObject({ status: "needs_review", reason: expect.stringMatching(reason!) });
      expect((await results(A))[0]).toMatchObject({ type: "auto_whatsapp_not_sent", detail: expect.stringMatching(reason!) });
    }
  });

  it("a business name saved on the contact alone is never enough", async () => {
    env.business = "Saravana Hotel";
    await run(["INTERESTED", "CALLBACK_REQUESTED"]);
    seedCall(A, "CALLBACK_REQUESTED", "TX-PRICE");
    await spin();
    expect(sentTo()).toEqual([]);
    expect(leadOf(A)).toMatchObject({ status: "needs_review", industryConfirmed: false });
  });
});

/* ================================================================== the random delay */

describe("the random delay", () => {
  const put = (o: Record<string, unknown>, who: Who = "ADMIN") => call("PUT", `${IL}/auto/settings`, who, o);

  it("whole seconds from 0 to 900, the shortest not longer than the longest; admin only; logged", async () => {
    for (const bad of [{ randomDelayMaxSec: 901 }, { randomDelayMinSec: -1 }, { randomDelayMinSec: 1.5 }, { randomDelayMinSec: 200 }, { randomDelayMinSec: 50, randomDelayMaxSec: 40 }]) expect([bad, (await put(bad)).status]).toEqual([bad, 400]);
    expect((await put({ randomDelayEnabled: true }, "EDITOR")).status).toBe(403);
    expect(settingsRow()).toMatchObject({ randomDelayEnabled: false, randomDelayMinSec: 30, randomDelayMaxSec: 180 });
    expect((await put({ randomDelayEnabled: true, randomDelayMinSec: 0, randomDelayMaxSec: 900 })).data).toMatchObject({ randomDelayEnabled: true, randomDelayMinSec: 0, randomDelayMaxSec: 900 });
    expect(events("setting_changed").map((e) => e.newValue)).toEqual(["randomDelayEnabled: true", "randomDelayMinSec: 0", "randomDelayMaxSec: 900"]);
  });

  it.each([[0, 40], [0.5, 80], [0.999999, 120]])("rand %s of 40 to 120 seconds → %s seconds, stored, and sent only after it", async (rand, seconds) => {
    env.rand = rand;
    await run(null, { delay: [40, 120] });
    seedCall(A, "INTERESTED", "TX-KEEN");
    await tick(3 * MIN);
    const due = new Date(Date.now() + seconds * SEC);
    expect(autoOf(A)).toMatchObject({ state: "waiting", code: "random_delay", sendNotBefore: due });
    expect((await rowOf(A)).willSendAt).toBe(due.toISOString());
    expect(await results(A)).toEqual([expect.objectContaining({ type: "auto_whatsapp_waiting", sendAt: due.toISOString(), callStage: "INTERESTED" })]);
    env.rand = 0; // never picked again
    await tick((seconds - 1) * SEC); // every tick here is as after a restart
    expect(env.batches).toEqual([]);
    expect(autoOf(A).sendNotBefore).toEqual(due);
    await tick(SEC);
    expect(sentTo()).toEqual([A]);
    expect((await rowOf(A)).willSendAt).toBeNull();
  });

  it("OFF (the default): an Interested lead goes in the same tick as before", async () => {
    await run(null);
    seedCall(A, "INTERESTED", "TX-KEEN");
    await tick(3 * MIN);
    expect(sentTo()).toEqual([A]);
    expect(autoOf(A).sendNotBefore).toBeNull();
  });

  it("near the end of the sending hours: it waits for the next morning, and goes once", async () => {
    at(new Date("2026-12-11T20:55:00+05:30"));
    await run(null, { delay: [300, 300] });
    seedCall(A, "INTERESTED", "TX-KEEN");
    await tick(3 * MIN); // 20:58 → 21:03, after the hours
    const opens = new Date("2026-12-12T09:00:00+05:30");
    expect((await rowOf(A)).willSendAt).toBe(opens.toISOString());
    await tick(6 * MIN);
    expect(env.batches).toEqual([]);
    expect(autoOf(A)).toMatchObject({ state: "waiting", waitUntil: opens });
    at(new Date("2026-12-12T09:01:00+05:30"));
    await spin();
    expect(sentTo()).toEqual([A]);
  });

  it("two workers at the due time: one message", async () => {
    await run(null, { delay: [30, 30] });
    seedCall(A, "INTERESTED", "TX-KEEN");
    await tick(3 * MIN);
    advance(31 * SEC);
    const { autoSendTick } = await import("../src/domain/interestedLeads/autoSend.js");
    await Promise.all([autoSendTick(new Date()), autoSendTick(new Date()), autoSendTick(new Date())]);
    await spin();
    expect(sentTo()).toEqual([A]);
  });

  it("Cancel: an admin; the lead stays for a person and is never sent by itself; the Timeline says who", async () => {
    await run(["INTERESTED", "CALLBACK_REQUESTED"], { delay: [60, 60] });
    seedCall(A, "CALLBACK_REQUESTED");
    await tick(3 * MIN);
    const path = `${IL}/leads/${leadOf(A).id}/cancel-auto`;
    expect((await call("POST", path, "EDITOR")).status).toBe(403);
    await okCall("POST", path);
    expect((await call("POST", path)).status).toBe(409);
    await spin();
    expect(sentTo()).toEqual([]);
    expect(leadOf(A).status).toBe("new");
    expect(await results(A)).toEqual([expect.objectContaining({ type: "auto_whatsapp_cancelled", detail: "Cancelled by admin@test", callStage: "CALLBACK_REQUESTED" })]);
    // A person's send is immediate: no random delay.
    await okCall("POST", `${C}/leads/${leadOf(A).id}/send`, "ADMIN", {});
    expect(sentTo()).toEqual([A]);
  });

  it("Stop all now cancels every waiting lead, for good", async () => {
    await run(["INTERESTED", "CALLBACK_REQUESTED"], { delay: [60, 60] });
    seedCall(A, "CALLBACK_REQUESTED");
    seedCall(B, "INTERESTED", "TX-KEEN");
    await tick(3 * MIN);
    expect((await okCall("POST", `${IL}/stop-all`)).cancelled).toBe(2);
    await spin();
    await run(null);
    await spin();
    expect(sentTo()).toEqual([]);
    expect([autoOf(A).code, autoOf(B).code]).toEqual(["stop_all", "stop_all"]);
  });

  it("the box turned OFF while it waits: not sent, and the lead stays as it is", async () => {
    await run(["INTERESTED", "CALLBACK_REQUESTED"], { delay: [60, 60] });
    seedCall(A, "CALLBACK_REQUESTED");
    await tick(3 * MIN);
    await setStages(["INTERESTED"]);
    await spin();
    expect(sentTo()).toEqual([]);
    expect(await rowOf(A)).toMatchObject({ status: "new", autoSkip: { code: "stage_off", stage: "CALLBACK_REQUESTED" }, willSendAt: null });
  });
});

/* ================================================================== a person closes the customer */

describe("a person sets Not interested, Rejected or Do not call", () => {
  it.each([
    ["INTERESTED", "NOT_INTERESTED", "Not interested"],
    ["CALLBACK_REQUESTED", "REJECTED", "Rejected"],
    ["FOLLOW_UP_NEEDED", "DO_NOT_CALL", "Do not call"],
  ] as const)("%s waiting, %s set: cancelled, with who did it", async (stage, to, label) => {
    await run(["INTERESTED", stage], { delay: [60, 60] });
    seedCall(A, stage, stage === "INTERESTED" ? "TX-KEEN" : "TX-YES");
    await tick(3 * MIN);
    personSets(A, to);
    await tick(15 * SEC);
    expect(leadOf(A)).toMatchObject({ status: "needs_review", reason: `Not sent: ${label} was set by asha@test` });
    await spin();
    expect(sentTo()).toEqual([]);
    expect(await results(A)).toEqual([expect.objectContaining({ type: "auto_whatsapp_cancelled", detail: `${label} was set by asha@test`, callStage: stage })]);
  });

  it("a message a person scheduled is cancelled too; a stage a call result set cancels nothing", async () => {
    await okCall("PUT", `${IL}/mode`, "ADMIN", { mode: "review_first" });
    settingsRow().testMode = false;
    advance(SEC);
    seedCall(A, "INTERESTED", "TX-KEEN");
    seedCall(B, "INTERESTED", "TX-KEEN");
    await tick(3 * MIN);
    const r = await okCall("POST", `${C}/bulk-send`, "ADMIN", { items: [{ leadId: leadOf(A).id }, { leadId: leadOf(B).id }], scheduledAt: new Date(Date.now() + HOUR).toISOString() });
    expect(r).toMatchObject({ accepted: 2 });
    personSets(A, "REJECTED");
    personSets(B, "NOT_INTERESTED", null);
    await tick(MIN);
    expect(leadOf(A)).toMatchObject({ status: "needs_review", scheduledAt: null, reason: "Not sent: Rejected was set by asha@test" });
    expect(leadOf(B).status).toBe("scheduled");
    expect((await results(A)).at(-1)).toMatchObject({ type: "auto_whatsapp_cancelled", detail: "Rejected was set by asha@test" });
    await spin(4, 20 * MIN);
    expect(sentTo()).toEqual([B]);
  });

  it("a person's stage change never starts a send", async () => {
    await run(["INTERESTED", "CALLBACK_REQUESTED"]);
    const { customer } = seedCall(A, "NOT_INTERESTED");
    await spin(2);
    customer.stage = "INTERESTED";
    fake.seed("aiCallCustomerEvent", { customerId: customer.id, type: "stage_changed", stage: "INTERESTED", actorEmail: "asha@test" });
    await spin();
    expect(sentTo()).toEqual([]);
    expect(leadOf(A)).toBeUndefined();
  });
});

/* ================================================================== a person's send, for every stage */

describe("Add to follow-ups and a person's send", () => {
  const review = async (testMode = false) => {
    await okCall("PUT", `${IL}/mode`, "ADMIN", { mode: "review_first" });
    Object.assign(settingsRow(), { testMode });
    advance(SEC);
  };
  const list = (stage: string) => okCall("GET", `${IL}/stage-customers?stage=${stage}`, "EDITOR");
  const add = (ids: string[], o: { dryRun?: boolean; who?: Who } = {}) => call("POST", `${IL}/stage-customers/add`, o.who ?? "ADMIN", { ids, dryRun: o.dryRun });
  const send = (phone: string, body: Record<string, unknown> = {}) => call("POST", `${C}/leads/${leadOf(phone).id}/send`, "ADMIN", body);

  it.each(["FOLLOW_UP_NEEDED", "CALLBACK_REQUESTED", "NOT_INTERESTED"] as const)("%s: added, read once by the AI, sent only when a person sends it", async (stage) => {
    await review();
    const { customer } = seedCall(A, stage);
    await spin(2);
    expect(leadOf(A)).toBeUndefined(); // Review first reads only Interested calls
    expect((await list(stage)).items).toEqual([expect.objectContaining({ id: customer.id, stage, callStage: stage, why: null })]);
    expect((await add([customer.id], { who: "EDITOR" })).status).toBe(403);

    // The count for the confirmation: nothing is written, the AI is not asked.
    expect((await add([customer.id], { dryRun: true })).data).toMatchObject({ added: 1, refused: 0, aiRequests: 1 });
    expect([leadOf(A), generate.mock.calls.length]).toEqual([undefined, 0]);
    expect((await add([customer.id])).data).toMatchObject({ added: 1, aiRequests: 1 });
    await spin(2);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await rowOf(A, `tab=leads&stage=${stage}`)).toMatchObject({ stage, status: "new", addedByEmail: "admin@test", interestedLead: false, canOverrideConsent: false });
    expect(await rowOf(A, "tab=leads&stage=INTERESTED")).toBeUndefined();
    expect((await list(stage)).items[0].why).toBe("in_followups");
    expect((await add([customer.id])).data.results[0]).toMatchObject({ ok: false, code: "in_followups" });

    // Never by itself, also with every box ON.
    await run(["INTERESTED", stage]);
    await spin();
    expect(sentTo()).toEqual([]);
    expect((await send(A)).status).toBe(200);
    expect(sentTo()).toEqual([A]);
    expect(fake.tables.whatsAppContactTag).toEqual([]);
  });

  it("who can't be added, each with its reason", async () => {
    await review();
    const c = [
      seedCall("+919876500011", "NO_ANSWER").customer,
      seedCall("+919876500012", "FAILED").customer,
      seedCall("+919876500013", "FOLLOW_UP_NEEDED", "TX-YES", { outcome: "hung_up_early" }).customer,
      seedCall("+919876500014", "FOLLOW_UP_NEEDED", "TX-YES", { outcome: "wrong_person" }).customer,
      seedCall("+919876500015", "FOLLOW_UP_NEEDED", "TX-YES", { outcome: null }).customer,
      seedCall("+919876500016", "FOLLOW_UP_NEEDED").customer,
      seedCall("+919876500017", "FOLLOW_UP_NEEDED").customer,
      fake.seed("aiCallCustomer", { phone: "+919876500018", stage: "NOT_CALLED", language: "ta", archivedAt: null }) as any,
    ];
    c[5].doNotCall = true;
    c[6].stage = "QUEUED";
    const r = (await add(c.map((x) => x.id))).data;
    expect(r).toMatchObject({ added: 0, refused: 8, aiRequests: 0 });
    expect(r.results.map((x: any) => x.code)).toEqual(["nobody_spoke", "nobody_spoke", "hung_up", "wrong_person", "no_result", "do_not_contact", "calling", "no_call"]);
    expect(r.results[0].error).toBe("No consent: nobody spoke on this call");
    expect(fake.tables.interestedLead).toEqual([]);
    expect((await add(Array.from({ length: 201 }, (_, i) => `c${i}`))).status).toBe(400);
    await okCall("PUT", `${IL}/mode`, "ADMIN", { mode: "off" });
    expect((await add([c[0].id])).status).toBe(409);
  });

  it("no consent on another stage's call: a person can't send it and can't tick a line either", async () => {
    await review();
    await add([seedCall(A, "CALLBACK_REQUESTED", "TX-NOASK").customer.id]);
    await spin(2);
    expect(await rowOf(A)).toMatchObject({ status: "needs_review", canOverrideConsent: false });
    for (const body of [{}, { consentLines: [3, 4], consentConfirmed: true }]) {
      const r = await send(A, body);
      expect(r.data.error).toMatch(/consent/i);
      expect(r.status).toBeGreaterThanOrEqual(400);
    }
    expect((await call("POST", `${IL}/leads/${leadOf(A).id}/approve`, "ADMIN", { consentLines: [3, 4], consentConfirmed: true })).status).toBe(409);
    expect(sentTo()).toEqual([]);
  });

  it("the AI heard “don't contact me” but could not quote it: nobody can send or approve it", async () => {
    await review();
    seedCall(A, "INTERESTED", "TX-HEARD");
    await spin(2);
    expect(await rowOf(A)).toMatchObject({ stopHeard: true, canOverrideConsent: false });
    const r = await send(A, { consentLines: [3, 4], consentConfirmed: true });
    expect(r.status).toBe(409);
    expect(r.data.details.blocks.map((b: any) => b.code)).toContain("stop_heard");
    expect((await call("POST", `${IL}/leads/${leadOf(A).id}/approve`, "ADMIN", {})).status).toBe(409);
    expect((await okCall("POST", `${C}/bulk-send`, "ADMIN", { items: [{ leadId: leadOf(A).id }] })).accepted).toBe(0);
    expect(sentTo()).toEqual([]);
  });

  it("test mode holds a person's send, bulk send and schedule, until the number is on the list", async () => {
    await review(true);
    await add([seedCall(A, "FOLLOW_UP_NEEDED").customer.id]);
    await spin(2);
    expect((await send(A)).data.details.code).toBe("test_mode");
    expect((await okCall("POST", `${C}/bulk-send`, "ADMIN", { items: [{ leadId: leadOf(A).id }], scheduledAt: new Date(Date.now() + HOUR).toISOString() })).accepted).toBe(0);
    await okCall("PUT", `${IL}/auto/settings`, "ADMIN", { testAllowlist: [A] });
    expect((await okCall("POST", `${C}/bulk-send`, "ADMIN", { items: [{ leadId: leadOf(A).id }] })).accepted).toBe(1);
    await spin(2);
    expect(sentTo()).toEqual([A]);
  });

  it("opt-out, the sending hours and the daily cap hold for a person too, on every stage", async () => {
    await review();
    await add([seedCall(A, "NOT_INTERESTED").customer.id]);
    await spin(2);
    env.dnc = new Set([A]);
    expect((await send(A)).data.details.code).toBe("suppressed");
    env.dnc = new Set();
    at(new Date("2026-12-11T22:00:00+05:30"));
    expect((await send(A)).data.details.code).toBe("outside_window");
    at(new Date("2026-12-12T12:00:00+05:30"));
    settingsRow().dailyCap = 0;
    expect((await send(A)).data.details.code).toBe("cap_reached");
    expect(sentTo()).toEqual([]);
  });

  it("the stage filter: the Voicecall page's stages; an unknown one is refused", async () => {
    await review();
    expect((await call("GET", `${IL}/leads?tab=all&stage=nonsense`)).status).toBe(400);
    expect((await call("GET", `${IL}/stage-customers`)).status).toBe(400);
    const { customer } = seedCall(A, "INTERESTED", "TX-KEEN");
    seedCall(B, "CALLBACK_REQUESTED", "TX-KEEN", { insights: { interest: "interested" } });
    await spin(2);
    expect((await okCall("GET", `${IL}/leads?tab=all&stage=INTERESTED`)).items.map((l: any) => l.phone)).toEqual([A]);
    expect((await okCall("GET", `${IL}/leads?tab=all&stage=CALLBACK_REQUESTED`)).items.map((l: any) => l.phone)).toEqual([B]);
    customer.archivedAt = new Date();
    expect((await list("ARCHIVED")).items.map((c: any) => c.phone)).toEqual([A]);
    expect((await okCall("GET", `${IL}/leads?tab=all&stage=ARCHIVED`)).items.map((l: any) => l.phone)).toEqual([A]);
  });
});
