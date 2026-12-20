import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fakePrismaInterestedLeads.js";

// Call follow-ups, PHASE A (/api/call-followups + the Interested leads glue), over HTTP on an in-memory Prisma:
//   - the catalogue: industries (with keywords, unique across industries), clients (linked AI agents), listings
//     (https photo links); the tree with counts; admins edit, editors only look
//   - the industries ARE the interest fields: Interested leads' settings show them, a rename keeps the
//     template-per-industry map in step, a delete removes it; old leads / tags are never rewritten
//   - template copies: a snapshot of an existing WhatsApp template (Meta name, language, body, placeholders, header,
//     approval when copied); the mapping is checked against the template's placeholders; the text can't be changed;
//     editing or deleting a copy never writes the WhatsApp template; "Re-check status" asks Meta afresh
//   - deletes are refused while a copy uses the industry / client / listing
//   - the Leads list filters by call language and carries business, topic (Phase C's analysis) and who sent it
//   - tables missing (0055 not run) → 503 that says what to run
//   - nothing is ever written to an existing table; no network call

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaInterestedLeads.js")).db }));

const realFetch = globalThis.fetch;
const outbound = vi.fn(async () => {
  throw new Error("Call follow-ups tests must not make network calls");
});

let server: Server;
let base = "";
const C = "/api/call-followups";
const IL = "/api/interested-leads";

type Who = "ADMIN" | "EDITOR";
let testSeq = 0;
const token = (who: Who) => jwt.sign({ sub: `cf-${who}-${testSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);
async function call(method: string, path: string, who: Who | null = "ADMIN", body?: unknown) {
  const h: Record<string, string> = {};
  if (who) h.Authorization = `Bearer ${token(who)}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await realFetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, data: (type.includes("json") ? await res.json() : await res.text()) as any };
}

/** Meta's answer per template id: approved or not, and a header that needs a parameter. */
const meta = vi.hoisted(() => ({ approved: new Set<string>(), header: new Map<string, string>(), checks: [] as { id: string; refresh: boolean }[], down: false }));

const SETTINGS = {
  confidenceThreshold: 0.85,
  dailyCap: 50,
  gapMinSec: 20,
  gapMaxSec: 60,
  startTime: "09:00",
  endTime: "21:00",
  timezone: "Asia/Kolkata",
  templateMap: {},
  optOutPausePct: 3,
  failurePauseCount: 3,
  shadowMinDays: 7,
  shadowMinDecisions: 50,
};

