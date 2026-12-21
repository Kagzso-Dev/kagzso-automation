import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  aiCallCustomerInput,
  createContactInput,
  detectAiCallCustomerColumns,
  detectImportColumns,
  displayIndustry,
  industryColumn,
  industryEdit,
  industryText,
  industryUpdate,
  pickIndustryColumn,
  updateWhatsAppContactInput,
} from "@dispatch/shared";
import { fake } from "./fakePrismaPlus.js";

// One "Industry" for every contact: the industry, else the business name, else a dash. The same rule in the lists, the
// search, the exports, the template variables and the AI calls; imports and edits never touch the other value.

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaPlus.js")).db }));
const queued = vi.hoisted(() => [] as Record<string, any>[]);
vi.mock("../src/queue/queues.js", async (orig) => ({
  ...(await orig<typeof import("../src/queue/queues.js")>()),
  enqueueContactImport: async (job: Record<string, any>) => (queued.push(job), `job-${queued.length}`),
}));
vi.mock("../src/domain/sendingDomainPolicy.js", async (orig) => ({
  ...(await orig<typeof import("../src/domain/sendingDomainPolicy.js")>()),
  loadDomainPolicy: async () => ({ mode: "ALLOWLIST", allowed: ["x.com"] }),
}));
process.env.ENABLE_AI_CALLS = "true";

const { buildVars } = await import("../src/domain/vars.js");
const { buildWhatsAppVars } = await import("../src/domain/whatsappSend.js");
const { listSearchWhere, shownIndustry } = await import("../src/domain/listSearch.js");
const { createCustomer, exportCustomers, importCustomers, updateCustomer } = await import("../src/domain/aiCallCustomers.js");
const { businessForCall } = await import("../src/domain/aiCallCustomerSync.js");
const { processContactImport } = await import("../src/queue/contactImport.js");

let server: Server;
let base = "";
const auth = { Authorization: `Bearer ${jwt.sign({ sub: "u1", email: "admin@test", role: "ADMIN" }, process.env.JWT_ACCESS_SECRET!)}` };
beforeAll(async () => {
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  fake.reset();
  queued.length = 0;
});
const upload = async (path: string, csv: string, columns?: unknown) => {
  const fd = new FormData();
  fd.append("file", new Blob([csv]), "c.csv");
  if (columns) fd.append("columns", JSON.stringify(columns));
  const res = await fetch(base + path, { method: "POST", body: fd, headers: auth });
  return { status: res.status, body: (await res.json()) as any };
};
const customers = () => fake.T("aiCallCustomer");

const LONG = "Opportunities for Hospital";
// label, industry, business name, shown
const CASES: [string, string | null, string | null, string | null][] = [
  ["industry only", "Hospital", null, "Hospital"],
  ["business name only", null, "Raman Textiles", "Raman Textiles"],
  ["both: the industry", LONG, "Apollo Clinic", LONG],
  ["neither", null, null, null],
  ["empty and spaces count as none", "  ", "", null],
  ["an empty industry falls back", "", "Apollo Clinic", "Apollo Clinic"],
  ["never null, undefined or Generic", "Generic", "undefined", null],
  ["a dash or N/A falls back", "-", "Apollo Clinic", "Apollo Clinic"],
  ["N/A in both", "N/A", "—", null],
  ["Generic falls back", "generic", "Apollo Clinic", "Apollo Clinic"],
];

describe.each(CASES)("%s", (_label, industry, businessName, shown) => {
  const contact = { industry, businessName };
  it("display and list cell", () => {
    expect(displayIndustry(contact)).toBe(shown);
    expect(industryText(contact)).toBe(shown ?? "—");
  });
  it("email variables", () => {
    const vars = buildVars({ email: "a@x.com", firstName: "Asha", lastName: null, phone: null, gender: "unspecified", status: "ACTIVE", customFields: {}, ...contact } as any);
    expect(vars.business_name).toBe(shown ?? "");
    expect(vars.industry).toBe(shown ?? undefined);
  });
  it("WhatsApp variables", () => {
    expect(buildWhatsAppVars({ firstName: "Asha", ...contact })).toMatchObject({ business_name: shown ?? "", industry: shown ?? "" });
  });
  it("AI call: customer_business", async () => {
    customers().push({ id: "c1", phone: "+919876543210", activePhone: "+919876543210", language: "en", deletedAt: null, archivedAt: null, lastCallLogId: "l1", ...contact });
    fake.T("aiCallLog").push({ id: "l1", phone: "+919876543210" });
    expect(await businessForCall("l1", "+919876543210", "en")).toBe(shown);
  });
});

