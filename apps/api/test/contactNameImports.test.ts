import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fakePrismaPlus.js";

// Contact names at every import point, over HTTP where there is a screen: each heading type, Tamil and emojis, empty
// names, repeated numbers, and export → import again = nothing changes. Prisma is an in-memory fake; nothing is sent.

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaPlus.js")).db }));
const queued = vi.hoisted(() => [] as Record<string, any>[]);
vi.mock("../src/queue/queues.js", async (orig) => ({
  ...(await orig<typeof import("../src/queue/queues.js")>()),
  enqueueContactImport: async (job: Record<string, any>) => (queued.push(job), `job-${queued.length}`),
  enqueueSend: async () => "send-1",
}));
vi.mock("../src/domain/sendingDomainPolicy.js", async (orig) => ({
  ...(await orig<typeof import("../src/domain/sendingDomainPolicy.js")>()),
  loadDomainPolicy: async () => ({ mode: "ALLOWLIST", allowed: ["x.com"] }),
}));
process.env.ENABLE_AI_CALLS = "true";

const { processContactImport } = await import("../src/queue/contactImport.js");
const { parseLinkedInContactFile } = await import("../src/domain/linkedinInbox/import.js");
const { importContacts } = await import("../src/domain/linkedinInbox/store.js");
const { checkRows, detectDataQualityColumns } = await import("../src/domain/dataQuality.js");
const { fireTrigger } = await import("../src/domain/triggerSend.js");
const { importCustomers } = await import("../src/domain/aiCallCustomers.js");
const { detectImportColumns, readImportRows, triggerWebhookInput } = await import("@dispatch/shared");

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

const upload = async (path: string, file: string | Uint8Array, columns?: unknown, name = "c.csv") => {
  const fd = new FormData();
  fd.append("file", new Blob([file]), name);
  if (columns) fd.append("columns", JSON.stringify(columns));
  const res = await fetch(base + path, { method: "POST", body: fd, headers: auth });
  return { status: res.status, body: (await res.json()) as any };
};
const wa = () => fake.T("whatsAppContact").map((c) => [c.phone, c.firstName ?? null, c.lastName ?? null]);

const TAMIL = "பிரியா குமார்";
// label, heading cells, name cells, expected first / last
const HEADINGS: [string, string, string, string, string | null][] = [
  ["Name", "Name", "Priya Kumar", "Priya", "Kumar"],
  ["Customer Name", "Customer Name", "Priya Kumar", "Priya", "Kumar"],
  ["Full Name", "Full Name", "Priya Kumar", "Priya", "Kumar"],
  ["Contact Name", "Contact Name", "Priya Kumar", "Priya", "Kumar"],
  ["First Name + Last Name", "First Name,Last Name", "Priya,Kumar", "Priya", "Kumar"],
  ["customer_name", "customer_name", "Priya Kumar", "Priya", "Kumar"],
  ["extra spaces and case", "  CONTACT   NAME ", "Priya Kumar", "Priya", "Kumar"],
  ["BOM + quoted heading", '﻿"Full Name"', "Priya Kumar", "Priya", "Kumar"],
  ["Tamil", "Name", TAMIL, "பிரியா", "குமார்"],
  ["emoji", "Name", "Priya 🌸👨‍👩‍👧", "Priya", "🌸👨‍👩‍👧"],
];

