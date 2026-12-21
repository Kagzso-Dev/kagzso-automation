import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fakePrismaInterestedLeads.js";
import {
  defaultPlaceholderMap,
  followUpBlocks,
  FOLLOW_UP_ONLY_TEMPLATES,
  isFollowUpOnlyTemplate,
  unsafeMappings,
  type BlockInput,
} from "../src/domain/callFollowups/rules.js";

// Call follow-ups — the MAPPING GUARD for follow-up-only templates (industry_interest_v1, client_visit_v1,
// listing_share_v1, or a display name with "Call follow-up only"): their variables carry contact-field names but mean
// industry / client / listing values. Every placeholder but first_name must be filled from Industry, Client or Listing;
// otherwise the copy is "Not ready" and preview / send are blocked with mapping_unsafe (409, nothing reaches the sender).
// No network; the existing send path is never used.

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaInterestedLeads.js")).db }));

/* ================================================================== the rule itself */

const LISTING_SHARE = ["first_name", "full_name", "business_name", "last_name", "phone"];
const TWO = ["first_name", "business_name"];

describe("unsafeMappings (rules)", () => {
  it("1. default mapping of a follow-up-only template: 4 unsafe for listing_share, 1 for industry_interest and client_visit", () => {
    expect(unsafeMappings(LISTING_SHARE, defaultPlaceholderMap(LISTING_SHARE), true)).toEqual(["full_name", "business_name", "last_name", "phone"]);
    for (const name of ["industry_interest_v1", "client_visit_v1"]) {
      expect(unsafeMappings(TWO, defaultPlaceholderMap(TWO), isFollowUpOnlyTemplate({ metaTemplateName: name })), name).toEqual(["business_name"]);
    }
    // Not mapped at all counts as unsafe too.
    expect(unsafeMappings(TWO, { first_name: "contact.first_name" }, true)).toEqual(["business_name"]);
  });

  it("2. the correct mapping: nothing unsafe, and no mapping_unsafe block", () => {
    const map = { first_name: "contact.first_name", full_name: "listing.title", business_name: "listing.location", last_name: "listing.price", phone: "listing.photo_url" };
    expect(unsafeMappings(LISTING_SHARE, map, true)).toEqual([]);
    expect(unsafeMappings(TWO, { first_name: "contact.first_name", business_name: "industry.name" }, true)).toEqual([]);
    expect(unsafeMappings(TWO, { first_name: "contact.first_name", business_name: "client.name" }, true)).toEqual([]);
  });

  it("3. first_name may stay on the customer's first name (the only contact value allowed)", () => {
    expect(unsafeMappings(["first_name"], { first_name: "contact.first_name" }, true)).toEqual([]);
    // …but a contact value under any other name is flagged, even one that is not its default.
    expect(unsafeMappings(TWO, { first_name: "contact.first_name", business_name: "contact.full_name" }, true)).toEqual(["business_name"]);
  });

  it("4. any other template is never flagged; the Meta name is the key, the display-name marker a second signal", () => {
    expect(FOLLOW_UP_ONLY_TEMPLATES).toEqual(["industry_interest_v1", "client_visit_v1", "listing_share_v1"]);
    expect(isFollowUpOnlyTemplate({ metaTemplateName: "welcome_interested_v1", displayName: "Call follow-up · Welcome (Tamil)" })).toBe(false);
    expect(isFollowUpOnlyTemplate({ metaTemplateName: "kagzso_intro", displayName: "Company intro" })).toBe(false);
    expect(unsafeMappings(LISTING_SHARE, defaultPlaceholderMap(LISTING_SHARE), false)).toEqual([]);
    // Meta name alone (display name renamed): still guarded. Marker alone (a later template): guarded.
    expect(isFollowUpOnlyTemplate({ metaTemplateName: "listing_share_v1", displayName: "Renamed by someone" })).toBe(true);
    expect(isFollowUpOnlyTemplate({ metaTemplateName: "offer_v2", displayName: "⛔ NOT FOR BULK · Call follow-up only · Offer" })).toBe(true);
    // The block list: unchanged without unsafe placeholders, one mapping_unsafe block with them.
    const base: BlockInput = {
      modeOff: false,
      notSendable: null,
      consentProblem: null,
      suppressed: null,
      copyName: "Copy",
      duplicate: false,
      approval: { checked: true, approved: true, detail: "APPROVED" },
      copyProblem: null,
      missing: [],
      window: { open: true, opensAt: null },
      sentToday: 0,
      dailyCap: 20,
    };
    expect(followUpBlocks(base)).toEqual([]);
    expect(followUpBlocks({ ...base, unsafeMapping: [] })).toEqual([]);
    expect(followUpBlocks({ ...base, unsafeMapping: ["phone"] }).map((b) => b.code)).toEqual(["mapping_unsafe"]);
  });
});

