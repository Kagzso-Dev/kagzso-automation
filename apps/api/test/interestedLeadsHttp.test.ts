import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fakePrismaInterestedLeads.js";

// Interested leads, PHASE 1 (/api/interested-leads + the worker tick), end to end over HTTP on an in-memory Prisma:
//   - mode Off by default (Off reads no call); Off / Review first / Shadow; admin only; every mode and settings
//     change is logged (who, when, old → new)
//   - Full auto can't be turned on in Phase 1, and before that needs the server flag, a Shadow run of 7 days or 50
//     decisions (or an admin override) and the risks confirmed
//   - consent evidence: the exact transcript lines, the call id and the times are saved with the lead; a quoted line
//     that is not in the transcript is no evidence → Needs review; "Send template" needs evidence (saved, or lines a
//     person ticks), and the AI's NO can't be overridden
//   - Review first: nothing is sent until a person clicks "Send template"; a failed send is never retried by itself
//   - Shadow: 3 transcripts → "would send" for the qualifying one, "would review" with the reason for the others,
//     NOTHING sent; one case per rule; compared with what the person did
//   - the daily cap never above Meta's messaging limit, and the limit shown; the FP rate shown as not measured yet
//   - Stop all now: back to Review first, this feature's waiting message cancelled, logged
//   - nothing else is written: no call log, template or WhatsApp contact; WhatsApp sends only through the existing
//     send path (createSendBatch) and its own batch cancelled; no network call

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaInterestedLeads.js")).db }));

const realFetch = globalThis.fetch;
const outbound = vi.fn(async () => {
  throw new Error("Interested leads tests must not make network calls");
});

let server: Server;
let base = "";
const B = "/api/interested-leads";
const NOON_IST = new Date("2026-12-11T12:00:00+05:30");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

type Who = "ADMIN" | "EDITOR";
// A fresh user id per test, so the routes' per-user rate limit (60 writes a minute) never spans tests.
let testSeq = 0;
const token = (who: Who) => jwt.sign({ sub: `u-${who}-${testSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);

async function call(method: string, path: string, who: Who | null = "ADMIN", body?: unknown) {
  const h: Record<string, string> = {};
  if (who) h.Authorization = `Bearer ${token(who)}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await realFetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, data: (type.includes("json") ? await res.json() : await res.text()) as any };
}

/* ------------------------------------------------------------------ the outside world, faked */

// Each call's transcript is: the agent's greeting, the fixed consent question, then the customer's line "TX-…".
const QUESTION = "Agent: May I send the details on WhatsApp?";
const yes = (key: string) => [QUESTION, `Customer: ${key} yes please, send it on WhatsApp`];
const ANSWERS: Record<string, unknown> = {
  "TX-YES": { interested: true, whatsapp_consent: true, confidence: 0.93, field: "Website", evidence: "I want a website", consent_lines: yes("TX-YES") },
  "TX-TAMIL": { interested: true, whatsapp_consent: true, confidence: 0.95, field: "website", evidence: "வெப்சைட் வேணும்", consent_lines: yes("TX-TAMIL") },
  "TX-NOCONSENT": { interested: true, whatsapp_consent: false, confidence: 0.95, field: "Website", evidence: "Sounds good, call me next week", consent_lines: [] },
  "TX-FAKE": { interested: true, whatsapp_consent: true, confidence: 0.95, field: "Website", evidence: "ok", consent_lines: ["Customer: Sure, WhatsApp me the brochure"] },
  "TX-LOW": { interested: true, whatsapp_consent: true, confidence: 0.6, field: "Website", evidence: "maybe", consent_lines: yes("TX-LOW") },
  "TX-CRM": { interested: true, whatsapp_consent: true, confidence: 0.9, field: "CRM", evidence: "CRM please", consent_lines: yes("TX-CRM") },
  "TX-BAD": { answer: "the customer seemed keen" },
};
const env = vi.hoisted(() => ({ tier: "TIER_250" as string | null, tierError: null as string | null, dnc: new Set<string>(), approved: new Set<string>() }));
const generate = vi.fn(async (prompt: string) => {
  if (prompt.includes("TX-THROW")) throw new Error("Ollama unreachable: no reply within 60s");
  const key = Object.keys(ANSWERS).find((k) => prompt.includes(k));
  return key ? { industry_confidence: 0.95, ...(ANSWERS[key] as object) } : { interested: false, whatsapp_consent: false, confidence: 0.9, field: null, evidence: "", consent_lines: [] };
});
const sendBatches: { templateId: string; phone: string | null | undefined }[] = [];