describe.each(HEADINGS)("heading: %s", (_label, head, cells, first, last) => {
  it("WhatsApp Contacts", async () => {
    const r = await upload("/api/whatsapp/contacts/import", `${head},Phone\n${cells},9876543210\n`);
    expect(r.body).toMatchObject({ created: 1, failed: 0 });
    expect(wa()).toEqual([["919876543210", first, last]]);
  });
  it("Email Contacts (background job)", async () => {
    await upload("/api/contacts/import", `${head},Email,City\n${cells},p@x.com,Chennai\n`);
    await processContactImport(queued[0]!);
    expect(fake.T("contact")[0]).toMatchObject({ email: "p@x.com", firstName: first, lastName: last, customFields: { City: "Chennai" } });
  });
  it("Voicecall Contact and AI call from a file: the columns found", async () => {
    for (const path of ["/api/ai-call-customers/parse", "/api/ai-calls/parse"]) {
      const { body } = await upload(path, `${head},Phone\n${cells},9876543210\n`);
      const { customer_name, last_name } = body.mapping;
      expect([customer_name, last_name].filter(Boolean).map((h) => body.rows[0][h]).join(" "), path).toBe([first, last].join(" "));
    }
  });
  it("LinkedIn Inbox / Outreach file", async () => {
    const r = await parseLinkedInContactFile(Buffer.from(`${head},LinkedIn URL\n${cells},https://linkedin.com/in/priya\n`), "csv");
    expect(r.contacts[0]).toMatchObject({ profileUrl: "https://www.linkedin.com/in/priya", firstName: first, lastName: last });
  });
  it("Data Quality", () => {
    const headers = [...head.replace(/["﻿]/g, "").split(","), "Phone"];
    const row = Object.fromEntries(headers.map((h, i) => [h, [...cells.split(","), "9876543210"][i]!]));
    const none = new Set<string>();
    const look = { doNotCall: none, notInterested: none, wrongPerson: none, inVoicecall: none, inWhatsapp: none, emailContacts: none };
    expect(checkRows([row], detectDataQualityColumns(headers), look).records[0]!.name).toBe([first, last].join(" "));
  });
});

describe("no name column", () => {
  const file = "Ref,Who,Phone\nA1,Priya Kumar,9876543210\n";
  it("the preview says so and the picked column is used", async () => {
    const p = await upload("/api/import-preview/whatsapp", file);
    expect(p.body).toMatchObject({ headers: ["Ref", "Who", "Phone"], columns: { name: null, last_name: null, phone: "Phone" }, totalRows: 1 });
    expect(fake.T("whatsAppContact")).toEqual([]); // nothing saved
    await upload("/api/whatsapp/contacts/import", file, { ...p.body.columns, name: "Who" });
    expect(wa()).toEqual([["919876543210", "Priya", "Kumar"]]);
  });
  it("Email Contacts: the picked column travels with the job", async () => {
    await upload("/api/contacts/import", "Who,Email\nPriya Kumar,p@x.com\n", { name: "Who", email: "Email" });
    await processContactImport(queued[0]!);
    expect(fake.T("contact")[0]).toMatchObject({ firstName: "Priya", lastName: "Kumar", customFields: {} });
  });
  it("a column the file doesn't have, or a broken selection → 400, nothing saved", async () => {
    expect((await upload("/api/whatsapp/contacts/import", file, { phone: "Nope" })).status).toBe(400);
    expect((await upload("/api/whatsapp/contacts/import", file, { phone: 5 })).status).toBe(400);
    expect(fake.T("whatsAppContact")).toEqual([]);
  });
});

describe("WhatsApp Contacts: saved names", () => {
  it("an empty name keeps the saved one; any way of writing the number finds the same contact", async () => {
    fake.T("whatsAppContact").push({ id: "w1", phone: "919876543210", firstName: "Priya", lastName: "Kumar", archivedAt: null });
    for (const phone of ["9876543210", "+91 98765 43210", "09876543210", "919876543210"]) {
      const r = await upload("/api/whatsapp/contacts/import", `Name,Phone\n,${phone}\n`);
      expect(r.body).toMatchObject({ created: 0, updated: 1, unchanged: 1 });
    }
    expect(wa()).toEqual([["919876543210", "Priya", "Kumar"]]);
  });

  it("a number repeated in the file is one contact; skipped rows come with the reason", async () => {
    const r = await upload("/api/whatsapp/contacts/import", "Name,Phone\nPriya,9876543210\nPriya Kumar,+919876543210\nNo number,\nBad,123\nExcel,9.19877E+11\n,9876543210\n");
    expect(r.body).toMatchObject({ created: 1, duplicates: 2, failed: 3 });
    expect(wa()).toEqual([["919876543210", "Priya", "Kumar"]]);
    expect(r.body.skippedRows).toEqual([
      { row: 3, name: "No number", reason: "No phone number" },
      { row: 4, name: "Bad", reason: "Not a mobile number WhatsApp can use: 123" },
      { row: 5, name: "Excel", reason: expect.stringContaining("Excel shortened this number") },
    ]);
  });

  it("export, then import the same file: nothing changes", async () => {
    const at = new Date();
    fake.T("whatsAppContact").push(
      { id: "a1", phone: "919876543210", firstName: "Mary Ann", lastName: "Lee", archivedAt: null },
      { id: "a2", phone: "919876543211", firstName: "பிரியா", lastName: "குமார் 🌸", archivedAt: null },
      { id: "a3", phone: "919876543212", firstName: null, lastName: null, archivedAt: null }, // only a profile name
      { id: "a4", phone: "919876543213", firstName: null, lastName: null, archivedAt: null }, // no name at all
      { id: "a5", phone: "971501234567", firstName: "Doe, \"JD\"", lastName: null, archivedAt: null },
      { id: "a6", phone: "919876543214", firstName: "=SUM(1)", lastName: null, archivedAt: null },
      { id: "a7", phone: "919876543215", firstName: "Archived", lastName: null, archivedAt: at },
    );
    fake.T("whatsAppInboundMessage").push(
      { id: "m1", phone: "919876543210", profileName: "mary 💃", sentAt: at },
      { id: "m3", phone: "919876543212", profileName: "Ravi K", sentAt: at },
    );
    const before = JSON.stringify(fake.T("whatsAppContact"));
    const res = await fetch(`${base}/api/whatsapp/contacts/export`, { headers: auth });
    expect(res.headers.get("content-type")).toContain("text/csv");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // BOM: Excel reads it as UTF-8
    expect(new TextDecoder().decode(bytes).split("\r\n")).toEqual([
      "Name,Phone",
      "Mary Ann Lee,+91 98765 43210", // the saved name, not "mary 💃"
      "பிரியா குமார் 🌸,+91 98765 43211",
      "Ravi K,+91 98765 43212", // nothing saved: the profile name
      ",+91 98765 43213",
      '"Doe, ""JD""",+971501 234567',
      "'=SUM(1),+91 98765 43214",
      "",
    ]);
    const r = await upload("/api/whatsapp/contacts/import", bytes, undefined, "whatsapp-contacts.csv");
    expect(r.body).toMatchObject({ created: 0, updated: 6, unchanged: 6, profileNameOnly: 1, failed: 0 });
    expect(JSON.stringify(fake.T("whatsAppContact"))).toBe(before);
    expect(fake.model("whatsAppContact").upsert).not.toHaveBeenCalled();
  });

  it("the Send Queue download (Name, Phone, Status…) gives its names back", async () => {
    await upload("/api/whatsapp/contacts/import", "﻿Name,Phone,Status\r\nPriya Kumar,919876543210,SENT\r\n");
    expect(wa()).toEqual([["919876543210", "Priya", "Kumar"]]);
  });
});

describe("the other lists: an empty name never replaces a saved one", () => {
  it("Email Contacts", async () => {
    fake.T("contact").push({ id: "c1", email: "p@x.com", firstName: "Priya", lastName: "Kumar", customFields: {} });
    const file = Buffer.from("Name,Email\n,p@x.com\n,\n").toString("base64");
    const r = await processContactImport({ fileBase64: file, filename: "c.csv", format: "csv" });
    expect(fake.T("contact")[0]).toMatchObject({ firstName: "Priya", lastName: "Kumar" });
    expect(r).toMatchObject({ updated: 1 });
  });
  it("LinkedIn Inbox", async () => {
    fake.T("linkedInInboxContact").push({ id: "l1", profileUrl: "https://www.linkedin.com/in/priya", firstName: "Mary Ann", lastName: "Lee", connectionStatus: "unknown" });
    const again = await parseLinkedInContactFile(Buffer.from("Name,URL\nMary Ann Lee,linkedin.com/in/priya\n"), "csv");
    expect(await importContacts(again.contacts, "csv")).toMatchObject({ created: 0, updated: 0, unchanged: 1 });
    const empty = await parseLinkedInContactFile(Buffer.from("Name,URL\n,linkedin.com/in/priya\n"), "csv");
    expect(await importContacts(empty.contacts, "csv")).toMatchObject({ unchanged: 1 });
    expect(fake.T("linkedInInboxContact")[0]).toMatchObject({ firstName: "Mary Ann", lastName: "Lee" });
  });
  it("Voicecall Contact: a saved number is never added twice; only its empty name is filled in", async () => {
    fake.T("aiCallCustomer").push(
      { id: "v1", phone: "+919876543210", activePhone: "+919876543210", language: "en", customerName: "Priya", archivedAt: null },
      { id: "v2", phone: "+919876543211", activePhone: "+919876543211", language: "en", customerName: null, archivedAt: null },
    );
    const r = await importCustomers([{ customerName: "Other", phone: "9876543210" }, { customerName: TAMIL, phone: "09876543211" }], "admin@test", "en");
    expect(r).toMatchObject({ imported: 0, duplicates: 2, namesFilled: 1 });
    expect(fake.T("aiCallCustomer").map((c) => c.customerName)).toEqual(["Priya", TAMIL]);
  });
});

describe("trigger webhook (no screen)", () => {
  const fire = (contact: unknown) => fireTrigger("order", triggerWebhookInput.parse({ contactEmail: "P@x.com", contact }));
  beforeEach(() => fake.T("trigger").push({ id: "t1", eventKey: "order", active: true, conditions: [] }));
  it.each([[{ firstName: "Priya", lastName: "Kumar" }], [{ name: "Priya Kumar" }], [{ fullName: " Priya  Kumar " }], [{ customerName: "Priya Kumar" }], [{ contactName: "Priya Kumar" }]])(
    "%j → Priya Kumar",
    async (c) => {
      await fire(c);
      expect(fake.T("contact")[0]).toMatchObject({ email: "p@x.com", firstName: "Priya", lastName: "Kumar" });
    },
  );
  it("an empty name keeps the saved one", async () => {
    fake.T("contact").push({ id: "c1", email: "p@x.com", firstName: "Priya", lastName: "Kumar", customFields: {} });
    await fire({ firstName: "", lastName: "" });
    await fire({ customFields: { plan: "pro" } });
    expect(fake.T("contact")).toEqual([expect.objectContaining({ firstName: "Priya", lastName: "Kumar", customFields: { plan: "pro" } })]);
  });
});

describe("import preview", () => {
  it("a repeated number says when this row's name is the one saved", () => {
    const rows = [["Priya Kumar", "9876543210"], ["Priya", "9876543210"], ["", "9876543210"], ["Anitha", "9876543210"]].map(([Name, Phone]) => ({ Name: Name!, Phone: Phone! }));
    const notes = readImportRows("whatsapp", rows, detectImportColumns("whatsapp", ["Name", "Phone"]), "91").map((r) => r.note);
    expect(notes).toEqual([
      null,
      "Same number as row 1: one contact",
      "Same number as row 1: one contact. No name in the file: a saved name is kept",
      "Same number as row 1: one contact, saved with this row's name",
    ]);
  });
  it("reads only; says which contacts the import would leave out", async () => {
    fake.T("whatsAppContact").push({ id: "w1", phone: "919876543210", archivedAt: new Date() }, { id: "w2", phone: "919876543211", archivedAt: null });
    const check = async (kind: string, keys: string[]) =>
      (await fetch(`${base}/api/import-preview/${kind}/check`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ keys }) })).json();
    expect(await check("whatsapp", ["919876543210", "919876543211", "919876543212"])).toEqual({
      rows: { "919876543210": { saved: true, skip: expect.stringContaining("Archived") }, "919876543211": { saved: true } },
    });
    expect(await check("email", ["a@x.com", "b@other.com"])).toEqual({ rows: { "b@other.com": { skip: "Email domain is not on the approved list" } } });
  });
  it("needs sign-in; unknown kinds and switched-off features are 404", async () => {
    expect((await fetch(`${base}/api/import-preview/whatsapp`, { method: "POST" })).status).toBe(401);
    expect((await upload("/api/import-preview/nope", "a,b\n1,2\n")).status).toBe(404);
    process.env.ENABLE_AUTOMATION = "false";
    expect((await upload("/api/import-preview/linkedin_inbox", "a,b\n1,2\n")).status).toBe(404);
  });
});
