import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assistant } from "./fakePrismaLinkedInAssistant.js";

// /api/automation/linkedin-assistant (ENABLE_AUTOMATION + LINKEDIN_OUTREACH_ASSISTANT_ENABLED, migration 0052) end to end over
// HTTP, on an in-memory Prisma:
//   - either flag off: every endpoint answers 404, signed in or not
//   - ADMIN only (an editor gets 403)
//   - the 300-character note limit, variable filling and missing variables flagged
//   - the daily to-do (goal), Skip, the buttons, the audit log
//   - "Not interested" → do-not-contact: never queued again, not even by a new import or from LinkedIn Inbox
//   - follow-ups only after Accepted, at most 2; the wa.me link
//   - it never makes a network call (global fetch is a spy that must stay unused) and never writes LinkedIn Inbox rows

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaLinkedInAssistant.js")).db }));

const realFetch = globalThis.fetch;
const outbound = vi.fn(async () => {
  throw new Error("LinkedIn Outreach must not make network calls");
});
let server: Server;
let base = "";
const B = "/api/automation/linkedin-assistant";
const NOON_IST = new Date("2026-12-10T12:00:00+05:30");
const DAY = 24 * 60 * 60 * 1000;

type Who = "ADMIN" | "EDITOR";
let userSeq = 0;
const token = (who: Who) => jwt.sign({ sub: `u-${who}-${userSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);

async function call(method: string, path: string, who: Who | null = "ADMIN", body?: unknown) {
  const h: Record<string, string> = {};
  if (who) h.Authorization = `Bearer ${token(who)}`;
  let payload: RequestInit["body"] | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    h["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await realFetch(`${base}${path}`, { method, headers: h, body: payload });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, data: (type.includes("json") ? await res.json() : await res.text()) as any };
}
const file = (name: string, text: string) => {
  const fd = new FormData();
  fd.append("file", new Blob([new TextEncoder().encode(text)]), name);
  return fd;
};

const flags = (on: boolean, automation = true) => {
  process.env.ENABLE_AUTOMATION = automation ? "true" : "false";
  process.env.LINKEDIN_OUTREACH_ASSISTANT_ENABLED = on ? "true" : "false";
  delete process.env.ENABLE_LINKEDIN_INBOX;
  delete process.env.LINKEDIN_FULL_AUTO_ENABLED;
};
const at = (d: Date) => vi.setSystemTime(d);

const CSV = [
  "First Name,Last Name,URL,Email Address,Company,Position,Connected On",
  "Priya,Raman,https://www.linkedin.com/in/priya-raman,,Acme,CTO,05 Dec 2026",
  "Arun,Kumar,https://www.linkedin.com/in/arun-kumar,,,Head of Sales,01 Nov 2026",
  "Kavya,Iyer,https://www.linkedin.com/in/kavya-iyer,,Delta,,01 Nov 2026",
].join("\n");

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOON_IST);
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server?.close();
  vi.useRealTimers();
  for (const k of ["ENABLE_AUTOMATION", "LINKEDIN_OUTREACH_ASSISTANT_ENABLED", "ENABLE_LINKEDIN_INBOX", "LINKEDIN_FULL_AUTO_ENABLED"]) delete process.env[k];
});
beforeEach(() => {
  userSeq++;
  assistant.reset();
  at(NOON_IST);
  flags(true);
  outbound.mockClear();
  globalThis.fetch = outbound as unknown as typeof fetch;
});
afterEach(() => {
  // No test may have reached the network, and nothing may have written to LinkedIn Inbox's tables.
  expect(outbound).not.toHaveBeenCalled();
  expect(assistant.inboxWrites).toEqual([]);
  globalThis.fetch = realFetch;
});

async function template(note = "Hi {{first_name}}, I see you lead {{role}} at {{company}}.", followUp1: string | null = "Thanks {{first_name}}!", followUp2: string | null = null) {
  const r = await call("POST", `${B}/templates`, "ADMIN", { name: "Intro", note, followUp1, followUp2 });
  expect(r.status).toBe(201);
  return r.data.id as string;
}
async function importCsv(templateId: string) {
  const fd = file("Connections.csv", CSV);
  fd.append("templateId", templateId);
  return call("POST", `${B}/contacts/import`, "ADMIN", fd);
}
const contactBy = (slug: string) => assistant.tables.linkedInAssistantContact.find((c) => c.profileUrl.endsWith(slug))!;

describe("importing names", () => {
  it("the column picked in the preview is used; an unknown column is refused", async () => {
    const send = (csv: string, columns: unknown) => {
      const fd = file("people.csv", csv);
      fd.append("columns", JSON.stringify(columns));
      return call("POST", `${B}/contacts/import`, "ADMIN", fd);
    };
    const csv = "Who,Link\nபிரியா குமார்,https://linkedin.com/in/priya\n";
    expect((await send(csv, { name: "Nope", profile_url: "Link" })).status).toBe(400);
    expect(assistant.tables.linkedInAssistantContact).toEqual([]);
    expect((await send(csv, { name: "Who", last_name: null, profile_url: "Link" })).data).toMatchObject({ added: 1 });
    expect(contactBy("priya")).toMatchObject({ firstName: "பிரியா", lastName: "குமார்" });
  });
});

describe("flag off", () => {
  const paths: [string, string][] = [
    ["GET", "/config"],
    ["GET", "/settings"],
    ["GET", "/templates"],
    ["GET", "/contacts"],
    ["GET", "/today"],
    ["GET", "/follow-ups"],
    ["GET", "/dashboard"],
    ["GET", "/events"],
    ["GET", "/do-not-contact"],
    ["POST", "/contacts"],
    ["POST", "/contacts/x/action"],
  ];
  it("answers 404 for everyone when LINKEDIN_OUTREACH_ASSISTANT_ENABLED is off", async () => {
    flags(false);
    for (const [m, p] of paths) {
      expect((await call(m, `${B}${p}`, "ADMIN", m === "POST" ? {} : undefined)).status).toBe(404);
      expect((await call(m, `${B}${p}`, null, m === "POST" ? {} : undefined)).status).toBe(404);
    }
    expect(assistant.tables.linkedInAssistantSettings).toEqual([]);
  });
  it("answers 404 when ENABLE_AUTOMATION is off, even with the assistant flag on", async () => {
    flags(true, false);
    expect((await call("GET", `${B}/config`)).status).toBe(404);
    expect((await call("GET", `${B}/today`)).status).toBe(404);
  });
  it("LINKEDIN_FULL_AUTO_ENABLED on does not turn the assistant on", async () => {
    flags(false);
    process.env.ENABLE_LINKEDIN_INBOX = "true";
    process.env.LINKEDIN_FULL_AUTO_ENABLED = "true";
    for (const p of ["/config", "/today", "/templates"]) {
      expect((await call("GET", `${B}${p}`)).status).toBe(404);
      expect((await call("GET", `${B}${p}`, null)).status).toBe(404);
    }
  });

  it("the assistant on does not turn Run DM, Full auto or LinkedIn Inbox on", async () => {
    flags(true); // ENABLE_LINKEDIN_INBOX and LINKEDIN_FULL_AUTO_ENABLED unset
    expect((await call("GET", `${B}/config`)).status).toBe(200);
    for (const p of ["/config", "/runs/current", "/overview"]) expect((await call("GET", `/api/automation/linkedin-inbox${p}`)).status).toBe(404);
    expect((await call("POST", "/api/automation/linkedin-inbox/runner/heartbeat", null, { loggedIn: true })).status).toBe(404);
    expect((await call("POST", "/api/automation/linkedin-inbox/runs", "ADMIN", {})).status).toBe(404);
    expect(process.env.LINKEDIN_FULL_AUTO_ENABLED).toBeUndefined(); // never set by the assistant
  });

  it("is off unless set to a true value", async () => {
    delete process.env.LINKEDIN_OUTREACH_ASSISTANT_ENABLED;
    expect((await call("GET", `${B}/config`)).status).toBe(404);
  });
});

describe("access", () => {
  it("needs sign-in, and ADMIN only", async () => {
    expect((await call("GET", `${B}/config`, null)).status).toBe(401);
    for (const p of ["/config", "/today", "/templates", "/contacts", "/dashboard", "/events", "/settings"]) expect((await call("GET", `${B}${p}`, "EDITOR")).status).toBe(403);
    expect((await call("POST", `${B}/templates`, "EDITOR", { name: "x", note: "y" })).status).toBe(403);
    const cfg = await call("GET", `${B}/config`);
    expect(cfg.status).toBe(200);
    expect(cfg.data).toMatchObject({ enabled: true, sendsNothing: true, limits: { noteMax: 300, noteWarn: 200 } });
  });

  it("asks for the migration when the tables are missing", async () => {
    assistant.missing = true;
    const r = await call("GET", `${B}/today`);
    expect(r.status).toBe(503);
    expect(r.data.error).toMatch(/0052_linkedin_assistant/);
  });
});

describe("templates", () => {
  it("adds two neutral samples once (no prices, no claims)", async () => {
    const a = await call("GET", `${B}/templates`);
    const b = await call("GET", `${B}/templates`);
    expect(a.data.items).toHaveLength(2);
    expect(b.data.items).toHaveLength(2);
    const all = JSON.stringify(a.data.items);
    expect(all).not.toMatch(/₹|\$|rs\.?\s?\d|price|discount|free|guarantee|%|best|#1|no\.?\s?1\b|number one|save|proven|leading|top\b/i);
    for (const t of a.data.items) expect(t.isSample).toBe(true);
  });

  it("refuses a note over 300 characters, and one that would pass 300 once filled", async () => {
    const over = await call("POST", `${B}/templates`, "ADMIN", { name: "Long", note: "a".repeat(301) });
    expect(over.status).toBe(400);
    expect(over.data.details.fields.note).toMatch(/300/);
    const grows = await call("POST", `${B}/templates`, "ADMIN", { name: "Grows", note: `{{first_name}} {{company}} {{role}} ${"a".repeat(250)}` });
    expect(grows.status).toBe(400);
    expect((await call("POST", `${B}/templates`, "ADMIN", { name: "OK", note: "a".repeat(300) })).status).toBe(201);
  });

  it("refuses unknown variables", async () => {
    const r = await call("POST", `${B}/templates`, "ADMIN", { name: "x", note: "Hi {{city}}" });
    expect(r.status).toBe(400);
    expect(r.data.details.fields.note).toMatch(/city/);
  });
});

describe("drafts and the daily to-do", () => {
  it("fills the variables and flags any that are missing", async () => {
    const t = await template();
    const imp = await importCsv(t);
    expect(imp.status).toBe(200);
    expect(imp.data).toMatchObject({ added: 3, doNotContact: 0 });

    const today = await call("GET", `${B}/today`);
    expect(today.status).toBe(200);
    expect(today.data).toMatchObject({ goal: 15, sentToday: 0, remaining: 15 });
    const bySlug = (s: string) => today.data.items.find((i: any) => i.profileUrl.endsWith(s));
    const priya = bySlug("priya-raman").draft;
    expect(priya.note).toMatchObject({ text: "Hi Priya, I see you lead CTO at Acme.", missing: [], ready: true, tooLong: false });
    const arun = bySlug("arun-kumar").draft;
    expect(arun.note.ready).toBe(false);
    expect(arun.note.missing).toEqual(["company"]);
    expect(arun.note.text).toContain("[company missing]");
    expect(bySlug("kavya-iyer").draft.note.missing).toEqual(["role"]);
    expect(priya.followUp).toMatchObject({ number: 1, text: "Thanks Priya!", ready: true });
  });

  it("builds the wa.me link from the settings, and the admin can change the number", async () => {
    const t = await template();
    await importCsv(t);
    let item = (await call("GET", `${B}/today`)).data.items.find((i: any) => i.profileUrl.endsWith("priya-raman"));
    expect(item.draft.whatsapp.link).toBe(`https://wa.me/919092490661?text=${encodeURIComponent("Hi, I'm Priya from Acme. Continuing our LinkedIn conversation here.")}`);
    expect(item.draft.whatsapp.missing).toEqual([]);

    expect((await call("PUT", `${B}/settings`, "ADMIN", { dailyGoal: 15, timezone: "Asia/Kolkata", whatsappNumber: "+91 9092", whatsappText: "Hi" })).status).toBe(400);
    const ok = await call("PUT", `${B}/settings`, "ADMIN", { dailyGoal: 2, timezone: "Asia/Kolkata", whatsappNumber: "919000000001", whatsappText: "Hello from {{first_name}}" });
    expect(ok.status).toBe(200);
    const today = (await call("GET", `${B}/today`)).data;
    expect(today.goal).toBe(2);
    expect(today.items).toHaveLength(2);
    item = today.items.find((i: any) => i.profileUrl.endsWith("priya-raman"));
    expect(item.draft.whatsapp.link).toBe("https://wa.me/919000000001?text=Hello%20from%20Priya");
  });

  it("counts toward the goal, logs who did what, and Skip moves someone to tomorrow", async () => {
    await call("PUT", `${B}/settings`, "ADMIN", { dailyGoal: 2, timezone: "Asia/Kolkata", whatsappNumber: "919092490661", whatsappText: "Hi" });
    await importCsv(await template());
    const first = (await call("GET", `${B}/today`)).data.items as any[];
    expect(first).toHaveLength(2);

    expect((await call("POST", `${B}/contacts/${first[0].id}/action`, "ADMIN", { action: "sent" })).status).toBe(200);
    expect((await call("POST", `${B}/contacts/${first[0].id}/action`, "ADMIN", { action: "sent" })).status).toBe(409); // not twice
    expect((await call("POST", `${B}/contacts/${first[1].id}/action`, "ADMIN", { action: "skip" })).status).toBe(200);

    let today = (await call("GET", `${B}/today`)).data;
    expect(today).toMatchObject({ sentToday: 1, remaining: 1 });
    expect(today.items.map((i: any) => i.id)).not.toContain(first[0].id);
    expect(today.items.map((i: any) => i.id)).not.toContain(first[1].id); // skipped today

    at(new Date(NOON_IST.getTime() + DAY));
    today = (await call("GET", `${B}/today`)).data;
    expect(today).toMatchObject({ sentToday: 0, remaining: 2 });
    expect(today.items.map((i: any) => i.id)).toContain(first[1].id);

    const log = (await call("GET", `${B}/events`)).data.items as any[];
    const sent = log.find((e) => e.action === "sent");
    expect(sent).toMatchObject({ contactId: first[0].id, fromStatus: "new", toStatus: "sent", userEmail: "admin@test" });
    expect(new Date(sent.createdAt).getTime()).toBe(NOON_IST.getTime());
    expect(log.some((e) => e.action === "skip" && e.contactId === first[1].id)).toBe(true);
  });
});

