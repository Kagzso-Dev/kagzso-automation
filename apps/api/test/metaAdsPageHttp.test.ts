import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adsLog, automation } from "./fakePrismaAds.js";

// /api/automation/meta-ads (ENABLE_AUTOMATION + ENABLE_META_ADS_PAGE): the "Meta Ads" page, Facebook + Instagram.
//   - either flag off: EVERY endpoint answers 404, signed in or not; nothing reaches Meta or the database
//   - ADMIN only (no token 401, EDITOR 403); Instagram's ad routes and the existing Automation routes are unaffected
//   - a new campaign has NO budget (the ad set carries it) and is PAUSED; ad set, creative and ad are PAUSED
//   - the ad-set end date is required; Facebook / Instagram placements exactly as chosen; no Advantage+
//   - a Facebook-only ad doesn't need the Instagram account; Instagram placements do
//   - only /publish with confirmSpend turns on the ad + ad set, never the campaign
//   - a failed later step leaves what was made PAUSED (orphaned_paused), named in the error; nothing deleted
//   - builds are logged as platform "meta" (the Instagram page never sees them); Pause / Resume logged as "meta"
//   - tokens never in a response body or a log line
// Meta is a fake behind fetch; Prisma is an in-memory fake.

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaAds.js")).db }));

const SECRET = "META-PAGE-SECRET-eeee5555";
const ENV: Record<string, string> = {
  META_ADS_ACCESS_TOKEN: SECRET,
  META_AD_ACCOUNT_ID: "222",
  INSTAGRAM_PAGE_ID: "333",
  INSTAGRAM_ACCOUNT_ID: "444",
  AUTOMATION_META_GRAPH_VERSION: "v24.0",
};
const FLAGS = ["ENABLE_AUTOMATION", "ENABLE_META_ADS_PAGE", "ENABLE_AD_CREATION"];
const saved: Record<string, string | undefined> = {};
for (const k of [...Object.keys(ENV), ...FLAGS]) saved[k] = process.env[k];
const flags = (automationOn: boolean, metaOn: boolean) => {
  process.env.ENABLE_AUTOMATION = automationOn ? "true" : "false";
  process.env.ENABLE_META_ADS_PAGE = metaOn ? "true" : "false";
  process.env.ENABLE_AD_CREATION = "false";
};

/* ------------------------------------------------------------- fake Meta */

type Call = { url: string; method: string; form: Record<string, string>; headers: Headers };
let calls: Call[] = [];
let override: ((c: Call) => Response | undefined) | null = null;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const CAMPAIGNS: Record<string, Record<string, unknown>> = {
  "601": { id: "601", name: "Traffic (CBO)", objective: "OUTCOME_TRAFFIC", status: "PAUSED", daily_budget: "2500", account_id: "222" },
  "603": { id: "603", name: "Traffic (no budget)", objective: "OUTCOME_TRAFFIC", status: "ACTIVE", account_id: "222" },
  "602": { id: "602", name: "Leads", objective: "OUTCOME_LEADS", status: "PAUSED", daily_budget: "1000", account_id: "222" },
  "8800": { id: "8800", name: "New one", objective: "OUTCOME_TRAFFIC", status: "PAUSED", account_id: "222" },
};

