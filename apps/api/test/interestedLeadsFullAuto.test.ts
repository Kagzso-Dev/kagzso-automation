import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fakePrismaInterestedLeads.js";

// Interested leads, PHASE D — FULL AUTO, end to end over HTTP + the worker tick, on the in-memory Prisma:
//   - safe defaults: chosen with the flag it sends NOTHING while every industry's auto-send is off; test mode ON
//   - test mode: only allowlisted numbers are sent, any other lead stays New for a person (who can still send it)
//   - one claim per lead: never sent twice (two ticks, another worker's claim); a stale claim → Needs review, never resent
//   - every rule, one case each (table): consent evidence, the 0.85 floor, stop request, wrong lead, industry conflict,
//     opt-out / do-not-contact, duplicate template, the mapping guard, a blank placeholder, an ambiguous listing
//   - LOCATION and every header-parameter template: never auto-sent (explicit)
//   - waits: sending hours, the auto daily cap, the total cap, the gap
//   - the auto-pause: quality YELLOW / RED (unreadable → nothing sent, no pause), opt-outs only from 30 sends in 24 h,
//     N failures in a row, a template no longer approved; a pause cancels ONLY Full auto's waiting messages; resume is
//     admin only; manual pause; Stop all now
//   - a queue refusal is retried once; a Meta failure never
//   - Shadow decides exactly as Full auto does (same function, 0.85 floor, extended rules)
//   - the Auto-sent tab: masked numbers for editors, CSV, feedback; the Full auto settings and the industry switch
//   - no network; no write to an existing table except creating a WhatsApp contact and cancelling Full auto's own
//     queued message (the sender is faked)

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaInterestedLeads.js")).db }));

const realFetch = globalThis.fetch;
const outbound = vi.fn(async () => {
  throw new Error("Full auto tests must not make network calls");
});

let server: Server;
let base = "";
const C = "/api/call-followups";
const IL = "/api/interested-leads";
const NOON_IST = new Date("2026-12-11T12:00:00+05:30");
const SEC = 1000;
const MIN = 60_000;

type Who = "ADMIN" | "EDITOR";
let testSeq = 0;
const token = (who: Who) => jwt.sign({ sub: `fa-${who}-${testSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);
async function call(method: string, path: string, who: Who | null = "ADMIN", body?: unknown) {
  const h: Record<string, string> = {};
  if (who) h.Authorization = `Bearer ${token(who)}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await realFetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, data: (type.includes("json") ? await res.json() : await res.text()) as any };
}

/* ------------------------------------------------------------------ the outside world, faked */

const QUESTION = "Agent: May I send the details on WhatsApp?";
const yes = (key: string) => [QUESTION, `Customer: ${key} yes please, send it on WhatsApp`];
const ok = (key: string, o: Record<string, unknown>) => ({ interested: true, whatsapp_consent: true, confidence: 0.93, field: null, evidence: "keen", consent_lines: yes(key), location: null, budget: null, ...o });
const ANSWERS: Record<string, unknown> = {
  "TX-KOT": ok("TX-KOT", { topic: "KOT billing", field: "Restaurant" }),
  "TX-LOW": ok("TX-LOW", { topic: "KOT billing", field: "Restaurant", confidence: 0.8 }),
  "TX-NONE": ok("TX-NONE", { topic: "pricing" }),
};
const env = vi.hoisted(() => ({
  dnc: new Set<string>(),
  approved: new Set<string>(),
  metaHeader: null as string | null,
  quality: "GREEN" as string | null,
  qualityError: null as string | null,
  refuse: 0,
  batches: [] as any[],
  /** Runs once, inside the next do-not-call read (a Full auto tick, after its own mode check). */
  dncHook: null as null | (() => Promise<void>),
  /** Runs once, inside the next queue write (after the message is queued, before its id is saved). */
  batchHook: null as null | (() => Promise<void>),
}));
const generate = vi.fn(async (prompt: string) => {
  const key = Object.keys(ANSWERS).find((k) => prompt.includes(k));
  return key ? { industry_confidence: 0.95, ...(ANSWERS[key] as object) } : { interested: false, whatsapp_consent: false, confidence: 0.9, field: null, evidence: "", consent_lines: [] };
});

