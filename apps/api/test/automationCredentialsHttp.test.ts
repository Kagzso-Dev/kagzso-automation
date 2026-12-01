import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Settings → Automation credentials (ENABLE_AUTOMATION_CREDENTIAL_SETTINGS, off by default):
//   - off: every endpoint 404, nothing saved is used, the automation config reads .env exactly as before
//   - on: admin only; a saved value wins over .env field by field, .env fills the rest, neither = "not connected"
//   - tokens stored encrypted and never returned; a token that can't be decrypted falls back to .env
//   - the token LinkedIn actually receives is the saved one
// The Setting table is an in-memory fake; LinkedIn is a fake behind fetch.

const h = vi.hoisted(() => {
  Object.assign(process.env, {
    ENABLE_AUTOMATION: "true",
    ENABLE_AUTOMATION_CREDENTIAL_SETTINGS: "",
    SETTINGS_ENCRYPTION_KEY: "test-settings-key",
    LINKEDIN_ACCESS_TOKEN: "",
    LINKEDIN_AD_ACCOUNT_ID: "",
    LINKEDIN_API_VERSION: "202606",
    META_ADS_ACCESS_TOKEN: "ENV-META-TOKEN-1234",
    META_AD_ACCOUNT_ID: "222",
    INSTAGRAM_MESSAGING_ACCESS_TOKEN: "",
    INSTAGRAM_PAGE_ID: "",
    INSTAGRAM_ACCOUNT_ID: "",
  });
  return { rows: new Map<string, unknown>() };
});

vi.mock("../src/prisma.js", () => ({
  prisma: {
    setting: {
      findUnique: async ({ where }: { where: { key: string } }) =>
        h.rows.has(where.key) ? { key: where.key, value: h.rows.get(where.key) } : null,
      upsert: async ({ where, create, update }: { where: { key: string }; create: { value: unknown }; update: { value: unknown } }) => {
        h.rows.set(where.key, JSON.parse(JSON.stringify(h.rows.has(where.key) ? update.value : create.value)));
        return {};
      },
    },
  },
}));

const { forgetCachedAutomationCredentials, AUTOMATION_CREDENTIALS_KEY } = await import("../src/domain/automationCredentials.js");
const { setAutomationCredentialOverrides } = await import("../src/config/automation.js");

let server: Server;
let base = "";
const token = (role: "ADMIN" | "EDITOR") =>
  jwt.sign({ sub: `u-${role}`, email: `${role.toLowerCase()}@test`, role }, process.env.JWT_ACCESS_SECRET!);
const call = (path: string, init: { method?: string; role?: "ADMIN" | "EDITOR"; json?: unknown } = {}) =>
  realFetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { Authorization: `Bearer ${token(init.role ?? "ADMIN")}`, "Content-Type": "application/json" },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });

const realFetch = globalThis.fetch;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const j = async (r: Promise<Response>): Promise<any> => (await r).json();
let upstreamAuth: string[] = [];