async function installDeps() {
  const { setInterestedLeadsDeps } = await import("../src/domain/interestedLeads/deps.js");
  setInterestedLeadsDeps({
    generate,
    templateStatus: async (id) => ({ approved: env.approved.has(id), detail: env.approved.has(id) ? "APPROVED" : "PENDING" }),
    messagingLimitTier: async () => {
      if (env.tierError) throw new Error(env.tierError);
      return env.tier;
    },
    doNotCallPhones: async () => env.dnc,
    businessFor: async () => null,
    // The existing WhatsApp send path, as far as this feature can see it: one batch + one QUEUED message.
    createSendBatch: async (templateId, r) => {
      sendBatches.push({ templateId, phone: r.phone });
      const batch = fake.seed("whatsAppSendBatch", { templateId, minDelaySec: 0, maxDelaySec: 0, total: 1 });
      fake.seed("whatsAppSend", { batchId: batch.id, templateId, phone: r.phone, name: [r.firstName, r.lastName].filter(Boolean).join(" ") || null, status: "QUEUED" });
      return batch.id;
    },
    rand: () => 0,
  });
  // Call follow-ups (Phase C): a person's send goes through template COPIES and the separate sender, which writes the
  // same batch + one QUEUED message on the existing queue; Meta's approval of a copy's template is env.approved.
  const { setCatalogDeps } = await import("../src/domain/callFollowups/catalog.js");
  setCatalogDeps({ templateCheck: async (id) => ({ checked: true, approved: env.approved.has(id), detail: env.approved.has(id) ? "APPROVED" : "PENDING", headerType: null }) });
  const { setFollowUpDeps } = await import("../src/domain/callFollowups/deps.js");
  setFollowUpDeps({
    agentForCall: async () => null,
    createBatch: async (m) => {
      sendBatches.push({ templateId: m.templateId, phone: m.phone });
      const batch = fake.seed("whatsAppSendBatch", { templateId: m.templateId, minDelaySec: 0, maxDelaySec: 0, total: 1 });
      fake.seed("whatsAppSend", { batchId: batch.id, templateId: m.templateId, phone: m.phone, name: m.name, body: m.body, status: "QUEUED" });
      return batch.id;
    },
  });
}

/**
 * Phase C: the industry template COPIES that replace Settings' old map (Website → tpl-web in English, tpl-web-ta in
 * Tamil), as they are after the one-time conversion.
 */
function seedCopies() {
  const web = fake.tables.followUpIndustry.find((i) => i.name === "Website")!;
  for (const t of fake.tables.whatsAppTemplate.filter((x) => x.id === "tpl-web" || x.id === "tpl-web-ta"))
    fake.seed("followUpTemplateCopy", {
      name: t.name,
      kind: "industry",
      industryId: web.id,
      language: t.languageCode,
      sourceTemplateId: t.id,
      metaTemplateName: t.providerTemplateName,
      metaLanguageCode: t.languageCode,
      body: t.body,
      placeholders: t.variables,
      approvalAtCopy: "approved",
      approvalStatus: "approved",
      placeholderMap: { first_name: "contact.first_name" },
    });
  const st = fake.tables.interestedLeadSettings.find((r) => r.id === "default");
  if (st) st.templateMapConvertedAt = new Date();
  else fake.seed("interestedLeadSettings", { id: "default", templateMapConvertedAt: new Date(), testMode: false });
}

/** The WhatsApp queue worker + Meta webhook, faked: move every waiting message to `to`. */
function worker(to: "SENT" | "DELIVERED" | "READ" | "FAILED", opts: { errorCode?: string } = {}) {
  const now = new Date();
  for (const s of fake.tables.whatsAppSend) {
    if (!["QUEUED", "SENDING"].includes(s.status)) continue;
    s.status = to;
    if (to === "FAILED") Object.assign(s, { failedAt: now, error: `Meta ${opts.errorCode ?? "131000"}: something went wrong`, errorCode: opts.errorCode ?? "131000" });
    else {
      s.sentAt ??= now;
      if (to !== "SENT") s.deliveredAt ??= now;
      if (to === "READ") s.readAt ??= now;
    }
  }
}

/* ------------------------------------------------------------------ helpers */

const at = (d: Date) => vi.setSystemTime(d);
const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
let tickFn: (now?: Date) => Promise<any>;
let resetEngine: () => void;
let resetStore: () => void;
const tick = async () => {
  resetEngine(); // follow every sent message's result on each tick (the engine does the full follow every 5 min)
  return tickFn(new Date());
};

let callSeq = 0;
function seedCall(o: { phone: string; name?: string; tx: string; outcome?: string | null; runId?: string; endedAt?: Date }) {
  callSeq++;
  return fake.seed("aiCallLog", {
    runId: o.runId ?? "run-en",
    position: callSeq,
    phone: o.phone,
    customerName: o.name ?? `Customer ${callSeq}`,
    status: "COMPLETED",
    outcome: o.outcome === undefined ? "interested" : o.outcome,
    providerCallId: `plivo-${callSeq}`,
    transcript: ["Agent: Hello, this is Nila from Kagzso.", `Customer: I want a website ${o.tx}`, QUESTION, `Customer: ${o.tx} yes please, send it on WhatsApp`].join("\n"),
    startedAt: new Date(Date.now() - 2 * MIN),
    endedAt: o.endedAt ?? new Date(Date.now() + MIN),
  }) as unknown as { id: string; providerCallId: string; endedAt: Date };
}

const SETTINGS = {
  confidenceThreshold: 0.85,
  dailyCap: 50,
  gapMinSec: 20,
  gapMaxSec: 60,
  startTime: "09:00",
  endTime: "21:00",
  timezone: "Asia/Kolkata",
  fields: ["Website", "CRM"],
  templateMap: { Website: { en: "tpl-web", ta: "tpl-web-ta" } },
  optOutPausePct: 3,
  failurePauseCount: 3,
  shadowMinDays: 7,
  shadowMinDecisions: 50,
};

async function setup(mode: "review_first" | "shadow", over: Record<string, unknown> = {}) {
  const s = await call("PUT", `${B}/settings`, "ADMIN", { ...SETTINGS, ...over });
  expect(s.status, JSON.stringify(s.data)).toBe(200);
  const m = await call("PUT", `${B}/mode`, "ADMIN", { mode });
  expect(m.status, JSON.stringify(m.data)).toBe(200);
}