async function installDeps() {
  (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps({
    generate,
    templateStatus: async () => {
      throw new Error("Full auto never asks the old template-map path");
    },
    messagingLimitTier: async () => "TIER_250",
    qualityRating: async () => {
      if (env.qualityError) throw new Error(env.qualityError);
      return env.quality;
    },
    doNotCallPhones: async () => {
      const h = env.dncHook;
      env.dncHook = null;
      if (h) await h();
      return env.dnc;
    },
    businessFor: async () => null,
    createSendBatch: async () => {
      throw new Error("Full auto never uses the existing send path's batch creation");
    },
    rand: () => 0,
  });
  (await import("../src/domain/callFollowups/catalog.js")).setCatalogDeps({
    templateCheck: async (id) => ({ checked: true, approved: env.approved.has(id), detail: env.approved.has(id) ? "APPROVED" : "REJECTED", headerType: env.metaHeader }),
  });
  (await import("../src/domain/callFollowups/deps.js")).setFollowUpDeps({
    agentForCall: async () => null,
    createBatch: async (m) => {
      if (env.refuse > 0) {
        env.refuse--;
        throw new Error("queue unavailable");
      }
      env.batches.push(m);
      const batch = fake.seed("whatsAppSendBatch", { templateId: m.templateId, minDelaySec: 0, maxDelaySec: 0, total: 1 });
      fake.seed("whatsAppSend", { batchId: batch.id, templateId: m.templateId, phone: m.phone, name: m.name, body: m.body, status: "QUEUED" });
      const h = env.batchHook;
      env.batchHook = null;
      if (h) await h();
      return batch.id;
    },
  });
}

/* ------------------------------------------------------------------ helpers */

const at = (d: Date) => vi.setSystemTime(d);
const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
let tickFn: (now?: Date) => Promise<any>;
let resetEngine: () => void;
let resetAuto: () => void;
const tick = async () => {
  resetEngine();
  return tickFn(new Date());
};

let callSeq = 0;
function seedCall(phone: string, tx: string) {
  callSeq++;
  return fake.seed("aiCallLog", {
    runId: "run-ta",
    position: callSeq,
    phone,
    customerName: `Customer ${callSeq}`,
    status: "COMPLETED",
    outcome: "interested",
    providerCallId: `plivo-${callSeq}`,
    transcript: ["Agent: வணக்கம், Kayal here.", `Customer: I want details ${tx}`, QUESTION, `Customer: ${tx} yes please, send it on WhatsApp`].join("\n"),
    startedAt: new Date(Date.now() - 2 * MIN),
    endedAt: new Date(Date.now() + MIN),
  });
}
/** The calls end, settle, and one tick reads, analyses and matches them (and Full auto runs, if chosen). */
async function calls(...list: [string, string][]) {
  for (const [p, tx] of list) seedCall(p, tx);
  advance(4 * MIN);
  return tick();
}
const leadOf = (phone: string) => fake.tables.interestedLead.find((l) => l.phone === phone)!;
const autoOf = (phone: string) => fake.tables.interestedLeadAuto.find((r) => r.leadId === leadOf(phone)?.id);
const settingsRow = () => fake.tables.interestedLeadSettings.find((r) => r.id === "default")!;
const autoSends = () => fake.tables.interestedLeadSend.filter((x) => x.via === "auto");
const events = (type: string) => fake.tables.interestedLeadEvent.filter((e) => e.type === type);
const wa = (phone: string) => phone.replace(/^\+/, "");

const ids = { rest: "", copy: "", tpl: "tpl-rest" };
function seedCatalog() {
  fake.seed("whatsAppTemplate", { id: ids.tpl, name: "Menu", providerTemplateName: "rest_menu", languageCode: "ta", body: "வணக்கம் {{first_name}}, menu ready", variables: ["first_name"] });
  ids.rest = fake.seed("followUpIndustry", { name: "Restaurant", keywords: ["KOT", "biryani"] }).id;
  fake.seed("followUpIndustry", { name: "Real estate", keywords: ["flat", "villa"] });
  ids.copy = fake.seed("followUpTemplateCopy", {
    name: "Menu",
    kind: "industry",
    industryId: ids.rest,
    language: "ta",
    sourceTemplateId: ids.tpl,
    metaTemplateName: "rest_menu",
    metaLanguageCode: "ta",
    body: "வணக்கம் {{first_name}}, menu ready",
    placeholders: ["first_name"],
    approvalAtCopy: "approved",
    approvalStatus: "approved",
    placeholderMap: { first_name: "contact.first_name" },
  }).id;
}
function settings(o: Record<string, unknown> = {}) {
  const st = fake.tables.interestedLeadSettings.find((r) => r.id === "default");
  if (st) Object.assign(st, o);
  else fake.seed("interestedLeadSettings", { id: "default", templateMapConvertedAt: new Date(), ...o });
}
async function industryAuto(on: boolean) {
  const r = await call("PATCH", `${C}/industries/${ids.rest}`, "ADMIN", { autoSend: on });
  expect(r.status, JSON.stringify(r.data)).toBe(200);
}
async function allow(...numbers: string[]) {
  const r = await call("PUT", `${IL}/auto/settings`, "ADMIN", { testAllowlist: numbers });
  expect(r.status, JSON.stringify(r.data)).toBe(200);
}
async function testModeOff() {
  const r = await call("PUT", `${IL}/auto/settings`, "ADMIN", { testMode: false, confirmTestModeOff: true });
  expect(r.status, JSON.stringify(r.data)).toBe(200);
}
/** Full auto chosen the only way there is: after a Shadow run long enough (8 days here; no override). */
async function chooseFullAuto() {
  settings();
  const st = settingsRow();
  // As if Shadow had run 8 days (calls are read from when the mode first left Off, as setMode does).
  Object.assign(st, { mode: "shadow", shadowStartedAt: new Date(Date.now() - 8 * 24 * 60 * MIN), shadowEndedAt: null, scanFrom: st.scanFrom ?? new Date(), scanCursor: st.scanCursor ?? new Date() });
  const m = await call("PUT", `${IL}/mode`, "ADMIN", { mode: "full_auto", confirmRisks: true });
  expect(m.status, JSON.stringify(m.data)).toBe(200);
}
/** Full auto chosen, the lead analysed and matched with the industry still OFF (nothing picked), then `mutate`, then on. */
async function leadThenOn(phone: string, tx: string, mutate: (lead: any) => void | Promise<void> = () => undefined) {
  await chooseFullAuto();
  await testModeOff();
  await calls([phone, tx]);
  const lead = leadOf(phone);
  expect(lead.status).toBe("new");
  expect(fake.tables.interestedLeadAuto).toEqual([]);
  await mutate(lead);
  await industryAuto(true);
  advance(SEC);
  await tick();
  return leadOf(phone);
}

function reset() {
  testSeq++;
  fake.reset();
  resetAuto();
  at(NOON_IST);
  process.env.INTERESTED_LEADS_FULL_AUTO_ENABLED = "true";
  env.dnc = new Set();
  env.approved = new Set([ids.tpl]);
  env.metaHeader = null;
  env.quality = "GREEN";
  env.qualityError = null;
  env.refuse = 0;
  env.batches = [];
  env.dncHook = null;
  env.batchHook = null;
  generate.mockClear();
  fake.seed("aiCallRunFlow", { runId: "run-ta", flowVersion: { flow: { language: "ta" } } });
  seedCatalog();
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOON_IST);
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const engine = await import("../src/domain/interestedLeads/engine.js");
  tickFn = engine.interestedLeadsTick;
  const store = await import("../src/domain/interestedLeads/store.js");
  resetEngine = () => {
    engine.resetEngineState();
    store.resetStoreState();
  };
  resetAuto = (await import("../src/domain/interestedLeads/autoSend.js")).resetAutoState;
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
  reset();
  outbound.mockClear();
  globalThis.fetch = outbound as unknown as typeof fetch;
});
afterEach(() => {
  expect(outbound).not.toHaveBeenCalled();
  // Existing tables: a WhatsApp contact CREATED for a qualified lead (Phase 2a), and cancelling a message this feature
  // queued itself (as Hard stop / Stop all now do). The send log rows are written by the (faked) sender.
  expect(fake.foreignWrites().filter((w) => !["whatsAppContact.create", "whatsAppSend.updateMany", "whatsAppSendBatch.updateMany"].includes(w))).toEqual([]);
  globalThis.fetch = realFetch;
});

/* ================================================================== safe defaults, modes */

describe("safe by default", () => {
  it("chosen with the flag: test mode ON, auto cap 20, every industry OFF → a qualified lead is not touched at all", async () => {
    await chooseFullAuto();
    const s = (await call("GET", `${IL}/settings`)).data;
    expect(s).toMatchObject({ mode: "full_auto", effectiveMode: "full_auto", testMode: true, autoDailyCap: 20, testAllowlist: [], paused: null, fullAutoMinThreshold: 0.85 });
    expect(fake.tables.followUpIndustry.every((i) => i.autoSend === false)).toBe(true);
    await calls(["+919876500001", "TX-KOT"]);
    advance(MIN);
    await tick();
    expect(leadOf("+919876500001")).toMatchObject({ status: "new", sentVia: null });
    expect(fake.tables.interestedLeadAuto).toEqual([]);
    expect(env.batches).toEqual([]);
  });

  it("the server flag off: a saved Full auto runs as Review first — nothing is auto-sent", async () => {
    await chooseFullAuto();
    await industryAuto(true);
    await testModeOff();
    process.env.INTERESTED_LEADS_FULL_AUTO_ENABLED = "false";
    await calls(["+919876500001", "TX-KOT"]);
    expect((await call("GET", `${IL}/config`)).data).toMatchObject({ mode: "full_auto", effectiveMode: "review_first", fullAutoAvailable: false });
    expect(fake.tables.interestedLeadAuto).toEqual([]);
    expect(env.batches).toEqual([]);
  });

  it.each(["review_first", "shadow"])("%s never auto-sends, whatever the industry switch and test mode say", async (mode) => {
    settings();
    await industryAuto(true);
    await testModeOff();
    expect((await call("PUT", `${IL}/mode`, "ADMIN", { mode })).status).toBe(200);
    await calls(["+919876500001", "TX-KOT"]);
    advance(MIN);
    await tick();
    expect(fake.tables.interestedLeadAuto).toEqual([]);
    expect(autoSends()).toEqual([]);
    expect(env.batches).toEqual([]);
  });
});

