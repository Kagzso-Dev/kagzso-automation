import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fakePrismaPlus.js";

// Gender and Mam over HTTP: every import point, the list's own endpoint, the preview's guesses, saved templates and the
// final message. Prisma is an in-memory fake, the AI is a fake; nothing is sent.

// As the database: new contacts get the columns' defaults (0062), and name_genders exists.
vi.mock("../src/prisma.js", async () => {
  const { db, fake } = await import("./fakePrismaPlus.js");
  type Row = Record<string, any>;
  const is = (r: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) =>
      k === "OR" ? v.some((w: Row) => is(r, w)) : v && typeof v === "object" && "in" in v ? v.in.includes(r[k]) : v && typeof v === "object" ? (r[k] ?? null) !== v.not : (r[k] ?? null) === v,
    );
  const DEFAULTS = { gender: "unspecified", genderSource: null, genderConfidence: null };
  const wrapped = (name: string) => {
    const real = (db as Row)[name];
    const rows = () => fake.T(name).map((r) => Object.assign(r, { ...DEFAULTS, ...r }));
    return {
      ...real,
      findMany: async (a: Row = {}) => (a.where && "genderSource" in a.where ? rows().filter((r) => is(r, a.where)).slice(0, a.take) : real.findMany(a)),
      updateMany: async (a: Row) => {
        const hit = rows().filter((r) => is(r, a.where));
        hit.forEach((r) => Object.assign(r, a.data));
        return { count: hit.length };
      },
    };
  };
  const nameGender = {
    findMany: async ({ where }: Row) => fake.T("nameGender").filter((r) => is(r, where)),
    createMany: async ({ data }: Row) => ({ count: fake.T("nameGender").push(...data) }),
  };
  const lists = ["contact", "whatsAppContact", "aiCallCustomer", "linkedInInboxContact", "linkedInAssistantContact"];
  const prisma = new Proxy(db, { get: (d, p) => (p === "nameGender" ? nameGender : lists.includes(p as string) ? wrapped(p as string) : (d as Row)[p as string]) });
  return { prisma };
});
const queued = vi.hoisted(() => [] as Record<string, any>[]);
vi.mock("../src/queue/queues.js", async (orig) => ({
  ...(await orig<typeof import("../src/queue/queues.js")>()),
  enqueueContactImport: async (job: Record<string, any>) => (queued.push(job), `job-${queued.length}`),
}));
vi.mock("../src/domain/sendingDomainPolicy.js", async (orig) => ({
  ...(await orig<typeof import("../src/domain/sendingDomainPolicy.js")>()),
  loadDomainPolicy: async () => ({ mode: "ALLOWLIST", allowed: ["x.com"] }),
}));
const ai = vi.hoisted(() => ({ answer: null as null | ((prompt: string) => unknown), asked: 0 }));
vi.mock("../src/services/dataQualityAi.js", async (orig) => ({
  ...(await orig<typeof import("../src/services/dataQualityAi.js")>()),
  generateJson: async (prompt: string) => {
    ai.asked++;
    if (!ai.answer) throw new Error("the AI is down");
    return ai.answer(prompt);
  },
}));
vi.mock("../src/config/genderGuess.js", () => ({ genderGuessConfig: { enabled: true, minConfidence: 0.8, timeoutMs: 1000, retries: 0, ai: { problem: null } } }));
process.env.ENABLE_AI_CALLS = "true";

const { processContactImport } = await import("../src/queue/contactImport.js");
const { genderGuessTick } = await import("../src/domain/genderGuess.js");
const { importCustomers } = await import("../src/domain/aiCallCustomers.js");
const { importContacts } = await import("../src/domain/linkedinInbox/store.js");
const { parseLinkedInContactFile } = await import("../src/domain/linkedinInbox/import.js");
const { buildVars } = await import("../src/domain/vars.js");
const { buildWhatsAppVars } = await import("../src/domain/whatsappSend.js");
const { render } = await import("../src/render/render.js");

