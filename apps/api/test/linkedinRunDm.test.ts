import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readdir, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { inbox } from "./fakePrismaLinkedInInbox.js";

// LinkedIn Inbox → Run DM, end to end: the REAL helper flow (tools/linkedin-inbox-runner/flow.mjs + api.mjs) against
// the REAL API (in-memory Prisma), with only the LinkedIn browser layer mocked. Covers:
//   - each step runs in the order of the flow chart (1, 2, 3, then 4 → 6 → 5A/5B → 6 → 7 → 8 per contact)
//   - Yes (connected) → a DM with the image; No → a connection request with the note and no media; pending → skipped
//   - limits checked before each action and enforced (never exceeded); the random gap applied after each action
//   - a log line for every contact; no duplicate sends
//   - pause on CAPTCHA / restriction; pause after 3 failures and after 3 missing selectors; Stop, a closed window
//   - Step 1 refuses a broken template and skips a contact whose text can't be filled; Run DM is admin + flag only

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaLinkedInInbox.js")).db }));

const root = fileURLToPath(new URL("../../../", import.meta.url));
/** The helper's own files (plain path: Vite loads it; a file URL with %20 in it, it doesn't). */
const helperFile = (name: string) => join(root, "tools/linkedin-inbox-runner", name).split("\\").join("/");
const realFetch = globalThis.fetch;
let server: Server;
let base = "";
let mediaDir = "";
let workDir = "";
let flow: any;
let createApi: any;
const B = "/api/automation/linkedin-inbox";
const NOON_IST = new Date("2026-12-09T12:00:00+05:30").getTime();
const DAY = 86_400_000;

let testNo = 0;
const token = () => jwt.sign({ sub: `u-admin-${testNo}`, email: "admin@test", role: "ADMIN" }, process.env.JWT_ACCESS_SECRET!);
const editorToken = () => jwt.sign({ sub: `u-editor-${testNo}`, email: "editor@test", role: "EDITOR" }, process.env.JWT_ACCESS_SECRET!);