/* ================================================================== test mode */

describe("test mode", () => {
  it("a number not on the allowlist: logged 'test skipped', the lead stays New; since 0067 a person can't send it either until its number is on the list", async () => {
    await chooseFullAuto();
    await industryAuto(true);
    await allow("+919876500009");
    await calls(["+919876500001", "TX-KOT"]);
    expect(autoOf("+919876500001")).toMatchObject({ state: "test_skipped", testMode: true, threshold: 0.85 });
    expect(leadOf("+919876500001")).toMatchObject({ status: "new", sentVia: null });
    expect(env.batches).toEqual([]);
    // 0067: test mode holds a person's send too, with its reason.
    const held = await call("POST", `${C}/leads/${leadOf("+919876500001").id}/send`, "ADMIN", {});
    expect(held.status).toBe(409);
    expect(held.data.details.blocks).toEqual([{ code: "test_mode", reason: expect.stringMatching(/Test mode is ON: this number is not on the test allowlist/) }]);
    // On the list, a person sends it (via manual, by the admin, no 0.85 floor involved).
    await allow("+919876500009", "+919876500001");
    const sent = await call("POST", `${C}/leads/${leadOf("+919876500001").id}/send`, "ADMIN", {});
    expect(sent.status, JSON.stringify(sent.data)).toBe(200);
    expect(fake.tables.interestedLeadSend).toEqual([expect.objectContaining({ via: "manual", createdByEmail: "admin@test" })]);
    expect(leadOf("+919876500001")).toMatchObject({ status: "sending", sentVia: "manual" });
    // Full auto never comes back to it.
    advance(MIN);
    await tick();
    expect(autoSends()).toEqual([]);
  });

  it("an allowlisted number is sent ONCE: via auto, logged, the claim kept; more ticks send nothing more", async () => {
    await chooseFullAuto();
    await industryAuto(true);
    await allow("+919876500001");
    await calls(["+919876500001", "TX-KOT"]);
    const lead = leadOf("+919876500001");
    expect(lead).toMatchObject({ status: "sending", sentVia: "auto", sendAttempts: 1, copyId: ids.copy, templateId: ids.tpl });
    expect(autoSends()).toEqual([expect.objectContaining({ leadId: lead.id, attempt: 1, via: "auto", createdByEmail: null })]);
    expect(env.batches).toHaveLength(1);
    expect(env.batches[0]).toMatchObject({ templateId: ids.tpl, phone: "919876500001" });
    expect(autoOf("+919876500001")).toMatchObject({ state: "sent", sendId: autoSends()[0].id, confidence: 0.93, threshold: 0.85 });
    expect(events("auto_sent")).toHaveLength(1);
    expect(events("auto_sent")[0].detail).not.toContain("9876500001"); // the number is masked in the log
    expect(settingsRow().nextAutoSendAt).toEqual(new Date(Date.now() + 20 * SEC)); // the gap (gapMinSec, rand 0)
    for (let i = 0; i < 3; i++) {
      advance(MIN);
      await tick();
    }
    expect(env.batches).toHaveLength(1);
    expect(fake.tables.interestedLeadAuto).toHaveLength(1);
  });
});

/* ================================================================== claims: never twice */

describe("one claim per lead", () => {
  it("another worker's fresh claim: this one leaves the lead alone", async () => {
    await leadThenOn("+919876500001", "TX-KOT", (lead) => {
      fake.seed("interestedLeadAuto", { leadId: lead.id, callLogId: lead.callLogId, state: "claimed", language: "ta", threshold: 0.85, testMode: false, claimedAt: new Date() });
    });
    expect(env.batches).toEqual([]);
    expect(fake.tables.interestedLeadAuto).toEqual([expect.objectContaining({ state: "claimed" })]);
  });

  it("a claim older than 10 minutes (the worker stopped mid-way) → Needs review 'Auto-send interrupted', never resent", async () => {
    const lead = await leadThenOn("+919876500001", "TX-KOT", (l) => {
      fake.seed("interestedLeadAuto", { leadId: l.id, callLogId: l.callLogId, state: "claimed", language: "ta", threshold: 0.85, testMode: false, claimedAt: new Date(Date.now() - 11 * MIN) });
    });
    expect(lead).toMatchObject({ status: "needs_review", reason: "Auto-send interrupted: check before sending" });
    expect(fake.tables.interestedLeadAuto).toEqual([expect.objectContaining({ state: "interrupted" })]);
    advance(MIN);
    await tick();
    expect(env.batches).toEqual([]);
  });
});

/* ================================================================== every rule (one case each) */