const leads = () => fake.tables.interestedLead;
const leadOf = (phone: string) => leads().find((l) => l.phone === phone)!;
const shadowOf = (phone: string) => fake.tables.interestedLeadShadow.find((r) => r.leadId === leadOf(phone)?.id)!;
const flags = (fullAuto: boolean) => {
  process.env.INTERESTED_LEADS_FULL_AUTO_ENABLED = fullAuto ? "true" : "false";
  delete process.env.FULL_AUTO_MIN_DAYS;
  delete process.env.FULL_AUTO_MIN_DECISIONS;
};

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOON_IST);
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const engine = await import("../src/domain/interestedLeads/engine.js");
  tickFn = engine.interestedLeadsTick;
  resetEngine = engine.resetEngineState;
  resetStore = (await import("../src/domain/interestedLeads/store.js")).resetStoreState;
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
  resetStore();
  at(NOON_IST);
  flags(true);
  env.tier = "TIER_250";
  env.tierError = null;
  env.dnc = new Set();
  env.approved = new Set(["tpl-web", "tpl-web-ta", "tpl-crm"]);
  generate.mockClear();
  sendBatches.length = 0;
  outbound.mockClear();
  globalThis.fetch = outbound as unknown as typeof fetch;
  fake.seed("whatsAppTemplate", { id: "tpl-web", name: "Website details", providerTemplateName: "website_details", languageCode: "en" });
  fake.seed("whatsAppTemplate", { id: "tpl-web-ta", name: "Website details (Tamil)", providerTemplateName: "website_details_ta", languageCode: "ta" });
  fake.seed("whatsAppTemplate", { id: "tpl-crm", name: "CRM details", providerTemplateName: "crm_details", languageCode: "en" });
  fake.seed("aiCallRunFlow", { runId: "run-ta", flowVersion: { flow: { language: "ta" } } });
  // The interest fields are the Call follow-ups industries (0055): made there, not in the settings body.
  // Phase D: their auto-send switch on (0061 default is off), so Shadow's verdicts here are about each other rule.
  for (const name of SETTINGS.fields) fake.seed("followUpIndustry", { name, autoSend: true });
  seedCopies();
});
afterEach(() => {
  // No network. No write to a call log, template or any other existing table — except cancelling a WhatsApp message
  // this feature itself queued (whatsAppSend / whatsAppSendBatch updateMany, as Hard stop does) and, from Phase 2a,
  // CREATING a WhatsApp contact for a qualified lead's new number (an existing contact is never updated).
  expect(outbound).not.toHaveBeenCalled();
  expect(fake.foreignWrites().filter((w) => !["whatsAppSend.updateMany", "whatsAppSendBatch.updateMany", "whatsAppContact.create"].includes(w))).toEqual([]);
  globalThis.fetch = realFetch;
});

/* ================================================================== modes, settings, audit log */

describe("modes and settings", () => {
  it("is Off by default with the safe defaults (9:00-21:00 IST, Shadow 7 days / 50 decisions), and Off reads no call", async () => {
    fake.tables.interestedLeadSettings[0].testMode = true; // the database's default
    const s = await call("GET", `${B}/settings`);
    expect(s.status).toBe(200);
    expect(s.data).toMatchObject({
      mode: "off",
      confidenceThreshold: 0.85,
      dailyCap: 50,
      gapMinSec: 20,
      gapMaxSec: 60,
      startTime: "09:00",
      endTime: "21:00",
      timezone: "Asia/Kolkata",
      shadowMinDays: 7,
      shadowMinDecisions: 50,
      // Phase D: built, and the flag is on in these tests — still Off, with the 0061 safe defaults.
      fullAutoBuilt: true,
      fullAutoAvailable: true,
      fullAutoMinThreshold: 0.85,
      testMode: true,
      autoDailyCap: 20,
      testAllowlist: [],
      paused: null,
    });
    seedCall({ phone: "+919876500001", tx: "TX-YES", endedAt: new Date(Date.now() - 10 * MIN) });
    advance(5 * MIN);
    await tick();
    expect(leads()).toEqual([]);
    expect(generate).not.toHaveBeenCalled();
  });

  it("admin only: an editor can't read or change settings; an editor can view the lists and Shadow decisions", async () => {
    expect((await call("GET", `${B}/settings`, "EDITOR")).status).toBe(403);
    expect((await call("PUT", `${B}/mode`, "EDITOR", { mode: "review_first" })).status).toBe(403);
    expect((await call("POST", `${B}/stop-all`, "EDITOR")).status).toBe(403);
    expect((await call("PUT", `${B}/settings`, "EDITOR", SETTINGS)).status).toBe(403);
    expect((await call("GET", `${B}/events`, "EDITOR")).status).toBe(403);
    expect((await call("GET", `${B}/config`, null)).status).toBe(401);
    expect((await call("GET", `${B}/leads`, "EDITOR")).status).toBe(200);
    expect((await call("GET", `${B}/shadow`, "EDITOR")).status).toBe(200);
    expect((await call("GET", `${B}/config`, "EDITOR")).data).toMatchObject({ mode: "off", canEdit: false });
  });

  it("logs every mode change and every changed setting: who, when, old → new", async () => {
    await call("PUT", `${B}/mode`, "ADMIN", { mode: "review_first" });
    await call("PUT", `${B}/mode`, "ADMIN", { mode: "shadow" });
    await call("PUT", `${B}/settings`, "ADMIN", { ...SETTINGS, confidenceThreshold: 0.9 });
    const ev = (await call("GET", `${B}/events?settings=1`)).data.items;
    expect(ev.map((e: any) => [e.type, e.oldValue, e.newValue, e.userEmail])).toEqual(
      expect.arrayContaining([
        ["mode_changed", "off", "review_first", "admin@test"],
        ["mode_changed", "review_first", "shadow", "admin@test"],
        ["setting_changed", "confidenceThreshold: 0.85", "confidenceThreshold: 0.9", "admin@test"],
      ]),
    );
    // Phase C: the template map is read only (converted into template copies), so saving it changes and logs nothing.
    expect(ev.some((e: any) => e.oldValue === "templates")).toBe(false);
    expect(ev.every((e: any) => e.createdAt)).toBe(true);
  });

  it("settings validation: threshold minimum 0.7, cap maximum 200; the template map is read only (Phase C)", async () => {
    expect((await call("PUT", `${B}/settings`, "ADMIN", { ...SETTINGS, confidenceThreshold: 0.6 })).status).toBe(400);
    expect((await call("PUT", `${B}/settings`, "ADMIN", { ...SETTINGS, dailyCap: 201 })).status).toBe(400);
    const ignored = await call("PUT", `${B}/settings`, "ADMIN", { ...SETTINGS, templateMap: { Website: { en: "no-such-template" } } });
    expect(ignored.status).toBe(200);
    expect((await call("GET", `${B}/settings`)).data.templateMap).toEqual({});
    expect((await call("PUT", `${B}/settings`, "ADMIN", SETTINGS)).status).toBe(200);
  });

  it("the daily cap can't be above WhatsApp's messaging limit, and the limit is shown", async () => {
    env.tier = "TIER_50";
    const r = await call("PUT", `${B}/settings`, "ADMIN", { ...SETTINGS, dailyCap: 60 });
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/messaging limit \(50 a day\)/);
    const s = (await call("GET", `${B}/settings`)).data;
    expect(s.whatsappLimit).toMatchObject({ tier: "TIER_50", perDay: 50, error: null });
    // Unknown limit (WhatsApp not set up / Meta error): shown as unknown, the cap's own maximum applies.
    env.tierError = "WhatsApp is not configured";
    resetStore();
    expect((await call("PUT", `${B}/settings`, "ADMIN", { ...SETTINGS, dailyCap: 200 })).status).toBe(200);
    expect((await call("GET", `${B}/settings`)).data.whatsappLimit).toMatchObject({ tier: null, perDay: null, error: "WhatsApp is not configured" });
  });

  it("with no flags yet, the false-positive and opt-out rates have nothing to measure (Phase 2a measures them)", async () => {
    const d = (await call("GET", `${B}/settings`)).data;
    expect(d.falsePositive).toEqual({ rate: null, wrongLead: 0, qualified: 0, wrongLeadAll: 0, measured: false });
    expect(d.optOut).toEqual({ rate: null, optedOut: 0, sent: 0, measured: false });
    expect(d.suppressed).toEqual({ total: 0, opted_out: 0, wrong_lead: 0, do_not_contact: 0 });
  });

  it("without migration 0053 the API answers 503", async () => {
    fake.missing = true;
    const r = await call("GET", `${B}/settings`);
    expect(r.status).toBe(503);
    expect(r.data.error).toMatch(/0053_interested_leads/);
  });
});