async function call(method: string, path: string, body?: unknown, as: "ADMIN" | "EDITOR" = "ADMIN") {
  const h: Record<string, string> = { Authorization: `Bearer ${as === "ADMIN" ? token() : editorToken()}` };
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
const file = (name: string, bytes: Uint8Array | string, type = "application/octet-stream") => {
  const fd = new FormData();
  fd.append("file", new Blob([typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes], { type }), name);
  return fd;
};
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

const CONNECTIONS = [
  "First Name,Last Name,URL,Email Address,Company,Position,Connected On",
  "Priya,Raman,https://www.linkedin.com/in/priya-raman,,Acme,CTO,05 Dec 2026",
  "Arun,Kumar,https://www.linkedin.com/in/arun-kumar,,Beta,Head of Sales,01 Nov 2026",
  "Meena,Sundar,https://www.linkedin.com/in/meena-sundar,,Gamma,Operations Manager,12 Oct 2026",
].join("\n");
const PROSPECTS = [
  "First Name,Last Name,LinkedIn URL,Company,Title,Connection status",
  "Kavya,Iyer,linkedin.com/in/kavya-iyer,Delta,Founder,not connected",
  "Dev,Shah,linkedin.com/in/dev-shah,Echo,CEO,not connected",
  "Ravi,Nair,linkedin.com/in/ravi-nair,,Director,not connected",
  `Lata,Menon,linkedin.com/in/lata-menon,${"Very Long Company Name ".repeat(8).trim()},CFO,not connected`,
].join("\n");

const BODY = "Hi {{first_name}},\n\nI saw your work at {{company}}. Would love to swap notes.";
const NOTE = "Hi {{first_name}}, I'd like to connect about {{company}}.";

/** Settings → Run DM: turn Run DM on, with `over` replacing any of its keys. */
async function runDmSettings(over: Record<string, unknown> = {}) {
  const cur = (await call("GET", `${B}/settings/run-dm`)).data.settings;
  const keys = ["enabled", "helperUrl", "dailyDmCap", "dailyRequestCap", "weeklyRequestCap", "gapMinSeconds", "gapMaxSeconds", "startTime", "endTime", "timezone", "fallbackCompany", "fallbackPosition"];
  return call("PUT", `${B}/settings/run-dm`, { ...Object.fromEntries(keys.map((k) => [k, cur[k]])), enabled: true, ...over });
}

/** Seed contacts + a template (with a real PNG), queue `who` in that order, turn Run DM on (its own settings), start it, create the runner key. */
async function setup(o: { who: string[]; count?: number; settings?: Record<string, unknown>; body?: string; note?: string | null; start?: boolean }): Promise<any> {
  const t = await call("POST", `${B}/templates`, { name: "Intro", body: o.body ?? BODY, connectionNote: o.note === undefined ? NOTE : o.note });
  expect(t.status).toBe(201);
  expect((await call("POST", `${B}/templates/${t.data.id}/media`, file("product.png", PNG, "image/png"))).status).toBe(201);
  expect((await call("POST", `${B}/contacts/import`, file("Connections.csv", CONNECTIONS))).status).toBe(200);
  expect((await call("POST", `${B}/contacts/import`, file("prospects.csv", PROSPECTS))).status).toBe(200);
  const contacts = (await call("GET", `${B}/contacts?pageSize=50`)).data.items as any[];
  const id = (slug: string) => contacts.find((c) => c.profileUrl.endsWith(`/${slug}`)).id as string;
  const q = await call("POST", `${B}/queue`, { templateId: t.data.id, contactIds: o.who.map(id) });
  expect(q.status).toBe(200);
  const r = await runDmSettings(o.settings);
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  if (o.start === false) return { templateId: t.data.id as string, id };
  const started = await call("POST", `${B}/runs`, { templateId: t.data.id, count: o.count ?? 10, confirm: true });
  expect(started.status, JSON.stringify(started.data)).toBe(201);
  const key = (await call("POST", `${B}/full-auto/runner-key`)).data.key as string;
  const api = createApi(base, key, realFetch);
  const poll = await api.poll(false);
  expect(poll.run).toMatchObject({ id: started.data.run.id, status: "waiting_helper" });
  return { templateId: t.data.id as string, id, api, run: poll.run, runId: started.data.run.id as string };
}

type Answer = Record<string, unknown>;
/** The LinkedIn browser layer, mocked: answers per profile slug, and a record of what was done. */
function mockBrowser(o: {
  profile?: (slug: string) => Answer;
  dm?: (slug: string) => Answer;
  request?: (slug: string) => Answer;
  loggedInAfter?: number;
  beforeSendHook?: (slug: string) => Promise<void>;
}) {
  const calls: Array<Record<string, any>> = [];
  let current = "";
  let checks = 0;
  const b = {
    closed: false,
    calls,
    async open() {
      calls.push({ op: "open" });
      return { ok: true };
    },
    async isLoggedIn() {
      checks += 1;
      return checks > (o.loggedInAfter ?? 0);
    },
    async openMessaging() {
      calls.push({ op: "messaging" });
      return { ok: true };
    },
    async openProfile(url: string) {
      current = url.split("/in/")[1]!;
      calls.push({ op: "profile", who: current });
      return o.profile?.(current) ?? { state: "connected" };
    },
    async sendDm({ message, files, beforeSend }: any) {
      calls.push({ op: "dm", who: current, message, files: files.map((f: any) => f.kind), at: Date.now() });
      await o.beforeSendHook?.(current);
      await beforeSend();
      const r = o.dm?.(current) ?? { ok: true };
      if (r.ok) calls.push({ op: "dm_sent", who: current, at: Date.now() });
      return r;
    },
    async sendRequest({ note, beforeSend }: any) {
      calls.push({ op: "request", who: current, note, at: Date.now() });
      await o.beforeSendHook?.(current);
      await beforeSend();
      const r = o.request?.(current) ?? { ok: true };
      if (r.ok) calls.push({ op: "request_sent", who: current, at: Date.now() });
      return r;
    },
    isClosed: () => b.closed,
    async close() {},
  };
  return b;
}

const sleeps: number[] = [];
/** The flow's clock: sleeping moves the (fake) time forward, so gaps and waits take no real time. */
async function fakeSleep(ms: number) {
  sleeps.push(ms);
  vi.setSystemTime(new Date(Date.now() + ms));
}
const go = (s: { api: any; run: any }, browser: any, hooks: { sleep?: (ms: number) => Promise<void> } = {}) =>
  flow.runFlow({ api: s.api, browser, run: s.run, workDir, sleep: hooks.sleep ?? fakeSleep, now: () => Date.now() });

async function current() {
  return (await call("GET", `${B}/runs/current`)).data;
}
const trail = (steps: any[]) => [...steps].reverse().map((s) => `${s.step}:${s.result}`);
const actionOf = (slug: string) => inbox.tables.linkedInInboxAction.filter((a) => a.profileUrl.endsWith(`/${slug}`));

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOON_IST));
  mediaDir = await mkdtemp(join(tmpdir(), "li-run-media-"));
  workDir = await mkdtemp(join(tmpdir(), "li-run-work-"));
  process.env.LINKEDIN_INBOX_MEDIA_DIR = mediaDir;
  flow = await import(/* @vite-ignore */ helperFile("flow.mjs"));
  createApi = (await import(/* @vite-ignore */ helperFile("api.mjs"))).createApi;
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server?.close();
  vi.useRealTimers();
  await rm(mediaDir, { recursive: true, force: true });
  await rm(workDir, { recursive: true, force: true });
  for (const k of ["ENABLE_AUTOMATION", "ENABLE_LINKEDIN_INBOX", "LINKEDIN_FULL_AUTO_ENABLED", "LINKEDIN_INBOX_MEDIA_DIR"]) delete process.env[k];
});

