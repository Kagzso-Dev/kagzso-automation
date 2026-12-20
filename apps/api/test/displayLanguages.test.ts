import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { areDisplayLanguagesReleased } from "../src/config/displayLanguages.js";

// DISPLAY_LANGUAGES_RELEASED (UI only, default false): who gets the language switcher.

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaLinkedInInbox.js")).db }));

let server: Server;
let base = "";
const call = async (who: "ADMIN" | "EDITOR" | null) => {
  const token = who && jwt.sign({ sub: `u-${who}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);
  const res = await fetch(`${base}/api/display-languages`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return { status: res.status, data: (await res.json()) as unknown };
};

beforeAll(async () => {
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(() => {
  delete process.env.DISPLAY_LANGUAGES_RELEASED;
});
afterAll(() => {
  server?.close();
  delete process.env.DISPLAY_LANGUAGES_RELEASED;
});

describe("DISPLAY_LANGUAGES_RELEASED", () => {
  it("not released by default, or for anything that is not an on value", () => {
    for (const v of [undefined, "", "false", "0", "no", "off", "maybe"]) {
      if (v === undefined) delete process.env.DISPLAY_LANGUAGES_RELEASED;
      else process.env.DISPLAY_LANGUAGES_RELEASED = v;
      expect(areDisplayLanguagesReleased(), String(v)).toBe(false);
    }
  });

  it("released for true, 1, yes, on (any case, spaces trimmed)", () => {
    for (const v of ["true", "1", "yes", "on", " TRUE "]) {
      process.env.DISPLAY_LANGUAGES_RELEASED = v;
      expect(areDisplayLanguagesReleased(), v).toBe(true);
    }
  });

  it("the endpoint: 401 signed out; the switch for admins and editors", async () => {
    expect((await call(null)).status).toBe(401);
    for (const who of ["ADMIN", "EDITOR"] as const) {
      delete process.env.DISPLAY_LANGUAGES_RELEASED;
      expect(await call(who)).toEqual({ status: 200, data: { released: false } });
      process.env.DISPLAY_LANGUAGES_RELEASED = "true";
      expect(await call(who)).toEqual({ status: 200, data: { released: true } });
    }
  });
});
