import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fakePrismaInterestedLeads.js";

// Every "not sent" case is visible, over HTTP and the worker's tick, on the in-memory Prisma. Nothing reaches a network,
// Meta or the real queues (all faked here).
//   A  what holds automatic sending: quality YELLOW / RED / unreadable, a template, failures; for email the gap, the hours,
//      the limit, no industry ON. One log entry when it starts and ends, one note per lead, never one per tick
//   B  a result that arrives after the first reading: read again within two hours, once, only for calls after Auto ON
//   C  "Not sent because": the first failing check of a call or a lead, without sending or saving anything
//   D  the leads test mode skipped no longer block newer ones, and that never makes a burst

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaInterestedLeads.js")).db }));

const realFetch = globalThis.fetch;
const outbound = vi.fn(async () => {
  throw new Error("These tests must not make network calls");
});
let server: Server;
let base = "";
const IL = "/api/interested-leads";
const E = "/api/email-followups";
const NOON_IST = new Date("2026-12-11T12:00:00+05:30");
const SEC = 1000;
const MIN = 60_000;
const HOUR = 60 * MIN;

type Who = "ADMIN" | "EDITOR";
let testSeq = 0;
const token = (who: Who) => jwt.sign({ sub: `hl-${who}-${testSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);
async function call(method: string, path: string, who: Who | null = "ADMIN", body?: unknown) {
  const h: Record<string, string> = {};
  if (who) h.Authorization = `Bearer ${token(who)}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await realFetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: (await res.json()) as any };
}
const done = async (method: string, path: string, body?: unknown) => {
  const r = await call(method, path, "ADMIN", body);
  expect(r.status, JSON.stringify(r.data)).toBeLessThan(300);
  return r.data;
};

/* ------------------------------------------------------------------ the outside world, faked */

const QUESTION = "Agent: May I send the details on WhatsApp?";
const ok = (key: string, o: Record<string, unknown> = {}) => ({
  interested: true,
  whatsapp_consent: true,
  confidence: 0.93,
  industry_confidence: 0.95,
  topic: "KOT billing",
  field: "Restaurant",
  evidence: "keen",
  consent_lines: [QUESTION, `Customer: ${key} yes please, send it on WhatsApp`],
  ...o,
});
const ANSWERS: Record<string, unknown> = {
  "TX-KOT": ok("TX-KOT"),
  "TX-FLAT": ok("TX-FLAT", { topic: "2BHK flat", field: "Real estate" }),
  "TX-PRICE": ok("TX-PRICE", { topic: "pricing", field: null }),
  "TX-LOW": ok("TX-LOW", { confidence: 0.6 }),
  "TX-NOYES": ok("TX-NOYES", { whatsapp_consent: false, whatsapp_offered: true, consent_lines: [] }),
  "TX-NOTINT": ok("TX-NOTINT", { interested: false, whatsapp_consent: false, consent_lines: [] }),
};
const env = vi.hoisted(() => ({
  dnc: new Set<string>(),
  approved: new Set<string>(),
  metaDown: false,
  quality: "GREEN" as string | null,
  qualityError: null as string | null,
  aiError: null as string | null,
  batches: [] as any[],
  emails: {} as Record<string, string | null>,
  suppressed: new Set<string>(),
  emailBatches: [] as any[],
}));
const generate = vi.fn(async (prompt: string) => {
  if (env.aiError) throw new Error(env.aiError);
  return ANSWERS[Object.keys(ANSWERS).find((k) => prompt.includes(k)) ?? "TX-NOTINT"];
});

