import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { inbox } from "./fakePrismaLinkedInInbox.js";

// /api/automation/linkedin-inbox (ENABLE_AUTOMATION + ENABLE_LINKEDIN_INBOX, migration 0049) end to end over HTTP,
// on an in-memory Prisma:
//   - either flag off: every endpoint (runner too) answers 404; Full auto is off by default and then 404s
//   - roles: admins + editors use it; settings, mode, resume, runner key are ADMIN only
//   - templates: unknown variables and a note over 200 characters are refused; media type / size checked from bytes
//   - import Connections.csv, de-duplicated against the file and the table
//   - queue: connected → DM, not connected → request, never twice with the same template
//   - Assisted: one card at a time, the random gap, the daily caps stop the queue, request accepted → DM queued
//   - a LinkedIn warning pauses; three failures in a row pause; Full auto needs the confirm and is logged

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaLinkedInInbox.js")).db }));

const realFetch = globalThis.fetch;
let server: Server;
let base = "";
let mediaDir = "";
const B = "/api/automation/linkedin-inbox";
const NOON_IST = new Date("2026-12-09T12:00:00+05:30");

type Who = "ADMIN" | "EDITOR";
let userSeq = 0; // a new user per test: the per-user rate limits never carry over
const token = (who: Who) => jwt.sign({ sub: `u-${who}-${userSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);

async function call(method: string, path: string, who: Who | null = "ADMIN", body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { ...headers };
  if (who) h.Authorization = `Bearer ${token(who)}`;
  let payload: RequestInit["body"] | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    h["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await realFetch(`${base}${path}`, { method, headers: h, body: payload });
  const type = res.headers.get("content-type") ?? "";
  const data = type.includes("json") ? await res.json() : type.startsWith("text/") ? await res.text() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, data: data as any, type };
}

const file = (name: string, bytes: Uint8Array | string, type = "application/octet-stream") => {
  const fd = new FormData();
  fd.append("file", new Blob([typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes], { type }), name);
  return fd;
};
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const MP4 = Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]);
const GIF = new TextEncoder().encode("GIF89a.....");

const CONNECTIONS = [
  "Notes:",
  '"When exporting your connection data, you may notice that some of the email addresses are missing."',
  "",
  "First Name,Last Name,URL,Email Address,Company,Position,Connected On",
  "Priya,Raman,https://www.linkedin.com/in/priya-raman,,Acme,CTO,05 Dec 2026",
  "Arun,Kumar,https://www.linkedin.com/in/arun-kumar,arun@example.com,Beta,Head of Sales,01 Nov 2026",
  "Priya,R,https://in.linkedin.com/in/Priya-Raman/,,Acme,CTO,05 Dec 2026",
].join("\n");
const PROSPECTS = "Name,LinkedIn URL,Company,Title,Connection status\nKavya Iyer,linkedin.com/in/kavya-iyer,Delta,Founder,not connected\nArun Kumar,https://www.linkedin.com/in/arun-kumar,Beta,Head of Sales,\n";

const flags = (inboxOn: boolean, automation = true, fullAuto = false) => {
  process.env.ENABLE_AUTOMATION = automation ? "true" : "false";
  process.env.ENABLE_LINKEDIN_INBOX = inboxOn ? "true" : "false";
  process.env.LINKEDIN_FULL_AUTO_ENABLED = fullAuto ? "true" : "false";
};
const at = (d: Date) => vi.setSystemTime(d);
const later = (seconds: number) => at(new Date(Date.now() + seconds * 1000));

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOON_IST);
  mediaDir = await mkdtemp(join(tmpdir(), "li-inbox-"));
  process.env.LINKEDIN_INBOX_MEDIA_DIR = mediaDir;
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server?.close();
  vi.useRealTimers();
  await rm(mediaDir, { recursive: true, force: true });
  for (const k of ["ENABLE_AUTOMATION", "ENABLE_LINKEDIN_INBOX", "LINKEDIN_FULL_AUTO_ENABLED", "LINKEDIN_INBOX_MEDIA_DIR"]) delete process.env[k];
});

beforeEach(() => {
  userSeq++;
  inbox.reset();
  at(NOON_IST);
  flags(true);
});

async function seed() {
  const t = await call("POST", `${B}/templates`, "EDITOR", {
    name: "Intro",
    body: "Hi {{first_name}}, I saw your work at {{company}} as {{position}}.",
    connectionNote: "Hi {{first_name}}, would love to connect.",
  });
  expect(t.status).toBe(201);
  expect((await call("POST", `${B}/contacts/import`, "EDITOR", file("Connections.csv", CONNECTIONS))).status).toBe(200);
  expect((await call("POST", `${B}/contacts/import`, "EDITOR", file("prospects.csv", PROSPECTS))).status).toBe(200);
  const contacts = (await call("GET", `${B}/contacts?pageSize=50`, "EDITOR")).data.items as any[];
  const id = (slug: string) => contacts.find((c) => c.profileUrl.endsWith(slug)).id as string;
  return { templateId: t.data.id as string, priya: id("priya-raman"), arun: id("arun-kumar"), kavya: id("kavya-iyer") };
}

describe("switches and roles", () => {
  it("either flag off → 404 everywhere, signed in or not (runner too)", async () => {
    for (const [inboxOn, automation] of [
      [false, true],
      [true, false],
    ]) {
      flags(inboxOn, automation, true);
      for (const [m, p] of [
        ["GET", "/config"],
        ["GET", "/overview"],
        ["GET", "/templates"],
        ["POST", "/queue"],
        ["GET", "/runner/next"],
      ]) {
        expect((await call(m, `${B}${p}`, "ADMIN")).status).toBe(404);
        expect((await call(m, `${B}${p}`, null, undefined, { "x-runner-key": "lir_x" })).status).toBe(404);
      }
    }
    expect(inbox.tables.linkedInInboxSettings).toHaveLength(0); // nothing touched the database
  });

  it("signed out 401; editors use the page but not settings, mode, resume", async () => {
    expect((await call("GET", `${B}/config`, null)).status).toBe(401);
    expect((await call("GET", `${B}/config`, "EDITOR")).status).toBe(200);
    expect((await call("PUT", `${B}/settings`, "EDITOR", {})).status).toBe(403);
    expect((await call("POST", `${B}/mode`, "EDITOR", { mode: "assisted" })).status).toBe(403);
    expect((await call("POST", `${B}/resume`, "EDITOR")).status).toBe(403);
    expect((await call("GET", `${B}/events`, "EDITOR")).status).toBe(403);
  });

  it("Full auto is off by default: hidden in config, mode refused, runner endpoints 404", async () => {
    delete process.env.LINKEDIN_FULL_AUTO_ENABLED;
    const cfg = await call("GET", `${B}/config`);
    expect(cfg.data).toMatchObject({ enabled: true, fullAutoAvailable: false, noteMax: 200 });
    expect((await call("GET", `${B}/overview`)).data).toMatchObject({ settings: { mode: "assisted" }, runner: null });
    expect((await call("POST", `${B}/mode`, "ADMIN", { mode: "full_auto", confirm: true })).status).toBe(404);
    expect((await call("POST", `${B}/full-auto/runner-key`)).status).toBe(404);
    expect((await call("GET", `${B}/runner/next`, null, undefined, { "x-runner-key": "lir_x" })).status).toBe(404);
  });

  it("a database without migration 0049 → a clear 503", async () => {
    inbox.missing = true;
    const r = await call("GET", `${B}/overview`);
    expect(r.status).toBe(503);
    expect(r.data.error).toMatch(/0049_linkedin_inbox/);
  });
});

describe("templates and media", () => {
  it("refuses unknown variables and a note over 200 characters; counts emoji as one", async () => {
    const bad = await call("POST", `${B}/templates`, "ADMIN", { name: "x", body: "Hi {{nickname}}" });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toMatch(/nickname/);
    const long = await call("POST", `${B}/templates`, "ADMIN", { name: "x", body: "Hi", connectionNote: "a".repeat(201) });
    expect(long.status).toBe(400);
    expect(long.data.error).toMatch(/at most 200/);
    expect((await call("POST", `${B}/templates`, "ADMIN", { name: "x", body: "Hi", connectionNote: "🙂".repeat(200) })).status).toBe(201);
  });

  it("attaches jpg/png/webp images and one mp4; refuses other types and oversize files, from the bytes", async () => {
    const t = (await call("POST", `${B}/templates`, "ADMIN", { name: "With media", body: "Hi {{first_name}}" })).data;
    const img = await call("POST", `${B}/templates/${t.id}/media`, "ADMIN", file("photo.png", PNG, "image/png"));
    expect(img.status).toBe(201);
    expect(img.data).toMatchObject({ kind: "image", mimeType: "image/png", filename: "photo.png", sizeBytes: PNG.length });
    expect((await call("POST", `${B}/templates/${t.id}/media`, "ADMIN", file("clip.mp4", MP4))).data).toMatchObject({ kind: "video", mimeType: "video/mp4" });
    expect((await call("POST", `${B}/templates/${t.id}/media`, "ADMIN", file("clip2.mp4", MP4))).data.error).toMatch(/one video/);
    expect((await call("POST", `${B}/templates/${t.id}/media`, "ADMIN", file("anim.gif", GIF, "image/gif"))).status).toBe(400);
    expect((await call("POST", `${B}/templates/${t.id}/media`, "ADMIN", file("fake.png", "just text", "image/png"))).status).toBe(400);
    const huge = new Uint8Array(5 * 1024 * 1024 + 1);
    huge.set(PNG);
    const big = await call("POST", `${B}/templates/${t.id}/media`, "ADMIN", file("big.png", huge, "image/png"));
    expect(big.status).toBe(400);
    expect(big.data.error).toMatch(/at most 5 MB/);
    // thumbnail, signed in only
    const thumb = await call("GET", `${B}/media/${img.data.id}/file`, "EDITOR");
    expect(thumb.type).toBe("image/png");
    expect(Buffer.from(thumb.data).equals(Buffer.from(PNG))).toBe(true);
    expect((await call("GET", `${B}/media/${img.data.id}/file`, null)).status).toBe(401);
    // delete the template → its files go
    expect((await readdir(mediaDir)).length).toBe(2);
    expect((await call("DELETE", `${B}/templates/${t.id}`)).status).toBe(200);
    expect(await readdir(mediaDir)).toEqual([]);
  });
});

describe("contacts", () => {
  it("imports Connections.csv as connected, de-duplicated in the file and against the table", async () => {
    const first = await call("POST", `${B}/contacts/import`, "EDITOR", file("Connections.csv", CONNECTIONS));
    expect(first.data).toMatchObject({ source: "connections", totalRows: 3, duplicatesInFile: 1, created: 2, updated: 0 });
    const again = await call("POST", `${B}/contacts/import`, "EDITOR", file("Connections.csv", CONNECTIONS));
    expect(again.data).toMatchObject({ created: 0, unchanged: 2 });
    const other = await call("POST", `${B}/contacts/import`, "EDITOR", file("prospects.csv", PROSPECTS));
    expect(other.data).toMatchObject({ source: "csv", created: 1, unchanged: 1 }); // Arun already there: nothing downgraded
    expect(inbox.tables.linkedInInboxContact.map((c) => [c.firstName, c.connectionStatus])).toEqual([
      ["Priya", "connected"],
      ["Arun", "connected"],
      ["Kavya", "not_connected"],
    ]);
    expect((await call("POST", `${B}/contacts/import`, "EDITOR", file("x.txt", "a"))).status).toBe(400);
  });

  it("filters by company, position keyword, status and the business tag (bulk set)", async () => {
    const { priya, kavya } = await seed();
    expect((await call("POST", `${B}/contacts/business`, "EDITOR", { ids: [priya, kavya], value: true })).data.updated).toBe(2);
    const q = async (qs: string) => ((await call("GET", `${B}/contacts?${qs}`, "EDITOR")).data.items as any[]).map((c) => c.firstName).sort();
    expect(await q("company=acm")).toEqual(["Priya"]);
    expect(await q("position=sales")).toEqual(["Arun"]);
    expect(await q("connectionStatus=not_connected")).toEqual(["Kavya"]);
    expect(await q("business=true")).toEqual(["Kavya", "Priya"]);
    expect((await call("POST", `${B}/contacts/ids`, "EDITOR", { business: "true" })).data.ids).toHaveLength(2);
  });
});

describe("queue and Assisted mode", () => {
  it("connected → DM, not connected → request; never queued twice", async () => {
    const { templateId, priya, arun, kavya } = await seed();
    const q = await call("POST", `${B}/queue`, "EDITOR", { templateId, contactIds: [priya, arun, kavya] });
    expect(q.data).toEqual({ queuedDm: 2, queuedRequest: 1, waiting: 0, skipped: { replied: 0, already_sent: 0, already_queued: 0, request_pending: 0, not_found: 0 } });
    const again = await call("POST", `${B}/queue`, "EDITOR", { templateId, contactIds: [priya, arun, kavya, "nope"] });
    expect(again.data.skipped).toMatchObject({ already_queued: 3, not_found: 1 });
    expect(inbox.tables.linkedInInboxAction).toHaveLength(3);
    expect(inbox.tables.linkedInInboxContact.every((c) => c.messageStatus === "queued")).toBe(true);
  });

  it("one card at a time with the personalised message and media; the gap holds the next card; no double send", async () => {
    const { templateId, priya, arun, kavya } = await seed();
    await call("POST", `${B}/templates/${templateId}/media`, "ADMIN", file("photo.png", PNG, "image/png"));
    await call("POST", `${B}/queue`, "EDITOR", { templateId, contactIds: [priya, arun, kavya] });

    const n1 = await call("GET", `${B}/queue/next`, "EDITOR");
    expect(n1.data.card).toMatchObject({
      kind: "dm",
      message: "Hi Priya, I saw your work at Acme as CTO.",
      openUrl: "https://www.linkedin.com/in/priya-raman",
      contact: { name: "Priya Raman", connectionStatus: "connected" },
      missing: [],
    });
    expect(n1.data.card.media).toHaveLength(1);
    // reload: the same card comes back; another person gets a different one
    expect((await call("GET", `${B}/queue/next`, "EDITOR")).data.card.actionId).toBe(n1.data.card.actionId);
    const other = await call("GET", `${B}/queue/next`, "ADMIN");
    expect(other.data.card.actionId).not.toBe(n1.data.card.actionId);
    expect((await call("POST", `${B}/queue/${n1.data.card.actionId}/complete`, "ADMIN", { outcome: "sent_dm" })).status).toBe(403);

    const done = await call("POST", `${B}/queue/${n1.data.card.actionId}/complete`, "EDITOR", { outcome: "sent_dm" });
    expect(done.data).toMatchObject({ status: "sent", kind: "dm" });
    expect(done.data.gapSeconds).toBeGreaterThanOrEqual(60);
    expect(done.data.gapSeconds).toBeLessThanOrEqual(180);
    expect((await call("POST", `${B}/queue/${n1.data.card.actionId}/complete`, "EDITOR", { outcome: "sent_dm" })).status).toBe(409);
    const sent = inbox.tables.linkedInInboxAction.find((a) => a.id === n1.data.card.actionId)!;
    expect(sent).toMatchObject({ status: "sent", mode: "assisted", doneByEmail: "editor@test", messageText: "Hi Priya, I saw your work at Acme as CTO." });

    const wait = await call("GET", `${B}/queue/next`, "EDITOR");
    expect(wait.data).toMatchObject({ card: null, gate: { ok: false, reason: "gap" } });
    later(181);
    expect((await call("GET", `${B}/queue/next`, "EDITOR")).data.card).not.toBeNull();

    // the same template is never sent to Priya again
    const requeue = await call("POST", `${B}/queue`, "EDITOR", { templateId, contactIds: [priya] });
    expect(requeue.data.skipped.already_sent).toBe(1);
    // a different template may be
    const t2 = (await call("POST", `${B}/templates`, "EDITOR", { name: "Follow-up", body: "Thanks {{first_name}}" })).data;
    expect((await call("POST", `${B}/queue`, "EDITOR", { templateId: t2.id, contactIds: [priya] })).data.queuedDm).toBe(1);
  });

  it("request sent → pending; the DM waits; accepted → the DM is queued with media", async () => {
    const { templateId, kavya } = await seed();
    await call("POST", `${B}/queue`, "EDITOR", { templateId, contactIds: [kavya] });
    const card = (await call("GET", `${B}/queue/next`, "EDITOR")).data.card;
    expect(card).toMatchObject({ kind: "request", note: "Hi Kavya, would love to connect.", media: [] });
    await call("POST", `${B}/queue/${card.actionId}/complete`, "EDITOR", { outcome: "sent_request" });
    expect(inbox.tables.linkedInInboxContact.find((c) => c.id === kavya)).toMatchObject({ connectionStatus: "request_pending" });
    const dm = inbox.tables.linkedInInboxAction.find((a) => a.contactId === kavya && a.kind === "dm")!;
    expect(dm.status).toBe("waiting");
    later(200);
    expect((await call("GET", `${B}/queue/next`, "EDITOR")).data.card).toBeNull(); // nothing else to do yet
    const ok = await call("POST", `${B}/contacts/connection-status`, "EDITOR", { ids: [kavya], status: "connected" });
    expect(ok.data).toEqual({ updated: 1, released: 1 });
    expect((await call("GET", `${B}/queue/next`, "EDITOR")).data.card).toMatchObject({ kind: "dm", contact: { name: "Kavya Iyer" } });
  });

  it("the daily DM cap stops DMs, requests continue, then the queue stops for the day", async () => {
    const { templateId, priya, arun, kavya } = await seed();
    const s = (await call("GET", `${B}/overview`)).data.settings;
    expect((await call("PUT", `${B}/settings`, "ADMIN", { ...pick(s), dailyDmCap: 1, dailyRequestCap: 1, weeklyRequestCap: 1 })).status).toBe(200);
    await call("POST", `${B}/queue`, "EDITOR", { templateId, contactIds: [priya, arun, kavya] });
    const c1 = (await call("GET", `${B}/queue/next`, "EDITOR")).data.card;
    await call("POST", `${B}/queue/${c1.actionId}/complete`, "EDITOR", { outcome: "sent_dm" });
    later(200);
    const c2 = (await call("GET", `${B}/queue/next`, "EDITOR")).data;
    expect(c2.gate).toEqual({ ok: true, kinds: ["request"] });
    expect(c2.card.kind).toBe("request"); // Arun's DM is skipped over: DM cap reached
    await call("POST", `${B}/queue/${c2.card.actionId}/complete`, "EDITOR", { outcome: "sent_request" });
    later(200);
    const stop = (await call("GET", `${B}/queue/next`, "EDITOR")).data;
    expect(stop).toMatchObject({ card: null, gate: { ok: false, reason: "caps_reached" } });
    const stats = (await call("GET", `${B}/overview`)).data.stats;
    expect(stats).toMatchObject({ sentToday: 2, remainingToday: { dm: 0, request: 0 }, queued: 1, waiting: 1, requestsPending: 1 });
    // next day, inside hours: the queue goes on
    at(new Date("2026-12-10T11:00:00+05:30"));
    expect((await call("GET", `${B}/queue/next`, "EDITOR")).data.card).toMatchObject({ kind: "dm", contact: { name: "Arun Kumar" } });
  });

  it("outside working hours there is no card", async () => {
    const { templateId, priya } = await seed();
    await call("POST", `${B}/queue`, "EDITOR", { templateId, contactIds: [priya] });
    at(new Date("2026-12-09T19:00:00+05:30"));
    expect((await call("GET", `${B}/queue/next`, "EDITOR")).data).toMatchObject({ card: null, gate: { ok: false, reason: "outside_hours" } });
  });

  it("Mark sent on a request card records the DM instead; skip can be re-queued; replied stops everything", async () => {
    const { templateId, kavya, arun } = await seed();
    await call("POST", `${B}/queue`, "EDITOR", { templateId, contactIds: [kavya, arun] });
    const c = (await call("GET", `${B}/queue/next`, "EDITOR")).data.card;
    expect(c.kind).toBe("dm"); // Arun was queued as a DM
    await call("POST", `${B}/queue/${c.actionId}/complete`, "EDITOR", { outcome: "skipped", reason: "Not now" });
    later(1);
    const k = (await call("GET", `${B}/queue/next`, "EDITOR")).data.card;
    expect(k.kind).toBe("request");
    expect((await call("POST", `${B}/queue/${k.actionId}/complete`, "EDITOR", { outcome: "sent_dm" })).data.kind).toBe("dm");
    expect(inbox.tables.linkedInInboxContact.find((x) => x.id === kavya)).toMatchObject({ connectionStatus: "connected", messageStatus: "sent" });
    expect((await call("POST", `${B}/queue`, "EDITOR", { templateId, contactIds: [arun] })).data.queuedDm).toBe(1); // skipped → again
    await call("POST", `${B}/contacts/replied`, "EDITOR", { ids: [arun] });
    expect(inbox.tables.linkedInInboxAction.find((a) => a.contactId === arun)).toMatchObject({ status: "skipped", error: "They replied" });
    expect((await call("POST", `${B}/queue`, "EDITOR", { templateId, contactIds: [arun] })).data.skipped.replied).toBe(1);
  });

  it("a LinkedIn warning pauses at once; only an admin resumes", async () => {
    const { templateId, priya } = await seed();
    await call("POST", `${B}/queue`, "EDITOR", { templateId, contactIds: [priya] });
    const c = (await call("GET", `${B}/queue/next`, "EDITOR")).data.card;
    const w = await call("POST", `${B}/warning`, "EDITOR", { kind: "captcha", text: "Let's do a quick security check", actionId: c.actionId });
    expect(w.data.settings).toMatchObject({ paused: true });
    expect(w.data.settings.pauseReason).toMatch(/CAPTCHA.*paused/);
    expect(inbox.tables.linkedInInboxAction[0].status).toBe("queued"); // the card went back untouched
    expect((await call("GET", `${B}/queue/next`, "EDITOR")).data.gate).toMatchObject({ ok: false, reason: "paused" });
    expect((await call("POST", `${B}/resume`, "EDITOR")).status).toBe(403);
    expect((await call("POST", `${B}/resume`, "ADMIN")).data.settings.paused).toBe(false);
    expect(inbox.tables.linkedInInboxEvent.map((e) => e.type)).toEqual(["paused", "resumed"]);
  });

  it("exports the log as CSV", async () => {
    const { templateId, priya } = await seed();
    await call("POST", `${B}/queue`, "EDITOR", { templateId, contactIds: [priya] });
    const c = (await call("GET", `${B}/queue/next`, "EDITOR")).data.card;
    await call("POST", `${B}/queue/${c.actionId}/complete`, "EDITOR", { outcome: "sent_dm" });
    const csv = await call("GET", `${B}/actions/export.csv`, "EDITOR");
    expect(csv.type).toMatch(/text\/csv/);
    const lines = String(csv.data).replace(/^﻿/, "").trim().split("\r\n");
    expect(lines[0]).toBe("Contact,Profile URL,Template,Action,Status,Mode,Queued,Done,By,Error,Message");
    expect(lines[1]).toMatch(/^Priya Raman,https:\/\/www\.linkedin\.com\/in\/priya-raman,Intro,dm,sent,assisted,2026-12-09 12:00:00,2026-12-09 12:00:00,editor@test,,/);
  });
});

describe("Full auto (flag on)", () => {
  beforeEach(() => flags(true, true, true));

  it("needs the confirm, is logged, hands the queue to the runner only, and three failures pause it", async () => {
    const { templateId, priya, arun, kavya } = await seed();
    expect((await call("GET", `${B}/config`)).data.fullAutoAvailable).toBe(true);
    expect((await call("GET", `${B}/config`, "EDITOR")).data.fullAutoAvailable).toBe(false);
    expect((await call("POST", `${B}/mode`, "ADMIN", { mode: "full_auto" })).status).toBe(400);
    const on = await call("POST", `${B}/mode`, "ADMIN", { mode: "full_auto", confirm: true });
    expect(on.data.settings).toMatchObject({ mode: "full_auto", fullAutoConsent: { email: "admin@test" } });
    expect(inbox.tables.linkedInInboxEvent.at(-1)).toMatchObject({ type: "full_auto_enabled", userEmail: "admin@test" });

    await call("POST", `${B}/queue`, "EDITOR", { templateId, contactIds: [priya, arun, kavya] });
    expect((await call("GET", `${B}/queue/next`, "EDITOR")).status).toBe(409); // cards belong to the runner now

    expect((await call("GET", `${B}/runner/next`, null, undefined, { "x-runner-key": "lir_wrong" })).status).toBe(401);
    const { key } = (await call("POST", `${B}/full-auto/runner-key`)).data;
    expect(key).toMatch(/^lir_/);
    expect(JSON.stringify(inbox.tables.linkedInInboxSettings)).not.toContain(key); // only the hash is kept
    const R = { "x-runner-key": key };
    expect((await call("POST", `${B}/runner/heartbeat`, null, { loggedIn: true }, R)).status).toBe(200);

    const job = (await call("GET", `${B}/runner/next`, null, undefined, R)).data.job;
    expect(job).toMatchObject({ kind: "dm", message: "Hi Priya, I saw your work at Acme as CTO." });
    expect((await call("POST", `${B}/runner/${job.actionId}/result`, null, { outcome: "sent" }, R)).data.status).toBe("sent");
    expect(inbox.tables.linkedInInboxAction.find((a) => a.id === job.actionId)).toMatchObject({ mode: "full_auto", doneByEmail: "full-auto runner" });
    // the same gap applies to the runner
    expect((await call("GET", `${B}/runner/next`, null, undefined, R)).data).toMatchObject({ job: null, gate: { reason: "gap" } });

    for (let i = 0; i < 2; i++) {
      later(200);
      const j = (await call("GET", `${B}/runner/next`, null, undefined, R)).data.job;
      expect((await call("POST", `${B}/runner/${j.actionId}/result`, null, { outcome: "failed", error: "Message button not found" }, R)).data.paused).toBe(false);
    }
    // the third failure needs a third item
    const t2 = (await call("POST", `${B}/templates`, "EDITOR", { name: "Two", body: "Hello {{first_name}}" })).data;
    await call("POST", `${B}/queue`, "EDITOR", { templateId: t2.id, contactIds: [priya] });
    later(200);
    const j3 = (await call("GET", `${B}/runner/next`, null, undefined, R)).data.job;
    expect((await call("POST", `${B}/runner/${j3.actionId}/result`, null, { outcome: "failed", error: "Send button not found" }, R)).data.paused).toBe(true);
    const ov = (await call("GET", `${B}/overview`)).data;
    expect(ov.settings).toMatchObject({ paused: true, consecutiveFailures: 3 });
    expect(ov.settings.pauseReason).toMatch(/3 actions failed in a row/);
    expect((await call("GET", `${B}/runner/next`, null, undefined, R)).data).toMatchObject({ job: null, gate: { reason: "paused" } });

    // back to Assisted: the runner key stops working
    await call("POST", `${B}/mode`, "ADMIN", { mode: "assisted" });
    expect((await call("GET", `${B}/runner/next`, null, undefined, R)).status).toBe(401);
    expect(inbox.tables.linkedInInboxEvent.map((e) => e.type)).toContain("full_auto_disabled");
  });

  it("a runner warning pauses; 'already connected' turns a request into the DM", async () => {
    const { templateId, kavya } = await seed();
    await call("POST", `${B}/mode`, "ADMIN", { mode: "full_auto", confirm: true });
    await call("POST", `${B}/queue`, "EDITOR", { templateId, contactIds: [kavya] });
    const R = { "x-runner-key": (await call("POST", `${B}/full-auto/runner-key`)).data.key };
    const job = (await call("GET", `${B}/runner/next`, null, undefined, R)).data.job;
    expect(job.kind).toBe("request");
    expect((await call("POST", `${B}/runner/${job.actionId}/result`, null, { outcome: "already_connected" }, R)).data.status).toBe("requeued");
    const again = (await call("GET", `${B}/runner/next`, null, undefined, R)).data.job;
    expect(again).toMatchObject({ actionId: job.actionId, kind: "dm" });
    const w = await call("POST", `${B}/runner/warning`, null, { kind: "identity_check", text: "Verify your identity", actionId: again.actionId }, R);
    expect(w.data.paused).toBe(true);
    expect(inbox.tables.linkedInInboxAction[0]).toMatchObject({ status: "queued", kind: "dm" });
  });
});

function pick(s: any) {
  const keys = ["dailyDmCap", "dailyRequestCap", "weeklyRequestCap", "gapMinSeconds", "gapMaxSeconds", "startTime", "endTime", "timezone", "startDate", "endDate"];
  return Object.fromEntries(keys.map((k) => [k, s[k]]));
}