function metaAnswer(c: Call): Response {
  const u = new URL(c.url);
  const p = u.pathname;
  const fields = u.searchParams.get("fields") ?? "";
  if (u.host !== "graph.facebook.com") return json({ error: "unexpected host" }, 500);
  if (p === "/v24.0/act_222" && fields.includes("funding_source_details"))
    return json({ name: "kagzso", currency: "INR", account_status: 1, funding_source_details: { id: "f1" } });
  if (p === "/v24.0/act_222") return json({ id: "act_222", name: "kagzso", currency: "INR", account_status: 1 });
  if (p === "/v24.0/me/permissions") return json({ data: [{ permission: "ads_management", status: "granted" }] });
  if (p === "/v24.0/333") return json({ id: "333", name: "Kagzso Page", instagram_business_account: { id: "444" } });
  if (p === "/v24.0/act_222/promote_pages") return json({ data: [{ id: "333" }] });
  if (p === "/v24.0/act_222/instagram_accounts") return json({ data: [{ id: "444" }] });
  if (p === "/v24.0/act_222/campaigns" && c.method === "GET")
    return json({ data: [{ id: "601", name: "Traffic (CBO)", status: "PAUSED", effective_status: "PAUSED", objective: "OUTCOME_TRAFFIC", daily_budget: "2500" }] });
  if (p === "/v24.0/act_222/adsets" && c.method === "GET") return json({ data: [{ campaign_id: "601", targeting: { publisher_platforms: ["facebook"] } }] });
  if (p === "/v24.0/act_222/insights") return json({ data: [{ campaign_id: "601", spend: "12.5", impressions: "900", clicks: "30" }] });
  if (p === "/v24.0/act_222/campaigns" && c.method === "POST") return json({ id: "8800" });
  if (p === "/v24.0/act_222/adsets" && c.method === "POST") return json({ id: "7001" });
  if (p === "/v24.0/act_222/adcreatives" && c.method === "POST") return json({ id: "7002" });
  if (p === "/v24.0/act_222/ads" && c.method === "POST") return json({ id: "7003" });
  const camp = /^\/v24\.0\/(\d+)$/.exec(p);
  if (camp && c.method === "GET" && CAMPAIGNS[camp[1]!]) return json(CAMPAIGNS[camp[1]!]);
  if (p === "/v24.0/7003" && c.method === "GET")
    return json({ id: "7003", status: "PAUSED", adset_id: "7001", campaign_id: "8800", account_id: "222", campaign: { status: "PAUSED" } });
  if (camp && c.method === "POST") return json({ success: true });
  if (p === "/v24.0/" && u.searchParams.get("ids")) return json({ "7003": { id: "7003", status: "PAUSED", effective_status: "PAUSED" } });
  return json({ error: { message: `unexpected Meta call ${c.method} ${p}` } }, 500);
}

const realFetch = globalThis.fetch;
const meta = () => calls.filter((c) => !c.url.startsWith("http://127.0.0.1"));
const posts = (suffix: string) => meta().filter((c) => c.method === "POST" && new URL(c.url).pathname.endsWith(suffix));
const statusWrites = () => meta().filter((c) => c.method === "POST" && c.form.status !== undefined && /^\/v24\.0\/\d+$/.test(new URL(c.url).pathname));

/* ------------------------------------------------------------- server + auth */