describe("Full auto (Phase D): the same gates, then built", () => {
  it("needs the server flag first", async () => {
    flags(false);
    const r = await call("PUT", `${B}/mode`, "ADMIN", { mode: "full_auto", confirmRisks: true });
    expect(r.status).toBe(403);
    expect(r.data.error).toMatch(/INTERESTED_LEADS_FULL_AUTO_ENABLED/);
  });

  it("then a Shadow run of 7 days or 50 decisions, or a clear yes to the warning (0063), and the risks ticked — then it is chosen, sending nothing by itself", async () => {
    fake.tables.interestedLeadSettings[0].testMode = true; // the database's default
    const noShadow = await call("PUT", `${B}/mode`, "ADMIN", { mode: "full_auto", confirmRisks: true });
    expect(noShadow.status).toBe(409);
    expect(noShadow.data.error).toMatch(/Shadow trial is not finished.*Confirm to turn it on anyway/);
    expect(noShadow.data.details).toMatchObject({ confirm: "overrideShadow", shadow: { ready: false } });
    // Saying yes to the warning does not replace ticking the risks.
    expect((await call("PUT", `${B}/mode`, "ADMIN", { mode: "full_auto", overrideShadow: true })).status).toBe(400);
    await setup("shadow");
    advance(7 * DAY - MIN);
    expect((await call("PUT", `${B}/mode`, "ADMIN", { mode: "full_auto", confirmRisks: true })).status).toBe(409);
    expect(fake.tables.interestedLeadSettings[0].mode).toBe("shadow");

    // 7 days of Shadow: ready. The risks must still be ticked.
    advance(MIN);
    const s = (await call("GET", `${B}/settings`)).data;
    expect(s.shadow).toMatchObject({ ready: true, running: true, needDays: 7, needDecisions: 50 });
    expect((await call("PUT", `${B}/mode`, "ADMIN", { mode: "full_auto" })).status).toBe(400);
    const chosen = await call("PUT", `${B}/mode`, "ADMIN", { mode: "full_auto", confirmRisks: true });
    expect(chosen.status).toBe(200);
    expect(chosen.data).toMatchObject({ mode: "full_auto", effectiveMode: "full_auto", testMode: true, autoDailyCap: 20, paused: null });
    expect(fake.tables.interestedLeadSettings[0].autoFromAt).toEqual(new Date());
    expect(fake.tables.interestedLeadEvent.filter((e) => e.type === "shadow_overridden")).toEqual([]);
  });

  it("the Shadow trial not finished: a warning, and with a clear yes it is turned on, logged, still in test mode (0063)", async () => {
    fake.tables.interestedLeadSettings[0].testMode = true; // the database's default
    const r = await call("PUT", `${B}/mode`, "ADMIN", { mode: "full_auto", overrideShadow: true, confirmRisks: true });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ mode: "full_auto", testMode: true });
    expect(fake.tables.interestedLeadEvent.filter((e) => e.type === "shadow_overridden")).toHaveLength(1);
  });

  it("50 Shadow decisions are enough before 7 days (deleted leads' decisions count, as designed)", async () => {
    await setup("shadow");
    advance(HOUR);
    for (let i = 0; i < 49; i++) fake.seed("interestedLeadShadow", { leadId: `l${i}`, decision: "would_review", reason: "x", language: "en", threshold: 0.85, decidedAt: new Date() });
    expect((await call("PUT", `${B}/mode`, "ADMIN", { mode: "full_auto", confirmRisks: true })).status).toBe(409);
    fake.seed("interestedLeadShadow", { leadId: "l49", decision: "would_send", reason: "x", language: "en", threshold: 0.85, decidedAt: new Date() });
    expect((await call("PUT", `${B}/mode`, "ADMIN", { mode: "full_auto", confirmRisks: true })).status).toBe(200);
  });

  it("the gate comes from FULL_AUTO_MIN_DAYS / FULL_AUTO_MIN_DECISIONS on the server; Settings can't change it", async () => {
    process.env.FULL_AUTO_MIN_DAYS = "2";
    process.env.FULL_AUTO_MIN_DECISIONS = "500";
    await setup("shadow");
    let s = (await call("GET", `${B}/settings`)).data;
    expect(s).toMatchObject({ shadowMinDays: 2, shadowMinDecisions: 500, shadow: { needDays: 2, needDecisions: 500, ready: false } });
    // A value saved in Settings is ignored (an old page may still send one): the gate and the saved row stay.
    const saved = await call("PUT", `${B}/settings`, "ADMIN", { ...SETTINGS, shadowMinDays: 1, shadowMinDecisions: 1 });
    expect(saved.status).toBe(200);
    expect(saved.data).toMatchObject({ shadowMinDays: 2, shadowMinDecisions: 500 });
    expect(fake.tables.interestedLeadSettings[0]).toMatchObject({ shadowMinDays: 7, shadowMinDecisions: 50 });
    advance(2 * DAY);
    expect((await call("PUT", `${B}/mode`, "ADMIN", { mode: "full_auto", confirmRisks: true })).status).toBe(200);

    // Missing, not a whole number, or out of range: the defaults 7 / 50.
    for (const [d, n] of [["", ""], ["0", "0"], ["abc", "1.5"], ["91", "1001"]]) {
      process.env.FULL_AUTO_MIN_DAYS = d;
      process.env.FULL_AUTO_MIN_DECISIONS = n;
      s = (await call("GET", `${B}/settings`)).data;
      expect(s).toMatchObject({ shadowMinDays: 7, shadowMinDecisions: 50 });
    }
  });
});