describe("do-not-contact", () => {
  it("anyone marked Not interested is never queued again — not by a new import, a manual add or LinkedIn Inbox", async () => {
    const t = await template();
    await importCsv(t);
    const priya = contactBy("priya-raman");
    const r = await call("POST", `${B}/contacts/${priya.id}/action`, "ADMIN", { action: "not_interested" });
    expect(r.status).toBe(200);
    expect(assistant.tables.linkedInAssistantDoNotContact.map((d) => d.profileUrl)).toEqual(["https://www.linkedin.com/in/priya-raman"]);

    const ids = () => (call("GET", `${B}/today`) as Promise<any>).then((x) => x.data.items.map((i: any) => i.profileUrl));
    expect(await ids()).not.toContain(priya.profileUrl);
    expect((await call("POST", `${B}/contacts/${priya.id}/action`, "ADMIN", { action: "sent" })).status).toBe(409);

    // Even if the contact row is removed and the person comes back from every source:
    assistant.tables.linkedInAssistantContact = assistant.tables.linkedInAssistantContact.filter((c) => c.id !== priya.id);
    expect((await importCsv(t)).data).toMatchObject({ added: 0, alreadyListed: 2, doNotContact: 1 });
    expect((await call("POST", `${B}/contacts`, "ADMIN", { profileUrl: "linkedin.com/in/Priya-Raman/", firstName: "Priya", templateId: t })).data).toMatchObject({ added: 0, doNotContact: 1 });
    const inboxRow = assistant.seedInbox({ profileUrl: "https://www.linkedin.com/in/priya-raman", firstName: "Priya", company: "Acme", position: "CTO" });
    const list = await call("GET", `${B}/inbox-contacts`);
    expect(list.data.items[0]).toMatchObject({ doNotContact: true, role: "CTO" });
    expect((await call("POST", `${B}/contacts/from-inbox`, "ADMIN", { ids: [inboxRow.id], templateId: t })).data).toMatchObject({ added: 0, doNotContact: 1 });
    expect(await ids()).not.toContain(priya.profileUrl);

    // A row that somehow still says "new" is still held back by the list.
    assistant.tables.linkedInAssistantContact.push({ ...priya, id: "ghost", status: "new" });
    expect(await ids()).not.toContain(priya.profileUrl);
  });

  it("can only be reopened after an admin takes them off the list (logged)", async () => {
    await importCsv(await template());
    const priya = contactBy("priya-raman");
    await call("POST", `${B}/contacts/${priya.id}/action`, "ADMIN", { action: "not_interested" });
    expect((await call("POST", `${B}/contacts/${priya.id}/reopen`)).status).toBe(409);
    const dnc = (await call("GET", `${B}/do-not-contact`)).data.items[0];
    expect((await call("DELETE", `${B}/do-not-contact/${dnc.id}`)).status).toBe(204);
    expect((await call("POST", `${B}/contacts/${priya.id}/reopen`)).status).toBe(200);
    expect(contactBy("priya-raman").status).toBe("new");
    const actions = (await call("GET", `${B}/events`)).data.items.map((e: any) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["not_interested", "dnc_removed", "reopened"]));
  });
});

