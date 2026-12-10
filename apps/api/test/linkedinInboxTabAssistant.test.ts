import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assistant } from "./fakePrismaLinkedInAssistant.js";

// LINKEDIN_INBOX_TAB_VISIBLE does not affect LinkedIn Outreach (the manual assistant, LINKEDIN_OUTREACH_ASSISTANT_ENABLED):
//   - its endpoints answer the same with the Inbox tab visible or hidden
//   - with its own flag off it is still 404, whatever the tab switch says
//   - its code (API and web) never reads the tab switch

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaLinkedInAssistant.js")).db }));

const realFetch = globalThis.fetch;
let server: Server;
let base = "";
const B = "/api/automation/linkedin-assistant";
const KEYS = ["ENABLE_AUTOMATION", "LINKEDIN_OUTREACH_ASSISTANT_ENABLED", "LINKEDIN_INBOX_TAB_VISIBLE"];

let userSeq = 0;
const token = () => jwt.sign({ sub: `u-ADMIN-${userSeq}`, email: "admin@test", role: "ADMIN" }, process.env.JWT_ACCESS_SECRET!);
async function call(path: string) {
  const res = await realFetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token()}` } });
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, data: (type.includes("json") ? await res.json() : await res.text()) as any };
}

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
  assistant.reset();
  process.env.ENABLE_AUTOMATION = "true";
  process.env.LINKEDIN_OUTREACH_ASSISTANT_ENABLED = "true";
  delete process.env.LINKEDIN_INBOX_TAB_VISIBLE;
});

describe("LinkedIn Outreach is unaffected by LINKEDIN_INBOX_TAB_VISIBLE", () => {
  const snapshot = async () => {
    const out: Record<string, unknown> = {};
    for (const p of ["/config", "/settings", "/templates", "/contacts", "/today", "/follow-ups", "/do-not-contact"]) out[p] = (await call(`${B}${p}`)).status;
    out.config = (await call(`${B}/config`)).data;
    return out;
  };

  it("same answers with the Inbox tab visible and hidden", async () => {
    process.env.LINKEDIN_INBOX_TAB_VISIBLE = "true";
    const shown = await snapshot();
    process.env.LINKEDIN_INBOX_TAB_VISIBLE = "false";
    const hidden = await snapshot();
    expect(hidden).toEqual(shown);
    expect(shown["/config"]).toBe(200);
    expect(assistant.inboxWrites).toEqual([]);
  });

  it("its own flag off: still 404, whatever the tab switch says", async () => {
    process.env.LINKEDIN_OUTREACH_ASSISTANT_ENABLED = "false";
    for (const v of ["true", "false"]) {
      process.env.LINKEDIN_INBOX_TAB_VISIBLE = v;
      expect((await call(`${B}/config`)).status).toBe(404);
    }
  });

  it("no Outreach source file (API or web) reads the tab switch", () => {
    const root = join(__dirname, "..", "..");
    const dirs = [
      "api/src/config/linkedinAssistant.ts",
      "api/src/domain/linkedinAssistant",
      "api/src/http/routes/linkedinAssistant.ts",
      "web/src/components/linkedinAssistant",
      "web/src/lib/linkedinAssistant.ts",
      "web/src/pages/LinkedInAssistant.tsx",
    ];
    const files: string[] = [];
    const walk = (p: string) => (statSync(p).isDirectory() ? readdirSync(p).forEach((f) => walk(join(p, f))) : files.push(p));
    for (const d of dirs) walk(join(root, d));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      expect(src.includes("LINKEDIN_INBOX_TAB_VISIBLE") || src.includes("linkedinInboxTab") || src.includes("linkedin-inbox-tab"), f).toBe(false);
    }
  });
});