describe("every rule: Needs review with the rule's reason, nothing sent (test mode OFF, the most permissive)", () => {
  const cases: [string, string, string, (lead: any) => void | Promise<void>, RegExp?][] = [
    ["no consent evidence (never sent without it)", "TX-KOT", "no_consent_evidence", (l) => Object.assign(fake.tables.interestedLead.find((x) => x.id === l.id)!, { consentLines: null })],
    ["confidence 0.80 with the saved threshold 0.70: Full auto's floor is 0.85", "TX-LOW", "low_confidence", () => settings({ confidenceThreshold: 0.7 }), /below 0\.85/],
    // A stop request makes the saved consent unusable, and consent is checked before any other rule.
    ["a stop request on the call", "TX-KOT", "no_consent_evidence", (l) => Object.assign(fake.tables.interestedLead.find((x) => x.id === l.id)!, { stopRequested: true })],
    ["a wrong lead", "TX-KOT", "wrong_lead", (l) => Object.assign(fake.tables.interestedLead.find((x) => x.id === l.id)!, { wrongLeadAt: new Date() })],
    ["an industry conflict (0058)", "TX-KOT", "industry_conflict", (l) => Object.assign(fake.tables.interestedLead.find((x) => x.id === l.id)!, { matchedBy: "stated_conflict" })],
    ["the number on the opt-out list", "TX-KOT", "opted_out", (l) => void fake.seed("interestedLeadSuppression", { phone: l.waPhone, reason: "opted_out" })],
    ["the number on a do-not-contact list", "TX-KOT", "opted_out", (l) => void env.dnc.add(`+${l.waPhone}`)],
    // No approved template: the lead goes to Needs review (a copy found not approved by the sweep pauses Full auto: "auto-pause").
    ["the industry has no template copy", "TX-KOT", "no_template", () => void fake.tables.followUpTemplateCopy.splice(0)],
    [
      "the template is not approved in Meta (the copy already marked not approved)",
      "TX-KOT",
      "template_not_approved",
      () => {
        Object.assign(fake.tables.followUpTemplateCopy[0]!, { approvalStatus: "not_approved" });
        env.approved = new Set();
      },
      /not approved in Meta/,
    ],
    ["the number already received this template (any feature)", "TX-KOT", "duplicate_template", (l) => void fake.seed("whatsAppSend", { phone: l.waPhone, templateId: ids.tpl, status: "SENT" })],
    ["a blank placeholder", "TX-KOT", "template_variables", () => Object.assign(fake.tables.followUpTemplateCopy[0]!, { placeholderMap: { first_name: "client.name" } }), /No value for \{\{first_name\}\}/],
    [
      "the mapping guard (a follow-up-only template filled from the customer's own details)",
      "TX-KOT",
      "mapping_guard",
      () => {
        const body = "வணக்கம் {{first_name}}, {{business_name}} menu";
        Object.assign(fake.tables.whatsAppTemplate[0]!, { providerTemplateName: "industry_interest_v1", body, variables: ["first_name", "business_name"] });
        Object.assign(fake.tables.followUpTemplateCopy[0]!, { metaTemplateName: "industry_interest_v1", body, placeholders: ["first_name", "business_name"], placeholderMap: { first_name: "contact.first_name", business_name: "contact.business_name" } });
      },
    ],
    [
      "two listings could fit",
      "TX-KOT",
      "listing_ambiguous",
      (l) => {
        const client = fake.seed("followUpClient", { industryId: ids.rest, name: "Anna Mess" });
        const a = fake.seed("followUpListing", { clientId: client.id, title: "Branch A" });
        const b = fake.seed("followUpListing", { clientId: client.id, title: "Branch B" });
        const body = "வணக்கம் {{first_name}}, {{title}}";
        Object.assign(fake.tables.whatsAppTemplate[0]!, { body, variables: ["first_name", "title"] });
        Object.assign(fake.tables.followUpTemplateCopy[0]!, { body, placeholders: ["first_name", "title"], placeholderMap: { first_name: "contact.first_name", title: "listing.title" } });
        Object.assign(fake.tables.interestedLead.find((x) => x.id === l.id)!, { suggestedListingIds: [a.id, b.id] });
      },
    ],
  ];
  it.each(cases)("%s → %s", async (_name, tx, code, mutate, reason) => {
    void _name;
    const lead = await leadThenOn("+919876500001", tx, mutate);
    expect(env.batches).toEqual([]);
    expect(autoSends()).toEqual([]);
    expect(autoOf("+919876500001")).toMatchObject({ state: "review", code });
    expect(lead.status).toBe("needs_review");
    expect(lead.reason).toMatch(/^Full auto: /);
    if (reason) expect(lead.reason).toMatch(reason);
  });

  it("no industry matched: never picked (it waits in Needs review for a person)", async () => {
    await chooseFullAuto();
    await testModeOff();
    await industryAuto(true);
    await calls(["+919876500003", "TX-NONE"]);
    expect(leadOf("+919876500003").status).toBe("needs_review");
    expect(fake.tables.interestedLeadAuto).toEqual([]);
    expect(env.batches).toEqual([]);
  });

  it("exactly one listing that fits: sent with that listing", async () => {
    const lead = await leadThenOn("+919876500001", "TX-KOT", (l) => {
      const client = fake.seed("followUpClient", { industryId: ids.rest, name: "Anna Mess" });
      const a = fake.seed("followUpListing", { clientId: client.id, title: "Branch A" });
      const body = "வணக்கம் {{first_name}}, {{title}}";
      Object.assign(fake.tables.whatsAppTemplate[0]!, { body, variables: ["first_name", "title"] });
      Object.assign(fake.tables.followUpTemplateCopy[0]!, { body, placeholders: ["first_name", "title"], placeholderMap: { first_name: "contact.first_name", title: "listing.title" } });
      Object.assign(fake.tables.interestedLead.find((x) => x.id === l.id)!, { suggestedListingIds: [a.id] });
    });
    expect(lead).toMatchObject({ status: "sending", sentVia: "auto" });
    expect(env.batches[0].values).toMatchObject({ title: "Branch A" });
  });
});

/* ================================================================== header templates: never auto-sent */

describe("LOCATION and every header-parameter template is NEVER auto-sent (test mode off, every other rule passing)", () => {
  const cases: [string, () => void][] = [
    ["the copy's header is LOCATION", () => Object.assign(fake.tables.followUpTemplateCopy[0]!, { headerType: "LOCATION" })],
    ["the WhatsApp template has a LOCATION header (0060), the copy says nothing", () => Object.assign(fake.tables.whatsAppTemplate[0]!, { headerType: "LOCATION", headerLocation: { latitude: 13, longitude: 80, name: "Shop", address: "Chennai" } })],
    ["the WhatsApp template has an IMAGE header", () => Object.assign(fake.tables.whatsAppTemplate[0]!, { headerType: "IMAGE" })],
    ["the WhatsApp template has a VIDEO header", () => Object.assign(fake.tables.whatsAppTemplate[0]!, { headerType: "VIDEO" })],
    ["the WhatsApp template has a DOCUMENT header", () => Object.assign(fake.tables.whatsAppTemplate[0]!, { headerType: "DOCUMENT" })],
    ["Meta says the header has a {{variable}} (TEXT)", () => void (env.metaHeader = "TEXT")],
    ["Meta says the header is LOCATION", () => void (env.metaHeader = "LOCATION")],
    ["the copy's header is a TEXT variable", () => Object.assign(fake.tables.followUpTemplateCopy[0]!, { headerType: "TEXT" })],
  ];
  it.each(cases)("%s", async (_name, mutate) => {
    void _name;
    const lead = await leadThenOn("+919876500001", "TX-KOT", mutate);
    for (let i = 0; i < 3; i++) {
      advance(MIN);
      await tick();
    }
    expect(env.batches).toEqual([]);
    expect(autoSends()).toEqual([]);
    expect(autoOf("+919876500001")).toMatchObject({ state: "review", code: "header_template" });
    expect(lead).toMatchObject({ status: "needs_review" });
    expect(lead.reason).toMatch(/never sent by Full auto/);
  });

  it("a static TEXT header (no variable) is not a header parameter: sent", async () => {
    const lead = await leadThenOn("+919876500001", "TX-KOT", () => {
      Object.assign(fake.tables.whatsAppTemplate[0]!, { headerType: "TEXT" });
    });
    expect(lead).toMatchObject({ status: "sending", sentVia: "auto" });
  });
});

/* ================================================================== waits */