beforeEach(() => {
  testNo += 1;
  inbox.reset();
  sleeps.length = 0;
  // A new day per test, at noon (inside the default 10:00-18:00 window): rate-limit windows and day counts start fresh.
  vi.setSystemTime(new Date(NOON_IST + testNo * DAY));
  process.env.ENABLE_AUTOMATION = "true";
  process.env.ENABLE_LINKEDIN_INBOX = "true";
  process.env.LINKEDIN_FULL_AUTO_ENABLED = "true";
});

describe("Run DM: the flow", () => {
  it("runs every step in order: Yes → DM with the image, No → note without media, pending → skipped; gap; a log line per contact", async () => {
    const s = await setup({ who: ["priya-raman", "arun-kumar", "kavya-iyer", "dev-shah"] });
    const browser = mockBrowser({ profile: (who) => ({ state: { "priya-raman": "connected", "arun-kumar": "connected", "kavya-iyer": "not_connected", "dev-shah": "pending" }[who] }) });
    const out = await go(s, browser);
    expect(out).toMatchObject({ ended: true, reason: "count_reached" });

    const c = await current();
    expect(trail(c.steps)).toEqual([
      "write:ok",
      "open_linkedin:opened",
      "open_linkedin:logged_in",
      "messaging:ok",
      "messaging:next", // Step 3 takes the first contact from the queue
      "connected:connected",
      "limits:ok",
      "send_dm:sent",
      "limits:gap",
      "log:sent",
      "next:next",
      "connected:connected",
      "limits:ok",
      "send_dm:sent",
      "limits:gap",
      "log:sent",
      "next:next",
      "connected:not_connected",
      "limits:ok",
      "send_request:request_sent",
      "limits:gap",
      "log:request_sent",
      "next:next",
      "connected:pending",
      "log:request_pending",
      "next:stop",
    ]);
    // a log line (Step 7) for every contact, with the contact's name
    expect([...c.steps].reverse().filter((x: any) => x.step === "log").map((x: any) => x.contactName)).toEqual(["Priya Raman", "Arun Kumar", "Kavya Iyer", "Dev Shah"]);
    expect(c.run).toMatchObject({ status: "finished", endReason: "count_reached", processed: 4, counts: { sentDm: 2, sentRequest: 1, pending: 1, failed: 0 } });

    // Yes branch: the personalised DM with the image. No branch: the note, no media. Pending: nothing sent.
    const sent = browser.calls.filter((x) => x.op === "dm" || x.op === "request");
    expect(sent.map((x) => [x.op, x.who])).toEqual([
      ["dm", "priya-raman"],
      ["dm", "arun-kumar"],
      ["request", "kavya-iyer"],
    ]);
    expect(sent[0]).toMatchObject({ message: "Hi Priya,\n\nI saw your work at Acme. Would love to swap notes.", files: ["image"] });
    expect(sent[2]).toMatchObject({ note: "Hi Kavya, I'd like to connect about Delta." });
    expect(sent[2]!.files).toBeUndefined();

    // the random gap (60-180 s) between actions
    const at = browser.calls.filter((x) => x.op === "dm_sent" || x.op === "request_sent").map((x) => x.at);
    for (let i = 1; i < at.length; i++) {
      const gap = (at[i] - at[i - 1]) / 1000;
      expect(gap).toBeGreaterThanOrEqual(60);
      expect(gap).toBeLessThanOrEqual(180);
    }

    // the existing log table: results per contact; Kavya's DM waits for her to accept; Dev's request was already out
    expect(actionOf("priya-raman")).toMatchObject([{ kind: "dm", status: "sent", mode: "full_auto", doneByEmail: "full-auto runner", messageText: expect.stringContaining("Hi Priya") }]);
    expect(actionOf("kavya-iyer").map((a) => [a.kind, a.status])).toEqual([
      ["request", "sent"],
      ["dm", "waiting"],
    ]);
    expect(actionOf("dev-shah").map((a) => [a.kind, a.status, a.error])).toEqual([
      ["request", "skipped", "An invitation was already pending"],
      ["dm", "waiting", null],
    ]);
    const stats = (await call("GET", `${B}/overview`)).data.stats;
    expect(stats).toMatchObject({ sentToday: 3, dmToday: 2, requestsToday: 1, requestsPending: 2, failed: 0 });
    // when Kavya accepts later, her full DM (Step 5A) is queued
    expect((await call("POST", `${B}/contacts/connection-status`, { ids: [inbox.tables.linkedInInboxContact.find((x) => x.profileUrl.endsWith("/kavya-iyer"))!.id], status: "connected" })).data.released).toBe(1);
  });

  it("never sends twice: a finished contact can't be queued or run again, and a replayed result is refused", async () => {
    const s = await setup({ who: ["priya-raman"] });
    await go(s, mockBrowser({}));
    const priya = actionOf("priya-raman")[0]!;
    expect(priya.status).toBe("sent");
    expect((await call("POST", `${B}/queue`, { templateId: s.templateId, contactIds: [priya.contactId] })).data.skipped.already_sent).toBe(1);
    expect((await call("POST", `${B}/runs`, { templateId: s.templateId, count: 5, confirm: true })).status).toBe(400); // nothing queued
    await expect(s.api.result(s.runId, { actionId: priya.id, outcome: "sent_dm" })).rejects.toThrow(/409/);
    expect(inbox.tables.linkedInInboxAction.filter((a) => a.status === "sent")).toHaveLength(1);
  });

  it("waits while you sign in (2FA included), and gives up after 15 minutes", async () => {
    const s = await setup({ who: ["priya-raman"] });
    const out = await go(s, mockBrowser({ loggedInAfter: 4 }));
    expect(out.reason).toBe("count_reached");
    expect(sleeps.slice(0, 3)).toEqual([3000, 3000, 3000]);

    const s2 = await (async () => {
      inbox.reset();
      vi.setSystemTime(new Date(Date.now() + DAY));
      return setup({ who: ["arun-kumar"] });
    })();
    const out2 = await go(s2, mockBrowser({ loggedInAfter: 1e9 }));
    expect(out2.reason).toBe("login_timeout");
    expect((await current()).run).toMatchObject({ status: "paused", endReason: "login_timeout" });
    expect(actionOf("arun-kumar")[0]).toMatchObject({ status: "queued" });
  });
});