describe("the dialogs", () => {
  it("unchanged text sends nothing, so a business name that is only shown is never saved as the industry", () => {
    expect(industryEdit({ industry: null, businessName: "Apollo Clinic" }, "Apollo Clinic")).toEqual({});
    expect(industryEdit({ industry: null, businessName: "Apollo Clinic" }, " Hospital ")).toEqual({ industry: "Hospital" });
    expect(industryEdit({ industry: "Hospital", businessName: "Apollo Clinic" }, "")).toEqual({ industry: null });
    expect(industryEdit(null, "")).toEqual({});
  });
  it("the API: absent = unchanged, empty and Generic = none; older clients that send businessName still work", () => {
    expect(updateWhatsAppContactInput.parse({ firstName: "A" })).not.toHaveProperty("industry", null);
    expect(updateWhatsAppContactInput.parse({ industry: "" }).industry).toBeNull();
    expect(createContactInput.parse({ email: "a@x.com", industry: "Generic" }).industry).toBeNull();
    expect(createContactInput.parse({ email: "a@x.com", businessName: "Acme" }).businessName).toBe("Acme");
    expect(aiCallCustomerInput.parse({ phone: "9876543210", businessName: "" }).businessName).toBeNull();
    expect(aiCallCustomerInput.parse({ phone: "9876543210" }).businessName).toBeUndefined();
  });
  it("Voicecall: saving the industry keeps the business name", async () => {
    const parse = (over: object) => aiCallCustomerInput.parse({ customerName: "Asha", gender: "female", phone: "9876543210", ...over });
    const c = await createCustomer(parse({ businessName: "Apollo Clinic" }), "admin@test");
    await updateCustomer(c.id, parse({ industry: "Hospital" }), "admin@test");
    expect(customers()[0]).toMatchObject({ industry: "Hospital", businessName: "Apollo Clinic" });
    await updateCustomer(c.id, parse({ customerName: "Asha R" }), "admin@test");
    expect(customers()[0]).toMatchObject({ customerName: "Asha R", industry: "Hospital", businessName: "Apollo Clinic" });
    await updateCustomer(c.id, parse({ industry: "" }), "admin@test");
    expect(customers()[0]).toMatchObject({ industry: null, businessName: "Apollo Clinic" });
  });
});

describe("imports", () => {
  it.each([
    ["Business Name", { industry: null, business_name: "Business Name" }],
    ["Industry", { industry: "Industry", business_name: null }],
    ["Business Type", { industry: "Business Type", business_name: null }],
    ["CATEGORY", { industry: "CATEGORY", business_name: null }],
  ])("the heading %s is found on every list", (heading, want) => {
    for (const kind of ["whatsapp", "email"] as const) expect(detectImportColumns(kind, ["Name", "Phone", "Email", heading])).toMatchObject(want);
    expect(detectAiCallCustomerColumns(["Name", "Phone", "Email", heading])).toMatchObject(want);
  });
  it("a file with both: one picker shows the industry, both are read", () => {
    const cols = detectImportColumns("whatsapp", ["Phone", "Business Name", "Industry"]);
    expect(cols).toMatchObject({ industry: "Industry", business_name: "Business Name" });
    expect(industryColumn(cols)).toBe("Industry");
    expect(industryColumn(pickIndustryColumn(cols, "Business Name"))).toBe("Business Name");
    expect(pickIndustryColumn(cols, null)).toMatchObject({ industry: null, business_name: null });
    expect(pickIndustryColumn(cols, "Segment")).toMatchObject({ industry: "Segment", business_name: "Business Name" });
  });
  it("an empty cell never replaces a saved value; the value already shown is not saved again", () => {
    expect(industryUpdate({ industry: "Hospital" }, "")).toEqual({});
    expect(industryUpdate({ industry: "Hospital" }, "Generic")).toEqual({});
    expect(industryUpdate({ businessName: "Apollo Clinic" }, "Apollo Clinic")).toEqual({});
    expect(industryUpdate({ businessName: "Apollo Clinic" }, "Hospital")).toEqual({ industry: "Hospital" });
  });

  it("WhatsApp: empty cells keep both values, a new industry leaves the business name", async () => {
    fake.T("whatsAppContact").push({ id: "w1", phone: "919876543210", firstName: "Asha", lastName: null, industry: "Hospital", businessName: "Apollo Clinic", archivedAt: null });
    await upload("/api/whatsapp/contacts/import", "Name,Phone,Industry,Business Name\nAsha,9876543210,,\n");
    expect(fake.T("whatsAppContact")[0]).toMatchObject({ industry: "Hospital", businessName: "Apollo Clinic" });
    await upload("/api/whatsapp/contacts/import", "Name,Phone,Business Type\nAsha,9876543210,Clinic\nRavi,9876543211,Retail\n");
    expect(fake.T("whatsAppContact")[0]).toMatchObject({ industry: "Clinic", businessName: "Apollo Clinic" });
    expect(fake.T("whatsAppContact")[1]).toMatchObject({ industry: "Retail" });
    expect(fake.T("whatsAppContact")[1]!.businessName ?? null).toBeNull();
  });

  it("Email: the same, and the column stays a custom field for older templates", async () => {
    fake.T("contact").push({ id: "e1", email: "p@x.com", firstName: "Priya", lastName: null, industry: "Hospital", businessName: "Apollo Clinic", archivedAt: null });
    await upload("/api/contacts/import", "Name,Email,Industry,Business Name\nPriya,p@x.com,,\n");
    await processContactImport(queued[0]!);
    expect(fake.T("contact")[0]).toMatchObject({ industry: "Hospital", businessName: "Apollo Clinic" });
    await upload("/api/contacts/import", "Name,Email,Category\nPriya,p@x.com,Clinic\nRavi,r@x.com,Retail\n");
    await processContactImport(queued[1]!);
    expect(fake.T("contact")[0]).toMatchObject({ industry: "Clinic", businessName: "Apollo Clinic" });
    expect(fake.T("contact")[1]).toMatchObject({ industry: "Retail", customFields: { Category: "Retail" } });
  });

  it("Voicecall: a new number gets both values; a saved number keeps its own", async () => {
    await importCustomers([{ customerName: "Asha", phone: "9876543210", industry: "Hospital", businessName: "Apollo Clinic" }], "admin@test", "en");
    expect(customers()[0]).toMatchObject({ industry: "Hospital", businessName: "Apollo Clinic" });
    customers()[0]!.language = "en"; // the column default, which the fake database does not fill in
    const again = await importCustomers([{ customerName: "Asha", phone: "9876543210", industry: "Retail", businessName: "" }], "admin@test", "en");
    expect(again).toMatchObject({ imported: 0, duplicates: 1 });
    expect(customers()[0]).toMatchObject({ industry: "Hospital", businessName: "Apollo Clinic" });
  });
});

