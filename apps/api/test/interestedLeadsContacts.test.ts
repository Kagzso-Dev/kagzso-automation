import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fakePrismaInterestedLeads.js";

// Interested leads, PHASE 2a (migration 0054), end to end over HTTP on an in-memory Prisma:
//   - a qualified lead (interested + verified consent evidence + confidence ≥ threshold), or one a person approves, is
//     moved to WhatsApp Contacts: ONE contact per number (created only when none exists), an existing contact never
//     changed, and an "Interested: <field>" tag with the call date, language and call id
//   - nobody on the do-not-contact lists, the opt-out list or already opted out is added or tagged
//   - the opt-out list: no lead for a listed number, no tag, no send (every path), its waiting message cancelled
//   - "Add to opt-out" and "Wrong lead" (ADMIN and EDITOR); Wrong lead = the false-positive flag
//   - the false-positive and opt-out rates, measured from those flags
//   - WhatsApp Contacts: tag badges and the tag filter; without tags (or without the migration) the list is as before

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

type Who = "ADMIN" | "EDITOR" | "VIEWER";
let testSeq = 0;
const token = (who: Who) => jwt.sign({ sub: `u2a-${who}-${testSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);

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
const ANSWERS: Record<string, unknown> = {
  "TX-YES": { interested: true, whatsapp_consent: true, confidence: 0.93, field: "Restaurant", evidence: "I run a restaurant", consent_lines: yes("TX-YES") },
  "TX-HOSP": { interested: true, whatsapp_consent: true, confidence: 0.9, field: "Hospital", evidence: "for our hospital", consent_lines: yes("TX-HOSP") },
  "TX-LOW": { interested: true, whatsapp_consent: true, confidence: 0.6, field: "Restaurant", evidence: "maybe", consent_lines: yes("TX-LOW") },
  "TX-FAKE": { interested: true, whatsapp_consent: true, confidence: 0.95, field: "Restaurant", evidence: "ok", consent_lines: ["Customer: Sure, WhatsApp me the brochure"] },
  "TX-NOCONSENT": { interested: true, whatsapp_consent: false, confidence: 0.95, field: "Restaurant", evidence: "call me", consent_lines: [] },
};
const env = vi.hoisted(() => ({ dnc: new Set<string>(), approved: new Set<string>() }));
const generate = vi.fn(async (prompt: string) => {
  const key = Object.keys(ANSWERS).find((k) => prompt.includes(k));
  return key ? { industry_confidence: 0.95, ...(ANSWERS[key] as object) } : { interested: false, whatsapp_consent: false, confidence: 0.9, field: null, evidence: "", consent_lines: [] };
});
const sendBatches: { templateId: string; phone: string | null | undefined }[] = [];

async function installDeps() {
  const { setInterestedLeadsDeps } = await import("../src/domain/interestedLeads/deps.js");
  setInterestedLeadsDeps({
    generate,
    templateStatus: async (id) => ({ approved: env.approved.has(id), detail: env.approved.has(id) ? "APPROVED" : "PENDING" }),
    messagingLimitTier: async () => "TIER_250",
    doNotCallPhones: async () => env.dnc,
    businessFor: async () => null,
    createSendBatch: async (templateId, r) => {
      sendBatches.push({ templateId, phone: r.phone });
      const batch = fake.seed("whatsAppSendBatch", { templateId, minDelaySec: 0, maxDelaySec: 0, total: 1 });
      fake.seed("whatsAppSend", { batchId: batch.id, templateId, phone: r.phone, status: "QUEUED" });
      return batch.id;
    },
    rand: () => 0,
  });
  // Call follow-ups (Phase C): sends go through template COPIES and the separate sender (same batch + QUEUED message).
  const { setCatalogDeps } = await import("../src/domain/callFollowups/catalog.js");
  setCatalogDeps({ templateCheck: async (id) => ({ checked: true, approved: env.approved.has(id), detail: env.approved.has(id) ? "APPROVED" : "PENDING", headerType: null }) });
  const { setFollowUpDeps } = await import("../src/domain/callFollowups/deps.js");
  setFollowUpDeps({
    agentForCall: async () => null,
    createBatch: async (m) => {
      sendBatches.push({ templateId: m.templateId, phone: m.phone });
      const batch = fake.seed("whatsAppSendBatch", { templateId: m.templateId, minDelaySec: 0, maxDelaySec: 0, total: 1 });
      fake.seed("whatsAppSend", { batchId: batch.id, templateId: m.templateId, phone: m.phone, status: "QUEUED" });
      return batch.id;
    },
  });
}

/** Phase C: the industry template COPIES that replace Settings' old map (as after the one-time conversion). */
function seedCopies(map: Record<string, string>) {
  for (const [industry, templateId] of Object.entries(map)) {
    const ind = fake.tables.followUpIndustry.find((i) => i.name === industry)!;
    const t = fake.tables.whatsAppTemplate.find((x) => x.id === templateId)!;
    fake.seed("followUpTemplateCopy", {
      name: t.name,
      kind: "industry",
      industryId: ind.id,
      language: "en",
      sourceTemplateId: t.id,
      metaTemplateName: t.providerTemplateName,
      metaLanguageCode: t.languageCode,
      body: t.body,
      placeholders: t.variables,
      approvalAtCopy: "approved",
      approvalStatus: "approved",
      placeholderMap: { first_name: "contact.first_name" },
    });
  }
  const st = fake.tables.interestedLeadSettings.find((r) => r.id === "default");
  if (st) st.templateMapConvertedAt = new Date();
  else fake.seed("interestedLeadSettings", { id: "default", templateMapConvertedAt: new Date(), testMode: false });
}

function worker(to: "SENT" | "READ") {
  const now = new Date();
  for (const s of fake.tables.whatsAppSend) {
    if (s.status !== "QUEUED") continue;
    s.status = to;
    s.sentAt ??= now;
    if (to === "READ") Object.assign(s, { deliveredAt: now, readAt: now });
  }
}

/* ------------------------------------------------------------------ helpers */

const at = (d: Date) => vi.setSystemTime(d);
const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
let tickFn: (now?: Date) => Promise<any>;
let resetEngine: () => void;
let resetStore: () => void;
const tick = async () => {
  resetEngine();
  return tickFn(new Date());
};

let callSeq = 0;
function seedCall(o: { phone: string; name?: string; tx: string; runId?: string }) {
  callSeq++;
  return fake.seed("aiCallLog", {
    runId: o.runId ?? "run-en",
    position: callSeq,
    phone: o.phone,
    customerName: o.name ?? `Customer ${callSeq}`,
    status: "COMPLETED",
    outcome: "interested",
    providerCallId: `plivo-${callSeq}`,
    transcript: ["Agent: Hello, this is Nila from Kagzso.", `Customer: I want a website ${o.tx}`, QUESTION, `Customer: ${o.tx} yes please, send it on WhatsApp`].join("\n"),
    startedAt: new Date(Date.now() - 2 * MIN),
    endedAt: new Date(Date.now() + MIN),
  }) as unknown as { id: string; providerCallId: string; startedAt: Date };
}
/** Seed the calls, let them settle, read and analyse them. */
async function calls(...list: Parameters<typeof seedCall>[0][]) {
  const logs = list.map(seedCall);
  advance(4 * MIN);
  await tick();
  return logs;
}

const SETTINGS = {
  confidenceThreshold: 0.85,
  dailyCap: 50,
  gapMinSec: 20,
  gapMaxSec: 60,
  startTime: "09:00",
  endTime: "21:00",
  timezone: "Asia/Kolkata",
  fields: ["Restaurant", "Hospital", "School"],
  templateMap: { Restaurant: { en: "tpl-rest" }, Hospital: { en: "tpl-hosp" } },
  optOutPausePct: 3,
  failurePauseCount: 3,
  shadowMinDays: 7,
  shadowMinDecisions: 50,
};
async function setup(mode: "review_first" | "shadow" = "review_first") {
  // the industries are the fields (0055); Phase D: their auto-send on, so Shadow's verdict is about the opt-out rule
  for (const name of SETTINGS.fields) fake.seed("followUpIndustry", { name, autoSend: true });
  seedCopies({ Restaurant: "tpl-rest", Hospital: "tpl-hosp" });
  expect((await call("PUT", `${B}/settings`, "ADMIN", SETTINGS)).status).toBe(200);
  expect((await call("PUT", `${B}/mode`, "ADMIN", { mode })).status).toBe(200);
}

const leads = () => fake.tables.interestedLead;
const leadsOf = (phone: string) => leads().filter((l) => l.phone === phone);
const leadOf = (phone: string) => leadsOf(phone)[0]!;
const contactsOf = (digits: string) => fake.tables.whatsAppContact.filter((c) => c.phone === digits);
const tagsOf = (digits: string) => fake.tables.whatsAppContactTag.filter((t) => t.phone === digits);
const suppressionOf = (digits: string) => fake.tables.interestedLeadSuppression.find((s) => s.phone === digits);

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOON_IST);
  delete process.env.ENABLE_WHATSAPP_SCHEDULE;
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
  (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps();
  (await import("../src/domain/callFollowups/catalog.js")).setCatalogDeps();
  (await import("../src/domain/callFollowups/deps.js")).setFollowUpDeps();
});
beforeEach(() => {
  testSeq++;
  fake.reset();
  resetStore();
  at(NOON_IST);
  env.dnc = new Set();
  env.approved = new Set(["tpl-rest", "tpl-hosp"]);
  generate.mockClear();
  sendBatches.length = 0;
  outbound.mockClear();
  globalThis.fetch = outbound as unknown as typeof fetch;
  fake.seed("whatsAppTemplate", { id: "tpl-rest", name: "Restaurant details", providerTemplateName: "restaurant_details", languageCode: "en" });
  fake.seed("whatsAppTemplate", { id: "tpl-hosp", name: "Hospital details", providerTemplateName: "hospital_details", languageCode: "en" });
  fake.seed("aiCallRunFlow", { runId: "run-ta", flowVersion: { flow: { language: "ta" } } });
});
afterEach(() => {
  // No network. WhatsApp contacts are only ever CREATED (never updated or deleted); other existing tables only as in
  // Phase 1 (cancelling this feature's own waiting message).
  expect(outbound).not.toHaveBeenCalled();
  expect(fake.foreignWrites().filter((w) => !["whatsAppSend.updateMany", "whatsAppSendBatch.updateMany", "whatsAppContact.create"].includes(w))).toEqual([]);
  globalThis.fetch = realFetch;
});

/* ================================================================== 1 + 2: move to WhatsApp Contacts, the tag */

describe("move to WhatsApp Contacts", () => {
  it("a qualified lead creates the contact once per number, with the tag (field, call date, language, call id)", async () => {
    await setup();
    const [first] = await calls({ phone: "+919876500001", name: "Ravi Kumar", tx: "TX-YES" });
    expect(contactsOf("919876500001")).toHaveLength(1);
    expect(contactsOf("919876500001")[0]).toMatchObject({ firstName: "Ravi", lastName: "Kumar", status: "ACTIVE", businessName: null });
    const lead = leadOf("+919876500001");
    expect(lead).toMatchObject({ qualifiedBy: "ai", contactResult: "created", contactId: contactsOf("919876500001")[0].id, status: "new" });
    expect(tagsOf("919876500001")).toEqual([
      expect.objectContaining({ label: "Interested: Restaurant", field: "Restaurant", callLanguage: "en", sourceCallId: first.providerCallId, leadId: lead.id, createdByEmail: null }),
    ]);
    expect(tagsOf("919876500001")[0].callDate).toEqual(first.startedAt);

    // A second call from the same number (same field), and one with another field: still ONE contact.
    advance(10 * MIN);
    const [second] = await calls({ phone: "+919876500001", name: "Someone Else", tx: "TX-YES" });
    advance(10 * MIN);
    await calls({ phone: "+919876500001", tx: "TX-HOSP" });
    expect(contactsOf("919876500001")).toHaveLength(1);
    expect(contactsOf("919876500001")[0]).toMatchObject({ firstName: "Ravi", lastName: "Kumar" }); // never renamed
    expect(leadsOf("+919876500001").map((l) => l.contactResult)).toEqual(["created", "existing", "existing"]);
    const tags = tagsOf("919876500001").sort((a, b) => a.label.localeCompare(b.label));
    expect(tags.map((t) => t.label)).toEqual(["Interested: Hospital", "Interested: Restaurant"]);
    expect(tags[1]).toMatchObject({ sourceCallId: second.providerCallId }); // the newer call refreshed it
    expect(fake.writes.filter((w) => w === "whatsAppContact.create")).toHaveLength(1);
    expect(sendBatches).toEqual([]); // moving is not sending
  });

  it("never overwrites an existing contact's name, business, status or archive", async () => {
    await setup();
    const before = fake.seed("whatsAppContact", {
      phone: "919876500002",
      firstName: "Asha",
      lastName: null,
      businessName: "Asha Stores",
      status: "PAUSED",
      archivedAt: new Date("2026-12-01T00:00:00Z"),
      archiveReason: "sent",
    });
    const snapshot = { ...before };
    await calls({ phone: "+919876500002", name: "Ravi Kumar", tx: "TX-YES" });
    expect(contactsOf("919876500002")).toEqual([snapshot]);
    expect(leadOf("+919876500002")).toMatchObject({ contactResult: "existing", contactId: before.id });
    expect(tagsOf("919876500002").map((t) => t.label)).toEqual(["Interested: Restaurant"]);
    expect(fake.writes.filter((w) => w.startsWith("whatsAppContact."))).toEqual([]);
  });

  it("not qualified (confidence below the threshold, no evidence, no consent) → not moved until a person approves", async () => {
    await setup();
    await calls({ phone: "+919876500003", tx: "TX-LOW" }, { phone: "+919876500004", tx: "TX-FAKE" }, { phone: "+919876500005", tx: "TX-NOCONSENT" });
    expect(fake.tables.whatsAppContact).toEqual([]);
    expect(fake.tables.whatsAppContactTag).toEqual([]);
    expect(leadOf("+919876500003")).toMatchObject({ status: "new", qualifiedAt: null, contactResult: null });
    expect(leadOf("+919876500004")).toMatchObject({ status: "needs_review", qualifiedAt: null });

    // Approve: ADMIN only.
    expect((await call("POST", `${B}/leads/${leadOf("+919876500003").id}/approve`, "EDITOR", {})).status).toBe(403);
    const low = await call("POST", `${B}/leads/${leadOf("+919876500003").id}/approve`, "ADMIN", {});
    expect(low.status, JSON.stringify(low.data)).toBe(200);
    expect(low.data).toMatchObject({ qualifiedBy: "person", contact: { result: "created" } });
    expect(tagsOf("919876500003")[0]).toMatchObject({ label: "Interested: Restaurant", createdByEmail: "admin@test" });

    // Needs review without evidence: a person must tick the customer's line first.
    const id = leadOf("+919876500004").id;
    const none = await call("POST", `${B}/leads/${id}/approve`, "ADMIN", {});
    expect(none.status).toBe(400);
    expect(none.data.error).toMatch(/No consent evidence/);
    const lines = (await call("GET", `${B}/leads/${id}/transcript`)).data.lines as { index: number; speaker: string }[];
    const customer = lines.filter((l) => l.speaker === "customer").at(-1)!.index;
    const ok = await call("POST", `${B}/leads/${id}/approve`, "ADMIN", { consentLines: [customer], consentConfirmed: true });
    expect(ok.status, JSON.stringify(ok.data)).toBe(200);
    expect(leadOf("+919876500004")).toMatchObject({ status: "new", qualifiedBy: "person", consentSource: "person", contactResult: "created" });

    // The AI's NO can't be overridden.
    const no = await call("POST", `${B}/leads/${leadOf("+919876500005").id}/approve`, "ADMIN", { consentLines: [customer], consentConfirmed: true });
    expect(no.status).toBe(400);
    expect(contactsOf("919876500005")).toEqual([]);
    expect(sendBatches).toEqual([]);
  });

  it("a person's Send template also moves a lead the AI did not qualify", async () => {
    await setup();
    await calls({ phone: "+919876500006", tx: "TX-LOW" });
    const r = await call("POST", `${B}/leads/${leadOf("+919876500006").id}/send`, "ADMIN", {});
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(leadOf("+919876500006")).toMatchObject({ status: "sending", qualifiedBy: "person", contactResult: "created" });
  });

  it("never adds anyone on the do-not-contact lists (no lead at all) or already opted out", async () => {
    await setup();
    env.dnc = new Set(["+919876500007"]);
    fake.seed("whatsAppContact", { phone: "919876500008", firstName: "Gone", status: "UNSUBSCRIBED" });
    fake.seed("whatsAppContact", { phone: "919876500009", firstName: "Blocked", status: "BLOCKED" });
    await calls({ phone: "+919876500007", tx: "TX-YES" }, { phone: "+919876500008", tx: "TX-YES" }, { phone: "+919876500009", tx: "TX-YES" });
    expect(contactsOf("919876500007")).toEqual([]);
    expect(fake.tables.whatsAppContactTag).toEqual([]);
    expect(leadsOf("+919876500007")).toEqual([]); // the do-not-contact lists: never even a lead (Phase A)
    expect(leadOf("+919876500008")).toMatchObject({ contactResult: "skipped", contactNote: "WhatsApp contact is unsubscribed (opted out)" });
    expect(leadOf("+919876500009")).toMatchObject({ contactResult: "skipped", contactNote: "WhatsApp contact is blocked (opted out)" });
    expect(fake.tables.whatsAppContact.find((c) => c.phone === "919876500008")).toMatchObject({ status: "UNSUBSCRIBED", firstName: "Gone" });
  });

  it("Off reads no call and moves nothing; Shadow moves real leads too (and still sends nothing)", async () => {
    await calls({ phone: "+919876500010", tx: "TX-YES" });
    expect(leads()).toEqual([]);
    await setup("shadow");
    await calls({ phone: "+919876500010", tx: "TX-YES" });
    expect(leadOf("+919876500010")).toMatchObject({ contactResult: "created" });
    expect(sendBatches).toEqual([]);
  });
});

/* ================================================================== 3: opt-out / suppression list */

describe("the opt-out list", () => {
  it("Add to opt-out (EDITOR too): the number's open leads closed, tag removed, contact kept; no lead, tag or send after", async () => {
    await setup();
    await calls({ phone: "+919876500011", tx: "TX-YES" }, { phone: "+919876500011", tx: "TX-HOSP" });
    expect(tagsOf("919876500011")).toHaveLength(2);
    const id = leadsOf("+919876500011")[0].id;
    expect((await call("POST", `${B}/leads/${id}/opt-out`, "VIEWER", {})).status).toBe(403);
    const r = await call("POST", `${B}/leads/${id}/opt-out`, "EDITOR", { note: "asked on the phone" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ added: true, reason: "opted_out", phone: "919876500011" });
    expect(suppressionOf("919876500011")).toMatchObject({ reason: "opted_out", leadId: id, note: "asked on the phone", addedByEmail: "editor@test" });
    expect(leadsOf("+919876500011").map((l) => l.status)).toEqual(["dismissed", "dismissed"]);
    expect(leadsOf("+919876500011")[1].reason).toBe("On the Interested leads opt-out list (Opted out)");
    expect(tagsOf("919876500011")).toEqual([]);
    expect(contactsOf("919876500011")).toHaveLength(1); // never deleted

    // Listed once: a second add keeps the first reason.
    const again = await call("POST", `${B}/leads/${id}/opt-out`, "ADMIN", { reason: "do_not_contact" });
    expect(again.data).toMatchObject({ added: false, reason: "opted_out" });

    // A new call from that number never becomes a lead (so no tag and no send).
    advance(10 * MIN);
    await calls({ phone: "+919876500011", tx: "TX-YES" });
    expect(leadsOf("+919876500011")).toHaveLength(2);
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("every send path refuses a listed number: Send template, Approve, and Shadow's would-send", async () => {
    await setup("shadow");
    await calls({ phone: "+919876500012", tx: "TX-YES" }, { phone: "+919876500013", tx: "TX-LOW" });
    // Listed directly (as if by another lead), while these leads are still open.
    fake.seed("interestedLeadSuppression", { phone: "919876500012", reason: "do_not_contact" });
    fake.seed("interestedLeadSuppression", { phone: "919876500013", reason: "do_not_contact" });
    const send = await call("POST", `${B}/leads/${leadOf("+919876500012").id}/send`, "ADMIN", {});
    expect(send.status).toBe(409);
    expect(send.data.error).toBe("Not sent: On the Interested leads opt-out list (Do not contact).");
    const approve = await call("POST", `${B}/leads/${leadOf("+919876500013").id}/approve`, "ADMIN", {});
    expect(approve.status).toBe(409);
    expect(contactsOf("919876500013")).toEqual([]);

    // Shadow: the Full auto rules see the list too (a fresh lead for a listed number, made as if before the listing).
    const lead = fake.seed("interestedLead", { callLogId: "log-x", phone: "+919876500014", waPhone: "919876500014", callDate: new Date(), status: "analysing" });
    fake.seed("aiCallLog", { id: "log-x", runId: "run-en", phone: "+919876500014", transcript: `Customer: TX-YES\n${QUESTION}\nCustomer: TX-YES yes please, send it on WhatsApp`, endedAt: new Date() });
    fake.seed("interestedLeadSuppression", { phone: "919876500014", reason: "opted_out" });
    await tick();
    const decision = fake.tables.interestedLeadShadow.find((d) => d.leadId === lead.id);
    expect(decision).toMatchObject({ decision: "would_review" });
    expect(decision!.reason).toMatch(/opt-out list/);
    expect(sendBatches).toEqual([]);
  });

  it("a message still waiting in the queue is cancelled when its number is listed", async () => {
    await setup();
    await calls({ phone: "+919876500015", tx: "TX-YES" });
    const id = leadOf("+919876500015").id;
    expect((await call("POST", `${B}/leads/${id}/send`, "ADMIN", {})).status).toBe(200);
    expect(fake.tables.whatsAppSend[0].status).toBe("QUEUED");
    expect((await call("POST", `${B}/leads/${id}/opt-out`, "EDITOR", {})).status).toBe(200);
    expect(fake.tables.whatsAppSend[0].status).toBe("CANCELLED");
    expect(leadOf("+919876500015")).toMatchObject({ status: "dismissed" });
    expect(fake.tables.interestedLeadSend[0]).toMatchObject({ status: "cancelled" });
  });

  it("an opt-out reply after a message puts the number on the list automatically", async () => {
    await setup();
    await calls({ phone: "+919876500016", tx: "TX-YES" });
    const id = leadOf("+919876500016").id;
    expect((await call("POST", `${B}/leads/${id}/send`, "ADMIN", {})).status).toBe(200);
    worker("READ");
    advance(MIN);
    fake.seed("whatsAppInboundMessage", { phone: "919876500016", body: "STOP", sentAt: new Date() });
    advance(MIN);
    await tick();
    expect(leadOf("+919876500016")).toMatchObject({ status: "sent", result: "opted_out" });
    expect(suppressionOf("919876500016")).toMatchObject({ reason: "opted_out", addedByEmail: null, leadId: id });
    expect(tagsOf("919876500016")).toEqual([]);
  });
});

/* ================================================================== 3 + 4: Wrong lead, and the measured rates */

describe("Wrong lead and the measured rates", () => {
  it("Wrong lead: the flag, the number on the list as wrong_lead, the tag removed; flagged once", async () => {
    await setup();
    await calls({ phone: "+919876500017", tx: "TX-YES" });
    const id = leadOf("+919876500017").id;
    const r = await call("POST", `${B}/leads/${id}/wrong-lead`, "EDITOR", { note: "they sell cars" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(leadOf("+919876500017")).toMatchObject({ wrongLeadByEmail: "editor@test", status: "dismissed", reason: "On the Interested leads opt-out list (Wrong lead)" });
    expect(leadOf("+919876500017").wrongLeadAt).toBeInstanceOf(Date);
    expect(suppressionOf("919876500017")).toMatchObject({ reason: "wrong_lead", note: "they sell cars" });
    expect(tagsOf("919876500017")).toEqual([]);
    expect(contactsOf("919876500017")).toHaveLength(1);
    expect((await call("POST", `${B}/leads/${id}/wrong-lead`, "ADMIN", {})).status).toBe(409);
    const list = await call("GET", `${B}/leads?tab=all`, "EDITOR");
    expect(list.data.items[0]).toMatchObject({ wrongLead: { byEmail: "editor@test" }, suppressed: "wrong_lead", qualifiedBy: "ai", contact: { result: "created" } });
    expect(fake.tables.interestedLeadEvent.map((e) => e.type)).toEqual(expect.arrayContaining(["contact_added", "wrong_lead", "suppressed"]));
  });

  it("false-positive rate = Wrong lead flags on leads the AI qualified; opt-out rate = opted-out of the leads sent", async () => {
    await setup();
    await calls(
      { phone: "+919876500021", tx: "TX-YES" },
      { phone: "+919876500022", tx: "TX-YES" },
      { phone: "+919876500023", tx: "TX-HOSP" },
      { phone: "+919876500024", tx: "TX-YES" },
      { phone: "+919876500025", tx: "TX-LOW" },
    );
    // 4 qualified by the AI; the 5th approved by a person (not counted in the AI's false positives).
    expect((await call("POST", `${B}/leads/${leadOf("+919876500025").id}/approve`, "ADMIN", {})).status).toBe(200);
    expect((await call("POST", `${B}/leads/${leadOf("+919876500024").id}/wrong-lead`, "EDITOR", {})).status).toBe(200);
    expect((await call("POST", `${B}/leads/${leadOf("+919876500025").id}/wrong-lead`, "EDITOR", {})).status).toBe(200);

    // Send three; one replies STOP, one is added to the opt-out list by a person afterwards.
    for (const p of ["+919876500021", "+919876500022", "+919876500023"]) expect((await call("POST", `${B}/leads/${leadOf(p).id}/send`, "ADMIN", {})).status).toBe(200);
    worker("READ");
    advance(MIN);
    fake.seed("whatsAppInboundMessage", { phone: "919876500021", body: "Stop", sentAt: new Date() });
    advance(MIN);
    await tick();
    expect((await call("POST", `${B}/leads/${leadOf("+919876500022").id}/opt-out`, "EDITOR", {})).status).toBe(200);
    expect(leadOf("+919876500022")).toMatchObject({ status: "sent", result: "opted_out" });
    await tick(); // the result follow-up does not undo the opt-out
    expect(leadOf("+919876500022").result).toBe("opted_out");

    const s = (await call("GET", `${B}/settings`)).data;
    expect(s.falsePositive).toEqual({ rate: 0.25, wrongLead: 1, qualified: 4, wrongLeadAll: 2, measured: true });
    expect(s.optOut.optedOut).toBe(2);
    expect(s.optOut.sent).toBe(3);
    expect(s.optOut.rate).toBeCloseTo(2 / 3);
    expect(s.suppressed).toEqual({ total: 4, opted_out: 2, wrong_lead: 2, do_not_contact: 0 });
  });
});

/* ================================================================== WhatsApp Contacts: badges + filter */

describe("WhatsApp Contacts list", () => {
  it("shows the tag as a badge and filters by it; untagged contacts are listed exactly as before", async () => {
    await setup();
    fake.seed("whatsAppContact", { phone: "919800000001", firstName: "Plain" });
    await calls({ phone: "+919876500031", tx: "TX-YES" }, { phone: "+919876500032", tx: "TX-HOSP" });
    const all = await call("GET", "/api/whatsapp/contacts", "EDITOR");
    expect(all.status).toBe(200);
    expect(all.data.total).toBe(3);
    const plain = all.data.items.find((c: any) => c.phone === "919800000001");
    expect("tags" in plain).toBe(false);
    const rest = all.data.items.find((c: any) => c.phone === "919876500031");
    expect(rest.tags).toEqual([expect.objectContaining({ label: "Interested: Restaurant", field: "Restaurant", callLanguage: "en" })]);

    const filtered = await call("GET", `/api/whatsapp/contacts?tag=${encodeURIComponent("Interested: Hospital")}`, "EDITOR");
    expect(filtered.data.total).toBe(1);
    expect(filtered.data.items[0].phone).toBe("919876500032");
    const none = await call("GET", `/api/whatsapp/contacts?tag=${encodeURIComponent("Interested: School")}`, "EDITOR");
    expect(none.data).toMatchObject({ total: 0, items: [] });

    const labels = await call("GET", `${B}/contact-tags`, "VIEWER");
    expect(labels.status).toBe(200);
    expect(labels.data.items).toEqual([
      { label: "Interested: Hospital", count: 1 },
      { label: "Interested: Restaurant", count: 1 },
    ]);
  });

  it("without migration 0054 the contacts list still works, with no badges", async () => {
    fake.seed("whatsAppContact", { phone: "919800000002", firstName: "Plain" });
    fake.missing = true; // the feature's tables (tags included) are missing
    const r = await call("GET", "/api/whatsapp/contacts", "EDITOR");
    expect(r.status).toBe(200);
    expect(r.data.items).toHaveLength(1);
    expect("tags" in r.data.items[0]).toBe(false);
  });
});