describe("follow-ups", () => {
  it("are due 5-7 days after Accepted with no reply, and stop after 2", async () => {
    await importCsv(await template("Hi {{first_name}}", "First {{first_name}}", "Second {{first_name}}"));
    const priya = contactBy("priya-raman");
    const act = (action: string) => call("POST", `${B}/contacts/${priya.id}/action`, "ADMIN", { action });
    expect((await act("sent")).status).toBe(200);
    expect((await act("follow_up")).status).toBe(409); // only after Accepted

    at(new Date(NOON_IST.getTime() + 3 * DAY));
    let f = (await call("GET", `${B}/follow-ups`)).data.items[0];
    expect(f.followUp).toEqual({ state: "pending_request", days: 3 });

    expect((await act("accepted")).status).toBe(200);
    f = (await call("GET", `${B}/follow-ups`)).data.items[0];
    expect(f.followUp).toMatchObject({ state: "waiting", number: 1 }); // 3 days after Sent

    at(new Date(NOON_IST.getTime() + 5 * DAY));
    f = (await call("GET", `${B}/follow-ups`)).data.items[0];
    expect(f.followUp).toMatchObject({ state: "due", number: 1, days: 5 });
    expect(f.draft.followUp).toMatchObject({ number: 1, text: "First Priya" });

    at(new Date(NOON_IST.getTime() + 8 * DAY));
    expect((await call("GET", `${B}/follow-ups`)).data.items[0].followUp.state).toBe("overdue");
    expect((await act("follow_up")).status).toBe(200);
    f = (await call("GET", `${B}/follow-ups`)).data.items[0];
    expect(f.followUp).toMatchObject({ state: "waiting", number: 2 });
    expect(f.draft.followUp).toMatchObject({ number: 2, text: "Second Priya" });

    at(new Date(NOON_IST.getTime() + 13 * DAY));
    expect((await call("GET", `${B}/follow-ups`)).data.items[0].followUp).toMatchObject({ state: "due", number: 2 });
    expect((await act("follow_up")).status).toBe(200);
    expect((await call("GET", `${B}/follow-ups`)).data.items[0].followUp.state).toBe("done");
    const third = await act("follow_up");
    expect(third.status).toBe(409);
    expect(third.data.error).toMatch(/2 follow-ups/);
    expect(contactBy("priya-raman").followUps).toBe(2);
  });

  it("stop once they reply", async () => {
    await importCsv(await template());
    const priya = contactBy("priya-raman");
    const act = (action: string) => call("POST", `${B}/contacts/${priya.id}/action`, "ADMIN", { action });
    await act("sent");
    await act("accepted");
    await act("replied");
    at(new Date(NOON_IST.getTime() + 6 * DAY));
    expect((await call("GET", `${B}/follow-ups`)).data.items).toEqual([]);
    expect((await act("whatsapp")).status).toBe(200);
  });
});