describe("Run DM: limits", () => {
  it("checks the limit right before each action and stops at the cap (never exceeds it)", async () => {
    // DM cap 1. Kavya was queued as a connection request, but her profile shows she is connected → a DM → over the cap.
    const s = await setup({ who: ["priya-raman", "kavya-iyer"], settings: { dailyDmCap: 1 } });
    const browser = mockBrowser({ profile: () => ({ state: "connected" }) });
    const out = await go(s, browser);
    expect(out.reason).toBe("cap_reached");
    expect(browser.calls.filter((x) => x.op === "dm").map((x) => x.who)).toEqual(["priya-raman"]);
    const c = await current();
    expect(c.run).toMatchObject({ status: "finished", endReason: "cap_reached", counts: { sentDm: 1 } });
    expect(c.run.endMessage).toMatch(/Cap reached: 1 messages today/);
    expect(trail(c.steps).slice(-3)).toEqual(["connected:connected", "limits:stop", "next:stop"]);
    expect(actionOf("kavya-iyer")[0]).toMatchObject({ status: "queued", claimedBy: null }); // back in the queue, untouched
  });

  it("caps the run's count by today's remaining limits, and ends on the connection request cap", async () => {
    const s = await setup({ who: ["kavya-iyer", "dev-shah"], count: 50, settings: { dailyDmCap: 1, dailyRequestCap: 1 } });
    expect((await current()).run.maxCount).toBe(2); // 1 message + 1 request left, whatever was asked for
    const browser = mockBrowser({ profile: () => ({ state: "not_connected" }) });
    const out = await go(s, browser);
    expect(out.reason).toBe("cap_reached");
    expect(browser.calls.filter((x) => x.op === "request_sent")).toHaveLength(1);
    expect((await current()).run.endMessage).toMatch(/connection request limit is used up; 1 contact\(s\) stay queued/);
  });

  it("ends at the end of the working hours (hard stop)", async () => {
    const s = await setup({ who: ["priya-raman", "arun-kumar"], settings: { startTime: "10:00", endTime: "12:01" } });
    const browser = mockBrowser({});
    const out = await go(s, browser);
    expect(out.reason).toBe("outside_window");
    expect(browser.calls.filter((x) => x.op === "dm_sent")).toHaveLength(1);
    expect((await current()).run.endMessage).toMatch(/^Outside window/);
  });
});