/* ================================================================== over HTTP: copy view, preview, send */

const realFetch = globalThis.fetch;
const outbound = vi.fn(async () => {
  throw new Error("Call follow-ups tests must not make network calls");
});
let server: Server;
let base = "";
const C = "/api/call-followups";
const IL = "/api/interested-leads";
const NOON_IST = new Date("2026-12-12T12:00:00+05:30");
const MIN = 60_000;

const token = () => jwt.sign({ sub: "cfg-admin", email: "admin@test", role: "ADMIN" }, process.env.JWT_ACCESS_SECRET!);
async function call(method: string, path: string, body?: unknown) {
  const h: Record<string, string> = { Authorization: `Bearer ${token()}` };
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await realFetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: (await res.json()) as any };
}

const QUESTION = "Agent: WhatsApp-ல் விவரங்களை அனுப்பலாமா?";
const ANSWER = { interested: true, whatsapp_consent: true, confidence: 0.93, field: "Real estate", industry_confidence: 0.95, evidence: "keen", consent_lines: [QUESTION, "Customer: TX-LS yes please"], topic: "2BHK flat", location: "Anna Nagar", budget: "70 lakh" };
const env = { batches: [] as any[] };

async function installDeps() {
  (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps({
    generate: async (p: string) => (p.includes("TX-LS") ? ANSWER : { interested: false, whatsapp_consent: false, confidence: 0.9, field: null, evidence: "", consent_lines: [] }),
    templateStatus: async () => {
      throw new Error("not used");
    },
    messagingLimitTier: async () => "TIER_250",
    doNotCallPhones: async () => new Set<string>(),
    businessFor: async () => "Ravi Flat Promoters",
    createSendBatch: async () => {
      throw new Error("the existing send path is never used");
    },
    rand: () => 0,
  });
  (await import("../src/domain/callFollowups/catalog.js")).setCatalogDeps({
    templateCheck: async () => ({ checked: true, approved: true, detail: "APPROVED", headerType: null }),
  });
  (await import("../src/domain/callFollowups/deps.js")).setFollowUpDeps({
    agentForCall: async () => "ag-kayal",
    createBatch: async (m) => {
      env.batches.push(m);
      const batch = fake.seed("whatsAppSendBatch", { templateId: m.templateId, minDelaySec: 0, maxDelaySec: 0, total: 1 });
      fake.seed("whatsAppSend", { batchId: batch.id, templateId: m.templateId, phone: m.phone, name: m.name, body: m.body, status: "QUEUED" });
      return batch.id;
    },
  });
}

const ids = { re: "", listing: "" };
const MAPPED = { first_name: "contact.first_name", full_name: "listing.title", business_name: "listing.location", last_name: "listing.price", phone: "listing.photo_url" };

/** The Tamil listing_share_v1 as "Create in Meta" registered it, the catalog, Review first, and one matched lead. */
async function setup() {
  fake.seed("whatsAppTemplate", {
    id: "tpl-ls",
    name: "Call follow-up only · Listing share (Tamil)",
    providerTemplateName: "listing_share_v1",
    languageCode: "ta",
    body: "வணக்கம் {{first_name}}, இதோ:\n⭐ {{full_name}}\n📍 இடம்: {{business_name}}\n💰 விலை: {{last_name}}\n📷 படங்கள்: {{phone}}\nபதில் அனுப்புங்கள்.",
    variables: LISTING_SHARE,
  });
  ids.re = fake.seed("followUpIndustry", { name: "Real estate", keywords: ["flat", "promoters"] }).id;
  const client = fake.seed("followUpClient", { industryId: ids.re, name: "Green Homes", agentIds: ["ag-kayal"] }).id;
  ids.listing = fake.seed("followUpListing", { clientId: client, title: "2 BHK Apartment", location: "Anna Nagar, Chennai", price: "₹65 லட்சம்", photoUrls: ["https://cdn.example.com/a.jpg"], active: true }).id;
  fake.seed("interestedLeadSettings", { id: "default", templateMapConvertedAt: new Date(), testMode: false });
  expect((await call("PUT", `${IL}/mode`, { mode: "review_first" })).status).toBe(200);
  fake.seed("aiCallRunFlow", { runId: "run-ta", flowVersion: { flow: { language: "ta" } } });
  fake.seed("aiAgent", { id: "ag-kayal", name: "Kayal", language: "ta" });
  fake.seed("aiCallLog", {
    runId: "run-ta",
    position: 1,
    phone: "+919876500001",
    customerName: "Ravi Kumar",
    status: "COMPLETED",
    outcome: "interested",
    providerCallId: "plivo-1",
    transcript: ["Agent: வணக்கம்", "Customer: TX-LS 2BHK flat", QUESTION, "Customer: TX-LS yes please"].join("\n"),
    startedAt: new Date(Date.now() - 2 * MIN),
    endedAt: new Date(Date.now() + MIN),
  });
  vi.setSystemTime(new Date(Date.now() + 4 * MIN));
  const engine = await import("../src/domain/interestedLeads/engine.js");
  engine.resetEngineState();
  await engine.interestedLeadsTick(new Date());
  const lead = fake.tables.interestedLead.find((l) => l.phone === "+919876500001")!;
  // No copy existed when it was matched, so it waits in Needs review (a person may send from there).
  expect(lead.status).toBe("needs_review");
  return lead;
}
const copyOf = (placeholderMap?: Record<string, string>) =>
  call("POST", `${C}/templates`, { sourceTemplateId: "tpl-ls", name: placeholderMap ? "LS mapped" : "LS defaults", kind: "industry", industryId: ids.re, ...(placeholderMap ? { placeholderMap } : {}) });

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOON_IST);
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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
  fake.reset();
  (await import("../src/domain/interestedLeads/store.js")).resetStoreState();
  vi.setSystemTime(NOON_IST);
  env.batches = [];
  outbound.mockClear();
  globalThis.fetch = outbound as unknown as typeof fetch;
});
afterEach(() => {
  expect(outbound).not.toHaveBeenCalled();
  expect(fake.foreignWrites().filter((w) => w !== "whatsAppContact.create")).toEqual([]);
  globalThis.fetch = realFetch;
});