beforeAll(async () => {
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  (await import("../src/domain/callFollowups/catalog.js")).setCatalogDeps({
    templateCheck: async (id, refresh) => {
      meta.checks.push({ id, refresh });
      if (meta.down) return { checked: false, approved: false, detail: "Meta could not be reached", headerType: null };
      return { checked: true, approved: meta.approved.has(id), detail: meta.approved.has(id) ? "APPROVED" : "PENDING", headerType: meta.header.get(id) ?? null };
    },
  });
  (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps({
    messagingLimitTier: async () => "TIER_250",
    templateStatus: async () => ({ approved: true, detail: "APPROVED" }),
    doNotCallPhones: async () => new Set<string>(),
    businessFor: async (_callLogId, phone) => (phone === "+919876500001" ? "Ravi Foods" : null),
  });
});
afterAll(async () => {
  server?.close();
  (await import("../src/domain/callFollowups/catalog.js")).setCatalogDeps();
  (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps();
});
beforeEach(async () => {
  testSeq++;
  fake.reset();
  (await import("../src/domain/interestedLeads/store.js")).resetStoreState();
  fake.missing = false;
  meta.approved = new Set(["tpl-flat", "tpl-hello"]);
  meta.header = new Map();
  meta.checks = [];
  meta.down = false;
  outbound.mockClear();
  globalThis.fetch = outbound as unknown as typeof fetch;
  fake.seed("whatsAppTemplate", {
    id: "tpl-flat",
    name: "Flat details",
    providerTemplateName: "flat_details",
    languageCode: "ta",
    body: "வணக்கம் {{first_name}}, {{title}} at {{location}}: {{photo}}",
    variables: ["first_name", "title", "location", "photo"],
  });
  fake.seed("whatsAppTemplate", { id: "tpl-hello", name: "Hello", providerTemplateName: "hello_en", languageCode: "en_US", body: "Hi {{first_name}} from {{business_name}}", variables: ["first_name", "business_name"] });
  fake.seed("whatsAppTemplate", { id: "tpl-draft", name: "Draft", providerTemplateName: null, languageCode: "en" });
  fake.seed("aiAgent", { id: "ag-kayal", name: "Kayal", language: "ta" });
});
afterEach(() => {
  expect(outbound).not.toHaveBeenCalled();
  expect(fake.foreignWrites()).toEqual([]); // whatsapp_templates, ai_agents, call logs…: only ever read
  globalThis.fetch = realFetch;
});

/** Industry → client → listing, made through the API. */
async function tree() {
  const ind = await call("POST", `${C}/industries`, "ADMIN", { name: "Real estate", keywords: ["flat", "villa"] });
  expect(ind.status, JSON.stringify(ind.data)).toBe(201);
  const cl = await call("POST", `${C}/industries/${ind.data.id}/clients`, "ADMIN", { name: "Sea View Homes", agentIds: ["ag-kayal"] });
  expect(cl.status, JSON.stringify(cl.data)).toBe(201);
  const li = await call("POST", `${C}/clients/${cl.data.id}/listings`, "ADMIN", { title: "2BHK Adyar", location: "Adyar", price: "₹95L", photoUrls: ["https://cdn.example.com/a.jpg"] });
  expect(li.status, JSON.stringify(li.data)).toBe(201);
  return { industryId: ind.data.id as string, clientId: cl.data.id as string, listingId: li.data.id as string };
}

describe("access", () => {
  it.each([
    ["GET", "/catalog", null, 401],
    ["GET", "/catalog", "EDITOR", 200],
    ["GET", "/templates", "EDITOR", 200],
    ["GET", "/templates/sources", "EDITOR", 403],
    ["POST", "/industries", "EDITOR", 403],
    ["PATCH", "/industries/x", "EDITOR", 403],
    ["DELETE", "/industries/x", "EDITOR", 403],
    ["POST", "/industries/x/clients", "EDITOR", 403],
    ["POST", "/clients/x/listings", "EDITOR", 403],
    ["POST", "/templates", "EDITOR", 403],
    ["POST", "/templates/x/recheck", "EDITOR", 403],
    ["DELETE", "/templates/x", "EDITOR", 403],
  ] as const)("%s %s as %s → %i", async (method, path, who, status) => {
    const r = await call(method, `${C}${path}`, who, method === "GET" || method === "DELETE" ? undefined : { name: "X" });
    expect(r.status).toBe(status);
    expect(fake.tables.followUpIndustry).toHaveLength(0);
  });
});

describe("industries, clients, listings", () => {
  it("builds the tree with counts (and the agents' names)", async () => {
    await tree();
    await call("POST", `${C}/industries`, "ADMIN", { name: "Restaurant" });
    const r = await call("GET", `${C}/catalog`, "EDITOR");
    expect(r.status).toBe(200);
    expect(r.data.industries.map((i: any) => [i.name, i.counts])).toEqual([
      ["Real estate", { clients: 1, listings: 1, templates: 0 }],
      ["Restaurant", { clients: 0, listings: 0, templates: 0 }],
    ]);
    const client = r.data.industries[0].clients[0];
    expect(client).toMatchObject({ name: "Sea View Homes", agents: [{ id: "ag-kayal", name: "Kayal", language: "ta" }], counts: { listings: 1, activeListings: 1 } });
    expect(client.listings[0]).toMatchObject({ title: "2BHK Adyar", photoUrls: ["https://cdn.example.com/a.jpg"], active: true });
    expect(r.data.industries[0].keywords).toEqual(["flat", "villa"]);
  });

  it.each([
    ["a duplicate name (another case)", { name: " real ESTATE " }, /already exists/],
    ["an empty name", { name: "  " }, /Enter the industry's name/],
    ["a keyword of another industry", { name: "Hotels", keywords: ["VILLA"] }, /already a keyword of Real estate/],
  ])("refuses %s", async (_label, body, msg) => {
    await call("POST", `${C}/industries`, "ADMIN", { name: "Real estate", keywords: ["villa"] });
    const r = await call("POST", `${C}/industries`, "ADMIN", body);
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(msg);
    expect(fake.tables.followUpIndustry).toHaveLength(1);
  });

  it("refuses an unknown AI agent and a non-https photo link", async () => {
    const { industryId, clientId } = await tree();
    const a = await call("POST", `${C}/industries/${industryId}/clients`, "ADMIN", { name: "Other", agentIds: ["ag-nope"] });
    expect(a.status).toBe(400);
    const p = await call("POST", `${C}/clients/${clientId}/listings`, "ADMIN", { title: "Villa", photoUrls: ["http://cdn.example.com/v.jpg"] });
    expect(p.status).toBe(400);
    expect(p.data.error).toMatch(/https/);
  });

  it("deleting an industry takes its clients and listings with it, and logs it", async () => {
    const { industryId } = await tree();
    const r = await call("DELETE", `${C}/industries/${industryId}`);
    expect(r.status).toBe(200);
    expect(r.data).toEqual({ clients: 1, listings: 1 });
    expect([fake.tables.followUpIndustry, fake.tables.followUpClient, fake.tables.followUpListing].map((t) => t.length)).toEqual([0, 0, 0]);
    expect(fake.tables.interestedLeadEvent.map((e) => e.type)).toContain("industry_changed");
  });
});

describe("the industries are Interested leads' interest fields", () => {
  it("settings show them; a rename moves the template map, a delete removes it; old leads keep their field", async () => {
    await call("POST", `${C}/industries`, "ADMIN", { name: "Website" });
    const crm = await call("POST", `${C}/industries`, "ADMIN", { name: "CRM" });
    fake.seed("interestedLead", { callLogId: "c1", phone: "+919876500009", field: "CRM", status: "new" });
    // The template map as saved before Phase C (read only since: a templateMap sent with the settings is ignored).
    fake.seed("interestedLeadSettings", { id: "default", templateMap: { CRM: { en: "tpl-hello" } }, templateMapConvertedAt: new Date() });
    const put = await call("PUT", `${IL}/settings`, "ADMIN", { ...SETTINGS, fields: ["Ignored"], templateMap: { Website: { en: "tpl-hello" } } });
    expect(put.status, JSON.stringify(put.data)).toBe(200);
    expect(put.data.fields).toEqual(["CRM", "Website"]); // a `fields` sent with the settings is ignored
    expect(put.data.templateMap).toEqual({ CRM: { en: "tpl-hello" } }); // and so is a templateMap (Phase C)
    const ren = await call("PATCH", `${C}/industries/${crm.data.id}`, "ADMIN", { name: "CRM software" });
    expect(ren.status).toBe(200);
    let s = await call("GET", `${IL}/settings`);
    expect(s.data.fields).toEqual(["CRM software", "Website"]);
    expect(s.data.templateMap).toEqual({ "CRM software": { en: "tpl-hello" } });
    expect(fake.tables.interestedLead[0]!.field).toBe("CRM"); // never rewritten
    await call("DELETE", `${C}/industries/${crm.data.id}`);
    s = await call("GET", `${IL}/settings`);
    expect(s.data.fields).toEqual(["Website"]);
    expect(s.data.templateMap).toEqual({});
  });
});

describe("template copies", () => {
  it("copies a template: Meta name, language, body, placeholders and approval when copied; the original is only read", async () => {
    const { industryId, clientId, listingId } = await tree();
    const r = await call("POST", `${C}/templates`, "ADMIN", {
      sourceTemplateId: "tpl-flat",
      kind: "industry",
      industryId,
      clientId,
      listingId,
      placeholderMap: { title: "listing.title", location: "listing.location", photo: "listing.photo_url" },
    });
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    expect(r.data).toMatchObject({
      name: "Flat details",
      kind: "industry",
      language: "ta",
      metaTemplateName: "flat_details",
      metaLanguageCode: "ta",
      placeholders: ["first_name", "title", "location", "photo"],
      // first_name: left out, so the default by its name
      placeholderMap: { first_name: "contact.first_name", title: "listing.title", location: "listing.location", photo: "listing.photo_url" },
      approvalAtCopy: "approved",
      approvalStatus: "approved",
      sourceState: "same",
      ready: true,
      problems: [],
    });
    expect(meta.checks).toEqual([{ id: "tpl-flat", refresh: false }]);
    const tpl = await call("GET", `${C}/catalog`);
    expect(tpl.data.industries[0].counts.templates).toBe(1);
  });

  it("the message text can't be changed; editing and deleting a copy never touch the WhatsApp template", async () => {
    const before = JSON.stringify(fake.tables.whatsAppTemplate);
    const c = await call("POST", `${C}/templates`, "ADMIN", { sourceTemplateId: "tpl-hello", kind: "company" });
    expect(c.status, JSON.stringify(c.data)).toBe(201);
    expect(c.data).toMatchObject({ language: "en", placeholderMap: { first_name: "contact.first_name", business_name: "contact.business_name" }, ready: true });
    const e = await call("PATCH", `${C}/templates/${c.data.id}`, "ADMIN", { name: "Hello (company)", body: "New words {{1}}", placeholders: ["1"] });
    expect(e.status).toBe(200);
    expect(e.data).toMatchObject({ name: "Hello (company)", body: "Hi {{first_name}} from {{business_name}}", placeholders: ["first_name", "business_name"] });
    // 0063: the language's only Generic template is the fallback of every industry: it can't be deleted or turned into another kind.
    const last = await call("DELETE", `${C}/templates/${c.data.id}`);
    expect(last.status).toBe(409);
    expect(last.data.error).toMatch(/only Generic template for this language/);
    const second = await call("POST", `${C}/templates`, "ADMIN", { sourceTemplateId: "tpl-hello", kind: "company", name: "Second" });
    expect(second.status, JSON.stringify(second.data)).toBe(201);
    expect((await call("DELETE", `${C}/templates/${c.data.id}`)).status).toBe(200);
    expect(fake.tables.followUpTemplateCopy.map((x) => x.id)).toEqual([second.data.id]);
    expect(JSON.stringify(fake.tables.whatsAppTemplate)).toBe(before);
  });

  it.each([
    ["a template with no Meta name", { sourceTemplateId: "tpl-draft", kind: "company" }, 400, /no Meta template name/],
    ["an unknown template", { sourceTemplateId: "nope", kind: "company" }, 404, /not found/],
    ["a listing value without a listing", { sourceTemplateId: "tpl-hello", kind: "company", placeholderMap: { first_name: "listing.title" } }, 400, /pick the copy's listing first/],
    ["a placeholder the template doesn't have", { sourceTemplateId: "tpl-hello", kind: "company", placeholderMap: { nope: "contact.phone" } }, 400, /no placeholder \{\{nope\}\}/],
    ["an unknown value", { sourceTemplateId: "tpl-hello", kind: "company", placeholderMap: { first_name: "contact.email" } }, 400, /unknown value/],
    ["a company template with an industry", { sourceTemplateId: "tpl-hello", kind: "company", industryId: "x" }, 400, /no industry, client or listing/],
    ["an industry template with no industry", { sourceTemplateId: "tpl-hello", kind: "industry" }, 400, /Pick the industry/],
  ])("refuses %s", async (_label, body, status, msg) => {
    const r = await call("POST", `${C}/templates`, "ADMIN", body);
    expect(r.status).toBe(status);
    expect(r.data.error).toMatch(msg);
    expect(fake.tables.followUpTemplateCopy).toHaveLength(0);
  });

  it("shows why a copy can't be sent: not approved, an image header, the original changed", async () => {
    meta.approved.delete("tpl-hello");
    meta.header.set("tpl-hello", "IMAGE");
    const c = await call("POST", `${C}/templates`, "ADMIN", { sourceTemplateId: "tpl-hello", kind: "company" });
    expect(c.data.ready).toBe(false);
    expect(c.data.problems.join(" | ")).toMatch(/IMAGE header.*can't be sent.*\| Not approved in Meta/);
    fake.tables.whatsAppTemplate.find((t) => t.id === "tpl-hello")!.body = "Changed {{first_name}} {{business_name}}";
    const list = await call("GET", `${C}/templates?language=en`, "EDITOR");
    expect(list.data.items[0]).toMatchObject({ sourceState: "changed" });
    expect(list.data.items[0].problems.at(-1)).toMatch(/changed since it was copied/);
  });

  it("Re-check status asks Meta afresh and updates the approval", async () => {
    meta.down = true;
    const c = await call("POST", `${C}/templates`, "ADMIN", { sourceTemplateId: "tpl-hello", kind: "company" });
    expect(c.data).toMatchObject({ approvalAtCopy: "unchecked", approvalStatus: "unchecked" });
    expect(c.data.problems).toContain("Approval not checked yet: use Re-check status.");
    meta.down = false;
    const r = await call("POST", `${C}/templates/${c.data.id}/recheck`);
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ approvalAtCopy: "unchecked", approvalStatus: "approved", ready: true });
    expect(meta.checks.at(-1)).toEqual({ id: "tpl-hello", refresh: true });
  });

  it("lists copies by call language; an unknown language is refused", async () => {
    await call("POST", `${C}/templates`, "ADMIN", { sourceTemplateId: "tpl-hello", kind: "company" });
    const { industryId } = await tree();
    await call("POST", `${C}/templates`, "ADMIN", { sourceTemplateId: "tpl-flat", kind: "industry", industryId });
    expect((await call("GET", `${C}/templates?language=ta`, "EDITOR")).data.items.map((c: any) => c.metaTemplateName)).toEqual(["flat_details"]);
    expect((await call("GET", `${C}/templates?language=en`, "EDITOR")).data.items.map((c: any) => c.metaTemplateName)).toEqual(["hello_en"]);
    expect((await call("GET", `${C}/templates`, "EDITOR")).data.items).toHaveLength(2);
    expect((await call("GET", `${C}/templates?language=xx`, "EDITOR")).status).toBe(400);
  });

  it("an industry, client or listing a copy uses can't be deleted", async () => {
    const { industryId, clientId, listingId } = await tree();
    const c = await call("POST", `${C}/templates`, "ADMIN", { sourceTemplateId: "tpl-flat", kind: "industry", industryId, clientId, listingId, placeholderMap: { title: "listing.title", location: "listing.location", photo: "listing.photo_url" } });
    expect(c.status).toBe(201);
    for (const path of [`/listings/${listingId}`, `/clients/${clientId}`, `/industries/${industryId}`]) {
      const r = await call("DELETE", `${C}${path}`);
      expect(r.status, path).toBe(409);
      expect(r.data.error).toMatch(/Flat details/);
    }
    expect([fake.tables.followUpIndustry, fake.tables.followUpClient, fake.tables.followUpListing].map((t) => t.length)).toEqual([1, 1, 1]);
  });
});

describe("Leads list (WhatsApp follow-ups)", () => {
  it("filters by call language and carries business, topic and who sent it", async () => {
    fake.seed("interestedLead", { callLogId: "c1", phone: "+919876500001", waPhone: "919876500001", language: "ta", status: "sent", field: "Real estate" });
    fake.seed("interestedLead", { callLogId: "c2", phone: "+919876500002", waPhone: "919876500002", language: "en", status: "new", field: "Real estate" });
    const ta = fake.tables.interestedLead[0]!;
    fake.seed("interestedLeadSend", { leadId: ta.id, attempt: 1, via: "manual", createdByEmail: "admin@test", templateId: "tpl-flat", sentAt: new Date("2026-12-11T07:00:00Z") });
    const r = await call("GET", `${IL}/leads?tab=leads&language=ta`, "EDITOR");
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.items.map((l: any) => l.phone)).toEqual(["+919876500001"]);
    expect(r.data.items[0]).toMatchObject({ businessName: "Ravi Foods", topic: null, sentBy: "admin@test", sentByAt: "2026-12-11T07:00:00.000Z" });
    expect((await call("GET", `${IL}/leads?tab=leads&language=en`, "EDITOR")).data.items.map((l: any) => l.phone)).toEqual(["+919876500002"]);
    expect((await call("GET", `${IL}/leads?tab=leads&language=xx`, "EDITOR")).status).toBe(400);
  });
});

describe("migration not run", () => {
  it("answers 503 and says which migration to run", async () => {
    fake.missing = true;
    const r = await call("GET", `${C}/catalog`, "EDITOR");
    expect(r.status).toBe(503);
    expect(r.data.error).toMatch(/0055_call_followups/);
  });
});