/** The search filter run on plain rows, as MySQL does (case-insensitive). */
const fits = (row: Record<string, any>, w: Record<string, any>): boolean =>
  Object.entries(w).every(([k, v]) =>
    k === "AND" ? v.every((x: any) => fits(row, x)) : k === "OR" ? v.some((x: any) => fits(row, x))
    : v && typeof v === "object" && "contains" in v ? String(row[k] ?? "").toLowerCase().includes(String(v.contains).toLowerCase())
    : (row[k] ?? null) === v);

describe("search", () => {
  const rows = [
    { id: "both", industry: "Hospital", businessName: "Apollo Clinic", email: "a@apollo.com" },
    { id: "business", industry: null, businessName: "City Hospital", email: null },
    { id: "blank", industry: "", businessName: "Raman Textiles", email: "asha@longmail.example" },
  ];
  const find = (term: string) => {
    const where = listSearchWhere(term, { text: ["customerName", shownIndustry(), "email"], phone: ["phone"] })!;
    return rows.filter((r) => fits(r, where)).map((r) => r.id);
  };
  it("finds what the list shows: the industry, or the business name when there is no industry", () => {
    expect(find("hospital")).toEqual(["both", "business"]);
    expect(find("textiles")).toEqual(["blank"]);
    expect(find("clinic")).toEqual([]); // not shown: this contact shows "Hospital"
  });
  it("by email, and by industry and email together", () => {
    expect(find("longmail")).toEqual(["blank"]);
    expect(find("hospital apollo.com")).toEqual(["both"]);
  });
});

describe("the Voicecall export", () => {
  it("Industry and Email columns: the value shown, blank when there is none, Tamil kept, formulas defused", async () => {
    const row = (id: string, over: object) => ({ id, customerName: "Asha", gender: "female", phone: `+91987654321${id}`, industry: null, businessName: null, email: null, followUpDetail: null, whatsappOptIn: false, stage: "NOT_CALLED", language: "en", deletedAt: null, archivedAt: null, createdAt: new Date("2026-12-01T00:00:00Z"), ...over });
    customers().push(
      row("1", { industry: LONG, businessName: "Apollo Clinic", email: "asha@x.com" }),
      row("2", { businessName: "ராமன் டெக்ஸ்டைல்ஸ்" }),
      row("3", { industry: "=SUM(1)" }),
      row("4", {}),
    );
    let text = "";
    for await (const part of exportCustomers({ language: "en" })) text += part;
    const [head, ...lines] = text.trimEnd().split("\r\n");
    expect(head).toBe("\uFEFFName,Gender,Phone,Industry,Email,Follow-up detail,WhatsApp opt-in,Call stage,Added");
    expect(lines.map((l) => l.split(",").slice(3, 5))).toEqual([[LONG, "asha@x.com"], ["ராமன் டெக்ஸ்டைல்ஸ்", ""], ["'=SUM(1)", ""], ["", ""]]);
    // Its headings are read back by the import.
    expect(detectAiCallCustomerColumns(head!.slice(1).split(","))).toMatchObject({ customer_name: "Name", phone: "Phone", industry: "Industry", email: "Email" });
  });
  it("over HTTP: a CSV file, sign-in needed", async () => {
    expect((await fetch(`${base}/api/ai-call-customers/export`)).status).toBe(401);
    const res = await fetch(`${base}/api/ai-call-customers/export?language=en`, { headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toMatch(/voicecall-contacts-en-\d{4}-\d\d-\d\d\.csv/);
  });
});