/* ================================================================== consent evidence + Review first */

describe("Review first and consent evidence", () => {
  it("saves the exact consent lines, the call id and the times; nothing is sent until a person clicks Send template", async () => {
    await setup("review_first");
    const log = seedCall({ phone: "+919876500001", name: "Ravi Kumar", tx: "TX-YES" });
    seedCall({ phone: "+919876500002", tx: "not interested thanks", outcome: "not_interested" });
    advance(4 * MIN);
    await tick();
    await tick();
    expect(leads()).toHaveLength(1); // the declined call is never read
    const lead = leadOf("+919876500001");
    expect(lead).toMatchObject({
      status: "new",
      whatsappConsent: true,
      confidence: 0.93,
      field: "Website",
      language: "en",
      consentLines: [QUESTION, "Customer: TX-YES yes please, send it on WhatsApp"],
      consentCallId: log.providerCallId,
      consentSource: "ai",
    });
    expect(lead.consentAt).toEqual(log.endedAt);
    expect(lead.consentSavedAt).toBeInstanceOf(Date);
    expect(sendBatches).toEqual([]);

    const list = await call("GET", `${B}/leads?tab=leads`, "EDITOR");
    expect(list.data.items[0]).toMatchObject({ customerName: "Ravi Kumar", status: "new", copyName: "Website details", consent: { callId: log.providerCallId, source: "ai" } });
    expect(list.data.items[0].consent.lines).toHaveLength(2);
    expect((await call("POST", `${B}/leads/${lead.id}/send`, "EDITOR", {})).status).toBe(403);

    const sent = await call("POST", `${B}/leads/${lead.id}/send`, "ADMIN", {});
    expect(sent.status, JSON.stringify(sent.data)).toBe(200);
    expect(sent.data.status).toBe("sending");
    expect(sendBatches).toEqual([{ templateId: "tpl-web", phone: "919876500001" }]);
    expect((await call("POST", `${B}/leads/${lead.id}/send`, "ADMIN", {})).status).toBe(409); // never twice
    worker("DELIVERED");
    await tick();
    expect(leadOf("+919876500001")).toMatchObject({ status: "sent", sentVia: "manual", result: "delivered" });
  });

  it("a quoted consent line that is not in the transcript is no evidence → Needs review; a person may tick real lines", async () => {
    await setup("review_first");
    seedCall({ phone: "+919876500001", tx: "TX-FAKE" });
    advance(4 * MIN);
    await tick();
    const lead = leadOf("+919876500001");
    expect(lead).toMatchObject({ status: "needs_review", whatsappConsent: true, consentLines: null });
    expect(lead.reason).toMatch(/No consent evidence/);

    const noLines = await call("POST", `${B}/leads/${lead.id}/send`, "ADMIN", {});
    expect(noLines.status).toBe(409); // Phase C: a blocked send, with the rule's code
    expect(noLines.data.details.code).toBe("no_consent_evidence");
    expect(noLines.data.error).toMatch(/No consent evidence/);

    expect((await call("GET", `${B}/leads/${lead.id}/transcript`, "EDITOR")).status).toBe(403);
    const t = (await call("GET", `${B}/leads/${lead.id}/transcript`)).data.lines;
    expect(t.map((l: any) => [l.index, l.speaker])).toEqual([[0, "agent"], [1, "customer"], [2, "agent"], [3, "customer"]]);
    // Only the agent's question is not enough; a line number that is not in the call is refused.
    expect((await call("POST", `${B}/leads/${lead.id}/send`, "ADMIN", { consentLines: [2] })).data.error).toMatch(/CUSTOMER agreed/);
    expect((await call("POST", `${B}/leads/${lead.id}/send`, "ADMIN", { consentLines: [99] })).data.details.code).toBe("no_consent_evidence");
    expect(sendBatches).toEqual([]);

    const ok = await call("POST", `${B}/leads/${lead.id}/send`, "ADMIN", { consentLines: [2, 3], consentConfirmed: true });
    expect(ok.status, JSON.stringify(ok.data)).toBe(200);
    expect(ok.data.consent).toMatchObject({ lines: [QUESTION, "Customer: TX-FAKE yes please, send it on WhatsApp"], source: "person", byEmail: "admin@test" });
    expect(sendBatches).toHaveLength(1);
  });

  it("consent can never be bypassed: the AI's NO can't be overridden, even with ticked lines", async () => {
    await setup("review_first");
    seedCall({ phone: "+919876500001", tx: "TX-NOCONSENT" });
    seedCall({ phone: "+919876500002", tx: "TX-BAD" });
    advance(4 * MIN);
    await tick();
    const no = leadOf("+919876500001");
    expect(no).toMatchObject({ status: "needs_review", reason: "No clear WhatsApp consent on the call" });
    const r1 = await call("POST", `${B}/leads/${no.id}/send`, "ADMIN", { consentLines: [3] });
    expect(r1.status).toBe(409);
    expect(r1.data.details.code).toBe("no_consent_evidence");
    expect(r1.data.error).toMatch(/can't be overridden/);
    // An invalid AI answer: Needs review, "analysis failed", never sent by itself.
    expect(leadOf("+919876500002")).toMatchObject({ status: "needs_review", whatsappConsent: null });
    expect(leadOf("+919876500002").reason).toMatch(/Analysis failed/);
    expect(sendBatches).toEqual([]);
  });

  it("a temporary AI error (Gemini 503) is tried again 2 minutes later; the lead then gets its consent evidence", async () => {
    const { AiError } = await import("../src/services/dataQualityAi.js");
    await setup("shadow");
    seedCall({ phone: "+919876500001", tx: "TX-YES" });
    advance(4 * MIN);
    generate.mockRejectedValueOnce(new AiError("Gemini 503: This model is currently experiencing high demand."));
    await tick();
    expect(leadOf("+919876500001")).toMatchObject({ status: "analysing", reason: null, analysisError: "Gemini 503: This model is currently experiencing high demand." });
    expect(fake.tables.interestedLeadShadow).toEqual([]); // Shadow waits for the analysis
    const calls = generate.mock.calls.length;
    advance(MIN);
    await tick();
    expect(generate.mock.calls.length).toBe(calls); // not before 2 minutes
    advance(MIN);
    await tick();
    expect(leadOf("+919876500001")).toMatchObject({ status: "new", whatsappConsent: true, analysisError: null });
    expect(leadOf("+919876500001").consentLines).toEqual(yes("TX-YES"));
    expect(shadowOf("+919876500001")).toMatchObject({ decision: "would_send" });
    expect(sendBatches).toEqual([]);
  });

  it.each(["rate limit", "unreachable"])("a temporary AI error (%s) for 30 minutes: Needs review 'Analysis failed', as before", async (kind) => {
    const { AiError } = await import("../src/services/dataQualityAi.js");
    const err = () => (kind === "rate limit" ? new AiError("Gemini rate limit reached", 30_000) : new AiError("Gemini unreachable: no reply within 60s"));
    await setup("review_first");
    seedCall({ phone: "+919876500001", tx: "TX-YES" });
    advance(4 * MIN);
    for (let i = 0; i < 16 && leadOf("+919876500001")?.status !== "needs_review"; i++) {
      generate.mockRejectedValueOnce(err());
      await tick();
      if (leadOf("+919876500001").status === "analysing") advance(2 * MIN);
    }
    expect(leadOf("+919876500001")).toMatchObject({ status: "needs_review", whatsappConsent: null, reason: `Analysis failed: ${err().message}` });
    advance(2 * MIN);
    await tick();
    expect(leadOf("+919876500001").status).toBe("needs_review"); // never analysed again by itself
    expect(sendBatches).toEqual([]);
  });

  it("a refused AI key (401/403) or an invalid answer is not retried: Needs review at once, as before", async () => {
    const { AiError } = await import("../src/services/dataQualityAi.js");
    await setup("review_first");
    seedCall({ phone: "+919876500001", tx: "TX-YES" });
    seedCall({ phone: "+919876500002", tx: "TX-BAD" });
    advance(4 * MIN);
    generate.mockRejectedValueOnce(new AiError("Gemini 401: API key not valid", null, true));
    await tick();
    expect(leadOf("+919876500001")).toMatchObject({ status: "needs_review", reason: "Analysis failed: Gemini 401: API key not valid" });
    expect(leadOf("+919876500002")).toMatchObject({ status: "needs_review" });
    expect(leadOf("+919876500002").reason).toMatch(/Analysis failed/);
  });

  it("Send template still refuses an opted-out number, an unapproved template and a duplicate", async () => {
    await setup("review_first");
    seedCall({ phone: "+919876500001", tx: "TX-YES" });
    seedCall({ phone: "+919876500002", tx: "TX-YES" });
    seedCall({ phone: "+919876500003", tx: "TX-YES" });
    fake.seed("whatsAppContact", { phone: "919876500001", status: "UNSUBSCRIBED" }); // opted out before (never re-added)
    advance(4 * MIN);
    await tick();
    expect(leadOf("+919876500001")).toMatchObject({ contactResult: "skipped", contactNote: "WhatsApp contact is unsubscribed (opted out)" });
    expect((await call("POST", `${B}/leads/${leadOf("+919876500001").id}/send`, "ADMIN", {})).data.error).toMatch(/unsubscribed/);
    env.approved.delete("tpl-web");
    expect((await call("POST", `${B}/leads/${leadOf("+919876500002").id}/send`, "ADMIN", {})).data.error).toMatch(/not approved/);
    env.approved.add("tpl-web");
    fake.seed("whatsAppSend", { phone: "919876500003", templateId: "tpl-web", status: "READ" });
    expect((await call("POST", `${B}/leads/${leadOf("+919876500003").id}/send`, "ADMIN", {})).data.error).toMatch(/already received/);
    expect(sendBatches).toEqual([]);
  });

  it("a failed send is never retried by itself; a person may try once more, then never again", async () => {
    await setup("review_first");
    seedCall({ phone: "+919876500001", tx: "TX-YES" });
    advance(4 * MIN);
    await tick();
    const id = leadOf("+919876500001").id;
    expect((await call("POST", `${B}/leads/${id}/send`, "ADMIN", {})).status).toBe(200);
    worker("FAILED");
    await tick();
    await tick();
    expect(leadOf("+919876500001")).toMatchObject({ status: "failed", sendAttempts: 1 });
    expect(sendBatches).toHaveLength(1);
    expect((await call("POST", `${B}/leads/${id}/send`, "ADMIN", {})).status).toBe(200);
    worker("FAILED");
    await tick();
    const third = await call("POST", `${B}/leads/${id}/send`, "ADMIN", {});
    expect(third.status).toBe(409);
    expect(third.data.error).toMatch(/Already tried 2 times/);
    expect(sendBatches).toHaveLength(2);
  });
});

/* ================================================================== Shadow */

describe("Shadow mode", () => {
  it("3 transcripts: logs would send / would review with the reason, sends NOTHING, and compares with the person", async () => {
    await setup("shadow");
    seedCall({ phone: "+919876500001", name: "Ravi", tx: "TX-YES" });
    seedCall({ phone: "+919876500002", tx: "TX-NOCONSENT" });
    seedCall({ phone: "+919876500003", tx: "TX-LOW" });
    advance(4 * MIN);
    const r = await tick();
    expect(r.shadowDecisions).toBe(3);
    expect(sendBatches).toEqual([]);
    expect(fake.tables.whatsAppSend).toEqual([]);
    expect(shadowOf("+919876500001")).toMatchObject({ decision: "would_send", code: null, field: "Website", language: "en", templateId: "tpl-web", confidence: 0.93, threshold: 0.85 });
    expect(shadowOf("+919876500002")).toMatchObject({ decision: "would_review", code: "no_consent" });
    expect(shadowOf("+919876500003")).toMatchObject({ decision: "would_review", code: "low_confidence" });
    expect(shadowOf("+919876500003").reason).toMatch(/Confidence 0\.60 is below 0\.85/);
    // The leads themselves wait for a person, exactly as in Review first.
    expect(leadOf("+919876500001").status).toBe("new");

    // The person sends the first and dismisses the third: both agree with Shadow; the second is still pending.
    expect((await call("POST", `${B}/leads/${leadOf("+919876500001").id}/send`, "ADMIN", {})).status).toBe(200);
    expect((await call("POST", `${B}/leads/${leadOf("+919876500003").id}/dismiss`, "ADMIN")).status).toBe(200);
    const list = await call("GET", `${B}/shadow`, "EDITOR");
    expect(list.data.total).toBe(3);
    expect(list.data.summary).toMatchObject({ total: 3, byDecision: { would_send: 1, would_queue: 0, would_review: 2 }, comparison: { agree: 2, disagree: 0, pending: 1 } });
    expect(list.data.summary.progress).toMatchObject({ decisions: 3, running: true, ready: false });
    const row = list.data.items.find((i: any) => i.decision === "would_send");
    expect(row).toMatchObject({ customerName: "Ravi", phone: "+919876500001", templateName: "Website details", personAction: "sent", agreement: "agree" });
    expect(row.consentLines).toHaveLength(2);
    const filtered = await call("GET", `${B}/shadow?decision=would_review`, "EDITOR");
    expect(filtered.data.total).toBe(2);
    expect((await call("GET", `${B}/shadow?decision=nope`, "EDITOR")).status).toBe(400);
  });

  // One case per rule. Each: one interested call in Shadow; the decision and its reason; never sent.
  const ruleCases: [string, string, (phone: string) => void | Promise<void>, "would_review" | "would_queue", string, RegExp][] = [
    ["no consent evidence", "TX-FAKE", () => {}, "would_review", "no_consent_evidence", /No consent evidence/],
    ["opt-out (WhatsApp contact unsubscribed)", "TX-YES", (p) => void fake.seed("whatsAppContact", { phone: p.slice(1), status: "UNSUBSCRIBED" }), "would_review", "opted_out", /unsubscribed/],
    ["duplicate template", "TX-YES", (p) => void fake.seed("whatsAppSend", { phone: p.slice(1), templateId: "tpl-web", status: "DELIVERED" }), "would_review", "duplicate_template", /Already received this template/],
    ["missing template", "TX-CRM", () => {}, "would_review", "no_template", /^No approved template for CRM in this call's language\. Default message is OFF$/],
    ["template not approved", "TX-YES", () => void env.approved.delete("tpl-web"), "would_review", "template_not_approved", /not approved/],
    ["analysis failed (invalid JSON)", "TX-BAD", () => {}, "would_review", "analysis_failed", /Analysis failed/],
    ["analysis failed (AI unreachable)", "TX-THROW", () => {}, "would_review", "analysis_failed", /Analysis failed: Ollama unreachable/],
    ["outside the window", "TX-YES", () => void at(new Date("2026-12-11T21:30:00+05:30")), "would_queue", "outside_window", /Outside sending hours/],
    [
      "cap reached",
      "TX-YES",
      async () => {
        await call("PUT", `${B}/settings`, "ADMIN", { ...SETTINGS, dailyCap: 1 });
        fake.seed("interestedLeadShadow", { leadId: "earlier", decision: "would_send", reason: "x", language: "en", threshold: 0.85, decidedAt: new Date() });
      },
      "would_queue",
      "cap_reached",
      /Daily cap reached \(1\)/,
    ],
    [
      "cap lowered to Meta's messaging limit",
      "TX-YES",
      () => {
        env.tier = "TIER_1";
        resetStore();
        fake.seed("interestedLeadShadow", { leadId: "earlier", decision: "would_send", reason: "x", language: "en", threshold: 0.85, decidedAt: new Date() });
      },
      "would_queue",
      "cap_reached",
      /Daily cap reached \(1\)/,
    ],
  ];
  it.each(ruleCases)("%s → %s, never sent", async (_name, tx, arrange, decision, code, reason) => {
    await setup("shadow");
    const phone = "+919876500009";
    seedCall({ phone, tx });
    advance(4 * MIN);
    await arrange(phone);
    await tick();
    expect(sendBatches).toEqual([]);
    expect(shadowOf(phone)).toMatchObject({ decision, code });
    expect(shadowOf(phone).reason).toMatch(reason);
  });

  it("uses the call language's template (Tamil call → Tamil template)", async () => {
    await setup("shadow");
    seedCall({ phone: "+919876500001", tx: "TX-TAMIL", runId: "run-ta" });
    advance(4 * MIN);
    await tick();
    expect(shadowOf("+919876500001")).toMatchObject({ decision: "would_send", language: "ta", templateId: "tpl-web-ta" });
  });

  it("a not-interested call gets no decision; Review first logs none; leaving Shadow ends the run", async () => {
    await setup("shadow");
    seedCall({ phone: "+919876500001", tx: "just asking" }); // outcome interested, but the AI finds no interest
    advance(4 * MIN);
    await tick();
    expect(leadOf("+919876500001").status).toBe("not_interested");
    expect(fake.tables.interestedLeadShadow).toEqual([]);
    await call("PUT", `${B}/mode`, "ADMIN", { mode: "review_first" });
    expect(fake.tables.interestedLeadSettings[0].shadowEndedAt).toBeInstanceOf(Date);
    seedCall({ phone: "+919876500002", tx: "TX-YES" });
    advance(4 * MIN);
    await tick();
    expect(leadOf("+919876500002").status).toBe("new");
    expect(fake.tables.interestedLeadShadow).toEqual([]);
  });
});

/* ================================================================== kill switch */

describe("Stop all now", () => {
  it("goes back to Review first, cancels this feature's waiting message, and is logged", async () => {
    await setup("shadow");
    seedCall({ phone: "+919876500001", tx: "TX-YES" });
    advance(4 * MIN);
    await tick();
    expect((await call("POST", `${B}/leads/${leadOf("+919876500001").id}/send`, "ADMIN", {})).status).toBe(200);
    expect(fake.tables.whatsAppSend[0].status).toBe("QUEUED");

    const r = await call("POST", `${B}/stop-all`, "ADMIN");
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ cancelled: 1, mode: "review_first", settings: { mode: "review_first" } });
    expect(fake.tables.whatsAppSend[0]).toMatchObject({ status: "CANCELLED" });
    expect(fake.tables.whatsAppSendBatch[0]).toMatchObject({ status: "CANCELLED" });
    expect(leadOf("+919876500001")).toMatchObject({ status: "needs_review" });
    expect(leadOf("+919876500001").reason).toMatch(/Stop all now/);
    expect(fake.tables.interestedLeadSettings[0].shadowEndedAt).toBeInstanceOf(Date);
    const ev = (await call("GET", `${B}/events?settings=1`)).data.items[0];
    expect(ev).toMatchObject({ type: "kill_switch", oldValue: "shadow", newValue: "review_first", userEmail: "admin@test" });
  });

  it("a message already being sent is not cancelled", async () => {
    await setup("review_first");
    seedCall({ phone: "+919876500001", tx: "TX-YES" });
    advance(4 * MIN);
    await tick();
    await call("POST", `${B}/leads/${leadOf("+919876500001").id}/send`, "ADMIN", {});
    fake.tables.whatsAppSend[0].status = "SENDING";
    expect((await call("POST", `${B}/stop-all`, "ADMIN")).data.cancelled).toBe(0);
    expect(fake.tables.whatsAppSend[0].status).toBe("SENDING");
  });
});