describe("waits: sending hours, caps, gap", () => {
  it("outside the sending hours: waits for the next window, then sent", async () => {
    at(new Date("2026-12-11T21:30:00+05:30"));
    await chooseFullAuto();
    await industryAuto(true);
    await testModeOff();
    await calls(["+919876500001", "TX-KOT"]);
    expect(autoOf("+919876500001")).toMatchObject({ state: "waiting", code: "outside_window", waitUntil: new Date("2026-12-12T09:00:00+05:30") });
    expect(leadOf("+919876500001").status).toBe("new");
    at(new Date("2026-12-12T09:00:30+05:30"));
    await tick();
    expect(leadOf("+919876500001")).toMatchObject({ status: "sending", sentVia: "auto" });
  });

  it("one send per tick, then the random gap; the auto daily cap then waits until tomorrow", async () => {
    await chooseFullAuto();
    await industryAuto(true);
    await testModeOff();
    expect((await call("PUT", `${IL}/auto/settings`, "ADMIN", { autoDailyCap: 2 })).status).toBe(200);
    await calls(["+919876500001", "TX-KOT"], ["+919876500002", "TX-KOT"], ["+919876500004", "TX-KOT"]);
    expect(env.batches).toHaveLength(1); // one per tick
    advance(15 * SEC);
    await tick();
    expect(env.batches).toHaveLength(1);
    expect(autoOf("+919876500002")).toMatchObject({ state: "waiting", code: "gap" });
    advance(10 * SEC);
    await tick();
    expect(env.batches).toHaveLength(2);
    advance(MIN);
    await tick();
    expect(env.batches).toHaveLength(2);
    expect(autoOf("+919876500004")).toMatchObject({ state: "waiting", code: "cap_reached", waitUntil: new Date("2026-12-12T00:00:00+05:30") });
  });

  it("the TOTAL daily cap (manual + auto, never above Meta's limit) also holds Full auto back", async () => {
    await chooseFullAuto();
    await industryAuto(true);
    await testModeOff();
    settings({ dailyCap: 1 });
    fake.seed("interestedLeadSend", { leadId: "someone", attempt: 1, via: "manual", templateId: "x", status: "sent" });
    await calls(["+919876500001", "TX-KOT"]);
    expect(env.batches).toEqual([]);
    expect(autoOf("+919876500001")).toMatchObject({ state: "waiting", code: "cap_reached" });
    expect(autoOf("+919876500001")!.reason).toMatch(/total cap/);
  });
});

/* ================================================================== late and changed claims */

describe("a waiting lead is never sent late or against a changed setting (it stays New for a person)", () => {
  async function waitingOutsideHours() {
    at(new Date("2026-12-11T21:30:00+05:30"));
    await chooseFullAuto();
    await industryAuto(true);
    await testModeOff();
    await calls(["+919876500001", "TX-KOT"]);
    expect(autoOf("+919876500001")).toMatchObject({ state: "waiting", code: "outside_window" });
  }

  it("the worker was down past 36 hours: not sent, the lead stays New", async () => {
    await waitingOutsideHours();
    at(new Date("2026-12-13T10:00:00+05:30"));
    await tick();
    expect(env.batches).toEqual([]);
    expect(autoOf("+919876500001")).toMatchObject({ state: "review", code: "expired" });
    expect(leadOf("+919876500001")).toMatchObject({ status: "new", sentVia: null });
  });

  it("Full auto switched off and chosen again meanwhile: the older waiting lead is not sent", async () => {
    await waitingOutsideHours();
    expect((await call("PUT", `${IL}/mode`, "ADMIN", { mode: "review_first" })).status).toBe(200);
    advance(MIN);
    await chooseFullAuto();
    at(new Date("2026-12-12T09:00:30+05:30"));
    await tick();
    expect(env.batches).toEqual([]);
    expect(autoOf("+919876500001")).toMatchObject({ state: "review", code: "expired" });
    expect(leadOf("+919876500001")).toMatchObject({ status: "new", sentVia: null });
  });

  it("its industry's auto-send switched off meanwhile (another still on): not sent, the lead stays New", async () => {
    await waitingOutsideHours();
    Object.assign(fake.tables.followUpIndustry.find((i) => i.name === "Real estate")!, { autoSend: true });
    await industryAuto(false);
    at(new Date("2026-12-12T09:00:30+05:30"));
    await tick();
    expect(env.batches).toEqual([]);
    expect(autoOf("+919876500001")).toMatchObject({ state: "review", code: "industry_auto_off" });
    expect(leadOf("+919876500001")).toMatchObject({ status: "new", sentVia: null });
  });

  it("a person sends it while it waits: Full auto leaves it alone", async () => {
    await waitingOutsideHours();
    Object.assign(leadOf("+919876500001"), { status: "sending", sentVia: "manual" });
    at(new Date("2026-12-12T09:00:30+05:30"));
    await tick();
    expect(env.batches).toEqual([]);
    expect(autoOf("+919876500001")).toMatchObject({ state: "review", reason: "A person handled this lead meanwhile" });
    expect(leadOf("+919876500001")).toMatchObject({ status: "sending", sentVia: "manual" });
  });

  it("no industry switched on: Meta's quality rating is not even read", async () => {
    env.quality = "RED";
    await chooseFullAuto();
    await testModeOff();
    await calls(["+919876500001", "TX-KOT"]);
    expect(settingsRow().pausedAt).toBeNull();
    expect(events("auto_paused")).toEqual([]);
    expect(fake.tables.interestedLeadAuto).toEqual([]);
  });
});

/* ================================================================== kill switch, the manual button's verdict */

describe("Stop all now and a pause halt Full auto at once, even in the middle of a send", () => {
  it.each([
    ["Stop all now", () => call("POST", `${IL}/stop-all`, "ADMIN", {}), /Not sent: Full auto was stopped/],
    ["a pause", () => call("POST", `${IL}/auto/pause`, "ADMIN", { reason: "checking" }), /Not sent: Full auto is paused \(Paused by an admin: checking\)/],
  ])("%s pressed after the tick began, before the message is queued: nothing queued, the lead is a person's again", async (_n, press, reason) => {
    void _n;
    const lead = await leadThenOn("+919876500001", "TX-KOT", () => {
      env.dncHook = async () => void (await press());
    });
    expect(env.batches).toEqual([]);
    expect(lead).toMatchObject({ status: "needs_review", sentVia: null, sendAttempts: 0 });
    expect(lead.reason).toMatch(reason);
    expect(autoOf("+919876500001")).toMatchObject({ state: "review", code: "stopped" });
    expect(autoSends()).toEqual([expect.objectContaining({ status: "cancelled" })]);
    advance(10 * MIN);
    await tick();
    expect(env.batches).toEqual([]);
  });

  it("Stop all now pressed while the message is being queued: it is cancelled while it still waits", async () => {
    const lead = await leadThenOn("+919876500001", "TX-KOT", () => {
      env.batchHook = async () => void (await call("POST", `${IL}/stop-all`, "ADMIN", {}));
    });
    expect(env.batches).toHaveLength(1);
    expect(fake.tables.whatsAppSend.every((w) => w.status === "CANCELLED")).toBe(true);
    expect(lead).toMatchObject({ status: "needs_review" });
    expect(lead.reason).toMatch(/Not sent: Full auto was stopped/);
    expect(autoOf("+919876500001")).toMatchObject({ state: "review", code: "stopped" });
    expect(settingsRow().mode).toBe("review_first");
  });
});

