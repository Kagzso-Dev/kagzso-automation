import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fakePrismaInterestedLeads.js";

// Call follow-ups, PHASE C, end to end over HTTP on the in-memory Prisma:
//   - the analysis saves the topic asked (KOT, HMS, 2BHK…), the place and the budget; the Topic column shows it
//   - matching: industry from the business name, else the topic, else a company template + Needs review (never an
//     industry outside the list); the client from the call's AI agent; up to 3 listings from the place / budget; the
//     template COPY pre-selected (none for the industry → Needs review, never the old Settings map)
//   - the send modal: options, a preview with the photo LINK in the body, and the send through the separate sender
//     into the existing queue + send log; who sent it and when
//   - ONE case per block rule over HTTP, each a 409 with its code and a clear reason, nothing queued
//   - the old POST /api/interested-leads/leads/:id/send uses the same checks (copies only; a templateId is ignored)
//   - Settings' template map converted into copies ONCE, then read only
//   - tags carry the industry id: a rename keeps one filter entry, old tags keep their name
//   - Shadow judges the matched copy; nothing is sent
//   - no network; no write to an existing table except creating a WhatsApp contact (Phase 2a)

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaInterestedLeads.js")).db }));

const realFetch = globalThis.fetch;
const outbound = vi.fn(async () => {
  throw new Error("Call follow-ups tests must not make network calls");
});

let server: Server;
let base = "";
const C = "/api/call-followups";
const IL = "/api/interested-leads";
const NOON_IST = new Date("2026-12-11T12:00:00+05:30");
const MIN = 60_000;

