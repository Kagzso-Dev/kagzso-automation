import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fakePrismaInterestedLeads.js";

// Follow-ups by industry and Email follow-ups (migration 0063), over HTTP and the worker's tick, on the in-memory Prisma:
//   - the one rule that decides whether a call's industry is clear, and both comments
//   - Manual Check: an unclear industry is never sent by anything until a person chooses the industry or Generic
//   - WhatsApp: Send selected, Schedule, cancel, Auto ON / OFF;  Email: the same, with its own toggle and address rules
//   - nothing reaches a network, Meta, or the real send queues (all faked here)

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaInterestedLeads.js")).db }));

const realFetch = globalThis.fetch;
const outbound = vi.fn(async () => {
  throw new Error("Follow-up tests must not make network calls");
});

let server: Server;
let base = "";
const C = "/api/call-followups";
const IL = "/api/interested-leads";
const NOON_IST = new Date("2026-12-11T12:00:00+05:30");
const MIN = 60_000;

type Who = "ADMIN" | "EDITOR";
let testSeq = 0;
const token = (who: Who) => jwt.sign({ sub: `fbi-${who}-${testSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);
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
const ok = (key: string, o: Record<string, unknown>) => ({ interested: true, whatsapp_consent: true, confidence: 0.93, field: null, evidence: "keen", consent_lines: yes(key), ...o });
const ANSWERS: Record<string, unknown> = {
  "TX-KOT": ok("TX-KOT", { topic: "KOT billing", field: "Restaurant", stated_business: "biryani restaurant", call_summary: "Runs a biryani restaurant and wants KOT billing." }),
  "TX-FLAT": ok("TX-FLAT", { topic: "2BHK flat", field: "Real estate" }),
  "TX-PRICE": ok("TX-PRICE", { topic: "pricing", call_summary: "Asked only for the price." }),
  "TX-UNSURE": ok("TX-UNSURE", { topic: "KOT billing", field: "Restaurant", industry_confidence: 0.6 }),
  "TX-OTHER": ok("TX-OTHER", { topic: "pricing", stated_business: "goat farm" }),
  "TX-NOYES": { ...ok("TX-NOYES", { topic: "KOT billing", field: "Restaurant" }), whatsapp_consent: false, whatsapp_offered: true, consent_lines: [] },
  // The customer's "yes" answers another question, not the WhatsApp one; and a "don't contact me" the AI could not quote.
  "TX-UNTIED": ok("TX-UNTIED", { topic: "KOT billing", field: "Restaurant", consent_lines: ["Customer: I want details TX-UNTIED"] }),
  "TX-HEARD": ok("TX-HEARD", { topic: "pricing", stop_request: true, stop_lines: ["Customer: never message me"] }),
  "TX-HEARDKOT": ok("TX-HEARDKOT", { topic: "KOT billing", field: "Restaurant", stop_request: true, stop_lines: ["Customer: never message me"] }),
  // The AI left the quote out (null), or the consent lines.
  "TX-NOQUOTE": ok("TX-NOQUOTE", { topic: "KOT billing", field: "Restaurant", evidence: null }),
  "TX-NOLINES": ok("TX-NOLINES", { topic: "KOT billing", field: "Restaurant", consent_lines: null }),
  "TX-NOTINTNULL": { interested: false, whatsapp_consent: false, confidence: 0.95, field: null, evidence: null, consent_lines: null },
  "TX-NOTINT": { interested: false, whatsapp_consent: false, confidence: 0.95, field: "Restaurant", evidence: "no", consent_lines: [], industry_confidence: 0.95 },
};
const env = vi.hoisted(() => ({
  dnc: new Set<string>(),
  approved: new Set<string>(),
  metaDown: false,
  batches: [] as any[],
  /** Email: the Voicecall contact's saved address per phone, blocked contacts, and what the queue received. */
  emails: {} as Record<string, string | null>,
  suppressed: new Set<string>(),
  emailBatches: [] as { templateId: string; contactIds: string[] }[],
  emailQueueDown: false,
}));
const generate = vi.fn(async (prompt: string) => {
  const key = Object.keys(ANSWERS).sort((a, b) => b.length - a.length).find((k) => prompt.includes(k));
  return key ? { industry_confidence: 0.95, ...(ANSWERS[key] as object) } : { interested: false, whatsapp_consent: false, confidence: 0.9, field: null, evidence: "", consent_lines: [] };
});

async function installDeps() {
  (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps({
    generate,
    templateStatus: async () => {
      throw new Error("Phase C never asks the old template-map path");
    },
    messagingLimitTier: async () => "TIER_250",
    qualityRating: async () => "GREEN",
    doNotCallPhones: async () => env.dnc,
    businessFor: async () => null,
    createSendBatch: async () => {
      throw new Error("Phase C never uses the existing send path's batch creation");
    },
    rand: () => 0,
  });
  (await import("../src/domain/callFollowups/catalog.js")).setCatalogDeps({
    templateCheck: async (id) => {
      if (env.metaDown) return { checked: false, approved: false, detail: "Meta unreachable", headerType: null };
      return { checked: true, approved: env.approved.has(id), detail: env.approved.has(id) ? "APPROVED" : "PENDING", headerType: null };
    },
  });
  (await import("../src/domain/callFollowups/deps.js")).setFollowUpDeps({
    agentForCall: async () => null,
    // The separate sender, as far as the test can see it: one batch + one QUEUED message in the send log.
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
    domainAllowed: async () => true,
    contactFor: async (_lead, email) => (fake.tables.contact.find((c) => c.email === email) ?? fake.seed("contact", { email, firstName: "", lastName: "", customFields: {}, status: "ACTIVE" })).id,
    createBatch: async (templateId, contactIds) => {
      if (env.emailQueueDown) throw new Error("queue unavailable");
      env.emailBatches.push({ templateId, contactIds });
      return `eb-${env.emailBatches.length}`;
    },
  });
}

/* ------------------------------------------------------------------ helpers */

const at = (d: Date) => vi.setSystemTime(d);
const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
let tickFn: (now?: Date) => Promise<any>;
let resetEngine: () => void;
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
    transcript: ["Agent: வணக்கம், Kayal from Sea View.", `Customer: I want details ${tx}`, QUESTION, `Customer: ${tx} yes please, send it on WhatsApp`].join("\n"),
    startedAt: new Date(Date.now() - 2 * MIN),
    endedAt: new Date(Date.now() + MIN),
  });
}
/** The switch a Timeline entry or a row names, short: "auto_off", "industry_off:Restaurant", "test_mode". */
const skipOf = (x: { code: string; industry: string | null } | null) => (x ? { skip: [x.code, x.industry].filter(Boolean).join(":") } : {});
async function calls(...list: [string, string][]) {
  for (const [p, tx] of list) seedCall(p, tx);
  advance(4 * MIN);
  await tick();
}
const leadOf = (phone: string) => fake.tables.interestedLead.find((l) => l.phone === phone)!;

const ids = { re: "", rest: "", client: "", adyar: "", velachery: "", omr: "", reCopy: "", coCopy: "", restCopy: "" };
function seedCatalog() {
  const tpl = (id: string, body: string, variables: string[], name: string) =>
    fake.seed("whatsAppTemplate", { id, name, providerTemplateName: id.replace(/-/g, "_"), languageCode: "ta", body, variables });
  tpl("tpl-flat", "வணக்கம் {{first_name}}, {{title}} at {{location}}: {{photo}}", ["first_name", "title", "location", "photo"], "Flat details");
  tpl("tpl-co", "வணக்கம் {{first_name}}, Kagzso here", ["first_name"], "Company hello");
  ids.re = fake.seed("followUpIndustry", { name: "Real estate", keywords: ["flat", "villa", "2BHK"] }).id;
  ids.rest = fake.seed("followUpIndustry", { name: "Restaurant", keywords: ["KOT", "biryani"] }).id;
  ids.client = fake.seed("followUpClient", { industryId: ids.re, name: "Sea View Homes", agentIds: ["ag-kayal"] }).id;
  ids.adyar = fake.seed("followUpListing", { clientId: ids.client, title: "2BHK Adyar", location: "Adyar, Chennai", price: "₹95L", photoUrls: ["https://cdn.example.com/adyar.jpg"] }).id;
  ids.velachery = fake.seed("followUpListing", { clientId: ids.client, title: "3BHK Velachery", location: "Velachery", price: "1.4 Cr", photoUrls: [] }).id;
  ids.omr = fake.seed("followUpListing", { clientId: ids.client, title: "1BHK OMR", location: "OMR", price: "60L", photoUrls: ["https://cdn.example.com/omr.jpg"] }).id;
  const copy = (templateId: string, o: Record<string, unknown>) => {
    const t = fake.tables.whatsAppTemplate.find((x) => x.id === templateId)!;
    return fake.seed("followUpTemplateCopy", {
      name: t.name,
      language: "ta",
      sourceTemplateId: t.id,
      metaTemplateName: t.providerTemplateName,
      metaLanguageCode: t.languageCode,
      body: t.body,
      placeholders: t.variables,
      approvalAtCopy: "approved",
      approvalStatus: "approved",
      ...o,
    }).id;
  };
  ids.reCopy = copy("tpl-flat", {
    kind: "industry",
    industryId: ids.re,
    placeholderMap: { first_name: "contact.first_name", title: "listing.title", location: "listing.location", photo: "listing.photo_url" },
  });
  ids.coCopy = copy("tpl-co", { kind: "company", placeholderMap: { first_name: "contact.first_name" } });
}
function settings(o: Record<string, unknown> = {}) {
  const st = fake.tables.interestedLeadSettings.find((r) => r.id === "default");
  if (st) Object.assign(st, o);
  else fake.seed("interestedLeadSettings", { id: "default", templateMapConvertedAt: new Date(), ...o });
}
/** Test mode is OFF here: 0067 made it hold a person's send too (its own tests: interestedLeadsStages.test.ts). */
async function reviewFirst() {
  settings({ testMode: false });
  expect((await call("PUT", `${IL}/mode`, "ADMIN", { mode: "review_first" })).status).toBe(200);
}
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOON_IST);
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const engine = await import("../src/domain/interestedLeads/engine.js");
  tickFn = engine.interestedLeadsTick;
  const { resetEmailTick } = await import("../src/domain/emailFollowups/tick.js");
  resetEngine = () => {
    engine.resetEngineState();
    resetEmailTick();
  };
  await installDeps();
});
afterAll(async () => {
  server?.close();
  vi.useRealTimers();
  (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps();
  (await import("../src/domain/callFollowups/catalog.js")).setCatalogDeps();
  (await import("../src/domain/callFollowups/deps.js")).setFollowUpDeps();
  (await import("../src/domain/emailFollowups/deps.js")).setEmailFollowupDeps();
});
beforeEach(async () => {
  testSeq++;
  fake.reset();
  (await import("../src/domain/interestedLeads/store.js")).resetStoreState();
  at(NOON_IST);
  env.dnc = new Set();
  env.approved = new Set(["tpl-flat", "tpl-co"]);
  env.metaDown = false;
  env.batches = [];
  env.emails = {};
  env.suppressed = new Set();
  env.emailBatches = [];
  env.emailQueueDown = false;
  (await import("../src/domain/callFollowups/catalog.js")).resetPendingCopies();
  (await import("../src/domain/interestedLeads/autoSend.js")).resetAutoState();
  generate.mockClear();
  outbound.mockClear();
  globalThis.fetch = outbound as unknown as typeof fetch;
  fake.seed("aiCallRunFlow", { runId: "run-ta", flowVersion: { flow: { language: "ta" } } });
  fake.seed("aiAgent", { id: "ag-kayal", name: "Kayal", language: "ta" });
  seedCatalog();
});
afterEach(() => {
  expect(outbound).not.toHaveBeenCalled();
  // Existing tables: only a WhatsApp contact CREATED for a qualified lead (Phase 2a). The send log rows are written by
  // the sender (faked here); the WhatsApp templates are only read.
  expect(fake.foreignWrites().filter((w) => w !== "whatsAppContact.create")).toEqual([]);
  globalThis.fetch = realFetch;
});

/* ---- the email side */

const E = "/api/email-followups";
const tick1 = async (ms = 15_000) => {
  advance(ms);
  return tick();
};
const emailOf = (phone: string) => fake.tables.interestedLeadEmail.find((r) => r.leadId === leadOf(phone)?.id)!;
const settingsRow = () => fake.tables.interestedLeadSettings.find((r) => r.id === "default")!;
const tplEmail = (id: string, name: string) =>
  fake.seed("template", { id, name, subject: `${name} for {{first_name}}`, htmlBody: "<p>Hello {{first_name}}</p>", textBody: null, variables: ["first_name"], kind: "MARKETING", updatedAt: new Date() });
async function emailTemplates() {
  tplEmail("et-gen", "Generic mail");
  tplEmail("et-rest", "Restaurant mail");
  for (const [industryId, templateId] of [["", "et-gen"], [ids.rest, "et-rest"]] as const) {
    expect((await call("PUT", `${E}/templates`, "ADMIN", { industryId, language: "ta", templateId })).status).toBe(200);
    expect((await call("POST", `${E}/templates/approve`, "ADMIN", { industryId, language: "ta" })).status).toBe(200);
  }
}
const restCopy = () => fake.tables.followUpTemplateCopy.find((x) => x.id === "copy-rest")!;
async function restaurantCopy() {
  ids.restCopy = fake.seed("followUpTemplateCopy", { ...fake.tables.followUpTemplateCopy.find((x) => x.id === ids.coCopy), id: "copy-rest", name: "Menu", kind: "industry", industryId: ids.rest }).id;
}
/** The queue's own rows, as the email worker would leave them. */
function emailResult(phone: string, status: "SENT" | "FAILED", log?: string) {
  const r = emailOf(phone);
  const emailLogId = log ? fake.seed("emailLog", { contactId: r.contactId, status: log, idempotencyKey: `x:${phone}` }).id : null;
  fake.seed("manualSendBatchItem", { batchId: r.batchId, contactId: r.contactId, status, error: status === "FAILED" ? "SMTP refused" : null, sentAt: status === "SENT" ? new Date() : null, emailLogId });
}

const A = "+919876500001";
const B = "+919876500002";
const D = "+919876500003";
const digits = (p: string) => p.replace("+", "");

/* ================================================================== the shared verdict */

describe("is the industry clear? (one rule for both channels)", () => {
  const IND = [
    { id: "r", name: "Restaurant", keywords: ["KOT", "biryani"] },
    { id: "h", name: "Hospital", keywords: ["clinic", "doctor", "HMS"] },
  ];
  type In = { business?: string; stated?: string; topic?: string; aiField?: string; c: number | null };
  const judge = async (i: In) => {
    const { judgeIndustry } = await import("../src/domain/callFollowups/industry.js");
    const { matchIndustry } = await import("../src/domain/callFollowups/rules.js");
    return judgeIndustry({ match: matchIndustry(i, IND), stated: i.stated, topic: i.topic, aiField: i.aiField, industryConfidence: i.c }, IND);
  };

  it.each<[string, In, string]>([
    ["the customer named the business", { stated: "dental clinic", c: 0.9 }, "Industry: Hospital (90% sure). The customer said their business is dental clinic."],
    ["the AI's pick, sure enough", { aiField: "Restaurant", topic: "KOT", c: 0.85 }, "Industry: Restaurant (85% sure). The customer's words on the call match it."],
    ["the saved contact agrees", { business: "ABC Hospital", stated: "doctor", aiField: "Hospital", c: 0.95 }, "Industry: Hospital (95% sure). The customer said their business is doctor."],
  ])("clear: %s", async (_n, i, comment) => {
    expect(await judge(i)).toEqual({ confirmed: true, aiComment: comment });
  });

  it.each<[string, In, RegExp]>([
    ["nothing said", { c: 0.9 }, /did not say what kind of business/],
    ["only the product asked about", { topic: "HMS", c: 0.95 }, /asked about HMS, but did not say.*It suggests Hospital/],
    ["only the saved contact's name", { business: "ABC Hospital", c: 0.95 }, /did not say.*The saved contact suggests Hospital/],
    ["not sure enough", { aiField: "Restaurant", topic: "KOT", c: 0.84 }, /unclear.*only 84% sure/],
    ["no confidence given", { aiField: "Restaurant", c: null }, /unclear/],
    ["a business that is none of the industries", { stated: "goat farm", c: 0.95 }, /talking about goat farm kind of business, which is not one of your industries/],
    ["the call and the saved contact disagree", { business: "ABC Hospital", stated: "biryani shop", c: 0.95 }, /unclear\/wrong/],
    ["the business named and the AI's pick disagree", { stated: "clinic", aiField: "Restaurant", c: 0.95 }, /talking about clinic kind of business, but wants Restaurant/],
  ])("unclear: %s", async (_n, i, comment) => {
    const v = await judge(i);
    expect(v.confirmed).toBe(false);
    expect(v.aiComment).toMatch(comment);
    expect(v.aiComment).toMatch(/Please check the audio\.$/);
  });
});

/* ================================================================== WhatsApp: Manual Check, comments, numbers */

describe("WhatsApp: comments, number count and Manual Check", () => {
  it("a clear call: both comments, the industry and the run's total numbers are on the row", async () => {
    await reviewFirst();
    await restaurantCopy();
    fake.seed("aiCallRun", { id: "run-ta", total: 40 });
    await calls([A, "TX-KOT"]);
    const row = (await call("GET", `${IL}/leads?tab=leads&language=ta`, "EDITOR")).data.items[0];
    expect(row).toMatchObject({ industryName: "Restaurant", industryConfirmed: true, manualCheck: false, runTotal: 40, copyName: "Menu", transcriptComment: "Runs a biryani restaurant and wants KOT billing." });
    expect(row.aiComment).toMatch(/Industry: Restaurant \(95% sure\)/);
  });

  it.each([
    ["TX-PRICE", /did not say what kind of business/],
    ["TX-UNSURE", /only 60% sure/],
    ["TX-OTHER", /talking about goat farm kind of business/],
  ])("%s is unclear: Manual Check with the comment; a send, a bulk send and a schedule are all refused", async (tx, comment) => {
    await reviewFirst();
    await calls([A, tx]);
    const l = leadOf(A);
    expect(l).toMatchObject({ status: "needs_review", industryConfirmed: false });
    expect(l.aiComment).toMatch(comment);
    const row = (await call("GET", `${IL}/leads?tab=needs_review&language=ta`)).data.items[0];
    expect(row.manualCheck).toBe(true);
    expect((await call("POST", `${C}/leads/${l.id}/send`, "ADMIN", {})).data.details.code).toBe("industry_unconfirmed");
    for (const scheduledAt of [undefined, new Date(Date.now() + 2 * 60 * MIN).toISOString()]) {
      const r = await call("POST", `${C}/bulk-send`, "ADMIN", { items: [{ leadId: l.id }], scheduledAt });
      expect(r.data).toMatchObject({ accepted: 0, refused: 1, results: [{ id: l.id, ok: false, code: "industry_unconfirmed" }] });
    }
    expect(env.batches).toEqual([]);
  });

  it("the person chooses the industry: its template is loaded, the tag follows, nothing is sent until they click Send", async () => {
    await reviewFirst();
    await restaurantCopy();
    await calls([A, "TX-PRICE"]);
    const l = leadOf(A);
    const r = await call("POST", `${C}/leads/${l.id}/industry`, "ADMIN", { industryId: ids.rest });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(leadOf(A)).toMatchObject({ industryId: ids.rest, field: "Restaurant", matchedBy: "person", industryConfirmed: true, industryConfirmedByEmail: "admin@test", copyId: ids.restCopy, status: "new" });
    expect(fake.tables.whatsAppContactTag.map((t) => t.label)).toEqual(["Interested: Restaurant"]);
    await tick1();
    expect(env.batches).toEqual([]);
    expect((await call("POST", `${C}/leads/${l.id}/send`, "ADMIN", {})).status).toBe(200);
    expect(env.batches).toHaveLength(1);
  });

  it("choosing needs an admin, a real industry and a lead that is not scheduled", async () => {
    await reviewFirst();
    await calls([A, "TX-FLAT"]);
    const url = `${C}/leads/${leadOf(A).id}/industry`;
    expect((await call("POST", url, "EDITOR", { industryId: null })).status).toBe(403);
    expect((await call("POST", url, "ADMIN", {})).status).toBe(400);
    expect((await call("POST", url, "ADMIN", { industryId: "nope" })).status).toBe(404);
    await call("POST", `${C}/bulk-send`, "ADMIN", { items: [{ leadId: leadOf(A).id, copyId: ids.coCopy }], scheduledAt: new Date(Date.now() + 60 * MIN).toISOString() });
    expect(leadOf(A).status).toBe("scheduled");
    const r = await call("POST", url, "ADMIN", { industryId: null });
    expect(r.status).toBe(409);
    expect(r.data.error).toMatch(/cancel the schedule first/);
  });

  it("the industry dropdown: every industry, and whether its own template is approved", async () => {
    await restaurantCopy();
    restCopy().approvalStatus = "pending";
    const get = async () => (await call("GET", `${C}/industry-options?language=ta`, "EDITOR")).data.items;
    const before = await get();
    expect(before.find((x: any) => x.id === ids.rest)).toMatchObject({ approved: false });
    expect(before.find((x: any) => x.id === ids.re)).toMatchObject({ approved: true, copyId: ids.reCopy });
    restCopy().approvalStatus = "approved";
    expect((await get()).find((x: any) => x.id === ids.rest)).toMatchObject({ approved: true, copyId: ids.restCopy });
  });

  it("a template sent for approval is picked up by itself once Meta approves it", async () => {
    await reviewFirst();
    await restaurantCopy();
    Object.assign(restCopy(), { approvalStatus: "pending", sourceTemplateId: "tpl-flat" });
    env.approved.delete("tpl-flat");
    await tick1();
    expect(restCopy().approvalStatus).not.toBe("approved");
    env.approved.add("tpl-flat");
    await tick1(16 * MIN);
    expect(restCopy().approvalStatus).toBe("approved");
  });
});

/* ================================================================== WhatsApp: send selected, schedule */

describe("WhatsApp: Send selected and Schedule selected", () => {
  async function three() {
    await reviewFirst();
    await restaurantCopy();
    await calls([A, "TX-KOT"], [B, "TX-KOT"], [D, "TX-PRICE"]);
    return [A, B, D].map((p) => ({ leadId: leadOf(p).id }));
  }

  it("now: each row goes with its own template, one per tick with the gap; a Manual Check row is refused and stays", async () => {
    const items = await three();
    const r = await call("POST", `${C}/bulk-send`, "ADMIN", { items });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ accepted: 2, refused: 1 });
    expect(env.batches).toEqual([]);
    await tick1();
    expect(env.batches).toHaveLength(1);
    await tick1(1000); // inside the gap
    expect(env.batches).toHaveLength(1);
    await tick1(10 * MIN);
    await tick1(10 * MIN);
    expect(env.batches.map((b) => digits(b.phone)).sort()).toEqual([A, B].map(digits).sort());
    expect(leadOf(D).status).toBe("needs_review");
    expect(fake.tables.interestedLeadSend.map((x) => x.createdByEmail)).toEqual(["admin@test", "admin@test"]);
  });

  it("at a time: nothing before it, sent once after it", async () => {
    const [first] = await three();
    const when = new Date(Date.now() + 3 * 60 * MIN);
    const r = await call("POST", `${C}/bulk-send`, "ADMIN", { items: [first], scheduledAt: when.toISOString() });
    expect(r.data.accepted).toBe(1);
    expect(leadOf(A)).toMatchObject({ status: "scheduled", scheduledByEmail: "admin@test" });
    await tick1(2 * 60 * MIN);
    expect(env.batches).toEqual([]);
    await tick1(61 * MIN);
    await tick1(10 * MIN);
    expect(env.batches).toHaveLength(1);
    expect(["sending", "sent"]).toContain(leadOf(A).status);
  });

  it("cancelled: back to a person, never sent", async () => {
    const [first] = await three();
    await call("POST", `${C}/bulk-send`, "ADMIN", { items: [first], scheduledAt: new Date(Date.now() + 60 * MIN).toISOString() });
    expect((await call("POST", `${C}/cancel-schedule`, "ADMIN", { ids: [first!.leadId] })).data).toEqual({ cancelled: 1 });
    expect(leadOf(A)).toMatchObject({ status: "needs_review", scheduledAt: null });
    expect(leadOf(A).reason).toMatch(/Schedule cancelled by admin@test/);
    await tick1(2 * 60 * MIN);
    expect(env.batches).toEqual([]);
  });

  it("the customer opts out before the time: not sent, back with the reason", async () => {
    const [first] = await three();
    await call("POST", `${C}/bulk-send`, "ADMIN", { items: [first], scheduledAt: new Date(Date.now() + 60 * MIN).toISOString() });
    env.dnc.add(A);
    env.dnc.add(digits(A));
    await tick1(61 * MIN);
    expect(env.batches).toEqual([]);
    expect(leadOf(A).status).toBe("needs_review");
    expect(leadOf(A).reason).toMatch(/Not sent/);
  });

  it("Meta can't be reached: it waits and goes later; more than 36 hours late: back to a person", async () => {
    const [first, second] = await three();
    await call("POST", `${C}/bulk-send`, "ADMIN", { items: [first] });
    env.metaDown = true;
    await tick1();
    expect(leadOf(A).status).toBe("scheduled");
    env.metaDown = false;
    await tick1();
    expect(env.batches).toHaveLength(1);

    await call("POST", `${C}/bulk-send`, "ADMIN", { items: [second] });
    env.metaDown = true;
    await tick1(37 * 60 * MIN);
    expect(leadOf(B).status).toBe("needs_review");
    expect(leadOf(B).reason).toMatch(/waited too long/);
    expect(env.batches).toHaveLength(1);
  });

  it("refused: a past, too late or out-of-hours time, an editor, no rows, too many rows", async () => {
    const items = await three();
    const post = (scheduledAt: Date, who: Who = "ADMIN") => call("POST", `${C}/bulk-send`, who, { items, scheduledAt: scheduledAt.toISOString() });
    expect((await post(new Date(Date.now() - 60 * MIN))).data.error).toMatch(/future/);
    expect((await post(new Date("2026-12-12T03:00:00+05:30"))).data.error).toMatch(/go out only from/);
    expect((await post(new Date(Date.now() + 61 * 24 * 60 * MIN))).data.error).toMatch(/60 days/);
    expect((await post(new Date(Date.now() + 60 * MIN), "EDITOR")).status).toBe(403);
    expect((await call("POST", `${C}/bulk-send`, "ADMIN", { items: [] })).status).toBe(400);
    expect((await call("POST", `${C}/bulk-send`, "ADMIN", { items: Array.from({ length: 201 }, (_, i) => ({ leadId: `l${i}` })) })).status).toBe(400);
    expect(fake.tables.interestedLead.every((l) => l.status !== "scheduled")).toBe(true);
  });
});

/* ================================================================== WhatsApp: the auto button */

describe("WhatsApp: Auto ON and OFF", () => {
  async function auto(on: boolean) {
    process.env.INTERESTED_LEADS_FULL_AUTO_ENABLED = "true";
    settings();
    await restaurantCopy();
    expect((await call("PATCH", `${C}/industries/${ids.rest}`, "ADMIN", { autoSend: true })).status).toBe(200);
    expect((await call("PUT", `${IL}/auto/settings`, "ADMIN", { testMode: false, confirmTestModeOff: true })).status).toBe(200);
    const r = await call("PUT", `${IL}/mode`, "ADMIN", on ? { mode: "full_auto", overrideShadow: true, confirmRisks: true } : { mode: "review_first" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
  }
  afterEach(() => void delete process.env.INTERESTED_LEADS_FULL_AUTO_ENABLED);

  it("ON: the clear call goes by itself; the unclear one waits in Manual Check, also after a person chose its industry", async () => {
    await auto(true);
    await calls([A, "TX-KOT"], [B, "TX-UNSURE"]);
    for (let i = 0; i < 4; i++) await tick1(10 * MIN);
    expect(env.batches.map((b) => digits(b.phone))).toEqual([digits(A)]);
    expect(leadOf(B)).toMatchObject({ status: "needs_review", industryConfirmed: false });
    expect((await call("POST", `${C}/leads/${leadOf(B).id}/industry`, "ADMIN", { industryId: ids.rest })).status).toBe(200);
    for (let i = 0; i < 4; i++) await tick1(10 * MIN);
    expect(env.batches).toHaveLength(1);
    expect(leadOf(B)).toMatchObject({ status: "new", industryConfirmedByEmail: "admin@test" });
  });

  it("OFF: the clear call waits in the queue for a person", async () => {
    await auto(false);
    await calls([A, "TX-KOT"]);
    for (let i = 0; i < 4; i++) await tick1(10 * MIN);
    expect(env.batches).toEqual([]);
    expect(leadOf(A).status).toBe("new");
  });
});

/* ================================================================== Email */

describe("Email follow-ups", () => {
  async function ready(...list: [string, string][]) {
    await reviewFirst();
    await emailTemplates();
    for (const [p] of list) if (env.emails[p] === undefined) env.emails[p] = `c${p.slice(-1)}@example.com`;
    await calls(...list);
  }
  const list = async (tab = "leads") => (await call("GET", `${E}/leads?tab=${tab}`, "EDITOR")).data;
  async function autoOn(o: { testOff?: boolean } = { testOff: true }) {
    expect((await call("PATCH", `${C}/industries/${ids.rest}`, "ADMIN", { emailAutoSend: true })).status).toBe(200);
    if (o.testOff) expect((await call("PUT", `${E}/settings`, "ADMIN", { testMode: false, confirmTestModeOff: true })).status).toBe(200);
    const r = await call("PUT", `${E}/auto`, "ADMIN", { enabled: true, confirmRisks: true });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    await tick1();
  }

  it("starts OFF, in test mode, with a limit; turning on needs the risks ticked and an admin; WhatsApp's mode is untouched", async () => {
    await reviewFirst();
    expect((await call("GET", `${E}/config`, "EDITOR")).data).toMatchObject({ autoEnabled: false, testMode: true, dailyCap: 20, sentToday: 0, canEdit: false });
    expect((await call("PUT", `${E}/auto`, "ADMIN", { enabled: true })).status).toBe(400);
    expect((await call("PUT", `${E}/auto`, "EDITOR", { enabled: true, confirmRisks: true })).status).toBe(403);
    expect((await call("PUT", `${E}/auto`, "ADMIN", { enabled: true, confirmRisks: true })).status).toBe(200);
    expect(settingsRow()).toMatchObject({ emailAutoEnabled: true, mode: "review_first" });
    expect((await call("PUT", `${E}/settings`, "ADMIN", { testMode: false })).status).toBe(400);
  });

  it("the same industry and comments as WhatsApp; the industry's template, else Generic", async () => {
    await ready([A, "TX-KOT"], [B, "TX-FLAT"]);
    const items = (await list()).items;
    const by = (p: string) => items.find((i: any) => i.lead.id === leadOf(p).id);
    expect(by(A)).toMatchObject({ lead: { industryName: "Restaurant", manualCheck: false, transcriptComment: expect.stringMatching(/biryani/) }, email: { status: "new", address: "c1@example.com", templateName: "Restaurant mail", generic: false } });
    expect(by(B)).toMatchObject({ lead: { industryName: "Real estate" }, email: { status: "new", templateName: "Generic mail", generic: true } });
    const p = (await call("GET", `${E}/leads/${leadOf(A).id}/preview`)).data;
    expect(p).toMatchObject({ canSend: true, email: "c1@example.com" });
    expect(p.subject).toMatch(/^Restaurant mail for /);
  });

  it("a not-interested call is not on the page", async () => {
    await ready([A, "TX-NOTINT"]);
    expect((await list("all")).total).toBe(0);
  });

  it("Manual: sent at once through the queue, one batch per template, once only; then delivered", async () => {
    await ready([A, "TX-KOT"], [B, "TX-FLAT"], [D, "TX-PRICE"]);
    const leadIds = [A, B, D].map((p) => leadOf(p).id);
    const r = await call("POST", `${E}/send`, "ADMIN", { leadIds });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ accepted: 2, refused: 1 });
    expect(r.data.results.find((x: any) => x.id === leadOf(D).id)).toMatchObject({ ok: false, code: "industry_unconfirmed" });
    expect(env.emailBatches.map((b) => b.templateId).sort()).toEqual(["et-gen", "et-rest"]);
    expect((await call("POST", `${E}/send`, "ADMIN", { leadIds })).data.accepted).toBe(0);
    expect(env.emailBatches).toHaveLength(2);
    expect(emailOf(A)).toMatchObject({ status: "sending", sentVia: "manual", sentByEmail: "admin@test" });
    emailResult(A, "SENT", "DELIVERED");
    emailResult(B, "FAILED");
    await tick1(6 * MIN);
    expect(emailOf(A)).toMatchObject({ status: "sent", result: "delivered" });
    expect(emailOf(B)).toMatchObject({ status: "failed", reason: "SMTP refused" });
  });

  it("Scheduler: nothing before the time, sent once after it; cancelled ones never", async () => {
    await ready([A, "TX-KOT"], [B, "TX-KOT"]);
    const at2 = new Date(Date.now() + 2 * 60 * MIN).toISOString();
    expect((await call("POST", `${E}/send`, "ADMIN", { leadIds: [leadOf(A).id, leadOf(B).id], scheduledAt: at2 })).data.accepted).toBe(2);
    expect((await call("POST", `${E}/cancel-schedule`, "ADMIN", { leadIds: [leadOf(B).id] })).data).toEqual({ cancelled: 1 });
    await tick1(60 * MIN);
    expect(env.emailBatches).toEqual([]);
    await tick1(61 * MIN);
    await tick1();
    expect(env.emailBatches).toHaveLength(1);
    expect(emailOf(A).status).toBe("sending");
    expect(emailOf(B)).toMatchObject({ status: "manual_check", scheduledAt: null });
  });

  it("the customer unsubscribes before the time: not sent, Manual Check with the reason", async () => {
    await ready([A, "TX-KOT"]);
    const contact = fake.seed("contact", { email: "c1@example.com", firstName: "R", lastName: "", customFields: {}, status: "ACTIVE" });
    await call("POST", `${E}/send`, "ADMIN", { leadIds: [leadOf(A).id], scheduledAt: new Date(Date.now() + 60 * MIN).toISOString() });
    env.suppressed.add(contact.id);
    await tick1(61 * MIN);
    expect(env.emailBatches).toEqual([]);
    expect(emailOf(A).status).toBe("manual_check");
    expect(emailOf(A).reason).toMatch(/unsubscribed/);
  });

  it("no saved address: Manual Check; a person types one, then sends", async () => {
    env.emails[A] = null;
    await ready([A, "TX-KOT"]);
    expect((await list("manual_check")).items[0].email).toMatchObject({ status: "manual_check", reason: "No email address is saved for this customer.", address: null });
    const id = leadOf(A).id;
    expect((await call("PUT", `${E}/leads/${id}/address`, "ADMIN", { email: "nope" })).status).toBe(400);
    expect((await call("PUT", `${E}/leads/${id}/address`, "EDITOR", { email: "x@example.com" })).status).toBe(403);
    expect((await call("PUT", `${E}/leads/${id}/address`, "ADMIN", { email: " Ravi@Example.com " })).status).toBe(200);
    expect(emailOf(A)).toMatchObject({ status: "new", email: "ravi@example.com" });
    expect((await call("POST", `${E}/send`, "ADMIN", { leadIds: [id] })).data.accepted).toBe(1);
  });

  it("two customers with the same address get one email", async () => {
    env.emails[A] = env.emails[B] = "same@example.com";
    await ready([A, "TX-KOT"], [B, "TX-KOT"]);
    const r = await call("POST", `${E}/send`, "ADMIN", { leadIds: [leadOf(A).id, leadOf(B).id] });
    expect(r.data).toMatchObject({ accepted: 1, refused: 1 });
    expect(r.data.results.find((x: any) => !x.ok).code).toMatch(/^duplicate_(address|template)$/);
    expect(env.emailBatches).toHaveLength(1);
    // Scheduled together: the same.
    await calls(["+919876500007", "TX-FLAT"], ["+919876500008", "TX-FLAT"]);
    for (const p of ["+919876500007", "+919876500008"]) expect((await call("PUT", `${E}/leads/${leadOf(p).id}/address`, "ADMIN", { email: "two@example.com" })).status).toBe(200);
    const s = await call("POST", `${E}/send`, "ADMIN", { leadIds: ["+919876500007", "+919876500008"].map((p) => leadOf(p).id), scheduledAt: new Date(Date.now() + 60 * MIN).toISOString() });
    expect(s.data.results.find((x: any) => !x.ok).code).toBe("duplicate_address");
  });

  it("the queue refuses: the email is failed and says so, and can be sent again", async () => {
    await ready([A, "TX-KOT"]);
    env.emailQueueDown = true;
    const r = await call("POST", `${E}/send`, "ADMIN", { leadIds: [leadOf(A).id] });
    expect(r.data).toMatchObject({ accepted: 0, refused: 1 });
    expect(emailOf(A).status).toBe("failed");
    env.emailQueueDown = false;
    expect((await call("POST", `${E}/send`, "ADMIN", { leadIds: [leadOf(A).id] })).data.accepted).toBe(1);
  });

  it("templates: only approved ones are used, a change needs a new approval, Generic can't be removed", async () => {
    await ready([A, "TX-KOT"]);
    const rows = async () => (await call("GET", `${E}/templates?language=ta`, "EDITOR")).data.items;
    expect((await rows()).map((r: any) => [r.name, r.state])).toEqual([["Generic", "approved"], ["Real estate", null], ["Restaurant", "approved"]]);
    advance(MIN);
    fake.tables.template.find((t) => t.id === "et-rest")!.updatedAt = new Date();
    expect((await rows())[2].state).toBe("changed");
    expect((await list()).items[0].email).toMatchObject({ templateName: "Generic mail", generic: true });
    expect((await call("PUT", `${E}/templates`, "ADMIN", { industryId: "", language: "ta", templateId: null })).status).toBe(409);
    expect((await call("PUT", `${E}/templates`, "ADMIN", { industryId: ids.rest, language: "ta", templateId: null })).status).toBe(200);
    expect((await call("POST", `${E}/templates/approve`, "EDITOR", { industryId: "", language: "ta" })).status).toBe(403);
  });

  it("Unclear: Manual Check; choosing the industry opens the email, and automatic email still leaves it to the person", async () => {
    await ready();
    await autoOn();
    env.emails[A] = "c1@example.com";
    await calls([A, "TX-PRICE"]);
    expect(emailOf(A).status).toBe("manual_check");
    expect((await call("POST", `${C}/leads/${leadOf(A).id}/industry`, "ADMIN", { industryId: ids.rest })).status).toBe(200);
    for (let i = 0; i < 4; i++) await tick1(10 * MIN);
    expect(env.emailBatches).toEqual([]);
    expect(emailOf(A).status).toBe("new");
    expect((await call("POST", `${E}/send`, "ADMIN", { leadIds: [leadOf(A).id] })).data.accepted).toBe(1);
    expect(env.emailBatches[0]!.templateId).toBe("et-rest");
  });

  it("Auto ON: a clear call is emailed by itself, one at a time with the gap; WhatsApp stays in review; older calls are not sent", async () => {
    await ready([D, "TX-KOT"]); // already there before ON
    advance(MIN);
    await autoOn();
    Object.assign(env.emails, { [A]: "c1@example.com", [B]: "c2@example.com" });
    await calls([A, "TX-KOT"], [B, "TX-KOT"]);
    expect(env.emailBatches).toHaveLength(1);
    await tick1(1000);
    expect(env.emailBatches).toHaveLength(1);
    await tick1(10 * MIN);
    await tick1(10 * MIN);
    expect(env.emailBatches).toHaveLength(2);
    expect([A, B, D].map((p) => emailOf(p).sentVia)).toEqual(["auto", "auto", null]);
    expect(env.batches).toEqual([]);
    expect(leadOf(A).status).toBe("new");
  });

  it("Auto OFF: the call waits in the queue; nothing is sent", async () => {
    await ready([A, "TX-KOT"]);
    for (let i = 0; i < 4; i++) await tick1(10 * MIN);
    expect(env.emailBatches).toEqual([]);
    expect(emailOf(A).status).toBe("new");
  });

  it("Auto ON works while WhatsApp follow-ups are Off: calls from now on are read", async () => {
    settings({ mode: "off" });
    await emailTemplates();
    await autoOn();
    env.emails[A] = "c1@example.com";
    await calls([A, "TX-KOT"]);
    expect(env.emailBatches).toHaveLength(1);
    expect(env.batches).toEqual([]);
  });

  it("Auto ON keeps every safety rule: industry switch off, test mode, unsubscribed, daily limit, hours", async () => {
    await ready();
    await autoOn({ testOff: false });
    Object.assign(env.emails, { [A]: "c1@example.com", [B]: "c2@example.com", [D]: "c3@example.com" });
    await calls([A, "TX-KOT"], [B, "TX-FLAT"]);
    for (let i = 0; i < 3; i++) await tick1(10 * MIN);
    expect(env.emailBatches).toEqual([]);
    expect(emailOf(A)).toMatchObject({ status: "new", result: "test_skipped" });
    expect(emailOf(B)).toMatchObject({ status: "new", result: null }); // Real estate's switch is off

    expect((await call("PUT", `${E}/settings`, "ADMIN", { testMode: false, confirmTestModeOff: true, dailyCap: 1 })).status).toBe(200);
    env.suppressed.add(fake.seed("contact", { email: "c3@example.com", firstName: "D", lastName: "", customFields: {}, status: "ACTIVE" }).id);
    await calls([D, "TX-KOT"]);
    await tick1(10 * MIN);
    expect(env.emailBatches).toEqual([]);
    expect(emailOf(D).status).toBe("manual_check");

    Object.assign(env.emails, { "+919876500004": "c4@example.com", "+919876500005": "c5@example.com" });
    await calls(["+919876500004", "TX-KOT"], ["+919876500005", "TX-KOT"]);
    for (let i = 0; i < 3; i++) await tick1(10 * MIN);
    expect(env.emailBatches).toHaveLength(1); // the limit of 1 a day
    at(new Date("2026-12-12T03:00:00+05:30"));
    await tick();
    expect(env.emailBatches).toHaveLength(1); // a new day, but outside the hours
    at(new Date("2026-12-12T12:00:00+05:30"));
    await tick();
    expect(env.emailBatches).toHaveLength(2);
  });

  it("three automatic emails failing in a row turn it OFF", async () => {
    await ready();
    await autoOn();
    const phones = [1, 2, 3, 4].map((n) => `+91987650001${n}`);
    for (const p of phones) env.emails[p] = `f${p.slice(-1)}@example.com`;
    await calls(...phones.map((p) => [p, "TX-KOT"] as [string, string]));
    for (let i = 0; i < 6; i++) {
      for (const p of phones) if (emailOf(p)?.batchId && emailOf(p).status === "sending") emailResult(p, "FAILED");
      await tick1(10 * MIN);
    }
    expect(env.emailBatches).toHaveLength(3);
    expect(settingsRow().emailAutoEnabled).toBe(false);
  });

  it("a send interrupted half-way is never sent again by itself", async () => {
    await ready([A, "TX-KOT"]);
    Object.assign(emailOf(A), { status: "sending", claimedAt: new Date(), batchId: null });
    await tick1(20 * MIN);
    expect(emailOf(A).status).toBe("manual_check");
    expect(env.emailBatches).toEqual([]);
  });
});

/* ================================================================== the Call detail: the Timeline, and one message per call */

describe("automatic results on the customer's Timeline, and no second WhatsApp from Send Queue", () => {
  const results = async (...phones: string[]) => {
    const { automaticResults } = await import("../src/domain/interestedLeads/autoTimeline.js");
    return (await automaticResults(phones.map((p) => leadOf(p).callLogId))).map(({ type, detail, skip }) => ({ type, detail, ...skipOf(skip) }));
  };
  /** What both pages' lists return for this customer. */
  const rowOf = async (phone: string) => {
    const id = leadOf(phone).id;
    const wa = (await call("GET", `${IL}/leads?tab=all`)).data.items.find((l: any) => l.id === id);
    const em = (await call("GET", `${E}/leads?tab=all`)).data.items.find((i: any) => i.lead.id === id).email;
    const short = (r: any): { status: string; reason: string | null; skip?: string } => ({ status: r.status, reason: r.reason, ...skipOf(r.autoSkip) });
    return { whatsapp: short(wa), email: short(em) };
  };
  async function bothOn(o: { test?: boolean } = {}) {
    process.env.INTERESTED_LEADS_FULL_AUTO_ENABLED = "true";
    settings();
    await restaurantCopy();
    await emailTemplates();
    expect((await call("PATCH", `${C}/industries/${ids.rest}`, "ADMIN", { autoSend: true, emailAutoSend: true })).status).toBe(200);
    if (!o.test) {
      expect((await call("PUT", `${IL}/auto/settings`, "ADMIN", { testMode: false, confirmTestModeOff: true })).status).toBe(200);
      expect((await call("PUT", `${E}/settings`, "ADMIN", { testMode: false, confirmTestModeOff: true })).status).toBe(200);
    }
    expect((await call("PUT", `${IL}/mode`, "ADMIN", { mode: "full_auto", overrideShadow: true, confirmRisks: true })).status).toBe(200);
    expect((await call("PUT", `${E}/auto`, "ADMIN", { enabled: true, confirmRisks: true })).status).toBe(200);
    await tick1();
  }
  afterEach(() => void delete process.env.INTERESTED_LEADS_FULL_AUTO_ENABLED);

  it("both ON: the interested call gets both messages; the Timeline says so with the template, then delivered", async () => {
    env.emails[A] = "c1@example.com";
    await bothOn();
    await calls([A, "TX-KOT"]);
    await tick1();
    expect([env.batches.length, env.emailBatches.length]).toEqual([1, 1]);
    expect(await results(A)).toEqual([
      { type: "auto_whatsapp_queued", detail: "Restaurant template" },
      { type: "auto_email_queued", detail: "Restaurant template" },
    ]);
    Object.assign(fake.tables.whatsAppSend.find((w) => w.phone === digits(A))!, { status: "DELIVERED", sentAt: new Date(), deliveredAt: new Date() });
    emailResult(A, "SENT", "DELIVERED");
    await tick1(6 * MIN);
    expect(await results(A)).toEqual([
      { type: "auto_whatsapp_sent", detail: "Restaurant template · delivered" },
      { type: "auto_email_sent", detail: "Restaurant template · delivered" },
    ]);
  });

  /* ---- "Already received an earlier message" (information only) */

  const earlier = async (phone: string) => {
    const { automaticResults } = await import("../src/domain/interestedLeads/autoTimeline.js");
    const id = leadOf(phone).id;
    const wa = (await call("GET", `${IL}/leads?tab=all`)).data.items.find((l: any) => l.id === id);
    const em = (await call("GET", `${E}/leads?tab=all`)).data.items.find((i: any) => i.lead.id === id).email;
    return {
      timeline: (await automaticResults([leadOf(phone).callLogId])).map((r) => r.earlier ?? null),
      notes: [wa.earlierNote, em.earlierNote],
      badges: [wa.received, em.received],
    };
  };

  it("both ON, a customer with an earlier message: both are sent as before; the row and the Timeline note its date", async () => {
    env.emails[A] = "c1@example.com";
    await bothOn();
    const old = new Date("2026-12-01T06:00:00Z").toISOString();
    fake.seed("whatsAppSend", { phone: digits(A), batchId: "old", templateId: "tpl-flat", status: "READ", sentAt: new Date(old), createdAt: new Date(old) });
    fake.seed("whatsAppSend", { phone: digits(A), batchId: "older", templateId: "tpl-flat", status: "FAILED", createdAt: new Date() }); // did not reach them
    await calls([A, "TX-KOT"]);
    await tick1();
    expect([env.batches.length, env.emailBatches.length]).toEqual([1, 1]);
    const whatsapp = fake.tables.whatsAppSend.find((w) => w.phone === digits(A) && w.status === "QUEUED")!.createdAt.toISOString();
    const r = await earlier(A);
    expect(r.notes).toEqual([old, whatsapp]); // the email came after the WhatsApp message
    expect(r.timeline).toEqual(r.notes);
    expect(r.badges).toEqual([{ at: old, channel: "whatsapp" }, { at: whatsapp, channel: "whatsapp" }]); // never the row's own message
    expect(fake.tables.interestedLeadEvent.filter((e) => e.type === "auto_earlier_message").map((e) => e.detail)[0]).toBe("Already received an earlier message (WhatsApp, 2026-12-01)");
  });

  it("no earlier message: no note and no badge", async () => {
    await bothOn();
    await calls([A, "TX-KOT"]);
    await tick1();
    expect(env.batches).toHaveLength(1);
    const r = await earlier(A);
    expect([r.notes, r.timeline.filter(Boolean)]).toEqual([[null, null], []]);
    expect(r.badges[0]).toBeNull();
  });

  it("the note can't stop a send or a list: with the check broken, the message still goes and the pages still load", async () => {
    await bothOn();
    const { db } = await import("./fakePrismaInterestedLeads.js");
    const broken = vi.spyOn(db.whatsAppSend, "findMany").mockRejectedValue(new Error("database is slow"));
    try {
      await calls([A, "TX-KOT"]);
      await tick1();
      expect(env.batches).toHaveLength(1);
      expect(fake.tables.interestedLeadAuto).toMatchObject([{ state: "sent" }]);
      expect(leadOf(A).status).toBe("sending");
      expect((await earlier(A)).badges).toEqual([null, null]);
    } finally {
      broken.mockRestore();
    }
  });

  it("both OFF: nothing is sent, and the Timeline and both rows say Auto is OFF; the lead itself is unchanged", async () => {
    env.emails[A] = "c1@example.com";
    await reviewFirst();
    await emailTemplates();
    await calls([A, "TX-KOT"]);
    for (let i = 0; i < 3; i++) await tick1(10 * MIN);
    expect([env.batches, env.emailBatches]).toEqual([[], []]);
    expect(await results(A)).toEqual([
      { type: "auto_whatsapp_not_sent", detail: null, skip: "auto_off" },
      { type: "auto_email_not_sent", detail: null, skip: "auto_off" },
    ]);
    expect(await rowOf(A)).toEqual({ whatsapp: { status: "new", reason: null, skip: "auto_off" }, email: { status: "new", reason: null, skip: "auto_off" } });
    expect(fake.tables.interestedLeadEvent.filter((e) => /not_sent/.test(e.type)).map((e) => e.detail)).toEqual(["Auto WhatsApp is OFF", "Auto Email is OFF"]);
  });

  it("two lines: the lead's own problem and the first switch that is off", async () => {
    await bothOn();
    await call("PATCH", `${C}/industries/${ids.rest}`, "ADMIN", { autoSend: false, emailAutoSend: false });
    await calls([A, "TX-NOYES"]);
    for (let i = 0; i < 3; i++) await tick1(10 * MIN);
    expect([env.batches, env.emailBatches]).toEqual([[], []]);
    const noYes = "No clear WhatsApp consent on the call";
    const noAddress = "No email address is saved for this customer.";
    expect(await results(A)).toEqual([
      { type: "auto_whatsapp_not_sent", detail: noYes, skip: "industry_off:Restaurant" },
      { type: "auto_email_not_sent", detail: noAddress, skip: "industry_off:Restaurant" },
    ]);
    expect(await rowOf(A)).toEqual({
      whatsapp: { status: "needs_review", reason: noYes, skip: "industry_off:Restaurant" },
      email: { status: "manual_check", reason: noAddress, skip: "industry_off:Restaurant" },
    });
    expect(fake.tables.interestedLeadEvent.find((e) => e.type === "auto_not_sent")).toMatchObject({ detail: `${noYes} · Restaurant auto-send is OFF` });
  });

  it("several switches off: only the first is named: Auto, then the industry, then test mode", async () => {
    Object.assign(env.emails, { [A]: "c1@example.com", [B]: "c2@example.com", [D]: "c3@example.com" });
    await bothOn({ test: true }); // test mode on, its lists empty
    const industry = (on: boolean) => call("PATCH", `${C}/industries/${ids.rest}`, "ADMIN", { autoSend: on, emailAutoSend: on });
    const auto = async (on: boolean) => {
      await call("PUT", `${IL}/mode`, "ADMIN", on ? { mode: "full_auto", overrideShadow: true, confirmRisks: true } : { mode: "review_first" });
      await call("PUT", `${E}/auto`, "ADMIN", { enabled: on, confirmRisks: true });
    };
    const skips = async (p: string) => (await results(p)).map((r) => (r as { skip?: string }).skip);
    await industry(false);
    await auto(false);
    await calls([A, "TX-NOYES"]);
    expect(await skips(A)).toEqual(["auto_off", "auto_off"]);
    await auto(true);
    await calls([B, "TX-NOYES"]);
    expect(await skips(B)).toEqual(["industry_off:Restaurant", "industry_off:Restaurant"]);
    await industry(true);
    await calls([D, "TX-NOYES"]);
    await tick1();
    expect(await skips(D)).toEqual(["test_mode", "test_mode"]);
    expect((await results(D)).map((r) => r.detail)).toEqual(["No clear WhatsApp consent on the call", expect.stringMatching(/did not clearly say yes/)]);
    expect([env.batches, env.emailBatches]).toEqual([[], []]);
  });

  it("the line leaves the row once a person sends, and stays on the Timeline", async () => {
    env.emails[A] = "c1@example.com";
    await reviewFirst();
    await restaurantCopy();
    await emailTemplates();
    await calls([A, "TX-KOT"]);
    expect((await rowOf(A)).whatsapp.skip).toBe("auto_off");
    expect((await call("POST", `${C}/bulk-send`, "ADMIN", { items: [{ leadId: leadOf(A).id, copyId: ids.restCopy }] })).data.accepted).toBe(1);
    expect((await call("POST", `${E}/send`, "ADMIN", { leadIds: [leadOf(A).id] })).data.accepted).toBe(1);
    await tick1();
    const row = await rowOf(A);
    for (const r of [row.whatsapp, row.email]) {
      expect(["sending", "sent"]).toContain(r.status);
      expect(r).not.toHaveProperty("skip");
    }
    expect((await results(A)).map((r) => (r as { skip?: string }).skip)).toEqual(["auto_off", "auto_off"]);
  });

  it("the log changes nothing that is sent: the industry switched on later still sends, as before", async () => {
    env.emails[A] = "c1@example.com";
    await bothOn();
    await call("PATCH", `${C}/industries/${ids.rest}`, "ADMIN", { autoSend: false, emailAutoSend: false });
    await calls([A, "TX-KOT"]);
    await tick1();
    expect([env.batches, env.emailBatches]).toEqual([[], []]);
    expect(leadOf(A)).toMatchObject({ status: "new", reason: null });
    await call("PATCH", `${C}/industries/${ids.rest}`, "ADMIN", { autoSend: true, emailAutoSend: true });
    await tick1();
    expect([env.batches.length, env.emailBatches.length]).toEqual([1, 1]);
    expect((await rowOf(A)).whatsapp).not.toHaveProperty("skip");
  });

  it("an entry logged before the codes is shown as it was written", async () => {
    await reviewFirst();
    await calls([A, "TX-KOT"]);
    fake.tables.interestedLeadEvent = fake.tables.interestedLeadEvent.filter((e) => !/not_sent/.test(e.type));
    fake.seed("interestedLeadEvent", { type: "auto_not_sent", leadId: leadOf(A).id, oldValue: null, newValue: null, detail: "Auto-send is off for Restaurant" });
    expect(await results(A)).toEqual([{ type: "auto_whatsapp_not_sent", detail: "Auto-send is off for Restaurant" }]);
    expect((await rowOf(A)).whatsapp).not.toHaveProperty("skip");
  });

  /* ---- the AI left out the quote or the consent lines */

  it.each(["TX-NOQUOTE", "TX-NOLINES"])("%s (null): the analysis works; interested, but nothing automatic: a person checks", async (tx) => {
    env.emails[A] = "c1@example.com";
    await bothOn();
    await calls([A, tx]);
    for (let i = 0; i < 3; i++) await tick1(10 * MIN);
    expect([env.batches, env.emailBatches]).toEqual([[], []]);
    expect(leadOf(A)).toMatchObject({ status: "needs_review", interested: true, analysisError: null, industryConfirmed: true, statedBusiness: null, reason: expect.stringMatching(/consent/i) });
    expect(emailOf(A)).toMatchObject({ status: "manual_check", reason: expect.stringMatching(/did not clearly say yes/) });
  });

  it("null quote and lines on a call the AI judged not interested: it stays Not interested", async () => {
    await bothOn();
    await calls([A, "TX-NOTINTNULL"]);
    await tick1();
    expect(leadOf(A)).toMatchObject({ status: "not_interested", interested: false, analysisError: null });
    expect(emailOf(A)).toBeUndefined();
  });

  it("failures: Meta's and the email queue's reasons are shown", async () => {
    env.emails[A] = "c1@example.com";
    await bothOn();
    await calls([A, "TX-KOT"]);
    Object.assign(fake.tables.whatsAppSend.find((w) => w.phone === digits(A))!, { status: "FAILED", error: "131026 undeliverable", failedAt: new Date() });
    emailResult(A, "FAILED");
    await tick1(6 * MIN);
    const r = await results(A);
    expect(r.map((x) => x.type).sort()).toEqual(["auto_email_not_sent", "auto_whatsapp_not_sent"]);
    expect(r.find((x) => x.type === "auto_whatsapp_not_sent")!.detail).toMatch(/^Restaurant template · .*131026 undeliverable/);
    expect(r.find((x) => x.type === "auto_email_not_sent")!.detail).toBe("SMTP refused");
  });

  it("an unclear industry, no email address, an industry switched off and test mode each say why, once", async () => {
    Object.assign(env.emails, { [A]: "c1@example.com", [D]: "c3@example.com" });
    await bothOn({ test: true });
    await calls([A, "TX-PRICE"], [B, "TX-KOT"], [D, "TX-FLAT"]);
    for (let i = 0; i < 3; i++) await tick1(10 * MIN);
    expect([env.batches, env.emailBatches]).toEqual([[], []]);
    const a = await results(A);
    expect(a.map((x) => x.type)).toEqual(expect.arrayContaining(["auto_whatsapp_not_sent", "auto_email_not_sent"]));
    expect(a).toHaveLength(2);
    expect(a.find((x) => x.type === "auto_email_not_sent")!.detail).toMatch(/industry/i);
    expect(await results(B)).toEqual([
      { type: "auto_whatsapp_not_sent", detail: null, skip: "test_mode" },
      { type: "auto_email_not_sent", detail: "No email address is saved for this customer." },
    ]);
    expect(await results(D)).toEqual([
      { type: "auto_whatsapp_not_sent", detail: null, skip: "industry_off:Real estate" },
      { type: "auto_email_not_sent", detail: null, skip: "industry_off:Real estate" },
    ]);
  });

  it("test mode, email: a customer who is not a test address is skipped, and the Timeline says so", async () => {
    env.emails[A] = "c1@example.com";
    await bothOn({ test: true });
    await calls([A, "TX-KOT"]);
    for (let i = 0; i < 2; i++) await tick1(10 * MIN);
    expect(env.emailBatches).toEqual([]);
    expect((await results(A)).filter((x) => x.type === "auto_email_not_sent")).toEqual([{ type: "auto_email_not_sent", detail: null, skip: "test_mode" }]);
    expect((await rowOf(A)).email).toEqual({ status: "new", reason: null, skip: "test_mode" }); // one line, not two
  });

  it("automatic email needs the customer's yes on the call: without it Manual Check, and a person can still send", async () => {
    env.emails[A] = "c1@example.com";
    await bothOn();
    await calls([A, "TX-NOYES"]);
    for (let i = 0; i < 3; i++) await tick1(10 * MIN);
    expect([env.batches, env.emailBatches]).toEqual([[], []]);
    expect(leadOf(A)).toMatchObject({ interested: true, whatsappConsent: false, industryConfirmed: true });
    expect(emailOf(A)).toMatchObject({ status: "manual_check", reason: expect.stringMatching(/did not clearly say yes/) });
    expect((await results(A)).find((x) => x.type === "auto_email_not_sent")!.detail).toMatch(/did not clearly say yes/);
    expect((await call("POST", `${E}/send`, "ADMIN", { leadIds: [leadOf(A).id] })).data.accepted).toBe(1);
  });

  /* ---- one message per call */

  const draft = (customerId: string, o: Record<string, unknown> = {}) => fake.seed("aiCallFollowup", { customerId, channel: "WHATSAPP", reason: "Interested", decidedAt: null, ...o });
  const draftRow = (id: string) => fake.tables.aiCallFollowup.find((f) => f.id === id)!;
  async function customerCall(phone: string) {
    const c = fake.seed("aiCallCustomer", { phone, activePhone: phone, language: "ta", whatsappOptIn: true, lastCallLogId: null }) as any;
    const log = seedCall(phone, "TX-KOT");
    fake.seed("aiCallCustomerCall", { logId: log.id, customerId: c.id });
    c.lastCallLogId = log.id;
    return { c, log };
  }
  const run = async () => {
    advance(4 * MIN);
    await tick();
  };
  /** The guard's own writes: follow-up rows and the Timeline note, nothing else. */
  function onlyGuardWrites() {
    expect(new Set(fake.foreignWrites().filter((w) => w !== "whatsAppContact.create"))).toEqual(new Set(["aiCallFollowup.updateMany", "aiCallCustomerEvent.create"]));
    fake.writes = [];
  }

  it("Auto sent the message: the call's WhatsApp draft is cancelled and can't be approved; the Call again draft stays", async () => {
    await bothOn();
    const { c, log } = await customerCall(A);
    const wa = draft(c.id, { sourceCallLogId: log.id });
    const again = draft(c.id, { sourceCallLogId: log.id, channel: "CALL" });
    await run();
    expect(env.batches).toHaveLength(1);
    expect(draftRow(wa.id)).toMatchObject({ status: "CANCELLED", error: "The automatic WhatsApp message took its place" });
    expect(draftRow(again.id).status).toBe("PENDING_APPROVAL");
    const { approveFollowup } = await import("../src/domain/aiCallFollowups.js");
    await expect(approveFollowup(wa.id, "admin@test")).rejects.toMatchObject({ status: 409 });
    expect(env.batches).toHaveLength(1);
    expect(fake.tables.aiCallCustomerEvent.filter((e) => e.customerId === c.id)).toEqual([expect.objectContaining({ type: "followup_cancelled", detail: expect.stringMatching(/^1 WhatsApp draft/) })]);
    onlyGuardWrites();
  });

  it("a draft made after the automatic message is cancelled too; one an admin adds by hand, or of another call, stays", async () => {
    await bothOn();
    const { c, log } = await customerCall(A);
    await run();
    expect(env.batches).toHaveLength(1);
    const late = draft(c.id, { sourceCallLogId: log.id });
    const stage = draft(c.id, { reason: "Follow-up needed" });
    const byHand = draft(c.id, { reason: "Added by admin" });
    const other = draft(c.id, { sourceCallLogId: "another-call" });
    await tick1();
    expect([late, stage, byHand, other].map((f) => draftRow(f.id).status)).toEqual(["CANCELLED", "CANCELLED", "PENDING_APPROVAL", "PENDING_APPROVAL"]);
    onlyGuardWrites();
  });

  it("a person approved the draft first: Auto does not send a second message", async () => {
    await bothOn();
    const { c, log } = await customerCall(A);
    draft(c.id, { sourceCallLogId: log.id, status: "APPROVED", decidedAt: new Date() });
    await run();
    await tick1();
    expect(env.batches).toEqual([]);
    expect(leadOf(A).status).toBe("needs_review");
    expect((await results(A))[0]).toEqual({ type: "auto_whatsapp_not_sent", detail: expect.stringMatching(/already approved in Send Queue/) });
  });

  it("approved in the very moment Auto sends: the approval wins and Auto stops", async () => {
    await bothOn();
    const { c, log } = await customerCall(A);
    const wa = draft(c.id, { sourceCallLogId: log.id });
    const { holdDrafts } = await import("../src/domain/interestedLeads/draftGuard.js");
    const other = draft(c.id, { sourceCallLogId: log.id });
    Object.assign(other, { status: "APPROVED", decidedAt: new Date() });
    const held = await holdDrafts({ callLogId: log.id, phone: A, language: "ta", callDate: new Date() });
    expect(held).toMatchObject({ approved: true, ids: [wa.id] });
    const { releaseDrafts } = await import("../src/domain/interestedLeads/draftGuard.js");
    await releaseDrafts(held);
    expect(draftRow(wa.id)).toMatchObject({ status: "PENDING_APPROVAL", error: null });
    fake.writes = [];
  });

  it("Auto OFF: the draft waits for approval as before", async () => {
    await reviewFirst();
    const { c, log } = await customerCall(A);
    const wa = draft(c.id, { sourceCallLogId: log.id });
    await run();
    await tick1(10 * MIN);
    expect(draftRow(wa.id).status).toBe("PENDING_APPROVAL");
  });
});

/* ================================================================== migration 0063 */

describe("migration 0063_followups_by_industry_and_email", () => {
  const read = async (f: string) => (await import("node:fs/promises")).readFile(new URL(`../../../prisma/migrations/0063_followups_by_industry_and_email/${f}`, import.meta.url), "utf8");
  const code = (sql: string) =>
    sql
      .split("\n")
      .filter((l) => !l.trim().startsWith("--"))
      .join("\n");

  it("up only adds; both toggles default to OFF and test mode to ON; down removes everything up added", async () => {
    const up = code(await read("migration.sql"));
    const down = code(await read("down.sql"));
    expect(up).not.toMatch(/\bDROP\b|\bMODIFY\b|\bRENAME\b|^\s*UPDATE\b|\bDELETE\b|\bREFERENCES\b|\bINSERT\b/im);
    expect(up).toMatch(/`emailAutoEnabled` BOOLEAN NOT NULL DEFAULT false/);
    expect(up).toMatch(/`emailAutoSend` BOOLEAN NOT NULL DEFAULT false/);
    expect(up).toMatch(/`emailTestMode` BOOLEAN NOT NULL DEFAULT true/);
    const all = (s: string, re: RegExp) => [...s.matchAll(re)].map((m) => m[1]).sort();
    expect(all(down, /DROP COLUMN `([^`]+)`/g)).toEqual(all(up, /ADD COLUMN `([^`]+)`/g));
    expect(all(down, /DROP TABLE `([^`]+)`/g)).toEqual(all(up, /CREATE TABLE `([^`]+)`/g));
  });
});

/* ================================================================== the default message (0065) */

describe("the default message (0065): WhatsApp and Email", () => {
  const DM = `${C}/default-message`;
  const option = (channel: string, o: Record<string, unknown>, who: Who = "ADMIN") => call("PUT", `${DM}/options`, who, { channel, language: "ta", confirm: true, ...o });
  const pickDefault = (copyId: string | null, who: Who = "ADMIN") => call("PUT", `${DM}/template`, who, { language: "ta", copyId });
  const view = async (channel: string) => (await call("GET", `${DM}?channel=${channel}&language=ta`, "EDITOR")).data;
  const results = async (phone: string) => {
    const { automaticResults } = await import("../src/domain/interestedLeads/autoTimeline.js");
    return (await automaticResults([leadOf(phone).callLogId])).map(({ type, detail, defaultUsed, skip }) => ({ type, detail, defaultUsed, ...skipOf(skip) }));
  };
  const autoOf = (phone: string) => fake.tables.interestedLeadAuto.find((r) => r.leadId === leadOf(phone).id);
  const spin = async (n = 4) => {
    for (let i = 0; i < n; i++) await tick1(10 * MIN);
  };

  /** Both Auto switches ON, Restaurant switched on with NO template of its own, both defaults ready, every option OFF. */
  async function bothOn(o: { test?: boolean; own?: boolean; noDefault?: boolean; on?: ("missing" | "unclear")[] } = {}) {
    process.env.INTERESTED_LEADS_FULL_AUTO_ENABLED = "true";
    settings();
    await emailTemplates();
    settings({ testMode: true });
    if (!o.own) expect((await call("PUT", `${E}/templates`, "ADMIN", { industryId: ids.rest, language: "ta", templateId: null })).status).toBe(200);
    if (o.noDefault) fake.tables.followUpEmailTemplate = fake.tables.followUpEmailTemplate.filter((l) => l.industryId !== "");
    else expect((await pickDefault(ids.coCopy)).status).toBe(200);
    expect((await call("PATCH", `${C}/industries/${ids.rest}`, "ADMIN", { autoSend: true, emailAutoSend: true })).status).toBe(200);
    if (!o.test) {
      expect((await call("PUT", `${IL}/auto/settings`, "ADMIN", { testMode: false, confirmTestModeOff: true })).status).toBe(200);
      expect((await call("PUT", `${E}/settings`, "ADMIN", { testMode: false, confirmTestModeOff: true })).status).toBe(200);
    }
    expect((await call("PUT", `${IL}/mode`, "ADMIN", { mode: "full_auto", overrideShadow: true, confirmRisks: true })).status).toBe(200);
    expect((await call("PUT", `${E}/auto`, "ADMIN", { enabled: true, confirmRisks: true })).status).toBe(200);
    for (const why of o.on ?? []) for (const ch of ["whatsapp", "email"]) expect((await option(ch, { [why]: true })).status).toBe(200);
    Object.assign(env.emails, { [A]: "c1@example.com", [B]: "c2@example.com", [D]: "c3@example.com" });
    await tick1();
  }
  /** Restaurant's own WhatsApp template, with its own Meta template. */
  function ownTemplate() {
    const t: Record<string, any> = fake.seed("whatsAppTemplate", { id: "tpl-own", name: "Menu", providerTemplateName: "tpl_own", languageCode: "ta", body: "Menu {{first_name}}", variables: ["first_name"] });
    env.approved.add("tpl-own");
    const base: Record<string, any> = fake.tables.followUpTemplateCopy.find((x) => x.id === ids.coCopy)!;
    return fake.seed("followUpTemplateCopy", { ...base, id: "copy-own", name: "Menu", kind: "industry", industryId: ids.rest, sourceTemplateId: t.id, metaTemplateName: "tpl_own", body: t.body });
  }
  const nothingSent = () => expect([env.batches, env.emailBatches]).toEqual([[], []]);
  afterEach(() => void delete process.env.INTERESTED_LEADS_FULL_AUTO_ENABLED);

  /* ---- the settings */

  it("starts OFF with nothing picked; only an admin changes it, ON must be confirmed, and every change is logged", async () => {
    await reviewFirst();
    await emailTemplates();
    settings({ testMode: true });
    expect(await view("whatsapp")).toMatchObject({ missing: false, unclear: false, state: "none", templateId: null, testMode: true, autoOn: false, options: [{ id: ids.coCopy, name: "Company hello" }] });
    expect(await view("email")).toMatchObject({ missing: false, unclear: false, state: "ready", templateName: "Generic mail", testMode: true });
    for (const r of [await pickDefault(ids.coCopy, "EDITOR"), await option("whatsapp", { missing: true }, "EDITOR"), await option("email", { unclear: true }, "EDITOR")]) expect(r.status).toBe(403);
    expect((await option("whatsapp", { missing: true, confirm: false })).status).toBe(400);
    expect(settingsRow()).toMatchObject({ waDefaultCopies: null, waDefaultMissingFromAt: null });

    expect((await pickDefault(ids.coCopy)).data).toMatchObject({ state: "ready", templateId: ids.coCopy, templateName: "Company hello" });
    expect((await option("whatsapp", { missing: true })).data).toMatchObject({ missing: true, unclear: false });
    expect((await option("email", { unclear: true })).data).toMatchObject({ missing: false, unclear: true });
    expect((await option("whatsapp", { missing: false, confirm: undefined })).data).toMatchObject({ missing: false });
    const log = fake.tables.interestedLeadEvent.filter((e) => e.newValue === "default message");
    expect(log.map((e) => e.userEmail)).toEqual(["admin@test", "admin@test", "admin@test", "admin@test"]);
    expect(log.map((e) => e.detail)).toEqual([
      "WhatsApp default message (ta): none → Company hello",
      "WhatsApp: send the default message when the industry template is missing or not approved: OFF → ON (test mode is on)",
      "Email: send the default message when the industry is unclear: OFF → ON (test mode is on)",
      "WhatsApp: send the default message when the industry template is missing or not approved: ON → OFF (test mode is on)",
    ]);
  });

  it("WhatsApp's default: only an approved Generic template of that language; not while Meta can't be asked; not deleted while picked", async () => {
    await reviewFirst();
    const pending = fake.seed("followUpTemplateCopy", { ...fake.tables.followUpTemplateCopy.find((x) => x.id === ids.coCopy)!, id: "copy-2", name: "Second" });
    expect((await pickDefault(ids.reCopy)).status).toBe(400); // an industry's
    expect((await call("PUT", `${DM}/template`, "ADMIN", { language: "en", copyId: ids.coCopy })).status).toBe(400);
    env.approved.delete("tpl-co");
    expect((await pickDefault(ids.coCopy)).data.error).toMatch(/not approved in Meta: only an approved template/);
    env.metaDown = true;
    expect((await pickDefault(ids.coCopy)).data.error).toMatch(/Meta could not be asked/);
    env.metaDown = false;
    env.approved.add("tpl-co");
    expect((await pickDefault(ids.coCopy)).status).toBe(200);
    expect((await call("DELETE", `${C}/templates/${ids.coCopy}`)).data.error).toMatch(/This is the default message/);
    expect((await pickDefault(null)).data).toMatchObject({ state: "none", templateId: null });
    expect((await call("DELETE", `${C}/templates/${ids.coCopy}`)).status).toBe(200);
    expect(pending.id).toBe("copy-2");
  });

  /* ---- (a) the industry's template is missing or not approved */

  it("missing, OFF: nothing is sent; both go to Manual Check and say the default message is OFF", async () => {
    await bothOn();
    await calls([A, "TX-KOT"]);
    await spin();
    nothingSent();
    expect(leadOf(A)).toMatchObject({ status: "needs_review", industryConfirmed: true });
    expect(leadOf(A).reason).toBe("Full auto: No approved template for Restaurant in this call's language. Default message is OFF");
    expect(emailOf(A)).toMatchObject({ status: "manual_check", reason: "No approved email template for Restaurant in this language. Default message is OFF." });
    expect((await results(A)).map((r) => [r.type, r.defaultUsed])).toEqual(expect.arrayContaining([["auto_whatsapp_not_sent", null], ["auto_email_not_sent", null]]));
    expect(await results(A)).toHaveLength(2);
    expect(settingsRow().pausedAt).toBeNull();
  });

  it("missing, ON: both get the default once; the row and the Timeline say it was the default, and why", async () => {
    await bothOn({ on: ["missing"] });
    await calls([A, "TX-KOT"]);
    await spin();
    expect(env.batches.map((b) => b.templateId)).toEqual(["tpl-co"]);
    expect(env.emailBatches.map((b) => b.templateId)).toEqual(["et-gen"]);
    expect(autoOf(A)).toMatchObject({ state: "sent", copyId: ids.coCopy, defaultUsed: "missing" });
    expect(emailOf(A)).toMatchObject({ status: "sending", sentVia: "auto", defaultUsed: "missing" });
    expect((await call("GET", `${IL}/leads?tab=leads&language=ta`, "EDITOR")).data.items[0]).toMatchObject({ copyName: "Company hello", defaultUsed: "missing" });
    expect((await call("GET", `${E}/leads?tab=leads`, "EDITOR")).data.items[0].email).toMatchObject({ templateName: "Generic mail", defaultUsed: "missing" });
    expect(await results(A)).toEqual([
      { type: "auto_whatsapp_queued", detail: null, defaultUsed: "missing" },
      { type: "auto_email_queued", detail: null, defaultUsed: "missing" },
    ]);
  });

  it("ON never replaces an industry's own approved template, also one added after the call was read", async () => {
    await bothOn({ on: ["missing"], own: true });
    ownTemplate();
    await calls([A, "TX-KOT"]);
    await spin(2);
    expect(env.batches.map((b) => b.templateId)).toEqual(["tpl-own"]);
    expect(env.emailBatches.map((b) => b.templateId)).toEqual(["et-rest"]);
    expect([autoOf(A)!.defaultUsed, emailOf(A).defaultUsed]).toEqual([null, null]);
    expect((await results(A))[0]).toMatchObject({ detail: "Restaurant template", defaultUsed: null });
  });

  it("Meta withdraws the industry's template: ON sends the default and Full auto keeps running; OFF pauses it, as before", async () => {
    await bothOn({ on: ["missing"] });
    ownTemplate();
    await calls([A, "TX-KOT"]);
    expect(env.batches.map((b) => b.templateId)).toEqual(["tpl-own"]);
    env.approved.delete("tpl-own");
    await calls([B, "TX-KOT"]);
    await spin();
    expect(env.batches.map((b) => b.templateId)).toEqual(["tpl-own", "tpl-co"]);
    expect(settingsRow().pausedAt).toBeNull();
    expect(autoOf(B)).toMatchObject({ state: "sent", defaultUsed: "missing" });

    expect((await option("whatsapp", { missing: false })).status).toBe(200);
    Object.assign(fake.tables.followUpTemplateCopy.find((c) => c.id === "copy-own")!, { approvalStatus: "approved" });
    await spin(3);
    expect(settingsRow().pausedReason).toMatch(/“Menu” is no longer approved/);
    fake.writes = fake.writes.filter((w) => !["whatsAppSend.updateMany", "whatsAppSendBatch.updateMany"].includes(w)); // a pause cancels its own waiting messages
  });

  it("email: the industry's template changed since its approval → the default, only while ON", async () => {
    await bothOn({ own: true, on: ["missing"] });
    Object.assign(fake.tables.template.find((t) => t.id === "et-rest")!, { updatedAt: new Date() });
    await calls([A, "TX-KOT"]);
    expect(env.emailBatches.map((b) => b.templateId)).toEqual(["et-gen"]);
    expect((await option("email", { missing: false })).status).toBe(200);
    await calls([B, "TX-KOT"]);
    await spin();
    expect(env.emailBatches).toHaveLength(1);
    expect(emailOf(B).reason).toMatch(/Default message is OFF/);
  });

  /* ---- (b) the industry is unclear */

  it.each(["TX-PRICE", "TX-UNSURE"])("unclear (%s), OFF: Manual Check, and it says the default message is OFF", async (tx) => {
    await bothOn({ on: ["missing"] });
    await calls([A, tx]);
    await spin();
    nothingSent();
    expect(leadOf(A)).toMatchObject({ status: "needs_review", industryConfirmed: false });
    expect(leadOf(A).reason).toMatch(/^Default message is OFF\. /);
    expect(emailOf(A)).toMatchObject({ status: "manual_check", reason: "The industry is unclear. Default message is OFF." });
    expect((await results(A)).every((r) => /Default message is OFF/.test(r.detail!))).toBe(true);
    expect(await results(A)).toHaveLength(2);
  });

  it.each(["TX-PRICE", "TX-UNSURE"])("unclear (%s), ON: the default message, never the guessed industry's, whatever its Auto switch says", async (tx) => {
    await bothOn({ on: ["unclear"], own: true });
    ownTemplate();
    expect((await call("PATCH", `${C}/industries/${ids.rest}`, "ADMIN", { autoSend: false, emailAutoSend: false })).status).toBe(200);
    await calls([A, tx]);
    await spin();
    expect(env.batches.map((b) => b.templateId)).toEqual(["tpl-co"]);
    expect(env.emailBatches.map((b) => b.templateId)).toEqual(["et-gen"]);
    expect(leadOf(A)).toMatchObject({ status: "sending", sentVia: "auto", copyId: ids.coCopy, industryConfirmed: false });
    expect((await results(A)).map((r) => [r.type, r.defaultUsed])).toEqual([["auto_whatsapp_queued", "unclear"], ["auto_email_queued", "unclear"]]);
  });

  it("unclear, ON, but a person chooses the industry first: it is theirs, nothing automatic", async () => {
    await bothOn({ on: ["unclear"], test: false });
    at(new Date("2026-12-11T20:58:00+05:30")); // the sending hours end at 21:00, so it waits
    await calls([A, "TX-PRICE"]);
    nothingSent();
    expect(leadOf(A).status).toBe("needs_review");
    expect((await call("POST", `${C}/leads/${leadOf(A).id}/industry`, "ADMIN", { industryId: ids.rest })).status).toBe(200);
    at(new Date("2026-12-12T10:00:00+05:30"));
    await tick();
    await spin(3);
    nothingSent();
    expect(leadOf(A)).toMatchObject({ status: "new", sentVia: null });
  });

  it("turned ON later: calls already read keep waiting for a person", async () => {
    await bothOn();
    await calls([A, "TX-PRICE"], [B, "TX-KOT"]);
    advance(MIN);
    for (const ch of ["whatsapp", "email"]) await option(ch, { missing: true, unclear: true });
    await spin();
    nothingSent();
  });

  it("options ON while Auto is OFF: nothing is sent", async () => {
    await reviewFirst();
    await emailTemplates();
    await pickDefault(ids.coCopy);
    for (const ch of ["whatsapp", "email"]) await option(ch, { missing: true, unclear: true });
    env.emails[A] = "c1@example.com";
    await calls([A, "TX-PRICE"]);
    await spin();
    nothingSent();
    expect(leadOf(A).reason).not.toMatch(/Default message/);
  });

  /* ---- no default, or it lost its approval */

  it.each([["TX-KOT"], ["TX-PRICE"]])("%s, both options ON but no default set: Manual Check with the reason", async (tx) => {
    await bothOn({ on: ["missing", "unclear"], noDefault: true });
    await calls([A, tx]);
    await spin();
    nothingSent();
    expect(leadOf(A).status).toBe("needs_review");
    expect(leadOf(A).reason).toMatch(/No default message set/);
    expect(emailOf(A)).toMatchObject({ status: "manual_check", reason: expect.stringMatching(/No default message set/) });
    const r = await results(A);
    expect(r).toHaveLength(2);
    expect(r.every((x) => /No default message set/.test(x.detail!))).toBe(true);
  });

  it("the default loses its approval: the Templates tab says so, it counts as no default, Full auto is not paused", async () => {
    await bothOn({ on: ["missing", "unclear"] });
    env.approved.delete("tpl-co");
    Object.assign(fake.tables.template.find((t) => t.id === "et-gen")!, { updatedAt: new Date(Date.now() + 1000) });
    await tick1(16 * MIN); // the 15-minute check
    expect(await view("whatsapp")).toMatchObject({ state: "lost", templateName: "Company hello", problem: expect.stringMatching(/no longer approved/), options: [] });
    expect(await view("email")).toMatchObject({ state: "lost" });
    await calls([A, "TX-KOT"], [B, "TX-PRICE"]);
    await spin();
    nothingSent();
    for (const p of [A, B]) expect(leadOf(p).reason).toMatch(/No default message set \(“Company hello” is no longer approved/);
    expect(emailOf(A).reason).toMatch(/No default message set \(the one picked is not approved, or changed since\)/);
    expect(settingsRow().pausedAt).toBeNull();
  });

  it("the approval is lost between the two looks (Meta is asked right before sending): not sent, not paused", async () => {
    await bothOn({ on: ["unclear"] });
    env.approved.delete("tpl-co"); // the saved status still says approved
    await calls([A, "TX-PRICE"]);
    expect(env.batches).toEqual([]);
    expect(leadOf(A).reason).toMatch(/The industry is unclear\. No default message set/);
    expect(settingsRow().pausedAt).toBeNull();
  });

  /* ---- never, whatever the options say */

  it.each<[string, string, RegExp, RegExp]>([
    ["no consent", "TX-NOYES", /consent/i, /did not clearly say yes/],
    ["a yes to another question", "TX-UNTIED", /not an answer to a WhatsApp question/, /did not clearly say yes/],
    ["“don't contact me” heard but not quoted, unclear", "TX-HEARD", /heard a request not to be contacted/, /heard a request not to be contacted/],
    ["“don't contact me” heard but not quoted, clear", "TX-HEARDKOT", /heard a request not to be contacted/, /heard a request not to be contacted/],
  ])("never sent: %s", async (_n, tx, wa, mail) => {
    await bothOn({ on: ["missing", "unclear"] });
    await calls([A, tx]);
    await spin();
    nothingSent();
    expect(leadOf(A).status).toBe("needs_review");
    expect(leadOf(A).reason).toMatch(wa);
    expect(emailOf(A)).toMatchObject({ status: "manual_check", reason: expect.stringMatching(mail) });
  });

  it.each(["TX-KOT", "TX-PRICE"])("never sent: opted out and unsubscribed while it waited (%s)", async (tx) => {
    await bothOn({ on: ["missing", "unclear"] });
    at(new Date("2026-12-11T20:58:00+05:30")); // it waits for tomorrow's sending hours
    await calls([A, tx]);
    nothingSent();
    env.dnc.add(A);
    env.suppressed.add(fake.seed("contact", { email: "c1@example.com", firstName: "", lastName: "", customFields: {}, status: "ACTIVE" }).id);
    at(new Date("2026-12-12T10:00:00+05:30"));
    await tick();
    await spin();
    nothingSent();
    expect(leadOf(A)).toMatchObject({ status: "needs_review", reason: expect.stringMatching(/do-not-contact/) });
    expect(emailOf(A).reason).toMatch(/unsubscribed/);
    const shown = await results(A);
    expect(shown.filter((r) => r.type.endsWith("_held")).map((r) => r.type)).toEqual(["auto_email_held"]); // the hours, once
    expect(shown.filter((r) => !r.type.endsWith("_held")).map((r) => r.defaultUsed)).toEqual(tx === "TX-KOT" ? ["missing", "missing"] : ["unclear", "unclear"]);
  });

  it("never sent: not interested, and no saved email address (WhatsApp still goes)", async () => {
    await bothOn({ on: ["missing", "unclear"] });
    env.emails[A] = null;
    await calls([A, "TX-PRICE"], [B, "TX-NOTINT"]);
    await spin();
    expect(env.emailBatches).toEqual([]);
    expect(emailOf(A).reason).toBe("No email address is saved for this customer.");
    expect(env.batches.map((b) => digits(b.phone))).toEqual([digits(A)]);
    expect(emailOf(B)).toBeUndefined();
  });

  it("outside the sending hours and over the daily limit it waits, then goes", async () => {
    await bothOn({ on: ["unclear"] });
    settings({ autoDailyCap: 1, emailAutoDailyCap: 1 });
    at(new Date("2026-12-11T20:58:00+05:30"));
    await calls([A, "TX-PRICE"], [B, "TX-PRICE"]);
    await tick1(10 * MIN);
    nothingSent();
    at(new Date("2026-12-12T09:30:00+05:30"));
    await tick();
    await spin(3);
    expect([env.batches.length, env.emailBatches.length]).toEqual([1, 1]); // the limit of 1 a day
  });

  it("test mode: only the test list; the Timeline says it was the default message", async () => {
    await bothOn({ on: ["missing", "unclear"], test: true });
    expect((await call("PUT", `${IL}/auto/settings`, "ADMIN", { testAllowlist: [B] })).status).toBe(200);
    expect((await call("PUT", `${E}/settings`, "ADMIN", { testAllowlist: ["c2@example.com"] })).status).toBe(200);
    await calls([A, "TX-PRICE"], [B, "TX-PRICE"]);
    await spin();
    expect(env.batches.map((b) => digits(b.phone))).toEqual([digits(B)]);
    expect(env.emailBatches).toHaveLength(1);
    expect(await results(A)).toEqual([
      { type: "auto_whatsapp_not_sent", detail: null, defaultUsed: "unclear", skip: "test_mode" },
      { type: "auto_email_not_sent", detail: null, defaultUsed: "unclear", skip: "test_mode" },
    ]);
    expect(leadOf(A).status).toBe("needs_review"); // still a person's to check
  });

  it("two workers at once, and every later tick: one message per channel", async () => {
    await bothOn({ on: ["unclear"] });
    seedCall(A, "TX-PRICE");
    advance(4 * MIN);
    const { autoSendTick } = await import("../src/domain/interestedLeads/autoSend.js");
    await Promise.all([tick(), tick()]);
    await Promise.all([autoSendTick(new Date()), autoSendTick(new Date()), tick()]);
    await spin();
    expect([env.batches.length, env.emailBatches.length]).toEqual([1, 1]);
    expect(fake.tables.interestedLeadAuto).toHaveLength(1);
  });

  it("failures are on the Timeline with the default message and the reason", async () => {
    await bothOn({ on: ["missing"] });
    await calls([A, "TX-KOT"]);
    Object.assign(fake.tables.whatsAppSend.find((w) => w.phone === digits(A))!, { status: "FAILED", error: "131026 undeliverable", failedAt: new Date() });
    emailResult(A, "FAILED");
    await tick1(6 * MIN);
    const r = await results(A);
    expect(r.find((x) => x.type === "auto_whatsapp_not_sent")).toMatchObject({ detail: expect.stringMatching(/131026/), defaultUsed: "missing" });
    expect(r.find((x) => x.type === "auto_email_not_sent")).toEqual({ type: "auto_email_not_sent", detail: "SMTP refused", defaultUsed: "missing" });
  });

  /* ---- a person sending */

  it("manual: the default is pre-selected when the industry has no template, and can be changed, on both channels", async () => {
    await reviewFirst();
    await emailTemplates();
    const first = fake.seed("followUpTemplateCopy", { ...fake.tables.followUpTemplateCopy.find((x) => x.id === ids.coCopy)!, id: "copy-a", name: "A first by name" });
    env.emails[A] = env.emails[B] = "c1@example.com";
    env.emails[B] = "c2@example.com";
    await calls([A, "TX-KOT"]);
    expect((await call("GET", `${C}/leads/${leadOf(A).id}/send-options`)).data.copyId).toBe(first.id); // no default yet
    expect((await pickDefault(ids.coCopy)).status).toBe(200);
    const o = (await call("GET", `${C}/leads/${leadOf(A).id}/send-options`)).data;
    expect(o.copyId).toBe(ids.coCopy);
    expect(o.copies.map((c: any) => c.id)).toEqual(expect.arrayContaining([first.id, ids.coCopy]));
    expect((await call("POST", `${C}/leads/${leadOf(A).id}/send`, "ADMIN", { copyId: first.id })).status).toBe(200);
    expect(env.batches).toHaveLength(1);

    const p = (await call("GET", `${E}/leads/${leadOf(A).id}/preview`)).data;
    expect(p).toMatchObject({ templateId: "et-rest", generic: false, templates: [{ id: "et-gen", generic: true }, { id: "et-rest", generic: false }] });
    expect((await call("GET", `${E}/leads/${leadOf(A).id}/preview?templateId=et-gen`)).data).toMatchObject({ templateId: "et-gen", subject: expect.stringMatching(/^Generic mail/), canSend: true });
    expect((await call("POST", `${E}/send`, "ADMIN", { leadIds: [leadOf(A).id], templateId: "nope" })).data.results[0].error).toMatch(/not approved any more/);
    expect((await call("POST", `${E}/send`, "ADMIN", { leadIds: [leadOf(A).id, "x"], templateId: "et-gen" })).status).toBe(400);
    expect((await call("POST", `${E}/send`, "ADMIN", { leadIds: [leadOf(A).id], templateId: "et-gen" })).data.accepted).toBe(1);
    expect(env.emailBatches[0]!.templateId).toBe("et-gen");
    expect(emailOf(A)).toMatchObject({ sentVia: "manual", defaultUsed: null });
  });

  it("a scheduled email keeps the template the person picked", async () => {
    await reviewFirst();
    await emailTemplates();
    env.emails[A] = "c1@example.com";
    await calls([A, "TX-KOT"]);
    const r = await call("POST", `${E}/send`, "ADMIN", { leadIds: [leadOf(A).id], templateId: "et-gen", scheduledAt: new Date(Date.now() + 60 * MIN).toISOString() });
    expect(r.data.accepted).toBe(1);
    await tick1(61 * MIN);
    expect(env.emailBatches.map((b) => b.templateId)).toEqual(["et-gen"]);
  });
});