describe("the manual WhatsApp button's own verdict (the same evaluate())", () => {
  it("a lead the button would refuse is never auto-sent: Needs review with the button's reason", async () => {
    const lead = await leadThenOn("+919876500001", "TX-KOT", (l) => void Object.assign(l, { sendAttempts: 2 }));
    expect(env.batches).toEqual([]);
    expect(autoOf("+919876500001")).toMatchObject({ state: "review", code: "send_blocked" });
    expect(lead).toMatchObject({ status: "needs_review", reason: "Full auto: Already tried 2 times: not sent again." });
  });
});

/* ================================================================== auto-pause */

describe("auto-pause", () => {
  it.each(["YELLOW", "RED"])("quality %s → paused (logged, banner), nothing sent; only an admin resumes", async (rating) => {
    env.quality = rating;
    await chooseFullAuto();
    await industryAuto(true);
    await testModeOff();
    await calls(["+919876500001", "TX-KOT"]);
    expect(env.batches).toEqual([]);
    expect(settingsRow()).toMatchObject({ pausedReason: `WhatsApp quality rating is ${rating}`, pausedByEmail: null });
    expect(events("auto_paused")).toHaveLength(1);
    expect((await call("GET", `${IL}/config`, "EDITOR")).data.paused).toBe(true);
    expect((await call("POST", `${IL}/auto/resume`, "EDITOR")).status).toBe(403);
    env.quality = "GREEN";
    const r = await call("POST", `${IL}/auto/resume`, "ADMIN");
    expect(r.status).toBe(200);
    expect(r.data.paused).toBeNull();
    expect(events("auto_resumed")).toEqual([expect.objectContaining({ userEmail: "admin@test" })]);
    advance(MIN);
    await tick();
    expect(env.batches).toHaveLength(1);
  });

  it.each([
    ["Meta errors", () => void (env.qualityError = "Meta down")],
    ["no rating", () => void (env.quality = null)],
    ["UNKNOWN", () => void (env.quality = "UNKNOWN")],
  ])("quality unreadable (%s) → nothing sent, NOT paused; sent once it reads GREEN", async (_n, set) => {
    void _n;
    set();
    await chooseFullAuto();
    await industryAuto(true);
    await testModeOff();
    const t = await calls(["+919876500001", "TX-KOT"]);
    expect(t.autoHeld).toMatch(/quality rating can't be read/);
    expect(env.batches).toEqual([]);
    expect(settingsRow().pausedAt).toBeNull();
    expect(leadOf("+919876500001").status).toBe("new");
    env.quality = "GREEN";
    env.qualityError = null;
    advance(6 * MIN); // the rating is read at most every 5 minutes
    await tick();
    expect(env.batches).toHaveLength(1);
  });

  const autoSend = (o: Record<string, unknown>) => fake.seed("interestedLeadSend", { leadId: `x${Math.random()}`, attempt: 1, via: "auto", templateId: ids.tpl, status: "sent", ...o });

  it("opt-outs: never judged below 30 auto messages in 24 h; from 30, above the setting (3%) → paused", async () => {
    await chooseFullAuto();
    await industryAuto(true);
    advance(SEC);
    for (let i = 0; i < 29; i++) autoSend(i < 10 ? { optedOutAt: new Date() } : {});
    await tick();
    expect(settingsRow().pausedAt).toBeNull(); // 10 of 29 opted out, but fewer than 30 sent
    autoSend({});
    await tick();
    expect(settingsRow().pausedReason).toMatch(/^Opt-out rate 33\.3% \(10 of 30 auto messages/);
  });

  it("30 auto messages with an opt-out share AT the setting are fine; one more opt-out pauses", async () => {
    await chooseFullAuto();
    await industryAuto(true);
    settings({ optOutPausePct: 10 });
    advance(SEC);
    for (let i = 0; i < 30; i++) autoSend(i < 3 ? { optedOutAt: new Date() } : {});
    await tick();
    expect(settingsRow().pausedAt).toBeNull(); // exactly 10%
    fake.tables.interestedLeadSend.find((x) => !x.optedOutAt)!.optedOutAt = new Date();
    await tick();
    expect(settingsRow().pausedAt).not.toBeNull();
  });

  it("N auto failures in a row → paused; the pause cancels ONLY Full auto's waiting message (a person's, bulk send, AI call follow-ups untouched)", async () => {
    await chooseFullAuto();
    await industryAuto(true);
    await allow("+919876500001");
    // Other features' work, waiting: a bulk send and an AI call follow-up.
    const bulkBatch = fake.seed("whatsAppSendBatch", { templateId: "tpl-other", total: 1 });
    const bulk = fake.seed("whatsAppSend", { batchId: bulkBatch.id, templateId: "tpl-other", phone: "919800000000", status: "QUEUED" });
    const followUp = fake.seed("aiCallFollowup", { status: "PENDING_APPROVAL" });
    await calls(["+919876500001", "TX-KOT"], ["+919876500002", "TX-KOT"]);
    advance(30 * SEC); // one send per tick, then the gap
    await tick();
    expect(leadOf("+919876500001")).toMatchObject({ status: "sending", sentVia: "auto" });
    expect(autoOf("+919876500002")).toMatchObject({ state: "test_skipped" });
    // A person sends the other lead (manual path; its number is on the test list by now, 0067).
    await allow("+919876500001", "+919876500002");
    expect((await call("POST", `${C}/leads/${leadOf("+919876500002").id}/send`, "ADMIN", {})).status).toBe(200);
    for (let i = 0; i < 3; i++) autoSend({ status: "failed" });
    advance(MIN);
    await tick();
    expect(settingsRow().pausedReason).toBe("The last 3 auto messages all failed");
    const autoWs = fake.tables.whatsAppSend.find((w) => w.phone === "919876500001")!;
    const manualWs = fake.tables.whatsAppSend.find((w) => w.phone === "919876500002")!;
    expect(autoWs.status).toBe("CANCELLED");
    expect(leadOf("+919876500001")).toMatchObject({ status: "needs_review" });
    expect(manualWs.status).toBe("QUEUED");
    expect(leadOf("+919876500002")).toMatchObject({ status: "sending", sentVia: "manual" });
    expect(fake.tables.whatsAppSend.find((w) => w.id === bulk.id)!.status).toBe("QUEUED");
    expect(fake.tables.aiCallFollowup.find((f) => f.id === followUp.id)).toMatchObject({ status: "PENDING_APPROVAL" });
    // Resumed: the failures before the resume no longer count.
    expect((await call("POST", `${IL}/auto/resume`, "ADMIN")).status).toBe(200);
    advance(MIN);
    await tick();
    expect(settingsRow().pausedAt).toBeNull();
  });

  it("a template of an auto industry no longer approved in Meta → paused, the copy marked, nothing sent", async () => {
    await chooseFullAuto();
    await industryAuto(true);
    await testModeOff();
    env.approved = new Set();
    await calls(["+919876500001", "TX-KOT"]);
    expect(env.batches).toEqual([]);
    expect(settingsRow().pausedReason).toMatch(/Template “Menu” is no longer approved in Meta/);
    expect(fake.tables.followUpTemplateCopy[0]).toMatchObject({ approvalStatus: "not_approved" });
  });

  it("an admin pauses by hand (editor can't); Stop all now still works as before", async () => {
    await chooseFullAuto();
    await industryAuto(true);
    await testModeOff();
    expect((await call("POST", `${IL}/auto/pause`, "EDITOR", {})).status).toBe(403);
    expect((await call("POST", `${IL}/auto/pause`, "ADMIN", { reason: "checking" })).status).toBe(200);
    expect(settingsRow()).toMatchObject({ pausedReason: "Paused by an admin: checking", pausedByEmail: "admin@test" });
    await calls(["+919876500001", "TX-KOT"]);
    expect(env.batches).toEqual([]);
    expect((await call("POST", `${IL}/auto/resume`, "ADMIN")).status).toBe(200);
    const stop = await call("POST", `${IL}/stop-all`, "ADMIN");
    expect(stop.data.mode).toBe("review_first");
    advance(MIN);
    await tick();
    expect(env.batches).toEqual([]);
  });
});

/* ================================================================== retries */

describe("retries", () => {
  it("the queue refuses once: retried once a minute later, then sent", async () => {
    env.refuse = 1;
    await chooseFullAuto();
    await industryAuto(true);
    await testModeOff();
    await calls(["+919876500001", "TX-KOT"]);
    expect(autoOf("+919876500001")).toMatchObject({ state: "waiting", code: "queue_refused", attempts: 1 });
    expect(leadOf("+919876500001")).toMatchObject({ status: "new", sentVia: null, sendAttempts: 1 });
    advance(61 * SEC);
    await tick();
    expect(leadOf("+919876500001")).toMatchObject({ status: "sending", sentVia: "auto", sendAttempts: 2 });
    expect(autoOf("+919876500001")).toMatchObject({ state: "sent" });
    expect(env.batches).toHaveLength(1);
  });

  it("the queue refuses twice: failed, logged, never tried again", async () => {
    env.refuse = 5;
    await chooseFullAuto();
    await industryAuto(true);
    await testModeOff();
    await calls(["+919876500001", "TX-KOT"]);
    advance(61 * SEC);
    await tick();
    expect(autoOf("+919876500001")).toMatchObject({ state: "failed", attempts: 2 });
    expect(leadOf("+919876500001")).toMatchObject({ status: "failed" });
    expect(events("auto_failed")).toHaveLength(1);
    advance(5 * MIN);
    await tick();
    expect(env.refuse).toBe(3);
  });

  it("Meta failed the message: never retried by Full auto", async () => {
    await chooseFullAuto();
    await industryAuto(true);
    await testModeOff();
    await calls(["+919876500001", "TX-KOT"]);
    Object.assign(fake.tables.whatsAppSend[0]!, { status: "FAILED", error: "Meta: 131026", errorCode: "131026" });
    advance(MIN);
    await tick();
    expect(leadOf("+919876500001").status).toBe("failed");
    for (let i = 0; i < 3; i++) {
      advance(5 * MIN);
      await tick();
    }
    expect(env.batches).toHaveLength(1);
  });
});

/* ================================================================== Shadow = Full auto */

describe("Shadow predicts Full auto (same function, 0.85 floor, extended rules)", () => {
  async function run(mode: "shadow" | "full_auto") {
    reset();
    settings({ confidenceThreshold: 0.7 });
    await industryAuto(true);
    await testModeOff();
    if (mode === "shadow") expect((await call("PUT", `${IL}/mode`, "ADMIN", { mode: "shadow" })).status).toBe(200);
    else await chooseFullAuto();
    await calls(["+919876500001", "TX-KOT"], ["+919876500002", "TX-LOW"], ["+919876500003", "TX-NONE"]);
    for (let i = 0; i < 2; i++) {
      advance(30 * SEC); // Full auto: one send per tick, then the gap
      await tick();
    }
    const out: Record<string, string> = {};
    for (const p of ["+919876500001", "+919876500002", "+919876500003"]) {
      if (mode === "shadow") {
        const d = fake.tables.interestedLeadShadow.find((r) => r.leadId === leadOf(p).id)!;
        out[p] = d.decision === "would_send" ? "send" : `review:${d.code}`;
        expect(d.threshold).toBe(0.85);
      } else {
        const row = autoOf(p);
        out[p] = row?.state === "sent" ? "send" : row ? `review:${row.code}` : leadOf(p).status === "needs_review" ? "never picked (Needs review)" : "?";
      }
    }
    return out;
  }
  it("the same three calls: the same verdicts", async () => {
    const shadow = await run("shadow");
    const auto = await run("full_auto");
    expect(shadow).toEqual({ "+919876500001": "send", "+919876500002": "review:low_confidence", "+919876500003": "review:no_industry" });
    // No industry: Full auto never picks it (matching left it in Needs review) — the same outcome: a person decides.
    expect(auto).toEqual({ "+919876500001": "send", "+919876500002": "review:low_confidence", "+919876500003": "never picked (Needs review)" });
    const isSend = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === "send"]));
    expect(isSend(auto)).toEqual(isSend(shadow));
  });
});