type Who = "ADMIN" | "EDITOR";
let testSeq = 0;
const token = (who: Who) => jwt.sign({ sub: `cfs-${who}-${testSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);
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
  "TX-FLAT": ok("TX-FLAT", { topic: "2BHK flat", field: "Real estate", location: "Adyar", budget: "1 crore" }),
  "TX-KOT": ok("TX-KOT", { topic: "KOT", field: "Restaurant", location: null, budget: null }),
  "TX-NONE": ok("TX-NONE", { topic: "pricing", location: null, budget: null }),
  "TX-OLD": ok("TX-OLD", {}), // an answer without topic / location / budget (an older prompt)
};
const BUSINESS: Record<string, string> = {
  "+919876500001": "Ravi Flat Promoters", // → Real estate by the business name
  "+919876500002": "Ravi Enterprises", // nothing → the topic decides (KOT → Restaurant)
  "+919876500003": "ABC Traders", // nothing, topic "pricing" → no industry
};
const env = vi.hoisted(() => ({
  dnc: new Set<string>(),
  approved: new Set<string>(),
  checks: [] as { id: string; refresh: boolean }[],
  agent: "ag-kayal" as string | null,
  batches: [] as any[],
}));
const generate = vi.fn(async (prompt: string) => {
  const key = Object.keys(ANSWERS).find((k) => prompt.includes(k));
  return key ? { industry_confidence: 0.95, ...(ANSWERS[key] as object) } : { interested: false, whatsapp_consent: false, confidence: 0.9, field: null, evidence: "", consent_lines: [] };
});

async function installDeps() {
  (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps({
    generate,
    templateStatus: async () => {
      throw new Error("Phase C never asks the old template-map path");
    },
    messagingLimitTier: async () => "TIER_250",
    doNotCallPhones: async () => env.dnc,
    businessFor: async (_id, phone) => BUSINESS[phone] ?? null,
    createSendBatch: async () => {
      throw new Error("Phase C never uses the existing send path's batch creation");
    },
    rand: () => 0,
  });
  (await import("../src/domain/callFollowups/catalog.js")).setCatalogDeps({
    templateCheck: async (id, refresh) => {
      env.checks.push({ id, refresh });
      return { checked: true, approved: env.approved.has(id), detail: env.approved.has(id) ? "APPROVED" : "PENDING", headerType: null };
    },
  });
  (await import("../src/domain/callFollowups/deps.js")).setFollowUpDeps({
    agentForCall: async () => env.agent,
    // The separate sender, as far as the test can see it: one batch + one QUEUED message in the send log.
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
async function calls(...list: [string, string][]) {
  for (const [p, tx] of list) seedCall(p, tx);
  advance(4 * MIN);
  await tick();
}
const leadOf = (phone: string) => fake.tables.interestedLead.find((l) => l.phone === phone)!;

const ids = { re: "", rest: "", client: "", adyar: "", velachery: "", omr: "", reCopy: "", coCopy: "" };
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
  else fake.seed("interestedLeadSettings", { id: "default", templateMapConvertedAt: new Date(), testMode: false, ...o });
}
async function reviewFirst() {
  settings();
  expect((await call("PUT", `${IL}/mode`, "ADMIN", { mode: "review_first" })).status).toBe(200);
}
/** A matched Real estate lead (business name), in Review first, waiting for a person. */
async function flatLead() {
  await reviewFirst();
  await calls(["+919876500001", "TX-FLAT"]);
  const l = leadOf("+919876500001");
  expect(l.status).toBe("new");
  return l;
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOON_IST);
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const engine = await import("../src/domain/interestedLeads/engine.js");
  tickFn = engine.interestedLeadsTick;
  resetEngine = engine.resetEngineState;
  await installDeps();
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
  at(NOON_IST);
  env.dnc = new Set();
  env.approved = new Set(["tpl-flat", "tpl-co"]);
  env.checks = [];
  env.agent = "ag-kayal";
  env.batches = [];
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

/* ================================================================== analysis + matching */

describe("topic and matching", () => {
  it("business name → industry; the agent's client; up to 3 listings from the place / budget; the copy pre-selected; Topic column", async () => {
    const l = await flatLead();
    expect(l).toMatchObject({
      topic: "2BHK flat",
      locationHint: "Adyar",
      budgetHint: "1 crore",
      industryId: ids.re,
      matchedBy: "business",
      field: "Real estate",
      agentId: "ag-kayal",
      clientId: ids.client,
      copyId: ids.reCopy,
      status: "new",
    });
    // Adyar within budget first; 1.4 Cr (40 % above 1 Cr) is not suggested.
    expect(l.suggestedListingIds).toEqual([ids.adyar, ids.omr]);
    const list = await call("GET", `${IL}/leads?tab=leads&language=ta`, "EDITOR");
    expect(list.data.items[0]).toMatchObject({ topic: "2BHK flat", businessName: "Ravi Flat Promoters", copyName: "Flat details", industryId: ids.re });
    // The contact's tag carries the industry id.
    expect(fake.tables.whatsAppContactTag).toEqual([expect.objectContaining({ label: "Interested: Real estate", industryId: ids.re })]);
    expect(fake.tables.interestedLeadEvent.find((e) => e.type === "matched")?.detail).toMatch(/From the business name: Real estate; industry confirmed; client Sea View Homes; 2 listing suggestion\(s\); template copy “Flat details”/);
  });

  it("topic when the business name says nothing (KOT → Restaurant); no copy for it → the Generic one (never the old map); no Generic either → Needs review", async () => {
    await reviewFirst();
    settings({ templateMap: { Restaurant: { ta: "tpl-co" } } }); // the old map is never used to send
    await calls(["+919876500002", "TX-KOT"]);
    expect(leadOf("+919876500002")).toMatchObject({ topic: "KOT", industryId: ids.rest, matchedBy: "topic", field: "Restaurant", clientId: null, copyId: ids.coCopy, status: "new", industryConfirmed: true });

    fake.tables.interestedLead.length = 0;
    fake.tables.followUpTemplateCopy = fake.tables.followUpTemplateCopy.filter((x) => x.id !== ids.coCopy);
    await calls(["+919876500002", "TX-KOT"]);
    const l = leadOf("+919876500002");
    expect(l).toMatchObject({ industryId: ids.rest, copyId: null, status: "needs_review" });
    expect(l.reason).toMatch(/No approved template copy for Restaurant/);
    const r = await call("POST", `${C}/leads/${l.id}/send`, "ADMIN", {});
    expect(r.status).toBe(409);
    expect(r.data.details.code).toBe("no_template");
    expect(env.batches).toEqual([]);
  });

  it("neither → no industry: the Generic copy pre-selected and Manual Check; sent only after a person chooses Generic", async () => {
    await reviewFirst();
    await calls(["+919876500003", "TX-NONE"]);
    const l = leadOf("+919876500003");
    expect(l).toMatchObject({ topic: "pricing", industryId: null, matchedBy: null, copyId: ids.coCopy, status: "needs_review" });
    expect(l.reason).toMatch(/Industry not found.*Generic template/);
    expect(fake.tables.followUpIndustry).toHaveLength(2); // never invented
    expect(l).toMatchObject({ industryConfirmed: false, aiComment: expect.stringMatching(/Industry is unclear.*pricing.*Please check the audio/) });
    const early = await call("POST", `${C}/leads/${l.id}/send`, "ADMIN", {});
    expect(early.status).toBe(409);
    expect(early.data.details.code).toBe("industry_unconfirmed");
    expect(env.batches).toEqual([]);
    // Manual Check: a person listens and chooses Generic, then sends.
    expect((await call("POST", `${C}/leads/${l.id}/industry`, "ADMIN", { industryId: null })).status).toBe(200);
    const r = await call("POST", `${C}/leads/${l.id}/send`, "ADMIN", {});
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(env.batches[0]).toMatchObject({ templateId: "tpl-co", values: { first_name: "Customer" } });
  });

  it("an analysis without topic / place / budget still works (all empty, matched by the rest)", async () => {
    await reviewFirst();
    await calls(["+919876500001", "TX-OLD"]);
    expect(leadOf("+919876500001")).toMatchObject({ topic: null, locationHint: null, budgetHint: null, industryId: ids.re, suggestedListingIds: [] });
  });

  it("no client when the call's AI agent is linked to none", async () => {
    env.agent = "ag-other";
    await reviewFirst();
    await calls(["+919876500001", "TX-FLAT"]);
    const l = leadOf("+919876500001");
    expect(l).toMatchObject({ agentId: "ag-other", clientId: null, industryId: ids.re });
    // Listings then come from every client in the industry.
    expect(l.suggestedListingIds).toEqual([ids.adyar, ids.omr]);
  });
});

/* ================================================================== the modal: options, preview, send */

describe("send modal", () => {
  it("options: copies of the call's language, listings with the suggestions first, the pre-selection; admin only", async () => {
    const l = await flatLead();
    expect((await call("GET", `${C}/leads/${l.id}/send-options`, "EDITOR")).status).toBe(403);
    const o = (await call("GET", `${C}/leads/${l.id}/send-options`)).data;
    expect(o).toMatchObject({ copyId: ids.reCopy, listingId: ids.adyar, topic: "2BHK flat", industry: { name: "Real estate" }, client: { name: "Sea View Homes" }, hasConsentEvidence: true });
    expect(o.listings.map((x: any) => [x.id, x.suggested])).toEqual([
      [ids.adyar, true],
      [ids.omr, true],
      [ids.velachery, false],
    ]);
    expect(o.copies.map((c: any) => c.id).sort()).toEqual([ids.reCopy, ids.coCopy].sort());
  });

  it("preview: the message as sent, the photo as a LINK in the body; Meta's cached answer; nothing written", async () => {
    const l = await flatLead();
    const writes = fake.writes.length;
    const p = await call("POST", `${C}/leads/${l.id}/preview`, "ADMIN", { copyId: ids.reCopy, listingId: ids.adyar });
    expect(p.status, JSON.stringify(p.data)).toBe(200);
    expect(p.data).toMatchObject({ canSend: true, blocks: [], clientName: "Sea View Homes", industryName: "Real estate" });
    expect(p.data.body).toBe("வணக்கம் Customer, 2BHK Adyar at Adyar, Chennai: https://cdn.example.com/adyar.jpg");
    expect(env.checks.at(-1)).toEqual({ id: "tpl-flat", refresh: false });
    expect(fake.writes.slice(writes)).toEqual([]);
  });

  it("send: ONE message through the separate sender into the existing queue; who and when saved; Meta asked fresh", async () => {
    const l = await flatLead();
    const r = await call("POST", `${C}/leads/${l.id}/send`, "ADMIN", { copyId: ids.reCopy, listingId: ids.omr });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ status: "sending", copyId: ids.reCopy, copyName: "Flat details", listingId: ids.omr });
    expect(env.checks.at(-1)).toEqual({ id: "tpl-flat", refresh: true });
    expect(env.batches).toEqual([
      {
        templateId: "tpl-flat",
        phone: "919876500001",
        whatsappContactId: expect.any(String), // the contact Phase 2a created when the AI qualified the lead
        name: expect.stringMatching(/^Customer \d+$/),
        businessName: "Ravi Flat Promoters",
        body: "வணக்கம் Customer, 1BHK OMR at OMR: https://cdn.example.com/omr.jpg",
        placeholders: ["first_name", "title", "location", "photo"],
        values: { first_name: "Customer", title: "1BHK OMR", location: "OMR", photo: "https://cdn.example.com/omr.jpg" },
      },
    ]);
    const send = fake.tables.interestedLeadSend[0]!;
    expect(send).toMatchObject({ leadId: l.id, via: "manual", templateId: "tpl-flat", copyId: ids.reCopy, listingId: ids.omr, createdByEmail: "admin@test", status: "queued" });
    expect(send.whatsappSendId).toBe(fake.tables.whatsAppSend[0]!.id);
    expect(fake.tables.interestedLeadEvent.find((e) => e.type === "manual_sent")).toMatchObject({ newValue: "Flat details", userEmail: "admin@test" });
    // A second click can't send it twice.
    const again = await call("POST", `${C}/leads/${l.id}/send`, "ADMIN", { copyId: ids.reCopy, listingId: ids.omr });
    expect(again.status).toBe(409);
    expect(env.batches).toHaveLength(1);
  });

  it("the old Interested leads send route uses the same path: copies only, a templateId is ignored", async () => {
    const l = await flatLead();
    const r = await call("POST", `${IL}/leads/${l.id}/send`, "ADMIN", { templateId: "tpl-co", listingId: ids.adyar });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(env.batches[0]).toMatchObject({ templateId: "tpl-flat" });
  });

  it("an inactive listing can't be picked; an unknown copy or listing is a 404", async () => {
    const l = await flatLead();
    fake.tables.followUpListing.find((x) => x.id === ids.adyar)!.active = false;
    expect((await call("POST", `${C}/leads/${l.id}/send`, "ADMIN", { listingId: ids.adyar })).data.error).toMatch(/not active/);
    expect((await call("POST", `${C}/leads/${l.id}/send`, "ADMIN", { copyId: "nope" })).status).toBe(404);
    expect((await call("POST", `${C}/leads/${l.id}/send`, "ADMIN", { listingId: "nope" })).status).toBe(404);
    expect(env.batches).toEqual([]);
  });
});

/* ================================================================== one case per block rule */

describe("every block rule refuses the send with its code and a clear reason; nothing is queued", () => {
  const cases: [string, string, (lead: any) => void | Promise<void>, Record<string, unknown>, RegExp][] = [
    [
      "no consent evidence",
      "no_consent_evidence",
      (l) => {
        Object.assign(leadOf(l.phone), { consentLines: null, whatsappConsent: null });
      },
      {},
      /No consent evidence/,
    ],
    [
      "the customer said no on the call (not overridable, even with ticked lines)",
      "no_consent_evidence",
      (l) => {
        Object.assign(leadOf(l.phone), { consentLines: null, whatsappConsent: false });
      },
      { consentLines: [3] },
      /can't be overridden/,
    ],
    [
      "suppressed number (this feature's opt-out list)",
      "suppressed",
      () => {
        fake.seed("interestedLeadSuppression", { phone: "919876500001", reason: "opted_out" });
      },
      {},
      /opt-out list \(Opted out\)/,
    ],
    [
      "suppressed number (the existing do-not-contact lists)",
      "suppressed",
      () => {
        env.dnc = new Set(["+919876500001"]);
      },
      {},
      /do-not-contact/,
    ],
    [
      "same template already sent to the number by another feature",
      "duplicate_template",
      () => {
        fake.seed("whatsAppSend", { phone: "919876500001", templateId: "tpl-flat", status: "DELIVERED" });
      },
      {},
      /already received this template/,
    ],
    [
      "template not approved at send time (Meta asked fresh)",
      "template_not_approved",
      () => {
        env.approved.delete("tpl-flat");
      },
      {},
      /not approved in Meta \(PENDING\)/,
    ],
    [
      "missing template (no copy)",
      "no_template",
      () => {
        fake.tables.followUpTemplateCopy = [];
      },
      {},
      /No approved template copy/,
    ],
    [
      "the WhatsApp template changed since it was copied",
      "template_changed",
      () => {
        fake.tables.whatsAppTemplate.find((t) => t.id === "tpl-flat")!.body = "Changed {{first_name}} {{title}} {{location}} {{photo}}";
      },
      {},
      /changed since/,
    ],
    ["placeholder cannot be filled (no listing picked)", "placeholder_missing", () => {}, { listingId: null }, /No value for \{\{title\}\}, \{\{location\}\}, \{\{photo\}\}/],
    [
      "placeholder cannot be filled (the listing has no photo)",
      "placeholder_missing",
      () => {},
      { listingId: "velachery" },
      /No value for \{\{photo\}\}/,
    ],
    [
      "outside the sending window",
      "outside_window",
      () => {
        at(new Date("2026-12-11T22:30:00+05:30"));
      },
      {},
      /Outside the sending hours: next window opens/,
    ],
    [
      "daily cap reached",
      "cap_reached",
      () => {
        settings({ dailyCap: 2 });
        for (let i = 0; i < 2; i++) fake.seed("interestedLeadSend", { leadId: `other-${i}`, attempt: 1, via: "manual", status: "sent" });
      },
      {},
      /cap is reached \(2 of 2\)/,
    ],
    [
      "mode Off",
      "mode_off",
      async () => {
        expect((await call("PUT", `${IL}/mode`, "ADMIN", { mode: "off" })).status).toBe(200);
      },
      {},
      /Interested leads is Off/,
    ],
  ];

  it.each(cases)("%s", async (_name, code, arrange, body, reason) => {
    const l = await flatLead();
    await arrange(l);
    const listingId = body.listingId === "velachery" ? ids.velachery : "listingId" in body ? body.listingId : ids.adyar;
    const r = await call("POST", `${C}/leads/${l.id}/send`, "ADMIN", { ...body, listingId });
    expect(r.status, JSON.stringify(r.data)).toBe(409);
    expect(r.data.details.code).toBe(code);
    expect(r.data.error).toMatch(/^Not sent: /);
    expect(r.data.error).toMatch(reason);
    expect(r.data.details.blocks.map((b: any) => b.code)).toContain(code);
    expect(env.batches).toEqual([]);
    expect(fake.tables.interestedLeadSend.filter((s) => s.leadId === l.id)).toEqual([]);
    expect(leadOf(l.phone).status).not.toBe("sending");
  });

  it("the analysis failed: the lead waits in Needs review and needs a person's consent lines to be sent", async () => {
    await reviewFirst();
    generate.mockImplementationOnce(async () => {
      throw new Error("Ollama unreachable");
    });
    await calls(["+919876500001", "TX-FLAT"]);
    const l = leadOf("+919876500001");
    expect(l).toMatchObject({ status: "needs_review", analysisError: "Ollama unreachable" });
    const r = await call("POST", `${C}/leads/${l.id}/send`, "ADMIN", { copyId: ids.reCopy, listingId: ids.adyar });
    expect(r.status).toBe(409);
    expect(r.data.details.code).toBe("no_consent_evidence");
    expect(env.batches).toEqual([]);
  });

  it("a not-approved answer at send time is saved on the copy (as Re-check status would)", async () => {
    const l = await flatLead();
    env.approved.delete("tpl-flat");
    await call("POST", `${C}/leads/${l.id}/send`, "ADMIN", { listingId: ids.adyar });
    expect(fake.tables.followUpTemplateCopy.find((c) => c.id === ids.reCopy)).toMatchObject({ approvalStatus: "not_approved", approvalDetail: "PENDING" });
  });
});

/* ================================================================== the old map, tags, Shadow */

describe("Settings' template map → copies, once", () => {
  it("converted into industry copies on the first tick, never again; the map itself unchanged and read only", async () => {
    fake.tables.followUpTemplateCopy = [];
    const map = { "Real estate": { ta: "tpl-flat" }, Gone: { ta: "tpl-co" } };
    settings({ templateMap: map, templateMapConvertedAt: null });
    await tick();
    expect(fake.tables.followUpTemplateCopy).toEqual([
      expect.objectContaining({ name: "Flat details (from Settings)", kind: "industry", industryId: ids.re, language: "ta", sourceTemplateId: "tpl-flat", placeholderMap: { first_name: "contact.first_name" } }),
    ]);
    const s = fake.tables.interestedLeadSettings[0]!;
    expect(s.templateMapConvertedAt).toBeInstanceOf(Date);
    expect(s.templateMap).toEqual(map);
    expect(fake.tables.interestedLeadEvent.find((e) => e.newValue === "template copies")?.detail).toMatch(/converted into 1 template copy; skipped Gone\/ta: no industry/);
    await tick();
    expect((await call("GET", `${C}/templates`, "EDITOR")).status).toBe(200);
    expect(fake.tables.followUpTemplateCopy).toHaveLength(1);
  });
});

describe("tags carry the industry id", () => {
  it("a rename keeps ONE filter entry; the old tag keeps its name; filtering by the new name finds it", async () => {
    await flatLead();
    const ren = await call("PATCH", `${C}/industries/${ids.re}`, "ADMIN", { name: "Property" });
    expect(ren.status).toBe(200);
    expect(fake.tables.whatsAppContactTag[0]).toMatchObject({ label: "Interested: Real estate", industryId: ids.re }); // never rewritten
    const labels = (await call("GET", `${IL}/contact-tags`, "EDITOR")).data.items;
    expect(labels).toEqual([{ label: "Interested: Property", count: 1 }]);
    const { contactTagWhere } = await import("../src/domain/interestedLeads/contacts.js");
    const contactId = fake.tables.whatsAppContactTag[0]!.contactId;
    expect(await contactTagWhere("Interested: Property")).toEqual({ id: { in: [contactId] } });
    expect(await contactTagWhere("Interested: Real estate")).toEqual({ id: { in: [contactId] } });
  });
});

describe("Shadow judges the matched copy; nothing is sent", () => {
  it("would send the matched copy; a lead without an industry would go to a person", async () => {
    settings();
    // Phase D: Shadow runs Full auto's rules, so the industry's auto-send switch must be on for a "would send".
    fake.tables.followUpIndustry.find((i) => i.id === ids.re)!.autoSend = true;
    // …and exactly one listing that can fit (Full auto never picks between two).
    for (const id of [ids.velachery, ids.omr]) fake.tables.followUpListing.find((l) => l.id === id)!.active = false;
    expect((await call("PUT", `${IL}/mode`, "ADMIN", { mode: "shadow" })).status).toBe(200);
    await calls(["+919876500001", "TX-FLAT"], ["+919876500003", "TX-NONE"]);
    const rows = fake.tables.interestedLeadShadow;
    const of = (phone: string) => rows.find((r) => r.leadId === leadOf(phone).id)!;
    expect(of("+919876500001")).toMatchObject({ decision: "would_send", templateId: "tpl-flat", threshold: 0.85 });
    expect(of("+919876500003")).toMatchObject({ decision: "would_review" });
    expect(env.batches).toEqual([]);
  });

  it("Phase D: with the industry's auto-send off (the default) Shadow says a person decides, as Full auto would", async () => {
    settings();
    expect((await call("PUT", `${IL}/mode`, "ADMIN", { mode: "shadow" })).status).toBe(200);
    await calls(["+919876500001", "TX-FLAT"]);
    const row = fake.tables.interestedLeadShadow.find((r) => r.leadId === leadOf("+919876500001").id)!;
    expect(row).toMatchObject({ decision: "would_review", code: "industry_auto_off" });
    expect(env.batches).toEqual([]);
  });

  it("Phase D: two listings that could fit → a person picks (listing_ambiguous), as Full auto would", async () => {
    settings();
    fake.tables.followUpIndustry.find((i) => i.id === ids.re)!.autoSend = true;
    expect((await call("PUT", `${IL}/mode`, "ADMIN", { mode: "shadow" })).status).toBe(200);
    await calls(["+919876500001", "TX-FLAT"]);
    const row = fake.tables.interestedLeadShadow.find((r) => r.leadId === leadOf("+919876500001").id)!;
    expect(row).toMatchObject({ decision: "would_review", code: "listing_ambiguous" });
  });
});