beforeAll(async () => {
  // Only LinkedIn / Meta go to the fake; requests to this test's own server go through.
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
    upstreamAuth.push(new Headers(init?.headers).get("Authorization") ?? "");
    return new Response(JSON.stringify({ name: "Kagzso LinkedIn", currency: "INR", status: "ACTIVE" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(() => {
  h.rows.clear();
  upstreamAuth = [];
  forgetCachedAutomationCredentials();
  setAutomationCredentialOverrides({});
  process.env.ENABLE_AUTOMATION_CREDENTIAL_SETTINGS = "";
  process.env.SETTINGS_ENCRYPTION_KEY = "test-settings-key";
});

const on = () => (process.env.ENABLE_AUTOMATION_CREDENTIAL_SETTINGS = "true");
const saveLinkedIn = () =>
  call("/api/settings/automation-credentials", {
    method: "PUT",
    json: { LINKEDIN_ACCESS_TOKEN: "DB-LI-TOKEN-5678", LINKEDIN_AD_ACCOUNT_ID: "111" },
  });

describe("switch off (default)", () => {
  it("every endpoint answers 404 and /config says it's off", async () => {
    expect((await call("/api/settings/automation-credentials")).status).toBe(404);
    expect((await call("/api/settings/automation-credentials", { method: "PUT", json: {} })).status).toBe(404);
    expect((await call("/api/settings/automation-credentials", { method: "DELETE" })).status).toBe(404);
    expect((await j(call("/api/settings/config"))).automationCredentialSettings).toBe(false);
  });

  it("values already in the database are ignored: .env only, exactly as before", async () => {
    on();
    expect((await saveLinkedIn()).status).toBe(200);
    process.env.ENABLE_AUTOMATION_CREDENTIAL_SETTINGS = "";
    const cfg = await j(call("/api/automation/config"));
    expect(cfg.linkedin.adsConfigured).toBe(false); // .env has no LinkedIn token
    expect(cfg.instagram.adsConfigured).toBe(true); // .env Meta values still work
  });
});

describe("switch on", () => {
  beforeEach(on);

  it("admins only", async () => {
    expect((await call("/api/settings/automation-credentials", { role: "EDITOR" })).status).toBe(403);
    expect((await j(call("/api/settings/config"))).automationCredentialSettings).toBe(true);
  });

  it("nothing saved: shows .env values and their source, never a token", async () => {
    const view = await j(call("/api/settings/automation-credentials"));
    expect(view.source).toBe("environment");
    const f = Object.fromEntries(view.fields.map((x: { name: string }) => [x.name, x]));
    expect(f.META_ADS_ACCESS_TOKEN).toMatchObject({ source: "environment", value: null, secret: true });
    expect(f.META_AD_ACCOUNT_ID).toMatchObject({ source: "environment", value: "222" });
    expect(f.LINKEDIN_ACCESS_TOKEN).toMatchObject({ source: null });
    expect(JSON.stringify(view)).not.toContain("ENV-META-TOKEN");
  });

  it("saved values win, .env fills the rest; the token is encrypted at rest and never returned", async () => {
    const res = await saveLinkedIn();
    expect(res.status).toBe(200);
    const view = await j(Promise.resolve(res));
    expect(JSON.stringify(view)).not.toContain("DB-LI-TOKEN");
    expect(view.updatedBy).toBe("admin@test");
    const stored = JSON.stringify(h.rows.get(AUTOMATION_CREDENTIALS_KEY));
    expect(stored).not.toContain("DB-LI-TOKEN");
    expect(stored).toContain('"LINKEDIN_AD_ACCOUNT_ID":"111"');

    const cfg = await j(call("/api/automation/config"));
    expect(cfg.linkedin.adsConfigured).toBe(true); // from the database
    expect(cfg.instagram.adsConfigured).toBe(true); // still from .env
  });

  it("LinkedIn receives the saved token", async () => {
    await saveLinkedIn();
    const status = await j(call("/api/automation/linkedin/status"));
    expect(status.ads.connected).toBe(true);
    expect(upstreamAuth).toContain("Bearer DB-LI-TOKEN-5678");
  });

  it("a saved Meta token replaces the .env one", async () => {
    await call("/api/settings/automation-credentials", { method: "PUT", json: { META_ADS_ACCESS_TOKEN: "DB-META-TOKEN-9999" } });
    await call("/api/automation/instagram/status");
    expect(upstreamAuth).toContain("Bearer DB-META-TOKEN-9999");
    expect(upstreamAuth).not.toContain("Bearer ENV-META-TOKEN-1234");
  });

  it("an empty value clears that field back to .env; reset clears everything", async () => {
    await call("/api/settings/automation-credentials", { method: "PUT", json: { META_AD_ACCOUNT_ID: "999" } });
    let view = await j(call("/api/settings/automation-credentials", { method: "PUT", json: { META_AD_ACCOUNT_ID: "" } }));
    expect(view.fields.find((x: { name: string }) => x.name === "META_AD_ACCOUNT_ID")).toMatchObject({ source: "environment", value: "222" });
    await saveLinkedIn();
    view = await j(call("/api/settings/automation-credentials", { method: "DELETE" }));
    expect(view.source).toBe("environment");
    expect((await j(call("/api/automation/config"))).linkedin.adsConfigured).toBe(false);
  });

  it("rejects malformed ids and tokens with spaces", async () => {
    expect((await call("/api/settings/automation-credentials", { method: "PUT", json: { META_AD_ACCOUNT_ID: "abc" } })).status).toBe(400);
    expect((await call("/api/settings/automation-credentials", { method: "PUT", json: { LINKEDIN_ACCESS_TOKEN: "a b" } })).status).toBe(400);
    expect((await call("/api/settings/automation-credentials", { method: "PUT", json: { SOMETHING_ELSE: "x" } })).status).toBe(400);
  });

  it("encryption key changed: the saved token falls back to .env and is reported", async () => {
    await call("/api/settings/automation-credentials", { method: "PUT", json: { META_ADS_ACCESS_TOKEN: "DB-META-TOKEN-9999" } });
    process.env.SETTINGS_ENCRYPTION_KEY = "another-key";
    forgetCachedAutomationCredentials();
    const view = await j(call("/api/settings/automation-credentials"));
    expect(view.fields.find((x: { name: string }) => x.name === "META_ADS_ACCESS_TOKEN")).toMatchObject({
      unreadable: true,
      source: "environment",
    });
    await call("/api/automation/instagram/status");
    expect(upstreamAuth).toContain("Bearer ENV-META-TOKEN-1234");
  });
});