describe("Run DM: safety pauses", () => {
  it("a CAPTCHA on the profile pauses the inbox and the run at once; nothing is sent", async () => {
    const s = await setup({ who: ["priya-raman", "arun-kumar"] });
    const browser = mockBrowser({ profile: () => ({ warning: { kind: "captcha", text: "Let's do a quick security check" } }) });
    const out = await go(s, browser);
    expect(out.reason).toBe("warning");
    expect(browser.calls.some((x) => x.op === "dm")).toBe(false);
    expect((await call("GET", `${B}/overview`)).data.settings).toMatchObject({ paused: true });
    expect((await current()).run).toMatchObject({ status: "paused", endReason: "warning" });
    expect(actionOf("priya-raman")[0]).toMatchObject({ status: "queued" });
    // nothing runs again until an admin resumes
    expect((await call("POST", `${B}/runs`, { templateId: s.templateId, count: 1, confirm: true })).status).toBe(409);
  });

  it("a restriction notice after Send pauses; the message is not recorded as sent", async () => {
    const s = await setup({ who: ["priya-raman"] });
    const out = await go(s, mockBrowser({ dm: () => ({ warning: { kind: "restriction", text: "Your account is restricted" } }) }));
    expect(out.reason).toBe("warning");
    expect((await current()).run.endMessage).toMatch(/restrict/i);
    expect(actionOf("priya-raman")[0]!.status).not.toBe("sent");
  });

  it("3 failed actions in a row pause the run; the rest of the queue is untouched", async () => {
    const s = await setup({ who: ["priya-raman", "arun-kumar", "meena-sundar", "kavya-iyer"] });
    const browser = mockBrowser({ dm: () => ({ ok: false, error: "Pressed Send but the message isn't showing" }) });
    const out = await go(s, browser);
    expect(out.reason).toBe("failures");
    expect(browser.calls.filter((x) => x.op === "dm")).toHaveLength(3);
    expect((await current()).run).toMatchObject({ status: "paused", counts: { failed: 3 } });
    expect((await call("GET", `${B}/overview`)).data.settings.pauseReason).toMatch(/3 actions failed in a row/);
    expect(actionOf("kavya-iyer")[0]).toMatchObject({ status: "queued" });
  });

  it("selectors not found 3 times in a row pause the run with that reason", async () => {
    const s = await setup({ who: ["priya-raman", "arun-kumar", "meena-sundar"] });
    const out = await go(s, mockBrowser({ profile: () => ({ state: "unknown", error: "Neither Message, Connect nor Pending was found", selectorMissing: true }) }));
    expect(out.reason).toBe("selectors");
    expect((await current()).run.endMessage).toMatch(/weren't found 3 times in a row/);
  });

  it("Stop on the page: the helper stops before the next Send; what was sent stays recorded", async () => {
    const s = await setup({ who: ["priya-raman", "arun-kumar"] });
    const browser = mockBrowser({
      beforeSendHook: async (who) => {
        if (who === "arun-kumar") expect((await call("POST", `${B}/runs/${s.runId}/stop`)).status).toBe(200);
      },
    });
    const out = await go(s, browser);
    expect(out.reason).toBe("stopped");
    expect(browser.calls.filter((x) => x.op === "dm_sent").map((x) => x.who)).toEqual(["priya-raman"]);
    expect((await current()).run).toMatchObject({ status: "paused", endReason: "stopped", endMessage: "Stopped by admin@test." });
    expect(actionOf("priya-raman")[0]!.status).toBe("sent");
    expect(actionOf("arun-kumar")[0]).toMatchObject({ status: "queued", claimedBy: null });
  });

  it("Stop during the random gap ends the run within seconds", async () => {
    const s = await setup({ who: ["priya-raman", "arun-kumar"] });
    let stopped = false;
    const out = await go(s, mockBrowser({}), {
      sleep: async (ms) => {
        await fakeSleep(ms);
        if (!stopped) {
          stopped = true;
          await call("POST", `${B}/runs/${s.runId}/stop`);
        }
      },
    });
    expect(out.reason).toBe("stopped");
    expect(sleeps).toEqual([5000]); // one 5 s slice of the countdown, then the stop was seen
  });

  it("closing the browser window (or Ctrl+C) pauses the run", async () => {
    const s = await setup({ who: ["priya-raman", "arun-kumar"] });
    const browser = mockBrowser({});
    browser.openProfile = async () => {
      browser.closed = true;
      return { state: "connected" };
    };
    const out = await go(s, browser);
    expect(out.reason).toBe("browser_closed");
    expect((await current()).run).toMatchObject({ status: "paused", endReason: "browser_closed" });
    // Ctrl+C in the helper ends a run the same way
    expect(await s.api.end(s.runId, "stopped", "Ctrl+C in the helper")).toMatchObject({ status: "paused" });
  });

  it("a helper that stops responding pauses the run", async () => {
    const s = await setup({ who: ["priya-raman"] });
    await s.api.step(s.runId, { step: "open_linkedin", result: "opened" });
    vi.setSystemTime(new Date(Date.now() + 4 * 60_000));
    expect((await current()).run).toMatchObject({ status: "paused", endReason: "helper_lost" });
  });
});

describe("Run DM: Step 1 and access", () => {
  it("Step 1 refuses a template with two greetings, stray braces or a missing file", async () => {
    const two = await setup({ who: ["priya-raman"], body: "Hi {{first_name}},\nHello again,\nThanks.", start: false });
    const r = await call("POST", `${B}/runs`, { templateId: two.templateId, count: 1, confirm: true });
    expect(r.status).toBe(400);
    expect(r.data.details.problems.join(" ")).toMatch(/greets twice/);

    inbox.reset();
    const stray = await setup({ who: ["priya-raman"], body: "Hi {{first_name}, thanks", start: false });
    expect((await call("POST", `${B}/runs`, { templateId: stray.templateId, count: 1, confirm: true })).data.details.problems.join(" ")).toMatch(/stray/);

    inbox.reset();
    const gone = await setup({ who: ["priya-raman"], start: false });
    for (const f of await readdir(mediaDir)) await unlink(join(mediaDir, f));
    expect((await call("POST", `${B}/runs`, { templateId: gone.templateId, count: 1, confirm: true })).data.details.problems.join(" ")).toMatch(/“product\.png” is missing/);
  });

  it("Step 1 skips a contact with an empty variable or a note over 200 characters, and logs why", async () => {
    await setup({ who: ["ravi-nair", "lata-menon", "kavya-iyer"] });
    const c = await current();
    const skips = [...c.steps].reverse().filter((x: any) => x.step === "write" && x.result === "skipped");
    expect(skips.map((x: any) => x.contactName)).toEqual(["Ravi Nair", "Lata Menon"]);
    expect(skips[0].error).toMatch(/No value for \{\{company\}\}/);
    expect(skips[1].error).toMatch(/note is \d+ characters once filled in/);
    expect(actionOf("ravi-nair")[0]).toMatchObject({ status: "skipped" });
    expect(c.run.counts.skipped).toBe(2);
  });

  it("needs the risk box, an admin and the Full auto flag; it records who started it", async () => {
    const s = await setup({ who: ["priya-raman"], start: false });
    expect((await call("POST", `${B}/runs`, { templateId: s.templateId, count: 1, confirm: false })).status).toBe(400);
    expect((await call("POST", `${B}/runs`, { templateId: s.templateId, count: 1, confirm: true }, "EDITOR")).status).toBe(403);
    expect((await call("POST", `${B}/runs`, { templateId: s.templateId, count: 1, confirm: true })).status).toBe(201);
    expect(inbox.tables.linkedInInboxEvent.map((e) => e.type)).toEqual(expect.arrayContaining(["full_auto_enabled", "run_dm_started"]));
    expect(inbox.tables.linkedInInboxEvent.find((e) => e.type === "run_dm_started")).toMatchObject({ userEmail: "admin@test" });
    expect((await call("POST", `${B}/runs`, { templateId: s.templateId, count: 1, confirm: true })).status).toBe(409); // one run at a time

    process.env.LINKEDIN_FULL_AUTO_ENABLED = "false";
    expect((await call("GET", `${B}/runs/current`)).status).toBe(404);
    expect((await call("POST", `${B}/runs`, { templateId: s.templateId, count: 1, confirm: true })).status).toBe(404);
  });
});

describe("Run DM: the helper's server client", () => {
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

  it("asks again after the server's own 429 (not processed), at most 3 tries, waiting what the server says", async () => {
    const waits: number[] = [];
    const answers = [reply(429, { error: "Too many requests" }, { "retry-after": "7" }), reply(200, { ok: true, run: null })];
    const fetchImpl = vi.fn(async () => answers.shift()!);
    const api = createApi("http://x", "k", fetchImpl, async (ms: number) => void waits.push(ms));
    expect(await api.poll()).toEqual({ ok: true, run: null });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([7000]);

    const always = vi.fn(async () => reply(429, { error: "Too many requests" }));
    const api2 = createApi("http://x", "k", always, async () => undefined);
    await expect(api2.poll()).rejects.toThrow(/429/);
    expect(always).toHaveBeenCalledTimes(3);
  });

  it("never asks again for any other error", async () => {
    const once = vi.fn(async () => reply(500, { error: "boom" }));
    const api = createApi("http://x", "k", once, async () => undefined);
    await expect(api.poll()).rejects.toThrow(/500: boom/);
    expect(once).toHaveBeenCalledTimes(1);
  });
});

describe("Settings → Run DM (its own keys, migration 0051)", () => {
  const ASSISTED = ["dailyDmCap", "dailyRequestCap", "weeklyRequestCap", "gapMinSeconds", "gapMaxSeconds", "startTime", "endTime", "timezone", "startDate", "endDate"];

  it("starts off with safe defaults, and Run DM can't start until it is turned on", async () => {
    const g = await call("GET", `${B}/settings/run-dm`);
    expect(g.status).toBe(200);
    expect(g.data.settings).toEqual({
      enabled: false,
      helperUrl: null,
      helperToken: { set: false },
      dailyDmCap: 20,
      dailyRequestCap: 10,
      weeklyRequestCap: 60,
      gapMinSeconds: 60,
      gapMaxSeconds: 180,
      startTime: "10:00",
      endTime: "18:00",
      timezone: "Asia/Kolkata",
      fallbackCompany: null,
      fallbackPosition: null,
    });
    expect(g.data.limits).toMatchObject({ dailyDmCap: { max: 50 }, dailyRequestCap: { max: 25 }, weeklyRequestCap: { max: 60 } });
    const s = await setup({ who: ["priya-raman"], start: false });
    await runDmSettings({ enabled: false });
    const r = await call("POST", `${B}/runs`, { templateId: s.templateId, count: 1, confirm: true });
    expect(r.status).toBe(409);
    expect(r.data.error).toMatch(/Run DM is off.*Settings → Run DM/);
    expect((await current()).options.enabled).toBe(false);
  });

  it("saves and loads the new keys; the Assisted settings keep their values", async () => {
    const before = (await call("GET", `${B}/overview`)).data.settings;
    const r = await runDmSettings({
      helperUrl: "http://127.0.0.1:8765",
      dailyDmCap: 50,
      dailyRequestCap: 25,
      weeklyRequestCap: 60,
      gapMinSeconds: 90,
      gapMaxSeconds: 240,
      startTime: "09:30",
      endTime: "17:45",
      timezone: "UTC",
      fallbackCompany: "  your team  ",
      fallbackPosition: "",
    });
    expect(r.status).toBe(200);
    const again = (await call("GET", `${B}/settings/run-dm`)).data.settings;
    expect(again).toMatchObject({ enabled: true, helperUrl: "http://127.0.0.1:8765", dailyDmCap: 50, dailyRequestCap: 25, weeklyRequestCap: 60, gapMinSeconds: 90, gapMaxSeconds: 240, startTime: "09:30", endTime: "17:45", timezone: "UTC", fallbackCompany: "your team", fallbackPosition: null });
    const after = (await call("GET", `${B}/overview`)).data.settings;
    for (const k of ASSISTED) expect(after[k]).toEqual(before[k]);
    expect(inbox.tables.linkedInInboxEvent.map((e) => e.type)).toContain("run_dm_settings_saved");
  });

  it("validates: maximums 50 / 25 / 60, end time after start time, the helper address", async () => {
    const bad = await runDmSettings({ dailyDmCap: 51, dailyRequestCap: 26, weeklyRequestCap: 61, startTime: "18:00", endTime: "09:00", helperUrl: "ftp://pc.local", fallbackCompany: "{{x}}" });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.data.details.fields).sort()).toEqual(["dailyDmCap", "dailyRequestCap", "endTime", "fallbackCompany", "helperUrl", "weeklyRequestCap"]);
    expect(bad.data.details.fields.endTime).toMatch(/after the start time/);
    expect((await runDmSettings({ startTime: "10:00", endTime: "10:00" })).data.details.fields.endTime).toMatch(/after the start time/);
    expect((await runDmSettings({ helperUrl: "not a url" })).data.details.fields.helperUrl).toMatch(/http:\/\/127\.0\.0\.1/);
    expect((await runDmSettings({ helperUrl: "http://me:secret@127.0.0.1:8765" })).data.details.fields.helperUrl).toMatch(/user name or password/);
    expect((await runDmSettings({ gapMinSeconds: 200, gapMaxSeconds: 100 })).data.details.fields.gapMaxSeconds).toMatch(/at least the minimum/);
    expect((await runDmSettings({ dailyRequestCap: 20, weeklyRequestCap: 10 })).data.details.fields.weeklyRequestCap).toMatch(/at least the daily/);
    // The token can't be set through this body.
    expect((await runDmSettings({ helperToken: "lir_mine" })).status).toBe(400);
    expect((await call("GET", `${B}/settings/run-dm`)).data.settings.enabled).toBe(false); // nothing was saved
  });

  it("the helper token is shown once, then only masked; it is never returned, stored or logged in clear, and the helper can use it", async () => {
    const created = await call("POST", `${B}/settings/run-dm/token`);
    expect(created.status).toBe(201);
    const tokenValue = created.data.token as string;
    expect(tokenValue).toMatch(/^lir_[A-Za-z0-9_-]{40,}$/);
    expect(created.data.settings.helperToken).toMatchObject({ set: true, masked: `lir_••••••••${tokenValue.slice(-4)}`, createdBy: "admin@test" });

    const responses = [
      await call("GET", `${B}/settings/run-dm`),
      await call("GET", `${B}/overview`),
      await call("GET", `${B}/events`),
      await call("GET", `${B}/runs/current`),
      await call("GET", `${B}/config`),
    ];
    for (const r of responses) {
      expect(JSON.stringify(r.data)).not.toContain(tokenValue);
      expect(JSON.stringify(r.data)).not.toMatch(/TokenHash|runDmHelperToken/);
    }
    const row = inbox.tables.linkedInInboxSettings[0]!;
    expect(row.runDmHelperTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(tokenValue);
    expect(JSON.stringify(inbox.tables.linkedInInboxEvent)).not.toContain(tokenValue);

    // The helper signs in with it (Full auto on), and not after it is removed.
    const s = await setup({ who: ["priya-raman"] });
    expect(s.run).toBeTruthy();
    const viaToken = createApi(base, tokenValue, realFetch);
    expect((await viaToken.poll(false)).run).toMatchObject({ id: s.runId });
    expect((await call("DELETE", `${B}/settings/run-dm/token`)).data.settings.helperToken).toEqual({ set: false });
    await expect(viaToken.poll(false)).rejects.toThrow(/refused the runner key/);
  });

  it("Run DM reads only its own keys: Assisted's cap 1 and closed hours don't stop it; Run DM's cap does", async () => {
    // Assisted: 1 message a day, hours that have already closed today (it's noon).
    const cur = (await call("GET", `${B}/overview`)).data.settings;
    const assisted = await call("PUT", `${B}/settings`, { ...Object.fromEntries(ASSISTED.map((k) => [k, cur[k]])), dailyDmCap: 1, startTime: "06:00", endTime: "07:00" });
    expect(assisted.status).toBe(200);
    expect((await call("GET", `${B}/overview`)).data.gate).toMatchObject({ ok: false, reason: "outside_hours" }); // Assisted is closed

    const s = await setup({ who: ["priya-raman", "arun-kumar", "meena-sundar"], settings: { dailyDmCap: 2, gapMinSeconds: 120, gapMaxSeconds: 120 } });
    const browser = mockBrowser({});
    const out = await go(s, browser);
    expect(browser.calls.filter((x) => x.op === "dm_sent").map((x) => x.who)).toEqual(["priya-raman", "arun-kumar"]); // Run DM's cap: 2
    expect(out.reason).toBe("cap_reached");
    expect((await current()).run.endMessage).toMatch(/Cap reached: today's message limit is used up; 1 contact\(s\) stay queued/);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(120_000); // Run DM's own gap (120 s)
    expect((await call("GET", `${B}/overview`)).data.settings).toMatchObject({ dailyDmCap: 1, startTime: "06:00", endTime: "07:00" }); // untouched
  });

  it("Run DM's working hours stop it even when Assisted's hours are open", async () => {
    const s = await setup({ who: ["priya-raman"], start: false });
    await runDmSettings({ startTime: "06:00", endTime: "07:00" });
    const r = await call("POST", `${B}/runs`, { templateId: s.templateId, count: 1, confirm: true });
    expect(r.status).toBe(409);
    expect(r.data.error).toMatch(/Run DM's working hours \(06:00-07:00/);
    expect((await call("GET", `${B}/overview`)).data.gate.ok).toBe(true); // Assisted still open
  });

  it("fills a blank company / position from Run DM's fallbacks (Run DM only)", async () => {
    // Ravi has no company: normally skipped at Step 1 ("No value for {{company}}").
    const s = await setup({ who: ["ravi-nair"], settings: { fallbackCompany: "your team" } });
    const browser = mockBrowser({ profile: () => ({ state: "not_connected" }) });
    await go(s, browser);
    expect(browser.calls.find((x) => x.op === "request")?.note).toBe("Hi Ravi, I'd like to connect about your team.");
    expect(actionOf("ravi-nair").find((a) => a.kind === "request")).toMatchObject({ status: "sent", messageText: "Hi Ravi, I'd like to connect about your team." });
    expect(inbox.tables.linkedInInboxContact.find((c) => c.profileUrl.endsWith("/ravi-nair"))?.company ?? null).toBeNull(); // the contact itself is unchanged
  });

  it("turning Run DM off in Settings ends a run at once", async () => {
    const s = await setup({ who: ["priya-raman", "arun-kumar"] });
    const browser = mockBrowser({
      beforeSendHook: async (slug) => {
        if (slug === "arun-kumar") expect((await runDmSettings({ enabled: false })).status).toBe(200);
      },
    });
    const out = await go(s, browser);
    expect(browser.calls.filter((x) => x.op === "dm_sent").map((x) => x.who)).toEqual(["priya-raman"]);
    expect((await current()).run).toMatchObject({ status: "paused", endReason: "run_dm_off" });
    expect(out.reason).toBeTruthy();
  });

  it("admins only, and only with the Full auto flag on", async () => {
    expect((await call("GET", `${B}/settings/run-dm`, undefined, "EDITOR")).status).toBe(403);
    expect((await call("PUT", `${B}/settings/run-dm`, {}, "EDITOR")).status).toBe(403);
    expect((await call("POST", `${B}/settings/run-dm/token`, undefined, "EDITOR")).status).toBe(403);
    process.env.LINKEDIN_FULL_AUTO_ENABLED = "false";
    expect((await call("GET", `${B}/settings/run-dm`)).status).toBe(404);
    expect((await call("POST", `${B}/settings/run-dm/token`)).status).toBe(404);
  });
});

describe("the Inbox doesn't depend on the LinkedIn Ads connection", () => {
  it("works with no ads token, account or connection: overview, queue and a whole Run DM", async () => {
    for (const k of ["LINKEDIN_ACCESS_TOKEN", "LINKEDIN_AD_ACCOUNT_ID", "LINKEDIN_CLIENT_ID", "LINKEDIN_CLIENT_SECRET"]) delete process.env[k];
    const adsCalls: string[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init?: any) => {
      const url = String(input?.url ?? input);
      if (/linkedin\.com\/(rest|v2)\//.test(url)) adsCalls.push(url);
      return realFetch(input, init);
    });
    try {
      expect((await call("GET", `${B}/config`)).status).toBe(200);
      expect((await call("GET", `${B}/overview`)).status).toBe(200);
      const s = await setup({ who: ["priya-raman", "kavya-iyer"] });
      const browser = mockBrowser({ profile: (slug) => ({ state: slug === "priya-raman" ? "connected" : "not_connected" }) });
      const out = await go(s, browser);
      expect(out.reason).toBe("count_reached");
      expect(browser.calls.filter((x) => x.op === "dm_sent" || x.op === "request_sent")).toHaveLength(2);
      expect(adsCalls).toEqual([]); // never asked LinkedIn's Marketing API anything
    } finally {
      spy.mockRestore();
    }
  });
});