async function installDeps() {
  const never = async () => {
    throw new Error("not used");
  };
  (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps({
    generate,
    templateStatus: never,
    messagingLimitTier: async () => "TIER_250",
    qualityRating: async () => {
      if (env.qualityError) throw new Error(env.qualityError);
      return env.quality;
    },
    doNotCallPhones: async () => env.dnc,
    businessFor: async () => null,
    createSendBatch: never,
    rand: () => 0,
  });
  (await import("../src/domain/callFollowups/catalog.js")).setCatalogDeps({
    templateCheck: async (id) =>
      env.metaDown
        ? { checked: false, approved: false, detail: "Meta unreachable", headerType: null }
        : { checked: true, approved: env.approved.has(id), detail: env.approved.has(id) ? "APPROVED" : "REJECTED", headerType: null },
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
  (await import("../src/domain/emailFollowups/deps.js")).setEmailFollowupDeps({
    customerFor: async (lead) => ({ email: env.emails[lead.phone] ?? null, doNotCall: false, businessName: null }),
    isSuppressed: async (id) => env.suppressed.has(id),
    domainAllowed: async (email) => !email.endsWith("@blocked.example"),
    contactFor: async (_l, email) => (fake.tables.contact.find((c) => c.email === email) ?? fake.seed("contact", { email, firstName: "", lastName: "" })).id,
    createBatch: async (templateId, contactIds) => {
      env.emailBatches.push({ templateId, contactIds });
      return `eb-${env.emailBatches.length}`;
    },
  });
}

/* ------------------------------------------------------------------ helpers */

const at = (d: Date) => vi.setSystemTime(d);
const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
let engine: typeof import("../src/domain/interestedLeads/engine.js");
let autoSend: typeof import("../src/domain/interestedLeads/autoSend.js");
let timeline: typeof import("../src/domain/interestedLeads/autoTimeline.js");
/** One worker tick, `ms` later. */
const tick = (ms = 15 * SEC) => {
  advance(ms);
  return engine.interestedLeadsTick(new Date());
};
const ticks = async (n: number, ms = 15 * SEC) => {
  for (let i = 0; i < n; i++) await tick(ms);
};
/** The worker starts again: nothing is remembered. */
const restart = () => {
  engine.resetEngineState();
  autoSend.resetAutoState();
};

const A = "+919876500001";
const B = "+919876500002";
const D = "+919876500003";
const F = "+919876500004";
let callSeq = 0;
function seedCall(phone: string, tx = "TX-KOT", o: Record<string, unknown> = {}) {
  callSeq++;
  const ended = new Date(Date.now() + MIN);
  return fake.seed("aiCallLog", {
    runId: "run-ta",
    position: callSeq,
    phone,
    customerName: `Customer ${callSeq}`,
    outcome: "interested",
    transcript: ["Agent: வணக்கம்", `Customer: I want details ${tx}`, QUESTION, `Customer: ${tx} yes please, send it on WhatsApp`].join("\n"),
    startedAt: new Date(Date.now() - 2 * MIN),
    endedAt: ended,
    updatedAt: ended,
    ...o,
  });
}
/** The calls end, settle, and one tick reads and analyses them (and sends, when nothing holds it). */
async function calls(...list: [string, string?][]) {
  const logs = list.map(([p, tx]) => seedCall(p, tx));
  await tick(4 * MIN);
  return logs;
}
/** A call that ended without a result; `late()` is its result arriving now. */
function silentCall(phone: string, tx = "TX-KOT") {
  const log = seedCall(phone, tx, { outcome: null });
  return { log, late: (r: Record<string, unknown> = { outcome: "interested" }) => void Object.assign(log, r, { updatedAt: new Date() }) };
}
const leadsOf = (phone: string) => fake.tables.interestedLead.filter((l) => l.phone === phone);
const leadOf = (phone: string) => leadsOf(phone)[0]!;
const autoOf = (phone: string) => fake.tables.interestedLeadAuto.find((r) => r.leadId === leadOf(phone)?.id);
const st = () => fake.tables.interestedLeadSettings.find((r) => r.id === "default")!;
const events = (type: string, channel?: string) => fake.tables.interestedLeadEvent.filter((e) => e.type === type && (!channel || e.oldValue === channel));
const started = (channel: string) => events("auto_hold_started", channel).map((e) => e.newValue);
const ended = (channel: string) => events("auto_hold_ended", channel).map((e) => e.newValue);
const notes = (phone: string, channel: string) => events("auto_hold_note", channel).filter((e) => e.leadId === leadOf(phone).id).map((e) => e.newValue);
const shown = async (phone: string, channel?: "whatsapp" | "email") => (await timeline.automaticResults(leadsOf(phone).map((l) => l.callLogId))).map((r) => (r.skip?.hold ? `${r.type}:${r.skip.hold}` : r.type)).filter((t) => !channel || t.startsWith(`auto_${channel}_`));
const waRow = async (phone: string) => (await call("GET", `${IL}/leads?tab=all`)).data.items.find((l: any) => l.id === leadOf(phone).id);
const emailRow = async (phone: string) => (await call("GET", `${E}/leads?tab=all`)).data.items.find((i: any) => i.lead.id === leadOf(phone).id).email;
const waHold = async () => (await call("GET", `${IL}/config`, "EDITOR")).data.hold;
const emailHold = async () => (await call("GET", `${E}/config`, "EDITOR")).data.hold;

const ids = { rest: "", re: "", copy: "" };
function seedCatalog() {
  fake.seed("whatsAppTemplate", { id: "tpl-rest", name: "Menu", providerTemplateName: "rest_menu", languageCode: "ta", body: "வணக்கம் {{first_name}}", variables: ["first_name"] });
  ids.rest = fake.seed("followUpIndustry", { name: "Restaurant", keywords: ["KOT", "biryani"], autoSend: true, emailAutoSend: true }).id;
  ids.re = fake.seed("followUpIndustry", { name: "Real estate", keywords: ["flat", "villa"] }).id;
  ids.copy = fake.seed("followUpTemplateCopy", {
    name: "Menu",
    kind: "industry",
    industryId: ids.rest,
    language: "ta",
    sourceTemplateId: "tpl-rest",
    metaTemplateName: "rest_menu",
    metaLanguageCode: "ta",
    body: "வணக்கம் {{first_name}}",
    placeholders: ["first_name"],
    approvalAtCopy: "approved",
    approvalStatus: "approved",
    placeholderMap: { first_name: "contact.first_name" },
  }).id;
}
async function whatsappOn(o: { test?: boolean } = {}) {
  if (!o.test) await done("PUT", `${IL}/auto/settings`, { testMode: false, confirmTestModeOff: true });
  await done("PUT", `${IL}/mode`, { mode: "full_auto", overrideShadow: true, confirmRisks: true });
}
const setEmailAuto = (enabled: boolean) => done("PUT", `${E}/auto`, { enabled, confirmRisks: true });
async function emailOn() {
  fake.seed("template", { id: "et-rest", name: "Restaurant mail", subject: "Menu for {{first_name}}", variables: ["first_name"] });
  await done("PUT", `${E}/templates`, { industryId: ids.rest, language: "ta", templateId: "et-rest" });
  await done("POST", `${E}/templates/approve`, { industryId: ids.rest, language: "ta" });
  await done("PUT", `${E}/settings`, { testMode: false, confirmTestModeOff: true });
  await setEmailAuto(true);
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOON_IST);
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  engine = await import("../src/domain/interestedLeads/engine.js");
  autoSend = await import("../src/domain/interestedLeads/autoSend.js");
  timeline = await import("../src/domain/interestedLeads/autoTimeline.js");
  await installDeps();
});
afterAll(async () => {
  server?.close();
  vi.useRealTimers();
  delete process.env.INTERESTED_LEADS_FULL_AUTO_ENABLED;
  (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps();
  (await import("../src/domain/callFollowups/catalog.js")).setCatalogDeps();
  (await import("../src/domain/callFollowups/deps.js")).setFollowUpDeps();
  (await import("../src/domain/emailFollowups/deps.js")).setEmailFollowupDeps();
});
beforeEach(async () => {
  testSeq++;
  fake.reset();
  restart();
  (await import("../src/domain/interestedLeads/store.js")).resetStoreState();
  (await import("../src/domain/callFollowups/catalog.js")).resetPendingCopies();
  at(NOON_IST);
  process.env.INTERESTED_LEADS_FULL_AUTO_ENABLED = "true";
  Object.assign(env, {
    dnc: new Set(),
    approved: new Set(["tpl-rest"]),
    metaDown: false,
    quality: "GREEN",
    qualityError: null,
    aiError: null,
    batches: [],
    emails: {},
    suppressed: new Set(),
    emailBatches: [],
  });
  globalThis.fetch = outbound as unknown as typeof fetch;
  fake.seed("aiCallRunFlow", { runId: "run-ta", flowVersion: { flow: { language: "ta" } } });
  fake.seed("interestedLeadSettings", { id: "default", templateMapConvertedAt: new Date() });
  seedCatalog();
});
afterEach(() => {
  expect(outbound).not.toHaveBeenCalled();
  expect(fake.foreignWrites().filter((w) => !["whatsAppContact.create", "whatsAppSend.updateMany", "whatsAppSendBatch.updateMany"].includes(w))).toEqual([]);
  globalThis.fetch = realFetch;
});

/* ================================================================== A. WhatsApp held */

describe("Auto WhatsApp is held: said once, and nothing is sent", () => {
  it("quality GREEN: the message goes and there is no hold", async () => {
    await whatsappOn();
    await calls([A]);
    expect(env.batches).toHaveLength(1);
    expect(await waHold()).toBeNull();
    expect(events("auto_hold_note")).toEqual([]);
  });

  it.each(["YELLOW", "RED"])("quality %s: the banner's hold, one note on each waiting lead, nothing sent until an admin presses Resume", async (rating) => {
    await whatsappOn();
    env.quality = rating;
    await calls([A], [B]);
    await ticks(20);
    expect(env.batches).toEqual([]);
    const code = `quality_${rating.toLowerCase()}`;
    expect(await waHold()).toMatchObject({ code, detail: null, resume: true });
    expect((await done("GET", `${IL}/settings`)).hold).toMatchObject({ code });
    expect(events("auto_paused")).toHaveLength(1);
    expect([notes(A, "whatsapp"), notes(B, "whatsapp")]).toEqual([[code], [code]]);
    expect((await waRow(A)).autoSkip).toMatchObject({ code: "held", hold: code });
    expect(await shown(A, "whatsapp")).toEqual([`auto_whatsapp_held:${code}`]);

    // GREEN again changes nothing by itself: an admin must press Resume (the rule is as before).
    env.quality = "GREEN";
    await ticks(3, 6 * MIN);
    expect(env.batches).toEqual([]);
    await done("POST", `${IL}/auto/resume`);
    expect(await waHold()).toBeNull();
    expect((await waRow(A)).autoSkip).toBeNull();
    await tick();
    expect(env.batches).toHaveLength(1);
  });

  it("quality unreadable: its own hold with a short reason and no secret; one start, one note, one end; it goes on by itself", async () => {
    await whatsappOn();
    const secret = `EAA${"b7Xz".repeat(12)}`;
    env.qualityError = `Meta 401 (#190): Error validating access token: ${secret} at https://graph.facebook.com/v23.0/1234567890123 [subcode 463, fbtrace_id AbCdEf123]`;
    await calls([A]);
    await ticks(24);
    expect(env.batches).toEqual([]);
    const hold = await waHold();
    expect(hold).toMatchObject({ code: "quality_unreadable", resume: false });
    expect(hold.detail).toMatch(/^Meta 401 \(#190\): Error validating access token/);
    for (const bad of [secret, "EAA", "graph.facebook", "fbtrace", "1234567890123"]) expect(JSON.stringify(fake.tables.interestedLeadEvent)).not.toContain(bad);
    expect(started("whatsapp")).toEqual(["quality_unreadable"]);
    expect(notes(A, "whatsapp")).toEqual(["quality_unreadable"]);
    expect(events("auto_paused")).toEqual([]);
    expect(await shown(A, "whatsapp")).toEqual(["auto_whatsapp_held:quality_unreadable"]);

    restart(); // a new worker reads the open hold from the log: nothing is said twice
    await ticks(3);
    expect(started("whatsapp")).toHaveLength(1);
    expect(notes(A, "whatsapp")).toHaveLength(1);

    env.qualityError = null;
    await tick(6 * MIN);
    expect(env.batches).toHaveLength(1);
    expect(ended("whatsapp")).toEqual(["quality_unreadable"]);
    expect(await waHold()).toBeNull();
    // The change log of Settings shows both.
    const log = (await done("GET", `${IL}/events?settings=1&pageSize=50`)).items.map((e: any) => e.type);
    expect(log).toEqual(expect.arrayContaining(["auto_hold_started", "auto_hold_ended"]));
  });

  it("a second hold of the same kind is a new one: noted again", async () => {
    await whatsappOn();
    env.qualityError = "Meta unreachable";
    await calls([A]);
    env.qualityError = null;
    st().startTime = "13:30"; // GREEN again, but the lead now waits for the hours
    await tick(6 * MIN);
    expect(ended("whatsapp")).toEqual(["quality_unreadable"]);
    env.qualityError = "Meta unreachable";
    await ticks(3, 6 * MIN);
    expect(started("whatsapp")).toHaveLength(2);
    expect(notes(A, "whatsapp")).toHaveLength(2);
  });

  it("Meta can't be asked about the templates, then a template is lost: each its own hold; every pause reason has its code", async () => {
    await whatsappOn();
    env.metaDown = true;
    await calls([A]);
    await ticks(4);
    expect(await waHold()).toMatchObject({ code: "templates_unchecked", resume: false });
    expect(started("whatsapp")).toEqual(["templates_unchecked"]);
    env.metaDown = false;
    env.approved.clear();
    await ticks(3);
    expect(await waHold()).toMatchObject({ code: "template_lost", resume: true, detail: expect.stringMatching(/Menu/) });
    expect(ended("whatsapp")).toEqual(["templates_unchecked"]);
    expect(notes(A, "whatsapp")).toEqual(["templates_unchecked", "template_lost"]);
    expect(env.batches).toEqual([]);

    const { pauseCode } = await import("../src/domain/interestedLeads/holds.js");
    const texts = [
      "WhatsApp quality rating is YELLOW",
      "WhatsApp quality rating is RED",
      "Opt-out rate 4.0% (2 of 50 auto messages since x) is above 3%",
      "The last 3 auto messages all failed",
      "A template is no longer approved in Meta (x)",
      "Paused by an admin",
      null,
    ];
    expect(texts.map(pauseCode)).toEqual(["quality_yellow", "quality_red", "opt_out_rate", "failures", "template_lost", "paused", "paused"]);
  });

  it("a lead Full auto would not pick gets no hold note; turned OFF, nothing is held any more", async () => {
    await whatsappOn();
    env.qualityError = "Meta unreachable";
    await calls([A], [B, "TX-FLAT"], [D, "TX-NOYES"]);
    await ticks(2);
    expect(notes(A, "whatsapp")).toHaveLength(1);
    expect(notes(B, "whatsapp")).toEqual([]); // Real estate's switch is OFF
    expect(notes(D, "whatsapp")).toEqual([]); // no consent
    await done("PUT", `${IL}/mode`, { mode: "review_first" });
    expect(await waHold()).toBeNull();
    await tick();
    expect(ended("whatsapp")).toEqual(["quality_unreadable"]);
    expect((await waRow(A)).autoSkip?.code).not.toBe("held");
  });
});

/* ================================================================== A. Email held */

describe("Auto Email is held: one line per hold, never one per tick", () => {
  const mails = (...phones: string[]) => phones.forEach((p, i) => (env.emails[p] = `c${i}@example.com`));

  it("the gap: one hold from the first waiting email to the last, one note on each, all sent", async () => {
    await emailOn();
    Object.assign(st(), { gapMinSec: 100, gapMaxSec: 100 });
    mails(A, B, D);
    await calls([A], [B], [D]);
    expect(env.emailBatches).toHaveLength(1);
    await tick();
    expect(await emailHold()).toMatchObject({ code: "gap", resume: false });
    const waiting = [A, B, D].find((p) => notes(p, "email").length)!;
    expect((await emailRow(waiting)).autoSkip).toMatchObject({ code: "held", hold: "gap" });
    await ticks(30);
    expect(env.emailBatches).toHaveLength(3);
    expect(started("email")).toEqual(["gap"]);
    expect(ended("email")).toEqual(["gap"]);
    const noted = [A, B, D].map((p) => notes(p, "email"));
    expect(noted.filter((n) => n.length === 0)).toHaveLength(1); // the first one never waited
    expect(noted.flat()).toEqual(["gap", "gap"]);
    expect(await emailHold()).toBeNull();
  });

  it("the sending hours, then today's limit", async () => {
    await emailOn();
    st().emailAutoDailyCap = 1;
    at(new Date("2026-12-11T21:30:00+05:30"));
    mails(A, B);
    await calls([A], [B]);
    await ticks(20);
    expect(started("email")).toEqual(["hours"]);
    expect([notes(A, "email"), notes(B, "email")]).toEqual([["hours"], ["hours"]]);
    expect(await shown(A)).toContain("auto_email_held:hours");
    at(new Date("2026-12-12T09:00:00+05:30"));
    await tick();
    expect(env.emailBatches).toHaveLength(1);
    await ticks(20, MIN);
    expect(env.emailBatches).toHaveLength(1);
    expect(started("email").at(-1)).toBe("cap");
    expect(started("email").filter((c) => c === "cap")).toHaveLength(1);
    const waiting = [A, B].find((p) => notes(p, "email").includes("cap"))!;
    expect(notes(waiting, "email").filter((c) => c === "cap")).toHaveLength(1);
    expect(await emailHold()).toMatchObject({ code: "cap" });
  });

  it("no industry ON: the hold is shown; a lead already told “Restaurant auto-send is OFF” is not told twice", async () => {
    await emailOn();
    mails(A, B);
    st().emailNextAutoSendAt = new Date(Date.now() + HOUR); // A waits (read while Restaurant was ON)
    await calls([A]);
    fake.tables.followUpIndustry.forEach((i) => (i.emailAutoSend = false));
    st().emailNextAutoSendAt = null;
    await calls([B]);
    await ticks(10);
    expect(env.emailBatches).toEqual([]);
    expect(await emailHold()).toMatchObject({ code: "no_industry" });
    expect(notes(A, "email")).toEqual(["gap", "no_industry"]);
    expect(notes(B, "email")).toEqual([]);
    expect((await emailRow(B)).autoSkip).toMatchObject({ code: "industry_off" });
  });

  it("nothing waits: no hold and no log line, whatever the hour", async () => {
    await emailOn();
    at(new Date("2026-12-11T23:00:00+05:30"));
    await ticks(10);
    expect(started("email")).toEqual([]);
    expect(await emailHold()).toBeNull();
  });

  it("it turned itself OFF after failures: said until a person turns it ON", async () => {
    await emailOn();
    for (let i = 0; i < 3; i++) fake.seed("interestedLeadEmail", { leadId: `x${i}`, status: "failed", sentVia: "auto", claimedAt: new Date(Date.now() + SEC) });
    await tick();
    expect(st().emailAutoEnabled).toBe(false);
    expect(await emailHold()).toMatchObject({ code: "email_failures", resume: true });
    advance(MIN);
    await setEmailAuto(true);
    advance(MIN);
    await setEmailAuto(false);
    expect(await emailHold()).toBeNull(); // a person turned it OFF: no fault to show
  });
});

/* ================================================================== B. a late result */

describe("a result that arrives after the first reading", () => {
  it.each([
    ["the outcome", { outcome: "interested" }],
    ["the insights", { outcome: "completed", insights: { interest: "interested" } }],
  ])("%s says interested within two hours: read again, noted, checked and sent like any other, once", async (_n, result) => {
    await whatsappOn();
    const { late } = silentCall(A);
    await tick(4 * MIN);
    await calls([B]); // the reading has passed the silent call
    expect(leadsOf(A)).toEqual([]);
    late(result);
    await tick(2 * MIN);
    expect(leadsOf(A)).toHaveLength(1);
    expect(events("late_result")).toMatchObject([{ leadId: leadOf(A).id, detail: "Result arrived after the first reading; read again" }]);
    await ticks(10, 2 * MIN);
    expect(leadsOf(A)).toHaveLength(1);
    expect(events("late_result")).toHaveLength(1);
    expect(env.batches.map((b) => b.phone).sort()).toEqual([A, B].map((p) => p.slice(1)));
    expect(await shown(A)).toContain("auto_late_result");
  });

  it("outside the window (more than two hours after the call) it is left alone", async () => {
    await whatsappOn();
    const { late } = silentCall(A);
    await tick(4 * MIN);
    await calls([B]);
    advance(2 * HOUR);
    late();
    await ticks(5, 2 * MIN);
    expect(leadsOf(A)).toEqual([]);
  });

  it("a call from before Auto was last turned ON is never read again, so never sent", async () => {
    await done("PUT", `${IL}/mode`, { mode: "review_first" });
    const { late } = silentCall(A);
    await tick(4 * MIN);
    await whatsappOn();
    await calls([B]);
    late();
    await ticks(5, 2 * MIN);
    expect(leadsOf(A)).toEqual([]);
    // Turned OFF and ON again: the calls before the last time are out too.
    const second = silentCall(D);
    await tick(4 * MIN);
    await calls([F]);
    await done("PUT", `${IL}/mode`, { mode: "review_first" });
    await whatsappOn();
    second.late();
    await ticks(5, 2 * MIN);
    expect(leadsOf(D)).toEqual([]);
  });

  it("Auto OFF on both channels: no second reading", async () => {
    await done("PUT", `${IL}/mode`, { mode: "review_first" });
    const { late } = silentCall(A);
    await tick(4 * MIN);
    await calls([B]);
    late();
    await ticks(5, 2 * MIN);
    expect(leadsOf(A)).toEqual([]);
  });

  it("a call whose lead a person deleted stays deleted, and a call with a lead never gets a second one", async () => {
    await whatsappOn({ test: true });
    await calls([A], [B]);
    await done("POST", `${IL}/leads/${leadOf(A).id}/delete`);
    fake.tables.aiCallLog.forEach((l) => Object.assign(l, { insights: { interest: "highly_interested" }, updatedAt: new Date() }));
    await ticks(5, 2 * MIN);
    expect(leadsOf(A)).toHaveLength(1);
    expect(leadOf(A).deletedAt).not.toBeNull();
    expect(leadsOf(B)).toHaveLength(1);
    expect(events("late_result")).toEqual([]);
  });

  it("a number on an opt-out list at the first reading stays out, also when it is taken off the list later", async () => {
    await whatsappOn();
    env.dnc.add(A);
    await calls([A]);
    await calls([B]);
    env.dnc.clear();
    await ticks(5, 3 * MIN);
    expect(leadsOf(A)).toEqual([]);
    // A late result does not get past the list either.
    const { late } = silentCall(D);
    await tick(4 * MIN);
    await calls([F]);
    env.dnc.add(D);
    late();
    await ticks(5, 3 * MIN);
    expect(leadsOf(D)).toEqual([]);
  });

  it("the new lead passes every normal check: no consent, no message", async () => {
    await whatsappOn();
    const { late } = silentCall(A, "TX-NOYES");
    await tick(4 * MIN);
    await calls([B]);
    late();
    await ticks(5, 2 * MIN);
    expect(leadsOf(A)).toHaveLength(1);
    expect(leadOf(A).status).not.toBe("new");
    expect(env.batches.map((b) => b.phone)).toEqual([B.slice(1)]);
  });
});

/* ================================================================== D. leads test mode skipped */

describe("leads test mode skipped no longer block newer ones", () => {
  const phone = (n: number) => `+9198765${String(10_000 + n)}`;
  const analysed = (n: number, ago: number) =>
    fake.seed("interestedLead", {
      callLogId: `old-${n}`,
      phone: phone(n),
      waPhone: phone(n).slice(1),
      customerName: `C${n}`,
      language: "ta",
      callDate: new Date(Date.now() - ago),
      callOutcome: "interested",
      status: "new",
      interested: true,
      whatsappConsent: true,
      confidence: 0.95,
      field: "Restaurant",
      industryId: ids.rest,
      industryConfirmed: true,
      copyId: ids.copy,
      matchedBy: "stated",
      consentLines: [QUESTION, "Customer: yes please, send it on WhatsApp"],
      analysedAt: new Date(Date.now() - ago),
    });

  it("40 skipped leads and one newer lead on the test list: the newer one is sent, the 40 are not", async () => {
    await whatsappOn({ test: true });
    st().autoFromAt = new Date(Date.now() - 5 * HOUR);
    for (let n = 1; n <= 40; n++) analysed(n, 4 * HOUR - n * SEC);
    await ticks(4);
    expect(fake.tables.interestedLeadAuto.filter((r) => r.state === "test_skipped")).toHaveLength(40);
    analysed(99, MIN);
    await done("PUT", `${IL}/auto/settings`, { testAllowlist: [phone(99)] });
    await tick();
    expect(env.batches.map((b) => b.phone)).toEqual([phone(99).slice(1)]);
    await ticks(20, MIN);
    expect(env.batches).toHaveLength(1);
  });

  it("no burst: many eligible leads go one per gap and stop at the daily cap", async () => {
    await whatsappOn({ test: true });
    Object.assign(st(), { autoFromAt: new Date(Date.now() - 5 * HOUR), gapMinSec: 60, gapMaxSec: 60, autoDailyCap: 3 });
    for (let n = 1; n <= 40; n++) analysed(n, 4 * HOUR - n * SEC);
    await ticks(4);
    await done("PUT", `${IL}/auto/settings`, { testMode: false, confirmTestModeOff: true });
    for (let n = 51; n <= 60; n++) analysed(n, MIN);
    const sentAt: number[] = [];
    for (let i = 0; i < 60; i++) {
      const before = env.batches.length;
      await tick();
      expect(env.batches.length - before).toBeLessThanOrEqual(1);
      if (env.batches.length > before) sentAt.push(Date.now());
    }
    expect(sentAt).toHaveLength(3); // the cap
    expect(Math.min(...sentAt.slice(1).map((t, i) => t - sentAt[i]!))).toBeGreaterThanOrEqual(60 * SEC);
    // The 40 were decided once: turning test mode OFF never sends them later.
    expect(env.batches.every((b) => Number(b.phone.slice(-2)) >= 51)).toBe(true);
  });

  it("a lead read before Auto was last turned ON, or more than 24 hours ago, is never picked", async () => {
    await whatsappOn();
    analysed(1, MIN);
    await ticks(3);
    expect(env.batches).toEqual([]);
    fake.tables.interestedLead.length = 0;
    st().autoFromAt = new Date(Date.now() - 60 * HOUR);
    analysed(2, 25 * HOUR);
    await ticks(3);
    expect(env.batches).toEqual([]);
  });
});

/* ================================================================== C. "Not sent because" */

describe("GET /why: the first failing check, read only", () => {
  const why = async (q: string) => {
    const writes = fake.writes.length;
    const tables = JSON.stringify(fake.tables);
    const r = await call("GET", `${IL}/why?${q}`, "EDITOR");
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    // Nothing is sent, claimed or saved.
    expect(fake.writes.length).toBe(writes);
    expect(JSON.stringify(fake.tables)).toBe(tables);
    return r.data;
  };
  const forLead = async (phone: string) => why(`leadId=${leadOf(phone).id}`);
  const forCall = async (id: string) => why(`callLogId=${id}`);
  const wa = async (phone: string) => (await forLead(phone)).whatsapp;
  const em = async (phone: string) => (await forLead(phone)).email;

  it("needs a lead or a call; unknown ones are 404; the same answer by call and by lead", async () => {
    expect((await call("GET", `${IL}/why`)).status).toBe(400);
    expect((await call("GET", `${IL}/why?leadId=nope`)).status).toBe(404);
    expect((await call("GET", `${IL}/why?callLogId=nope`)).status).toBe(404);
    expect((await call("GET", `${IL}/why?leadId=x`, null)).status).toBe(401);
    await whatsappOn({ test: true });
    const [log] = await calls([A]);
    expect(await forCall(log!.id)).toEqual(await forLead(A));
  });

  it("sent: nothing to explain", async () => {
    await whatsappOn();
    await calls([A]);
    expect(await wa(A)).toBeNull();
  });

  it("a call that was not read: every case", async () => {
    const running = seedCall(A, "TX-KOT", { status: "CALLING", endedAt: null });
    const wasOff = seedCall(A);
    advance(4 * MIN);
    expect((await forCall(running.id)).whatsapp).toMatchObject({ code: "call_running", fix: "wait" });
    expect((await forCall(wasOff.id)).whatsapp).toMatchObject({ code: "reading_off", fix: "turn_on", fixText: expect.stringMatching(/^Turn Auto WhatsApp ON/) });
    await whatsappOn();
    advance(MIN);
    expect((await forCall(wasOff.id)).whatsapp.code).toBe("before_reading");
    const fresh = seedCall(B);
    advance(90 * SEC);
    expect((await forCall(fresh.id)).whatsapp.code).toBe("reading_soon");

    const { log, late } = silentCall(D);
    await tick(4 * MIN);
    await calls([F]);
    expect((await forCall(log.id)).whatsapp.code).toBe("no_result");
    late();
    expect((await forCall(log.id)).whatsapp.code).toBe("late_waiting");
    env.dnc.add(D);
    expect((await forCall(log.id)).whatsapp).toMatchObject({ code: "do_not_contact", fix: "nothing" });
    env.dnc.clear();
    fake.seed("interestedLeadSuppression", { phone: D.slice(1), reason: "opted_out" });
    expect((await forCall(log.id)).whatsapp.code).toBe("opted_out");
    fake.tables.interestedLeadSuppression.length = 0;
    advance(3 * HOUR);
    expect((await forCall(log.id)).whatsapp).toMatchObject({ code: "late_missed", fix: "by_hand" });
  });

  it("a call of another stage: the box, nobody spoke, hung up, wrong person, Do not call, before the box, Auto OFF", async () => {
    await whatsappOn();
    advance(MIN);
    const callback = seedCall(A, "TX-KOT", { outcome: "callback_requested" });
    const cases: [Record<string, unknown>, string][] = [
      [{ status: "NO_ANSWER", outcome: null }, "nobody_spoke"],
      [{ outcome: "hung_up_early" }, "hung_up"],
      [{ outcome: "wrong_person" }, "wrong_person"],
      [{ outcome: "do_not_call" }, "do_not_call"],
      [{ outcome: "not_interested" }, "stage_off"],
    ];
    const seeded = cases.map(([o, code]) => [seedCall(B, "TX-KOT", o), code] as const);
    await tick(4 * MIN);
    for (const [log, code] of seeded) expect((await forCall(log.id)).whatsapp.code, code).toBe(code);
    expect(await forCall(callback.id)).toMatchObject({
      whatsapp: { code: "stage_off", stage: "CALLBACK_REQUESTED", text: "Auto for Callback requested is OFF", fix: "stage" },
      email: { code: "email_interested_only" },
    });
    await done("PUT", `${IL}/auto/settings`, { stages: ["INTERESTED", "CALLBACK_REQUESTED"], confirmStages: true });
    expect((await forCall(callback.id)).whatsapp.code).toBe("before_box");
    await done("PUT", `${IL}/mode`, { mode: "review_first" });
    expect((await forCall(callback.id)).whatsapp.code).toBe("auto_off");
  });

  it("what the AI read on the call: no yes, not interested, not sure, unclear industry, failed", async () => {
    await whatsappOn();
    await emailOn();
    await calls([A, "TX-NOYES"], [B, "TX-NOTINT"], [D, "TX-LOW"], [F, "TX-PRICE"]);
    await tick();
    expect(await wa(A)).toMatchObject({ code: "no_consent", fix: "by_hand" });
    expect(await wa(B)).toMatchObject({ code: "not_interested", fix: "nothing" });
    expect(await em(B)).toMatchObject({ code: "not_interested" });
    expect(await wa(D)).toMatchObject({ code: "low_confidence", detail: expect.stringMatching(/0\.60 is below 0\.85/) });
    expect(await wa(F)).toMatchObject({ code: "no_industry", fix: "choose_industry" });
    Object.assign(leadOf(F), { industryId: ids.rest, industryConfirmed: false });
    expect(await wa(F)).toMatchObject({ code: "industry_unconfirmed", fix: "choose_industry" });
    leadOf(F).matchedBy = "stated_conflict";
    expect(await wa(F)).toMatchObject({ code: "industry_conflict", fix: "choose_industry" });
    env.aiError = "the model answered nonsense";
    await calls(["+919876500005"]);
    expect(await wa("+919876500005")).toMatchObject({ code: "analysis_failed", detail: expect.stringMatching(/nonsense/) });
  });

  it("the switches: Auto OFF, the server flag, the industry, the box, read before ON, older than 24 hours", async () => {
    await done("PUT", `${IL}/mode`, { mode: "review_first" });
    await calls([A], [B, "TX-FLAT"]);
    expect(await wa(A)).toMatchObject({ code: "auto_off", text: "Auto WhatsApp is OFF", fix: "turn_on" });
    expect(await em(A)).toMatchObject({ code: "no_address" });
    advance(MIN);
    await whatsappOn();
    expect(await wa(A)).toMatchObject({ code: "before_on", fix: "by_hand" });
    expect(await wa(B)).toMatchObject({ code: "no_template", industry: "Real estate", fix: "template" });
    fake.seed("followUpTemplateCopy", { ...fake.tables.followUpTemplateCopy[0], id: "re-copy", name: "Flats", industryId: ids.re });
    Object.assign(leadOf(B), { copyId: "re-copy", status: "new" });
    expect(await wa(B)).toMatchObject({ code: "industry_off", industry: "Real estate", text: "Real estate auto-send is OFF", fixText: "Turn Real estate ON in Templates, or send this one by hand" });
    st().autoFromAt = new Date(Date.now() - 60 * HOUR);
    leadOf(A).analysedAt = new Date(Date.now() - 25 * HOUR);
    expect((await wa(A)).code).toBe("too_old");
    leadOf(A).analysedAt = new Date();
    st().autoStages = { FOLLOW_UP_NEEDED: new Date().toISOString() };
    expect(await wa(A)).toMatchObject({ code: "stage_off", stage: "INTERESTED" });
    st().autoStages = null;
    process.env.INTERESTED_LEADS_FULL_AUTO_ENABLED = "false";
    expect(await wa(A)).toMatchObject({ code: "server_off", fix: "server" });
  });

  it("held: YELLOW, RED and unreadable, each with what to do", async () => {
    await whatsappOn();
    env.qualityError = "Meta 401 (#190): token expired [subcode 463, fbtrace_id Abc]";
    await calls([A]);
    expect(await wa(A)).toMatchObject({ code: "held", hold: "quality_unreadable", fix: "meta", detail: "Meta 401 (#190): token expired" });
    env.qualityError = null;
    env.quality = "YELLOW";
    await tick(6 * MIN);
    expect(await wa(A)).toMatchObject({ code: "held", hold: "quality_yellow", text: "Auto sending is held: Meta quality rating is YELLOW", fix: "resume_green" });
    st().pausedReason = "WhatsApp quality rating is RED";
    expect(await wa(A)).toMatchObject({ hold: "quality_red", fix: "resume_green" });
  });

  it("the lead's rules: test mode, ready, the gap, the cap, the hours, opted out, already received, Meta can't be asked, the template", async () => {
    await whatsappOn();
    env.qualityError = "wait"; // nothing goes while the cases are set up
    await calls([A]);
    fake.tables.interestedLeadEvent = fake.tables.interestedLeadEvent.filter((e) => !e.type.startsWith("auto_hold"));
    st().testMode = true;
    expect(await wa(A)).toMatchObject({ code: "test_mode", fix: "test_mode" });
    st().testMode = false;
    expect(await wa(A)).toMatchObject({ code: "next_check", fix: "wait" });
    st().nextAutoSendAt = new Date(Date.now() + MIN);
    expect(await wa(A)).toMatchObject({ code: "held", hold: "gap", at: new Date(Date.now() + MIN).toISOString() });
    st().nextAutoSendAt = null;
    st().autoDailyCap = 0;
    expect(await wa(A)).toMatchObject({ code: "held", hold: "cap", fix: "cap" });
    st().autoDailyCap = 20;
    st().startTime = "15:00";
    expect(await wa(A)).toMatchObject({ code: "held", hold: "hours", at: new Date("2026-12-11T15:00:00+05:30").toISOString() });
    st().startTime = "09:00";
    env.dnc.add(A);
    expect(await wa(A)).toMatchObject({ code: "opted_out", fix: "nothing" });
    env.dnc.clear();
    fake.seed("whatsAppSend", { phone: A.slice(1), templateId: "tpl-rest", status: "SENT", sentAt: new Date() });
    expect(await wa(A)).toMatchObject({ code: "duplicate_template" });
    fake.tables.whatsAppSend.length = 0;
    env.metaDown = true;
    expect((await wa(A)).code).toBe("meta_retry");
    env.metaDown = false;
    env.approved.clear();
    expect(await wa(A)).toMatchObject({ code: "template_not_approved", fix: "template" });
    fake.tables.followUpTemplateCopy.length = 0;
    expect(await wa(A)).toMatchObject({ code: "no_template", fix: "template" });
  });

  it("decided for good: test mode, a random delay, cancelled, expired, interrupted, by hand, a person's industry, dismissed, deleted, failed, scheduled", async () => {
    await whatsappOn({ test: true });
    await calls([A], [B], [D]);
    expect(autoOf(A)!.state).toBe("test_skipped");
    st().testMode = false;
    expect((await wa(A)).code).toBe("test_mode");
    const row = autoOf(A)!;
    Object.assign(row, { state: "waiting", code: "random_delay", waitUntil: new Date(Date.now() + MIN), sendNotBefore: new Date(Date.now() + MIN) });
    expect(await wa(A)).toMatchObject({ code: "random_delay", at: new Date(Date.now() + MIN).toISOString() });
    Object.assign(row, { state: "review", code: "cancelled", reason: "Cancelled by admin@test" });
    expect(await wa(A)).toMatchObject({ code: "cancelled", detail: "Cancelled by admin@test" });
    Object.assign(row, { code: "expired", reason: "Waited too long" });
    expect((await wa(A)).code).toBe("expired");
    Object.assign(row, { state: "interrupted", code: null });
    expect((await wa(A)).code).toBe("interrupted");

    fake.tables.interestedLeadAuto = [];
    leadOf(B).addedByEmail = "admin@test";
    expect((await wa(B)).code).toBe("added_by_hand");
    Object.assign(leadOf(B), { addedByEmail: null, industryConfirmedByEmail: "admin@test" });
    expect((await wa(B)).code).toBe("person_industry");
    Object.assign(leadOf(B), { status: "failed", reason: "Meta 131049: not delivered" });
    expect(await wa(B)).toMatchObject({ code: "send_failed", detail: "Meta 131049: not delivered" });
    Object.assign(leadOf(B), { status: "scheduled", scheduledAt: new Date(Date.now() + HOUR) });
    expect((await wa(B)).code).toBe("scheduled");

    await done("POST", `${IL}/leads/${leadOf(D).id}/dismiss`);
    expect((await wa(D)).code).toBe("person_closed");
    await done("POST", `${IL}/leads/${leadOf(D).id}/delete`);
    expect(await forLead(D)).toMatchObject({ whatsapp: { code: "deleted" }, email: { code: "deleted" } });
  });

  it("email: the address, the domain, the holds, test mode, the industry, unsubscribed, before ON, OFF, and OFF after failures", async () => {
    await emailOn();
    st().emailNextAutoSendAt = new Date(Date.now() + HOUR); // nothing goes while the cases are set up
    env.emails = { [B]: "b@example.com", [D]: "d@blocked.example" };
    await calls([A], [B], [D]);
    expect(await em(A)).toMatchObject({ code: "no_address", fix: "address" });
    expect(await em(D)).toMatchObject({ code: "domain_not_allowed", fix: "domain" });
    expect(await em(B)).toMatchObject({ code: "held", hold: "gap" });
    st().emailNextAutoSendAt = null;
    expect((await em(B)).code).toBe("next_check");
    st().startTime = "15:00";
    expect(await em(B)).toMatchObject({ hold: "hours", fix: "hours" });
    st().startTime = "09:00";
    st().emailAutoDailyCap = 0;
    expect(await em(B)).toMatchObject({ hold: "cap" });
    st().emailAutoDailyCap = 20;
    st().emailTestMode = true;
    expect((await em(B)).code).toBe("test_mode");
    st().emailTestMode = false;
    fake.tables.followUpIndustry.forEach((i) => (i.emailAutoSend = false));
    expect(await em(B)).toMatchObject({ code: "industry_off", industry: "Restaurant" });
    fake.tables.followUpIndustry.forEach((i) => (i.emailAutoSend = true));
    env.suppressed.add(fake.seed("contact", { email: "b@example.com", firstName: "", lastName: "" }).id);
    expect((await em(B)).code).toBe("unsubscribed");
    st().emailAutoFromAt = new Date(Date.now() + SEC);
    expect((await em(B)).code).toBe("before_on");
    advance(MIN);
    await setEmailAuto(false);
    expect(await em(B)).toMatchObject({ code: "auto_off", text: "Auto Email is OFF" });
    advance(MIN);
    fake.seed("interestedLeadEvent", { type: "email_auto", oldValue: "on", newValue: "off", detail: "Turned OFF by itself: the last 3 automatic emails all failed" });
    expect(await em(B)).toMatchObject({ code: "held", hold: "email_failures", fix: "email_on" });
  });
});