/* ================================================================== the Auto-sent tab */

describe("the Auto-sent review tab", () => {
  async function twoLeads() {
    await chooseFullAuto();
    await industryAuto(true);
    await allow("+919876500001");
    await calls(["+919876500001", "TX-KOT"], ["+919876500002", "TX-KOT"]);
    advance(30 * SEC); // one send per tick, then the gap
    await tick();
  }

  it("lists what Full auto decided; the number masked for an editor (list and CSV), full for an admin", async () => {
    await twoLeads();
    const ed = (await call("GET", `${IL}/auto`, "EDITOR")).data;
    expect(ed.total).toBe(2);
    expect(ed.items.map((i: any) => i.state).sort()).toEqual(["sent", "test_skipped"]);
    for (const i of ed.items) expect(i.phone).toMatch(/\*/);
    expect(ed.summary.today).toMatchObject({ sent: 1, testSkipped: 1 });
    const ad = (await call("GET", `${IL}/auto?state=sent`, "ADMIN")).data;
    expect(ad.items).toEqual([expect.objectContaining({ phone: "+919876500001", industry: "Restaurant", template: "Menu", state: "sent", sendStatus: "queued" })]);
    const csv = (await call("GET", `${IL}/auto.csv`, "EDITOR")).data as string;
    expect(csv.split("\r\n")[0]).toMatch(/^claimedAt,state,code/);
    expect(csv).not.toContain("9876500001");
    expect((await call("GET", `${IL}/auto.csv`, "ADMIN")).data).toContain("+919876500001");
    expect((await call("GET", `${IL}/auto?state=bogus`, "ADMIN")).status).toBe(400);
  });

  it("feedback: Good, Wrong lead (the existing flag + opt-out list), Add to opt-out; only on a sent row", async () => {
    await twoLeads();
    const sent = fake.tables.interestedLeadAuto.find((r) => r.state === "sent")!;
    const skipped = fake.tables.interestedLeadAuto.find((r) => r.state === "test_skipped")!;
    expect((await call("POST", `${IL}/auto/${skipped.id}/feedback`, "EDITOR", { feedback: "good" })).status).toBe(409);
    expect((await call("POST", `${IL}/auto/${sent.id}/feedback`, "EDITOR", { feedback: "great" })).status).toBe(400);
    const good = await call("POST", `${IL}/auto/${sent.id}/feedback`, "EDITOR", { feedback: "good" });
    expect(good.status).toBe(200);
    expect(good.data.phone).toMatch(/\*/);
    expect(sent.feedback ?? fake.tables.interestedLeadAuto.find((r) => r.id === sent.id)!.feedback).toBe("good");
    const wrong = await call("POST", `${IL}/auto/${sent.id}/feedback`, "ADMIN", { feedback: "wrong_lead" });
    expect(wrong.status).toBe(200);
    expect(leadOf("+919876500001").wrongLeadAt).not.toBeNull();
    expect(fake.tables.interestedLeadSuppression).toEqual([expect.objectContaining({ phone: "919876500001", reason: "wrong_lead" })]);
    expect(events("auto_feedback").map((e) => e.newValue)).toEqual(["good", "wrong_lead"]);
  });

  it("feedback Add to opt-out: the number on the opt-out list (reason Opted out), and it counts toward the opt-out pause", async () => {
    await twoLeads();
    // The message went out (a waiting one would be cancelled by the opt-out, as before Phase D).
    Object.assign(fake.tables.whatsAppSend.find((w) => w.phone === "919876500001")!, { status: "DELIVERED", sentAt: new Date(), deliveredAt: new Date() });
    advance(SEC);
    await tick();
    const sent = fake.tables.interestedLeadAuto.find((r) => r.state === "sent")!;
    expect((await call("POST", `${IL}/auto/${sent.id}/feedback`, "ADMIN", { feedback: "opted_out" })).status).toBe(200);
    expect(fake.tables.interestedLeadSuppression).toEqual([expect.objectContaining({ phone: "919876500001", reason: "opted_out" })]);
    expect(fake.tables.interestedLeadAuto.find((r) => r.id === sent.id)).toMatchObject({ feedback: "opted_out", feedbackByEmail: "admin@test" });
    // With 29 more auto messages (30 in all), this one opt-out is 3.3% > 3% → paused.
    for (let i = 0; i < 29; i++) fake.seed("interestedLeadSend", { leadId: `x${i}`, attempt: 1, via: "auto", templateId: ids.tpl, status: "sent" });
    advance(MIN);
    const t = await tick();
    expect(t.autoHeld).toMatch(/^Paused: Opt-out rate 3\.3% \(1 of 30/);
    expect(settingsRow().pausedReason).toMatch(/^Opt-out rate 3\.3% \(1 of 30/);
  });
});

/* ================================================================== settings */

describe("Full auto settings and the industry switch", () => {
  it("admin only; the allowlist is validated (E.164, at most 20) and logged masked; test mode off needs a confirmation", async () => {
    settings();
    expect((await call("PUT", `${IL}/auto/settings`, "EDITOR", { testMode: false, confirmTestModeOff: true })).status).toBe(403);
    expect((await call("PUT", `${IL}/auto/settings`, "ADMIN", { testAllowlist: ["not a number"] })).status).toBe(400);
    const many = Array.from({ length: 21 }, (_, i) => `+9198765${String(10000 + i)}`);
    expect((await call("PUT", `${IL}/auto/settings`, "ADMIN", { testAllowlist: many })).data.error).toMatch(/At most 20/);
    const ok = await call("PUT", `${IL}/auto/settings`, "ADMIN", { testAllowlist: ["+91 98765 00001", "919876500001", "+919876500002"] });
    expect(ok.status).toBe(200);
    expect(ok.data.testAllowlist).toEqual(["+919876500001", "+919876500002"]);
    const logged = fake.tables.interestedLeadEvent.filter((e) => e.type === "setting_changed");
    expect(JSON.stringify(logged)).not.toContain("9876500001");
    const noConfirm = await call("PUT", `${IL}/auto/settings`, "ADMIN", { testMode: false });
    expect(noConfirm.status).toBe(400);
    expect(noConfirm.data.error).toMatch(/Confirm turning test mode off/);
    expect(settingsRow().testMode).toBe(true);
    expect((await call("PUT", `${IL}/auto/settings`, "ADMIN", { testMode: false, confirmTestModeOff: true })).data.testMode).toBe(false);
    expect(events("test_mode_changed")).toEqual([expect.objectContaining({ oldValue: "on", newValue: "off", userEmail: "admin@test" })]);
  });

  it("the auto daily cap: 1 to 200, and never above WhatsApp's messaging limit", async () => {
    settings();
    for (const bad of [0, 201, 2.5]) expect((await call("PUT", `${IL}/auto/settings`, "ADMIN", { autoDailyCap: bad })).status).toBe(400);
    (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps({ ...(await currentDeps()), messagingLimitTier: async () => "TIER_50" });
    expect((await call("PUT", `${IL}/auto/settings`, "ADMIN", { autoDailyCap: 60 })).data.error).toMatch(/messaging limit \(50/);
    expect((await call("PUT", `${IL}/auto/settings`, "ADMIN", { autoDailyCap: 40 })).data.autoDailyCap).toBe(40);
    await installDeps();
  });

  it("the industry switch: admin only, default off, logged; shown in the catalogue", async () => {
    settings();
    expect((await call("PATCH", `${C}/industries/${ids.rest}`, "EDITOR", { autoSend: true })).status).toBe(403);
    expect((await call("GET", `${C}/catalog`, "ADMIN")).data.industries.map((i: any) => i.autoSend)).toEqual([false, false]);
    await industryAuto(true);
    expect((await call("GET", `${C}/catalog`, "ADMIN")).data.industries.find((i: any) => i.id === ids.rest).autoSend).toBe(true);
    expect(fake.tables.interestedLeadEvent.filter((e) => e.type === "industry_changed")).toEqual([
      expect.objectContaining({ oldValue: "Restaurant: auto off", newValue: "Restaurant: auto on", userEmail: "admin@test" }),
    ]);
  });
});

async function currentDeps() {
  const d = (await import("../src/domain/interestedLeads/deps.js")).deps();
  return { ...d };
}