describe("dashboard", () => {
  it("counts sent, accepted, replied and WhatsApp, with rates by template", async () => {
    const a = await template();
    await importCsv(a);
    const b = (await call("POST", `${B}/templates`, "ADMIN", { name: "Other", note: "Hello {{first_name}}" })).data.id;
    const [priya, arun, kavya] = ["priya-raman", "arun-kumar", "kavya-iyer"].map(contactBy);
    expect((await call("PATCH", `${B}/contacts/${kavya.id}`, "ADMIN", { templateId: b })).status).toBe(200);
    const act = (id: string, action: string) => call("POST", `${B}/contacts/${id}/action`, "ADMIN", { action });
    for (const c of [priya, arun, kavya]) await act(c.id, "sent");
    await act(priya.id, "accepted");
    await act(priya.id, "replied");
    await act(priya.id, "whatsapp");

    const d = (await call("GET", `${B}/dashboard`)).data;
    expect(d.totals).toMatchObject({ sent: 3, accepted: 1, replied: 1, whatsapp: 1, acceptanceRate: 33.3, replyRate: 33.3 });
    expect(d.today).toEqual({ goal: 15, sent: 3 });
    const intro = d.byTemplate.find((t: any) => t.templateId === a);
    expect(intro).toMatchObject({ name: "Intro", sent: 2, accepted: 1, replied: 1, whatsapp: 1, acceptanceRate: 50, replyRate: 50 });
    expect(d.byTemplate.find((t: any) => t.templateId === b)).toMatchObject({ sent: 1, accepted: 0, acceptanceRate: 0 });
  });
});

describe("never reaches the network", () => {
  // Runtime: every test above runs with global fetch replaced by a spy that must stay unused (see afterEach).
  it("has no HTTP client, browser automation or LinkedIn API in its source", () => {
    const root = join(__dirname, "..", "src");
    const files = [
      join(root, "config", "linkedinAssistant.ts"),
      join(root, "http", "routes", "linkedinAssistant.ts"),
      ...readdirSync(join(root, "domain", "linkedinAssistant")).map((f) => join(root, "domain", "linkedinAssistant", f)),
    ];
    for (const f of files) {
      // Code only: the comments say what it must never do ("no cookies, no passwords").
      const src = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "");
      expect(src, f).not.toMatch(/LINKEDIN_FULL_AUTO|isLinkedInFullAutoEnabled|runnerKey|x-runner-key/i);
      expect(src, f).not.toMatch(/\bfetch\s*\(|axios|node:https?|from "https?"|undici|got\(|playwright|puppeteer|selenium|api\.linkedin\.com|cookie|password/i);
    }
  });
});
