import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isLinkedInInboxTabVisible } from "../src/config/linkedinInboxTab.js";
import { inbox } from "./fakePrismaLinkedInInbox.js";

// LINKEDIN_INBOX_TAB_VISIBLE (UI only, default true):
//   - the switch: unset / empty / true / anything else = visible; false, 0, no, off = hidden
//   - GET /api/automation/linkedin-inbox-tab: 404 with ENABLE_AUTOMATION off (even signed out), 401 signed out,
//     otherwise { visible } for admins and editors
//   - hiding changes nothing else: the Inbox and Run DM endpoints answer exactly the same either way

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaLinkedInInbox.js")).db }));

const realFetch = globalThis.fetch;
let server: Server;
let base = "";
const TAB = "/api/automation/linkedin-inbox-tab";
const INBOX = "/api/automation/linkedin-inbox";
const KEYS = ["ENABLE_AUTOMATION", "ENABLE_LINKEDIN_INBOX", "LINKEDIN_FULL_AUTO_ENABLED", "LINKEDIN_INBOX_TAB_VISIBLE"];

type Who = "ADMIN" | "EDITOR";
let userSeq = 0;
const token = (who: Who) => jwt.sign({ sub: `u-${who}-${userSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);

async function call(path: string, who: Who | null = "ADMIN") {
  const res = await realFetch(`${base}${path}`, { headers: who ? { Authorization: `Bearer ${token(who)}` } : {} });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, data: (type.includes("json") ? await res.json() : await res.text()) as any };
}

const setVisible = (v: string | undefined) => {
  if (v === undefined) delete process.env.LINKEDIN_INBOX_TAB_VISIBLE;
  else process.env.LINKEDIN_INBOX_TAB_VISIBLE = v;
};

beforeAll(async () => {
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
  for (const k of KEYS) delete process.env[k];
});

beforeEach(() => {
  userSeq++;
  inbox.reset();
  process.env.ENABLE_AUTOMATION = "true";
  process.env.ENABLE_LINKEDIN_INBOX = "true";
  process.env.LINKEDIN_FULL_AUTO_ENABLED = "false";
  setVisible(undefined);
});

describe("isLinkedInInboxTabVisible", () => {
  it("visible by default and for anything that is not an off value", () => {
    for (const v of [undefined, "", "true", "1", "yes", "on", "TRUE", " true ", "maybe"]) {
      setVisible(v);
      expect(isLinkedInInboxTabVisible(), String(v)).toBe(true);
    }
  });
  it("hidden for false, 0, no, off (any case, spaces trimmed)", () => {
    for (const v of ["false", "0", "no", "off", "FALSE", " Off "]) {
      setVisible(v);
      expect(isLinkedInInboxTabVisible(), v).toBe(false);
    }
  });
});

describe("GET /api/automation/linkedin-inbox-tab", () => {
  it("404 for everyone while ENABLE_AUTOMATION is off", async () => {
    process.env.ENABLE_AUTOMATION = "false";
    expect((await call(TAB, null)).status).toBe(404);
    expect((await call(TAB, "ADMIN")).status).toBe(404);
  });

  it("401 when signed out", async () => {
    expect((await call(TAB, null)).status).toBe(401);
  });

  it("{ visible: true } by default, { visible: false } when set to false — admins and editors", async () => {
    for (const who of ["ADMIN", "EDITOR"] as const) {
      setVisible(undefined);
      expect(await call(TAB, who)).toEqual({ status: 200, data: { visible: true } });
      setVisible("false");
      expect(await call(TAB, who)).toEqual({ status: 200, data: { visible: false } });
    }
  });

  it("does not depend on ENABLE_LINKEDIN_INBOX (the web app only asks when the Inbox is on)", async () => {
    process.env.ENABLE_LINKEDIN_INBOX = "false";
    setVisible("false");
    expect(await call(TAB)).toEqual({ status: 200, data: { visible: false } });
  });
});

describe("hiding the tab changes no Inbox or Run DM endpoint", () => {
  const snapshot = async () => ({
    config: await call(`${INBOX}/config`),
    templates: await call(`${INBOX}/templates`),
    editorTemplates: await call(`${INBOX}/templates`, "EDITOR"),
    signedOut: await call(`${INBOX}/templates`, null),
    runsCurrent: (await call(`${INBOX}/runs/current`)).status,
    runDmSettings: (await call(`${INBOX}/settings/run-dm`)).status,
  });

  it("Full auto off: same answers with the tab visible and hidden", async () => {
    setVisible("true");
    const shown = await snapshot();
    setVisible("false");
    const hidden = await snapshot();
    expect(hidden).toEqual(shown);
    expect(shown.config.status).toBe(200);
    expect(shown.config.data.enabled).toBe(true);
  });

  it("Full auto on: Run DM endpoints answer the same with the tab visible and hidden", async () => {
    process.env.LINKEDIN_FULL_AUTO_ENABLED = "true";
    setVisible("true");
    const shown = await snapshot();
    setVisible("false");
    const hidden = await snapshot();
    expect(hidden).toEqual(shown);
    expect(shown.config.data.fullAutoAvailable).toBe(true);
    expect(shown.runsCurrent).toBe(200);
  });

  it("ENABLE_LINKEDIN_INBOX off still 404s the Inbox, whatever the tab switch says", async () => {
    process.env.ENABLE_LINKEDIN_INBOX = "false";
    for (const v of ["true", "false"]) {
      setVisible(v);
      expect((await call(`${INBOX}/config`)).status).toBe(404);
    }
  });
});