let server: Server;
let base = "";
let userSeq = 0;
type Who = "ADMIN" | "EDITOR";
const auth = (who: Who | null): Record<string, string> =>
  who ? { Authorization: `Bearer ${jwt.sign({ sub: `u-${who}-${userSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!)}` } : {};
const bodies: string[] = [];
const logLines: string[] = [];

async function call(method: string, path: string, who: Who | null = "ADMIN", body?: unknown) {
  const headers: Record<string, string> = { ...auth(who) };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await realFetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  bodies.push(text);
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

const A = "/api/automation/meta-ads";

beforeAll(async () => {
  Object.assign(process.env, ENV);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
      const b = init?.body;
      const c: Call = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), form: typeof b === "string" ? Object.fromEntries(new URLSearchParams(b)) : {} };
      calls.push(c);
      return override?.(c) ?? metaAnswer(c);
    }),
  );
  const { logger } = await import("../src/logger.js");
  const capture = (...args: unknown[]) => logLines.push(JSON.stringify(args));
  for (const level of ["info", "warn", "error", "debug"] as const) vi.spyOn(logger, level).mockImplementation(capture as never);
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
beforeEach(async () => {
  userSeq++;
  flags(true, true);
  Object.assign(process.env, ENV);
  adsLog.reset();
  automation.reset();
  calls = [];
  override = null;
  (await import("../src/services/automation/metaAdsPage.js")).resetMetaAdsPageState();
});

const DAY = 24 * 3_600_000;
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
const ADSET = (over: Record<string, unknown> = {}) => ({
  name: "FB + IG, IN 18-35",
  dailyBudget: 500,
  endTime: iso(7 * DAY),
  countries: ["IN"],
  ageMin: 18,
  ageMax: 35,
  optimizationGoal: "LINK_CLICKS",
  billingEvent: "IMPRESSIONS",
  facebookPositions: ["feed", "reels"],
  instagramPositions: ["stories"],
  ...over,
});
const CREATIVE = (over: Record<string, unknown> = {}) => ({
  name: "Creative 1",
  format: "image",
  media: [{ kind: "image", hash: "abc123hash" }],
  primaryText: "Automate your outreach with Kagzso.",
  headline: "Try Kagzso",
  callToAction: "LEARN_MORE",
  link: "https://kagzso.com/",
  ...over,
});
const BUILD = (campaign: Record<string, unknown> = { mode: "new", name: "Kagzso traffic", objective: "OUTCOME_TRAFFIC" }, adset: Record<string, unknown> = {}, creative: Record<string, unknown> = {}) => ({
  adName: "Kagzso ad",
  campaign,
  adset: ADSET(adset),
  creative: CREATIVE(creative),
});

describe("flags and roles", () => {
  it("answers 404 for every endpoint when ENABLE_META_ADS_PAGE is off — even signed out — and touches nothing", async () => {
    flags(true, false);
    for (const [m, p, who] of [
      ["GET", `${A}/config`, "ADMIN"],
      ["GET", `${A}/readiness`, null],
      ["GET", `${A}/campaigns`, "ADMIN"],
      ["POST", `${A}/build`, "ADMIN"],
      ["POST", `${A}/7003/publish`, "ADMIN"],
    ] as const) {
      expect((await call(m, p, who, m === "POST" ? { confirmSpend: true } : undefined)).status, `${m} ${p}`).toBe(404);
    }
    expect(meta()).toHaveLength(0);
    expect(adsLog.touched).toBe(0);
  });

  it("answers 404 when ENABLE_AUTOMATION is off", async () => {
    flags(false, true);
    expect((await call("GET", `${A}/config`)).status).toBe(404);
  });

  it("is ADMIN only; Instagram's ad routes stay off (their own flag) and the existing routes are unchanged", async () => {
    expect((await call("GET", `${A}/config`, null)).status).toBe(401);
    expect((await call("GET", `${A}/config`, "EDITOR")).status).toBe(403);
    const ok = await call("GET", `${A}/config`);
    expect(ok.status).toBe(200);
    expect(ok.data.supportedObjectives).toEqual(["OUTCOME_TRAFFIC", "OUTCOME_AWARENESS", "OUTCOME_ENGAGEMENT"]);
    expect(ok.data.placements).toEqual({ facebook: ["feed", "stories", "reels", "video_feeds", "marketplace"], instagram: ["feed", "stories", "reels"] });
    expect(ok.data.warnDaily).toEqual({ USD: 50, INR: 4000 });
    expect((await call("GET", "/api/automation/instagram/ads/config")).status).toBe(404);
    expect((await call("GET", "/api/automation/config", "EDITOR")).status).toBe(200);
  });
});

describe("campaigns", () => {
  it("lists every campaign with spend; Pause / Resume are logged as platform meta", async () => {
    const r = await call("GET", `${A}/campaigns`);
    expect(r.status).toBe(200);
    expect(r.data.campaigns[0]).toMatchObject({ id: "601", spend: 12.5, dailyBudget: 25 });
    const p = await call("POST", `${A}/campaigns/601/resume`, "ADMIN", { name: "Traffic (CBO)" });
    expect(p.status).toBe(200);
    expect(statusWrites().map((c) => [new URL(c.url).pathname, c.form.status])).toEqual([["/v24.0/601", "ACTIVE"]]);
    expect(automation.actions).toHaveLength(1);
    expect(automation.actions[0]).toMatchObject({ platform: "meta", campaignId: "601", action: "resume", status: "ok" });
  });
});

describe("POST /build", () => {
  it("new campaign: no campaign budget, PAUSED; ad set PAUSED with the end date and the chosen placements; logged as meta", async () => {
    const body = BUILD();
    const r = await call("POST", `${A}/build`, "ADMIN", body);
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    expect(r.data).toMatchObject({ campaignId: "8800", campaignCreatedHere: true, adsetId: "7001", creativeId: "7002", adId: "7003", status: "PAUSED" });

    const camp = posts("/act_222/campaigns")[0]!.form;
    expect(camp).toMatchObject({ name: "Kagzso traffic", objective: "OUTCOME_TRAFFIC", status: "PAUSED", is_adset_budget_sharing_enabled: "false" });
    expect(camp.daily_budget).toBeUndefined();
    const adset = posts("/act_222/adsets")[0]!.form;
    expect(adset).toMatchObject({ campaign_id: "8800", status: "PAUSED", daily_budget: "50000", end_time: body.adset.endTime, destination_type: "WEBSITE" });
    expect(JSON.parse(adset.targeting!)).toEqual({
      geo_locations: { countries: ["IN"] },
      age_min: 18,
      age_max: 35,
      publisher_platforms: ["facebook", "instagram"],
      facebook_positions: ["feed", "facebook_reels"],
      instagram_positions: ["story"],
      targeting_automation: { advantage_audience: 0 },
    });
    const spec = JSON.parse(posts("/act_222/adcreatives")[0]!.form.object_story_spec!);
    expect(spec).toMatchObject({ page_id: "333", instagram_user_id: "444" });
    expect(posts("/act_222/ads")[0]!.form.status).toBe("PAUSED");
    expect(statusWrites()).toHaveLength(0);
    expect(adsLog.rows[0]).toMatchObject({ platform: "meta", status: "created_paused", campaignId: "8800", adsetId: "7001", adId: "7003" });
  });

  it("Facebook-only: no Instagram account needed or sent", async () => {
    delete process.env.INSTAGRAM_ACCOUNT_ID;
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD(undefined, { instagramPositions: [] }));
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    const spec = JSON.parse(posts("/act_222/adcreatives")[0]!.form.object_story_spec!);
    expect(spec.instagram_user_id).toBeUndefined();
    expect(JSON.parse(posts("/act_222/adsets")[0]!.form.targeting!).publisher_platforms).toEqual(["facebook"]);

    calls = [];
    const ig = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(ig.status).toBe(409);
    expect(ig.data.error).toMatch(/INSTAGRAM_ACCOUNT_ID/);
    expect(meta().filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("existing campaign with its own budget: the ad set gets no budget; without one, the budget is required", async () => {
    const cbo = await call("POST", `${A}/build`, "ADMIN", BUILD({ mode: "existing", id: "601" }, { dailyBudget: null }));
    expect(cbo.status, JSON.stringify(cbo.data)).toBe(201);
    expect(posts("/act_222/campaigns")).toHaveLength(0);
    expect(posts("/act_222/adsets")[0]!.form.daily_budget).toBeUndefined();
    expect((await call("POST", `${A}/build`, "ADMIN", BUILD({ mode: "existing", id: "601" }))).status).toBe(400);
    expect((await call("POST", `${A}/build`, "ADMIN", BUILD({ mode: "existing", id: "603" }, { dailyBudget: null }))).status).toBe(400);
  });

  it("validates before Meta is called: end date, placements, objective, video-only placements", async () => {
    for (const [body, needle] of [
      [BUILD(undefined, { endTime: undefined }), "end date"],
      [BUILD(undefined, { endTime: iso(3_600_000) }), "24 hours"],
      [BUILD(undefined, { facebookPositions: [], instagramPositions: [] }), "at least one Facebook or Instagram placement"],
      [BUILD({ mode: "new", name: "x", objective: "OUTCOME_LEADS" }), "Traffic, Awareness or Engagement"],
      [BUILD(undefined, { facebookPositions: ["video_feeds"] }), "video feeds"],
    ] as const) {
      const r = await call("POST", `${A}/build`, "ADMIN", body);
      expect(r.status, needle).toBe(400);
      expect(JSON.stringify(r.data), needle).toContain(needle);
    }
    const leads = await call("POST", `${A}/build`, "ADMIN", BUILD({ mode: "existing", id: "602" }, { dailyBudget: null }));
    expect(leads.status).toBe(409);
    expect(meta().filter((c) => c.method === "POST")).toHaveLength(0);
    expect(adsLog.rows).toHaveLength(0);
  });

  it("a failed creative leaves the new campaign and ad set PAUSED, logged orphaned_paused and named — nothing deleted", async () => {
    override = (c) => (c.method === "POST" && new URL(c.url).pathname.endsWith("/adcreatives") ? json({ error: { code: 100, message: "Invalid parameter" } }, 400) : undefined);
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/campaign 8800, ad set 7001/);
    expect(adsLog.rows[0]).toMatchObject({ platform: "meta", status: "orphaned_paused", failedStep: "creative" });
    expect(meta().some((c) => c.method === "DELETE")).toBe(false);
  });

  it("answers 503 without migration 0043, before anything is created", async () => {
    adsLog.missing = true;
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(503);
    expect(meta().filter((c) => c.method === "POST")).toHaveLength(0);
  });
});

describe("publish and list", () => {
  it("needs confirmSpend; turns on the ad and the ad set, never the campaign; only ads made on this page", async () => {
    expect((await call("POST", `${A}/7003/publish`, "ADMIN", { confirmSpend: true })).status).toBe(404); // not made here
    await call("POST", `${A}/build`, "ADMIN", BUILD());
    calls = [];
    expect((await call("POST", `${A}/7003/publish`, "ADMIN", {})).status).toBe(400);
    expect(statusWrites()).toHaveLength(0);
    const r = await call("POST", `${A}/7003/publish`, "ADMIN", { confirmSpend: true });
    expect(r.status).toBe(200);
    expect(r.data.note).toMatch(/campaign is paused/);
    expect(statusWrites().map((c) => new URL(c.url).pathname)).toEqual(["/v24.0/7003", "/v24.0/7001"]);
    expect(adsLog.rows[0]).toMatchObject({ status: "published" });
  });

  it("lists only this page's ads (platform meta), with live status", async () => {
    await call("POST", `${A}/build`, "ADMIN", BUILD());
    adsLog.rows.push({ ...adsLog.rows[0]!, id: "ig-row", buildId: "ig-build", platform: "instagram", adName: "Instagram one" });
    const r = await call("GET", A);
    expect(r.data.total).toBe(1);
    expect(r.data.items[0]).toMatchObject({ adName: "Kagzso ad", live: { reviewState: "paused" } });
  });
});

describe("readiness", () => {
  it("ready with the Page; Instagram is a warning only (Facebook placements still possible)", async () => {
    const r = await call("GET", `${A}/readiness`);
    expect(r.data).toMatchObject({ ready: true, instagramAvailable: true });
    delete process.env.INSTAGRAM_ACCOUNT_ID;
    const noIg = await call("GET", `${A}/readiness?refresh=1`);
    expect(noIg.data).toMatchObject({ ready: true, instagramAvailable: false });
    expect(noIg.data.checks.find((c: any) => c.id === "instagram").state).toBe("warn");
    delete process.env.INSTAGRAM_PAGE_ID;
    const noPage = await call("GET", `${A}/readiness?refresh=1`);
    expect(noPage.data.ready).toBe(false);
    expect(noPage.data.checks.find((c: any) => c.id === "page").state).toBe("fail");
  });
});

describe("secrets", () => {
  it("never puts the token in a response body or a log line", async () => {
    override = (c) => (c.method === "POST" && new URL(c.url).pathname.endsWith("/campaigns") ? json({ error: { code: 100, message: `bad ${SECRET}` } }, 400) : undefined);
    await call("POST", `${A}/build`, "ADMIN", BUILD());
    await call("GET", `${A}/readiness`);
    expect(bodies.join("\n")).not.toContain(SECRET);
    expect(logLines.join("\n")).not.toContain(SECRET);
  });
});
