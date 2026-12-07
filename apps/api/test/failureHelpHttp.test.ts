import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Settings → "Why it failed" help (display only):
//   - FAILURE_HELP_ENABLED off (default): no switch, no boxes, PUT answers 404 and saves nothing
//   - on: the switch starts on; admins flip it (no restart), editors can't; /config says what to show
// The Setting table is an in-memory fake.

const h = vi.hoisted(() => {
  process.env.FAILURE_HELP_ENABLED = "";
  return { rows: new Map<string, unknown>(), failReads: false };
});

vi.mock("../src/prisma.js", () => ({
  prisma: {
    setting: {
      findUnique: async ({ where }: { where: { key: string } }) => {
        if (h.failReads && where.key === "failureHelpShown") throw new Error("db down");
        return h.rows.has(where.key) ? { key: where.key, value: h.rows.get(where.key) } : null;
      },
      upsert: async ({ where, create, update }: { where: { key: string }; create: { value: unknown }; update: { value: unknown } }) => {
        h.rows.set(where.key, JSON.parse(JSON.stringify(h.rows.has(where.key) ? update.value : create.value)));
        return {};
      },
    },
  },
}));

let server: Server;
let base = "";
const token = (role: "ADMIN" | "EDITOR") =>
  jwt.sign({ sub: `u-${role}`, email: `${role.toLowerCase()}@test`, role }, process.env.JWT_ACCESS_SECRET!);
const call = (path: string, init: { method?: string; role?: "ADMIN" | "EDITOR"; json?: unknown } = {}) =>
  fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { Authorization: `Bearer ${token(init.role ?? "ADMIN")}`, "Content-Type": "application/json" },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const j = async (r: Promise<Response>): Promise<any> => (await r).json();

beforeAll(async () => {
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(() => {
  h.rows.clear();
  h.failReads = false;
  process.env.FAILURE_HELP_ENABLED = "";
});

describe("FAILURE_HELP_ENABLED off (default)", () => {
  it("/config: nothing shown, no switch; PUT is 404 and saves nothing", async () => {
    const c = await j(call("/api/settings/config"));
    expect(c).toMatchObject({ failureHelp: false, failureHelpSwitch: false, failureHelpOn: false });
    const put = await call("/api/settings/failure-help", { method: "PUT", json: { on: true } });
    expect(put.status).toBe(404);
    expect(h.rows.has("failureHelpShown")).toBe(false);
  });
  it("a switch saved earlier changes nothing while the gate is off", async () => {
    h.rows.set("failureHelpShown", true);
    expect((await j(call("/api/settings/config"))).failureHelp).toBe(false);
  });
});

describe("FAILURE_HELP_ENABLED=true", () => {
  beforeEach(() => {
    process.env.FAILURE_HELP_ENABLED = "true";
  });
  it("the switch is offered and starts on", async () => {
    expect(await j(call("/api/settings/config", { role: "EDITOR" }))).toMatchObject({
      failureHelp: true,
      failureHelpSwitch: true,
      failureHelpOn: true,
    });
  });
  it("an admin turns it off and on again, at once", async () => {
    expect(await j(call("/api/settings/failure-help", { method: "PUT", json: { on: false } }))).toEqual({ on: false });
    expect(await j(call("/api/settings/config"))).toMatchObject({ failureHelp: false, failureHelpSwitch: true, failureHelpOn: false });
    expect(await j(call("/api/settings/failure-help", { method: "PUT", json: { on: true } }))).toEqual({ on: true });
    expect((await j(call("/api/settings/config"))).failureHelp).toBe(true);
  });
  it("editors can't change it; a bad body is refused", async () => {
    expect((await call("/api/settings/failure-help", { method: "PUT", role: "EDITOR", json: { on: false } })).status).toBe(403);
    expect((await call("/api/settings/failure-help", { method: "PUT", json: { on: "yes" } })).status).toBe(400);
    expect((await call("/api/settings/failure-help", { method: "PUT", json: { on: true, extra: 1 } })).status).toBe(400);
    expect(h.rows.has("failureHelpShown")).toBe(false);
  });
  it("an unreadable setting hides the boxes and /config still answers", async () => {
    h.failReads = true;
    const r = await call("/api/settings/config");
    expect(r.status).toBe(200);
    expect(((await r.json()) as { failureHelp: boolean }).failureHelp).toBe(false);
  });
});