let server: Server;
let base = "";
const token = (role: string) => ({ Authorization: `Bearer ${jwt.sign({ sub: `u-${role}`, email: "someone@test", role }, process.env.JWT_ACCESS_SECRET!)}` });
beforeAll(async () => {
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
const PEOPLE: Record<string, string> = { priya: "female", karthik: "male" };
beforeEach(() => {
  fake.reset();
  queued.length = 0;
  ai.asked = 0;
  ai.answer = (p) => ({ results: (JSON.parse(p.slice(p.lastIndexOf("\n") + 1)) as { id: number; name: string }[]).map(({ id, name }) => ({ id, gender: PEOPLE[name.toLowerCase()] ?? "unknown", confidence: PEOPLE[name.toLowerCase()] ? 0.97 : 0.2 })) });
});

const send = async (method: string, path: string, json: unknown, role = "ADMIN") => {
  const res = await fetch(base + path, { method, headers: { ...token(role), "Content-Type": "application/json" }, body: JSON.stringify(json) });
  return { status: res.status, body: (await res.json()) as any };
};
const upload = async (path: string, file: string, genders?: unknown) => {
  const fd = new FormData();
  fd.append("file", new Blob([file]), "c.csv");
  if (genders) fd.append("genders", typeof genders === "string" ? genders : JSON.stringify(genders));
  const res = await fetch(base + path, { method: "POST", body: fd, headers: token("ADMIN") });
  return { status: res.status, body: (await res.json()) as any };
};
const of = (table: string, key: string) => Object.fromEntries(fake.T(table).map((c) => [c[key], [c.gender ?? "unspecified", c.genderSource ?? null]]));

describe("imports: file gender, preview edit, AI guess, nothing known", () => {
  // Priya: empty → guessed. Karthik: file says female → kept although it looks wrong. Alex: not known. Ravi: edited in the preview.
  const people = [["Priya", "", "1"], ["Karthik", "female", "2"], ["Alex", "unknown", "3"], ["Ravi", "", "4"]] as const;
  const expected = (k: (n: string) => string) => ({ [k("1")]: ["female", "llm"], [k("2")]: ["female", "manual"], [k("3")]: ["unspecified", "llm"], [k("4")]: ["male", "manual"] });

  it("WhatsApp Contacts", async () => {
    const r = await upload("/api/whatsapp/contacts/import", `Name,Gender,Phone\n${people.map(([n, g, i]) => `${n},${g},987654321${i}`).join("\n")}\n`, { "919876543214": "male" });
    expect(r.body).toMatchObject({ created: 4 });
    expect(ai.asked).toBe(0); // the import never waits for the AI
    await genderGuessTick();
    expect(of("whatsAppContact", "phone")).toEqual(expected((i) => `91987654321${i}`));
  });
  it("Email Contacts", async () => {
    await upload("/api/contacts/import", `Name,Gender,Email\n${people.map(([n, g, i]) => `${n},${g},p${i}@x.com`).join("\n")}\n`, { "p4@x.com": "male" });
    await processContactImport(queued[0]!);
    await genderGuessTick();
    expect(of("contact", "email")).toEqual(expected((i) => `p${i}@x.com`));
  });
  it("Voicecall Contact", async () => {
    await importCustomers(people.map(([customerName, gender, i]) => ({ customerName, gender: i === "4" ? "male" : gender, genderEdited: i === "4", phone: `987654321${i}` })), "admin@test");
    await genderGuessTick();
    expect(of("aiCallCustomer", "phone")).toEqual(expected((i) => `+91987654321${i}`));
  });
  it("LinkedIn Inbox", async () => {
    const url = (i: string) => `https://www.linkedin.com/in/p${i}`;
    const read = await parseLinkedInContactFile(Buffer.from(`Name,Gender,LinkedIn URL\n${people.map(([n, g, i]) => `${n},${g},${url(i)}`).join("\n")}\n`), "csv");
    await importContacts(read.contacts, "csv", { [url("4")]: "male" });
    await genderGuessTick();
    expect(of("linkedInInboxContact", "profileUrl")).toEqual(expected(url));
  });

  it("importing again never changes a gender set by hand, and asks nothing again", async () => {
    const file = "Name,Phone\nPriya,9876543211\n";
    await upload("/api/whatsapp/contacts/import", file);
    await genderGuessTick();
    const id = fake.T("whatsAppContact")[0]!.id as string;
    expect((await send("PATCH", `/api/gender/whatsapp/${id}`, { gender: "male" })).body).toMatchObject({ gender: "male", genderSource: "manual" });
    await upload("/api/whatsapp/contacts/import", file);
    await genderGuessTick();
    expect(of("whatsAppContact", "phone")).toEqual({ "919876543211": ["male", "manual"] });
    expect(ai.asked).toBe(1);
  });

  it("the AI is down: everything is imported, without Sir or Mam", async () => {
    ai.answer = null;
    const r = await upload("/api/whatsapp/contacts/import", "Name,Phone\nPriya,9876543211\nKarthik,9876543212\n");
    expect(r.body).toMatchObject({ created: 2, failed: 0 });
    expect(await genderGuessTick()).toMatchObject({ failed: true });
    expect(of("whatsAppContact", "phone")).toEqual({ "919876543211": ["unspecified", null], "919876543212": ["unspecified", null] });
  });

  it("“Madam” in an imported name is saved as Mam", async () => {
    await upload("/api/whatsapp/contacts/import", "Name,Phone\nPriya Madam,9876543211\nLakshmi MA'AM,9876543212\n");
    expect(fake.T("whatsAppContact").map((c) => [c.firstName, c.lastName])).toEqual([["Priya", "Mam"], ["Lakshmi", "Mam"]]);
  });

  it("broken genders → 400, nothing saved", async () => {
    expect((await upload("/api/whatsapp/contacts/import", "Name,Phone\nPriya,9876543211\n", "{oops")).status).toBe(400);
    expect((await upload("/api/whatsapp/contacts/import", "Name,Phone\nPriya,9876543211\n", { "919876543211": "boss" })).status).toBe(400);
    expect(fake.T("whatsAppContact")).toEqual([]);
  });
});

describe("/api/gender", () => {
  it("preview guesses: by position, saved on no contact, a name is asked once", async () => {
    const r = await send("POST", "/api/gender/guess", { names: ["Priya", "Alex", "priya"] });
    expect(r.body).toEqual({ available: true, results: [{ gender: "female", confidence: 0.97 }, { gender: "unspecified", confidence: 0.2 }, { gender: "female", confidence: 0.97 }] });
    await send("POST", "/api/gender/guess", { names: ["Priya"] }, "EDITOR");
    expect(ai.asked).toBe(1);
  });
  it("the AI is down: says so, no error", async () => {
    ai.answer = null;
    expect(await send("POST", "/api/gender/guess", { names: ["Priya"] })).toEqual({ status: 200, body: { available: false, results: [null] } });
  });
  it("signed in, right role, valid values, known contact", async () => {
    expect((await fetch(`${base}/api/gender/whatsapp/x`, { method: "PATCH" })).status).toBe(401);
    expect((await send("PATCH", "/api/gender/whatsapp/x", { gender: "male" }, "VIEWER")).status).toBe(403);
    expect((await send("PATCH", "/api/gender/whatsapp/nobody", { gender: "male" })).status).toBe(404);
    expect((await send("PATCH", "/api/gender/whatsapp/x", { gender: "boss" })).status).toBe(400);
    expect((await send("PATCH", "/api/gender/nolist/x", { gender: "male" })).status).toBe(404);
    expect((await send("PATCH", "/api/gender/linkedin_assistant/x", { gender: "male" })).status).toBe(404); // feature off
    expect((await send("POST", "/api/gender/guess", { names: Array(51).fill("Priya") })).status).toBe(400);
  });
});

describe("the final message", () => {
  const contact = (firstName: string | null, gender: string) => ({ firstName, lastName: null, email: "p@x.com", phone: null, businessName: "Madame Tussauds", status: "ACTIVE", customFields: {}, gender }) as any;
  const mail = (c: any) => render({ subject: "Dear Madam, {{greeting}}", htmlBody: "<p>{{greeting}}, MA'AM, from {{business_name}}.</p>", declaredVariables: [], vars: buildVars(c) });
  it.each([
    ["Priya", "female", "Hi Priya Mam"],
    ["Karthik", "male", "Hi Karthik Sir"],
    ["Alex", "unspecified", "Hi Alex"],
    [null, "unspecified", "Hello"],
  ])("%s, %s → %s", (name, gender, greeting) => {
    const out = mail(contact(name, gender));
    expect(out.subject).toBe(`Dear Mam, ${greeting}`);
    expect(out.html).toContain(`${greeting}, Mam, from Madame Tussauds.`); // a business name is never changed
    expect(buildWhatsAppVars({ firstName: name, gender }).greeting).toBe(greeting);
  });
});