describe("mapping guard over HTTP", () => {
  it("5. a copy left on the default mapping: Not ready, preview blocked (mapping_unsafe), send 409, nothing reaches the sender", async () => {
    const lead = await setup();
    const copy = await copyOf();
    expect(copy.status, JSON.stringify(copy.data)).toBe(201);
    expect(copy.data.ready).toBe(false);
    expect(copy.data.problems).toContain(
      "{{full_name}}, {{business_name}}, {{last_name}}, {{phone}} must be filled from the industry, client or listing (this is a Call follow-up template), not from the customer's own details: change the mapping in Templates.",
    );

    const p = await call("POST", `${C}/leads/${lead.id}/preview`, { copyId: copy.data.id, listingId: ids.listing });
    expect(p.status).toBe(200);
    expect(p.data.canSend).toBe(false);
    expect(p.data.blocks).toEqual([{ code: "mapping_unsafe", reason: expect.stringContaining("“LS defaults”: {{full_name}}, {{business_name}}, {{last_name}}, {{phone}} must be filled") }]);

    const s = await call("POST", `${C}/leads/${lead.id}/send`, { copyId: copy.data.id, listingId: ids.listing });
    expect(s.status).toBe(409);
    expect(s.data.details?.code).toBe("mapping_unsafe");
    expect(env.batches).toEqual([]);
    expect(fake.tables.whatsAppSend).toEqual([]);
    expect(fake.tables.interestedLeadSend).toEqual([]);
    expect(fake.tables.interestedLead.find((l) => l.id === lead.id)!.status).toBe(lead.status);

    // Renaming the WhatsApp template (marker gone) does not lift the guard: the Meta name is the key.
    fake.tables.whatsAppTemplate[0]!.name = "Listing share";
    const again = await call("GET", `${C}/templates?language=ta`);
    expect(again.data.items.find((c: any) => c.id === copy.data.id).ready).toBe(false);
  });

  it("6. the correctly mapped copy: Ready, preview sendable with the listing's values, ONE message through the separate sender", async () => {
    const lead = await setup();
    const copy = await copyOf(MAPPED);
    expect(copy.status).toBe(201);
    expect(copy.data).toMatchObject({ ready: true, problems: [] });

    const p = await call("POST", `${C}/leads/${lead.id}/preview`, { copyId: copy.data.id, listingId: ids.listing });
    expect(p.data).toMatchObject({ canSend: true, blocks: [] });
    expect(p.data.body).toBe("வணக்கம் Ravi, இதோ:\n⭐ 2 BHK Apartment\n📍 இடம்: Anna Nagar, Chennai\n💰 விலை: ₹65 லட்சம்\n📷 படங்கள்: https://cdn.example.com/a.jpg\nபதில் அனுப்புங்கள்.");

    const s = await call("POST", `${C}/leads/${lead.id}/send`, { copyId: copy.data.id, listingId: ids.listing });
    expect(s.status, JSON.stringify(s.data)).toBe(200);
    expect(env.batches).toHaveLength(1);
    expect(env.batches[0]).toMatchObject({
      templateId: "tpl-ls",
      placeholders: LISTING_SHARE,
      values: { first_name: "Ravi", full_name: "2 BHK Apartment", business_name: "Anna Nagar, Chennai", last_name: "₹65 லட்சம்", phone: "https://cdn.example.com/a.jpg" },
    });
  });
});
