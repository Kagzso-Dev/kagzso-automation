import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { liAdsLog } from "./fakePrismaLinkedInAds.js";

// /api/automation/linkedin/ads (ENABLE_AUTOMATION + ENABLE_LINKEDIN_AD_CREATION, migration 0044): LinkedIn ad creation.
//   - either flag off: EVERY endpoint answers 404, signed in or not; nothing reaches LinkedIn or the database
//   - ADMIN only (no token 401, EDITOR 403); Instagram's ad routes and the existing Automation routes are unaffected
//   - everything is created DRAFT; only /publish with confirmSpend turns on creative + campaign (+ group made here)
//   - every rule is checked before anything is created (objective, end date, video-only, company page)
//   - a failed later step leaves what was made DRAFT, logged orphaned_draft, named in the error; nothing deleted
//   - a refused post (no w_organization_social) can be replaced by an existing post, finishing the same build
//   - uploads: in order, per user, real file types; video parts PUT in the ranges LinkedIn asks for, then finalized
//   - tokens never in a response body or a log line
// LinkedIn is a fake behind fetch; Prisma is an in-memory fake.

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaLinkedInAds.js")).db }));

const SECRET = "LI-SECRET-TOKEN-dddd4444";
const ENV: Record<string, string> = { LINKEDIN_ACCESS_TOKEN: SECRET, LINKEDIN_AD_ACCOUNT_ID: "555", LINKEDIN_API_VERSION: "202606" };
const FLAGS = ["ENABLE_AUTOMATION", "ENABLE_LINKEDIN_AD_CREATION", "ENABLE_AD_CREATION"];
const saved: Record<string, string | undefined> = {};
for (const k of [...Object.keys(ENV), ...FLAGS]) saved[k] = process.env[k];
const flags = (automation: boolean, liAds: boolean) => {
  process.env.ENABLE_AUTOMATION = automation ? "true" : "false";
  process.env.ENABLE_LINKEDIN_AD_CREATION = liAds ? "true" : "false";
  process.env.ENABLE_AD_CREATION = "false";
};

/* ------------------------------------------------------------- fake LinkedIn */

type Call = { url: string; method: string; json: any; bytes: Uint8Array | null; headers: Headers };
let calls: Call[] = [];
let override: ((c: Call) => Response | undefined | Promise<Response | undefined>) | null = null;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const created = (id: string) => new Response(null, { status: 201, headers: { "x-restli-id": id } });

const ACCT = "urn:li:sponsoredAccount:555";
const TARGETED = { include: { and: [{ or: { "urn:li:adTargetingFacet:locations": ["urn:li:geo:102713980"] } }] } };
const CAMPAIGNS: Record<string, Record<string, unknown>> = {
  "901": { id: 901, account: ACCT, name: "Website visits", objectiveType: "WEBSITE_VISIT", status: "DRAFT", campaignGroup: "urn:li:sponsoredCampaignGroup:801", dailyBudget: { amount: "20.00", currencyCode: "USD" }, targetingCriteria: TARGETED, runSchedule: { start: Date.now() } },
  "902": { id: 902, account: ACCT, name: "Leads", objectiveType: "LEAD_GENERATION", status: "DRAFT", campaignGroup: "urn:li:sponsoredCampaignGroup:801" },
  "903": { id: 903, account: ACCT, name: "Video", objectiveType: "VIDEO_VIEW", status: "DRAFT", campaignGroup: "urn:li:sponsoredCampaignGroup:802", targetingCriteria: TARGETED },
  "9100": { id: 9100, account: ACCT, name: "Kagzso · website visits", objectiveType: "WEBSITE_VISIT", status: "DRAFT", campaignGroup: "urn:li:sponsoredCampaignGroup:8100", targetingCriteria: TARGETED },
  "904": { id: 904, account: ACCT, name: "No targeting", objectiveType: "BRAND_AWARENESS", status: "DRAFT", campaignGroup: "urn:li:sponsoredCampaignGroup:802" },
};
const GROUPS: Record<string, Record<string, unknown>> = {
  "801": { id: 801, account: ACCT, name: "Always on", status: "ACTIVE" },
  "802": { id: 802, account: ACCT, name: "Q1 drafts", status: "DRAFT" },
  "8100": { id: 8100, account: ACCT, name: "Kagzso Q1", status: "DRAFT" },
};
let account: Record<string, unknown>;
let role = "ACCOUNT_MANAGER";
let pricing: "ok" | "fail" = "ok";
const VIDEO_PART = 30_000;

function linkedinAnswer(c: Call): Response {
  const u = new URL(c.url);
  const p = u.pathname;
  const q = u.searchParams;
  if (u.host === "www.linkedin.com" && p.startsWith("/dms-uploads/")) {
    if (c.method !== "PUT") return json({ message: "bad" }, 400);
    return new Response(null, { status: 201, headers: { etag: `etag-${p.split("/").pop()}` } });
  }
  if (u.host !== "api.linkedin.com") return json({ message: "unexpected host" }, 500);
  if (p === "/rest/adAccounts/555" && c.method === "GET") return json(account);
  if (p === "/rest/adAccountUsers" && q.get("q") === "authenticatedUser") return json({ elements: [{ account: ACCT, role }] });
  const camp = /^\/rest\/adAccounts\/555\/adCampaigns\/(\d+)$/.exec(p);
  if (camp && c.method === "GET") return CAMPAIGNS[camp[1]!] ? json(CAMPAIGNS[camp[1]!]) : json({ message: "Not found" }, 404);
  if (camp && c.method === "POST") return new Response(null, { status: 204 });
  const grp = /^\/rest\/adAccounts\/555\/adCampaignGroups\/(\d+)$/.exec(p);
  if (grp && c.method === "GET") return GROUPS[grp[1]!] ? json(GROUPS[grp[1]!]) : json({ message: "Not found" }, 404);
  if (grp && c.method === "POST") return new Response(null, { status: 204 });
  if (p === "/rest/adAccounts/555/adCampaignGroups" && c.method === "POST") return created("8100");
  if (p === "/rest/adAccounts/555/adCampaigns" && c.method === "POST") return created("9100");
  if (p === "/rest/posts" && c.method === "POST") return created(encodeURIComponent("urn:li:share:7001"));
  if (p === "/rest/adAccounts/555/creatives" && c.method === "POST") return created(encodeURIComponent("urn:li:sponsoredCreative:6001"));
  if (p.startsWith("/rest/adAccounts/555/creatives/") && c.method === "POST") return new Response(null, { status: 204 });
  if (p === "/rest/adAccounts/555/creatives" && c.method === "GET")
    return json({
      results: {
        [encodeURIComponent("urn:li:sponsoredCreative:6001")]: {
          intendedStatus: "ACTIVE",
          isServing: false,
          review: { status: "REJECTED", rejectionReasons: ["LANDING_PAGE_NOT_WORKING"] },
        },
      },
      errors: {},
    });
  if (p === "/rest/images" && q.get("action") === "initializeUpload")
    return json({ value: { uploadUrl: "https://www.linkedin.com/dms-uploads/img-1", image: "urn:li:image:C4E10AQimg1" } });
  if (p === "/rest/videos" && q.get("action") === "initializeUpload") {
    const size = Number(c.json?.initializeUploadRequest?.fileSizeBytes);
    const parts = [];
    for (let first = 0, i = 0; first < size; first += VIDEO_PART, i++)
      parts.push({ uploadUrl: `https://www.linkedin.com/dms-uploads/vid-part-${i}`, firstByte: first, lastByte: Math.min(first + VIDEO_PART, size) - 1 });
    return json({ value: { video: "urn:li:video:C5F10AQvid1", uploadToken: "", uploadInstructions: parts } });
  }
  if (p === "/rest/videos" && q.get("action") === "finalizeUpload") return new Response(null, { status: 200 });
  if (p === `/rest/videos/${encodeURIComponent("urn:li:video:C5F10AQvid1")}` || p === "/rest/videos/urn:li:video:C5F10AQvid1") return json({ status: "AVAILABLE" });
  if (p === "/rest/adTargetingEntities")
    return json({ elements: [{ urn: "urn:li:geo:102713980", name: "India" }, { urn: "urn:li:geo:103644278", name: "United States" }, { urn: "garbage", name: "x" }] });
  if (p === "/rest/adBudgetPricing")
    return pricing === "ok" ? json({ elements: [{ dailyBudgetLimits: { min: { amount: "10.00", currencyCode: "USD" } } }] }) : json({ message: "Invalid target" }, 400);
  return json({ message: `unexpected LinkedIn call ${c.method} ${p}` }, 500);
}

const realFetch = globalThis.fetch;
const linked = () => calls.filter((c) => !c.url.startsWith("http://127.0.0.1"));
const writes = () => linked().filter((c) => c.method !== "GET");
const postsTo = (path: string) => linked().filter((c) => c.method === "POST" && new URL(c.url).pathname === path);
const partials = () => linked().filter((c) => c.headers.get("X-RestLi-Method") === "PARTIAL_UPDATE");

/* ------------------------------------------------------------- server + auth */

let server: Server;
let base = "";
let userSeq = 0;
type Who = "ADMIN" | "EDITOR";
const auth = (who: Who | null, n = userSeq): Record<string, string> =>
  who ? { Authorization: `Bearer ${jwt.sign({ sub: `u-${who}-${n}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!)}` } : {};

const bodies: string[] = [];
const logLines: string[] = [];

async function call(method: string, path: string, who: Who | null = "ADMIN", body?: unknown, raw?: { bytes: Uint8Array; user?: number }) {
  const headers: Record<string, string> = { ...auth(who, raw?.user ?? userSeq) };
  let payload: Uint8Array | string | undefined;
  if (raw) {
    headers["Content-Type"] = "application/octet-stream";
    payload = raw.bytes;
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await realFetch(`${base}${path}`, { method, headers, body: payload });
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

const A = "/api/automation/linkedin/ads";

beforeAll(async () => {
  Object.assign(process.env, ENV);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
      const b = init?.body;
      let parsed: any = null;
      if (typeof b === "string") {
        try {
          parsed = JSON.parse(b);
        } catch {
          parsed = null;
        }
      }
      const c: Call = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), json: parsed, bytes: b instanceof Uint8Array ? b : null };
      calls.push(c);
      return (await override?.(c)) ?? linkedinAnswer(c);
    }),
  );
  const { logger } = await import("../src/logger.js");
  const capture = (...args: unknown[]) => {
    logLines.push(JSON.stringify(args, (_k, v) => (v instanceof Error ? { message: v.message, stack: v.stack, ...(v as object) } : v)));
  };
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
  liAdsLog.reset();
  calls = [];
  override = null;
  role = "ACCOUNT_MANAGER";
  pricing = "ok";
  account = { id: 555, name: "Kagzso LI", currency: "USD", status: "ACTIVE", servingStatuses: ["RUNNABLE"], reference: "urn:li:organization:777" };
  (await import("../src/services/automation/linkedinAdCreation.js")).resetLinkedInAdCreationState();
});

const DAY = 24 * 3_600_000;
const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString();
const NEW_CAMPAIGN = (over: Record<string, unknown> = {}) => ({
  mode: "new",
  group: { mode: "new", name: "Kagzso Q1" },
  name: "Kagzso · website visits",
  objective: "WEBSITE_VISIT",
  dailyBudget: 10,
  endTime: iso(10 * DAY),
  targeting: { locations: ["urn:li:geo:102713980"], language: "en_US", titles: ["urn:li:title:9"], industries: [] },
  ...over,
});
const NEW_POST = (over: Record<string, unknown> = {}) => ({
  mode: "new",
  commentary: "Automate your outreach with Kagzso.",
  headline: "Try Kagzso",
  link: "https://kagzso.com/",
  callToAction: "LEARN_MORE",
  media: { kind: "image", urn: "urn:li:image:C4E10AQimg1" },
  ...over,
});
const BUILD = (campaign: Record<string, unknown> = NEW_CAMPAIGN(), post: Record<string, unknown> = NEW_POST()) => ({ adName: "Kagzso ad 1", campaign, post });

/* ------------------------------------------------------------- flags + roles */

describe("flags and roles", () => {
  it("answers 404 for every endpoint when ENABLE_LINKEDIN_AD_CREATION is off — even signed out — and touches nothing", async () => {
    flags(true, false);
    for (const [m, p, who] of [
      ["GET", `${A}/config`, "ADMIN"],
      ["GET", `${A}/readiness`, null],
      ["POST", `${A}/build`, "ADMIN"],
      ["POST", `${A}/6001/publish`, "ADMIN"],
      ["GET", A, "ADMIN"],
    ] as const) {
      const r = await call(m, p, who, m === "POST" ? { confirmSpend: true } : undefined);
      expect(r.status, `${m} ${p}`).toBe(404);
    }
    expect(linked()).toHaveLength(0);
    expect(liAdsLog.touched).toBe(0);
  });

  it("answers 404 when ENABLE_AUTOMATION is off, even with ENABLE_LINKEDIN_AD_CREATION on", async () => {
    flags(false, true);
    expect((await call("GET", `${A}/config`)).status).toBe(404);
    expect(linked()).toHaveLength(0);
  });

  it("is ADMIN only: no token 401, EDITOR 403, ADMIN 200 with the v1 objectives and limits", async () => {
    expect((await call("GET", `${A}/config`, null)).status).toBe(401);
    expect((await call("GET", `${A}/config`, "EDITOR")).status).toBe(403);
    const ok = await call("GET", `${A}/config`);
    expect(ok.status).toBe(200);
    expect(ok.data.supportedObjectives).toEqual(["BRAND_AWARENESS", "WEBSITE_VISIT", "ENGAGEMENT", "VIDEO_VIEW"]);
    expect(ok.data.limits).toEqual({ imageMaxBytes: 5 * 1024 * 1024, videoMinBytes: 75 * 1024, videoMaxBytes: 200 * 1024 * 1024, chunkBytes: 8 * 1024 * 1024 });
    expect(ok.data.budget).toEqual({ minDailyUsd: 10, warnDailyUsd: 50 });
  });

  it("leaves Instagram's ad routes and the existing Automation routes as they were", async () => {
    expect((await call("GET", "/api/automation/instagram/ads/config")).status).toBe(404); // ENABLE_AD_CREATION stays off
    const r = await call("GET", "/api/automation/config", "EDITOR");
    expect(r.status).toBe(200);
    expect(r.data.linkedin.adsConfigured).toBe(true);
  });
});

/* ------------------------------------------------------------- build */

describe("POST /build — [group] → [campaign] → [post] → creative, all DRAFT", () => {
  it("creates everything as DRAFT with the targeting, budget and end date, and logs the ids", async () => {
    const body = BUILD();
    const r = await call("POST", `${A}/build`, "ADMIN", body);
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    expect(r.data).toMatchObject({ campaignGroupId: "8100", groupCreatedHere: true, campaignId: "9100", postUrn: "urn:li:share:7001", creativeId: "6001", status: "DRAFT" });

    const group = postsTo("/rest/adAccounts/555/adCampaignGroups")[0]!;
    expect(group.json).toMatchObject({ account: ACCT, name: "Kagzso Q1", status: "DRAFT" });
    const camp = postsTo("/rest/adAccounts/555/adCampaigns")[0]!;
    expect(camp.json).toMatchObject({
      account: ACCT,
      campaignGroup: "urn:li:sponsoredCampaignGroup:8100",
      objectiveType: "WEBSITE_VISIT",
      type: "SPONSORED_UPDATES",
      format: "STANDARD_UPDATE",
      costType: "CPC",
      optimizationTargetType: "MAX_CLICK",
      dailyBudget: { amount: "10.00", currencyCode: "USD" },
      locale: { country: "US", language: "en" },
      status: "DRAFT",
    });
    expect(camp.json.unitCost).toBeUndefined();
    expect(camp.json.runSchedule.end).toBe(Date.parse(body.campaign.endTime as string));
    expect(camp.json.targetingCriteria.include.and).toEqual([
      { or: { "urn:li:adTargetingFacet:locations": ["urn:li:geo:102713980"] } },
      { or: { "urn:li:adTargetingFacet:interfaceLocales": ["urn:li:locale:en_US"] } },
      { or: { "urn:li:adTargetingFacet:titles": ["urn:li:title:9"] } },
    ]);
    const post = postsTo("/rest/posts")[0]!;
    expect(post.json).toMatchObject({
      author: "urn:li:organization:777",
      distribution: { feedDistribution: "NONE" },
      content: { media: { title: "Try Kagzso", id: "urn:li:image:C4E10AQimg1" } },
      contentLandingPage: "https://kagzso.com/",
      contentCallToActionLabel: "LEARN_MORE",
      adContext: { dscAdAccount: ACCT },
    });
    const creative = postsTo("/rest/adAccounts/555/creatives")[0]!;
    expect(creative.json).toEqual({ campaign: "urn:li:sponsoredCampaign:9100", content: { reference: "urn:li:share:7001" }, intendedStatus: "DRAFT", name: "Kagzso ad 1" });

    expect(partials()).toHaveLength(0); // nothing turned on
    expect(liAdsLog.rows).toHaveLength(1);
    expect(liAdsLog.rows[0]).toMatchObject({
      status: "created_draft",
      campaignGroupId: "8100",
      groupCreatedHere: true,
      campaignId: "9100",
      campaignCreatedHere: true,
      postUrn: "urn:li:share:7001",
      postCreatedHere: true,
      creativeId: "6001",
      format: "image",
      dailyBudget: 10,
      createdByEmail: "admin@test",
    });
  });

  it("a bid amount switches the campaign to a manual bid of that amount", async () => {
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD(NEW_CAMPAIGN({ objective: "ENGAGEMENT", bidAmount: 4.5 })));
    expect(r.status).toBe(201);
    expect(postsTo("/rest/adAccounts/555/adCampaigns")[0]!.json).toMatchObject({ costType: "CPC", unitCost: { amount: "4.50", currencyCode: "USD" }, optimizationTargetType: "NONE" });
  });

  it("validates every input before LinkedIn is called", async () => {
    for (const [body, needle] of [
      [BUILD(NEW_CAMPAIGN({ endTime: undefined })), "end date"],
      [BUILD(NEW_CAMPAIGN({ endTime: iso(3_600_000) })), "24 hours"],
      [BUILD(NEW_CAMPAIGN({ objective: "LEAD_GENERATION" })), "Brand awareness"],
      [BUILD(NEW_CAMPAIGN({ targeting: { locations: [], language: "en_US" } })), "location"],
      [BUILD(NEW_CAMPAIGN(), NEW_POST({ link: "http://kagzso.com" })), "https://"],
      [BUILD(NEW_CAMPAIGN(), NEW_POST({ commentary: "x".repeat(601) })), "600"],
      [BUILD(NEW_CAMPAIGN(), { mode: "existing", urn: "https://www.linkedin.com/feed/update/urn:li:activity:123/" }), "Activity links"],
    ] as const) {
      const r = await call("POST", `${A}/build`, "ADMIN", body);
      expect(r.status, needle).toBe(400);
      expect(JSON.stringify(r.data), needle).toContain(needle);
    }
    const video = await call("POST", `${A}/build`, "ADMIN", BUILD(NEW_CAMPAIGN({ objective: "VIDEO_VIEW" })));
    expect(video.status).toBe(400);
    expect(video.data.error).toMatch(/need a video/);
    expect(writes()).toHaveLength(0);
    expect(liAdsLog.rows).toHaveLength(0);
  });

  it("refuses an existing Lead generation campaign (409, with the reason) and one from another account (404)", async () => {
    const leads = await call("POST", `${A}/build`, "ADMIN", BUILD({ mode: "existing", id: "902" }));
    expect(leads.status).toBe(409);
    expect(leads.data.error).toMatch(/Lead Gen Form/);
    const missing = await call("POST", `${A}/build`, "ADMIN", BUILD({ mode: "existing", id: "999" }));
    expect(missing.status).toBe(404);
    expect(writes()).toHaveLength(0);
  });

  it("an existing campaign keeps its targeting and budget: only the post and creative are made", async () => {
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD({ mode: "existing", id: "901" }));
    expect(r.status).toBe(201);
    expect(postsTo("/rest/adAccounts/555/adCampaignGroups")).toHaveLength(0);
    expect(postsTo("/rest/adAccounts/555/adCampaigns")).toHaveLength(0);
    expect(postsTo("/rest/adAccounts/555/creatives")[0]!.json.campaign).toBe("urn:li:sponsoredCampaign:901");
    expect(liAdsLog.rows[0]).toMatchObject({ campaignId: "901", campaignCreatedHere: false, campaignGroupId: "801", groupCreatedHere: false, status: "created_draft" });
  });

  it("an existing post is used as it is (no post is created)", async () => {
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD({ mode: "existing", id: "901" }, { mode: "existing", urn: "https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A4242/" }));
    expect(r.status).toBe(201);
    expect(postsTo("/rest/posts")).toHaveLength(0);
    expect(postsTo("/rest/adAccounts/555/creatives")[0]!.json.content).toEqual({ reference: "urn:li:share:4242" });
    expect(liAdsLog.rows[0]).toMatchObject({ postUrn: "urn:li:share:4242", postCreatedHere: false, format: "existing_post" });
  });

  it("a refused post (no w_organization_social) keeps the group + campaign DRAFT, names them, and can be finished with an existing post", async () => {
    override = (c) => (new URL(c.url).pathname === "/rest/posts" ? json({ message: "Not enough permissions to access: partnerApiPostsExternal.CREATE", serviceErrorCode: 100 }, 403) : undefined);
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(502);
    expect(r.data.code).toBe("post_permission");
    expect(r.data.error).toMatch(/w_organization_social/);
    expect(r.data.error).toMatch(/campaign group 8100, campaign 9100/);
    expect(r.data.details).toMatchObject({ resumable: true, reason: "post_permission", created: { campaignId: "9100" } });
    expect(liAdsLog.rows[0]).toMatchObject({ status: "orphaned_draft", failedStep: "post", campaignId: "9100", creativeId: null });
    expect(linked().some((c) => c.method === "DELETE")).toBe(false);

    // the readiness check now says posts were refused
    const ready = await call("GET", `${A}/readiness`);
    expect(ready.data.canCreatePosts).toBe(false);
    expect(ready.data.checks.find((c: any) => c.id === "post_permission")).toMatchObject({ state: "warn" });

    override = null;
    calls = [];
    const done = await call("POST", `${A}/builds/${r.data.details.buildId}/creative`, "ADMIN", { post: { mode: "existing", urn: "urn:li:ugcPost:5555" } });
    expect(done.status, JSON.stringify(done.data)).toBe(201);
    expect(done.data).toMatchObject({ campaignId: "9100", postUrn: "urn:li:ugcPost:5555", creativeId: "6001", groupCreatedHere: true });
    expect(postsTo("/rest/adAccounts/555/adCampaigns")).toHaveLength(0); // the campaign isn't made twice
    expect(liAdsLog.rows).toHaveLength(1);
    expect(liAdsLog.rows[0]).toMatchObject({ status: "created_draft", creativeId: "6001", postUrn: "urn:li:ugcPost:5555", errorMessage: null });
  });

  it("a failed campaign step names the group made before it; a failed first step is logged as failed", async () => {
    override = (c) => (c.method === "POST" && new URL(c.url).pathname === "/rest/adAccounts/555/adCampaigns" ? json({ message: "Daily budget amount is less than the minimum" }, 400) : undefined);
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/below LinkedIn's minimum/);
    expect(r.data.error).toMatch(/campaign group 8100/);
    expect(liAdsLog.rows[0]).toMatchObject({ status: "orphaned_draft", failedStep: "campaign", campaignGroupId: "8100" });

    liAdsLog.reset();
    override = (c) => (c.method === "POST" && new URL(c.url).pathname === "/rest/adAccounts/555/adCampaignGroups" ? json({ message: "Invalid name" }, 400) : undefined);
    const first = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(first.status).toBe(400);
    expect(liAdsLog.rows[0]).toMatchObject({ status: "failed", failedStep: "group" });
  });

  it("a new post needs the ad account's company page; checked before anything is created", async () => {
    account = { ...account, reference: undefined };
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(409);
    expect(r.data.error).toMatch(/company page/);
    expect(writes()).toHaveLength(0);
  });

  it("answers 503 (what to run) without migration 0044, before anything is created on LinkedIn", async () => {
    liAdsLog.missing = true;
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(503);
    expect(r.data.error).toMatch(/0044_automation_linkedin_ads_log/);
    expect(writes()).toHaveLength(0);
  });
});

describe("separate endpoints", () => {
  it("campaign group → campaign → post → creative chain through one buildId into one log row", async () => {
    const g = await call("POST", `${A}/campaign-groups`, "ADMIN", { name: "Group A", endTime: iso(5 * DAY) });
    expect(g.status).toBe(201);
    const buildId = g.data.buildId;
    const camp = await call("POST", `${A}/campaigns`, "ADMIN", { buildId, campaign: NEW_CAMPAIGN({ group: { mode: "existing", id: "8100" } }), format: "image" });
    expect(camp.status, JSON.stringify(camp.data)).toBe(201);
    expect(camp.data.campaignId).toBe("9100");
    const post = await call("POST", `${A}/posts`, "ADMIN", { buildId, adName: "Chain", post: NEW_POST() });
    expect(post.status).toBe(201);
    const cr = await call("POST", `${A}/creatives`, "ADMIN", { buildId, adName: "Chain", campaignId: "9100", post: { mode: "existing", urn: post.data.postUrn } });
    expect(cr.status).toBe(201);
    expect(liAdsLog.rows).toHaveLength(1);
    expect(liAdsLog.rows[0]).toMatchObject({ campaignGroupId: "8100", groupCreatedHere: true, campaignId: "9100", postUrn: "urn:li:share:7001", creativeId: "6001", status: "created_draft" });
  });
});

/* ------------------------------------------------------------- publish */

describe("POST /:creativeId/publish", () => {
  it("refuses without confirmSpend: true, and changes nothing", async () => {
    await call("POST", `${A}/build`, "ADMIN", BUILD());
    calls = [];
    for (const body of [{}, { confirmSpend: false }, { confirmSpend: "yes" }]) {
      const r = await call("POST", `${A}/6001/publish`, "ADMIN", body);
      expect(r.status).toBe(400);
    }
    expect(writes()).toHaveLength(0);
    expect(liAdsLog.rows[0]!.status).toBe("created_draft");
  });

  it("turns on the creative, the campaign and the group made in this build", async () => {
    await call("POST", `${A}/build`, "ADMIN", BUILD());
    calls = [];
    const r = await call("POST", `${A}/6001/publish`, "ADMIN", { confirmSpend: true });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ creativeId: "6001", campaignId: "9100", campaignGroupId: "8100", groupActivated: true, status: "ACTIVE", note: null });
    const order = partials().map((c) => [new URL(c.url).pathname, c.json.patch.$set]);
    expect(order).toEqual([
      [`/rest/adAccounts/555/creatives/${encodeURIComponent("urn:li:sponsoredCreative:6001")}`, { intendedStatus: "ACTIVE" }],
      ["/rest/adAccounts/555/adCampaigns/9100", { status: "ACTIVE" }],
      ["/rest/adAccounts/555/adCampaignGroups/8100", { status: "ACTIVE" }],
    ]);
    expect(liAdsLog.rows[0]).toMatchObject({ status: "published", publishedByEmail: "admin@test" });
  });

  it("never changes a group it didn't create, and warns when that group isn't active", async () => {
    await call("POST", `${A}/build`, "ADMIN", BUILD({ mode: "existing", id: "904" })); // group 802 is DRAFT
    calls = [];
    const r = await call("POST", `${A}/6001/publish`, "ADMIN", { confirmSpend: true });
    expect(r.status).toBe(200);
    expect(r.data.groupActivated).toBe(false);
    expect(r.data.note).toMatch(/Q1 drafts.*draft.*won't deliver/);
    expect(partials().map((c) => new URL(c.url).pathname)).not.toContain("/rest/adAccounts/555/adCampaignGroups/802");

    liAdsLog.reset();
    await call("POST", `${A}/build`, "ADMIN", BUILD({ mode: "existing", id: "901" })); // group 801 is ACTIVE
    const ok = await call("POST", `${A}/6001/publish`, "ADMIN", { confirmSpend: true });
    expect(ok.data.note).toBeNull();
  });

  it("only publishes creatives made on this page", async () => {
    const r = await call("POST", `${A}/6001/publish`, "ADMIN", { confirmSpend: true });
    expect(r.status).toBe(404);
    expect(writes()).toHaveLength(0);
  });

  it("a failed campaign step is reported and logged publish_failed", async () => {
    await call("POST", `${A}/build`, "ADMIN", BUILD());
    override = (c) => (c.method === "POST" && new URL(c.url).pathname === "/rest/adAccounts/555/adCampaigns/9100" ? json({ message: "Campaign group is not active" }, 400) : undefined);
    const r = await call("POST", `${A}/6001/publish`, "ADMIN", { confirmSpend: true });
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/The ad is on, but its campaign 9100 couldn't be turned on/);
    expect(liAdsLog.rows[0]).toMatchObject({ status: "publish_failed", failedStep: "publish" });
  });
});

/* ------------------------------------------------------------- list */

describe("GET / — ads made here", () => {
  it("shows live status, rejected state and LinkedIn's reasons", async () => {
    await call("POST", `${A}/build`, "ADMIN", BUILD());
    const r = await call("GET", A);
    expect(r.status).toBe(200);
    expect(r.data.total).toBe(1);
    expect(r.data.items[0]).toMatchObject({ creativeId: "6001", status: "created_draft", dailyBudget: 10, live: { reviewState: "rejected", feedback: ["Landing page not working"] } });
  });

  it("still lists the log when LinkedIn can't be reached", async () => {
    await call("POST", `${A}/build`, "ADMIN", BUILD());
    override = (c) => (c.method === "GET" && new URL(c.url).pathname === "/rest/adAccounts/555/creatives" ? json({ message: "down" }, 503) : undefined);
    const r = await call("GET", A);
    expect(r.status).toBe(200);
    expect(r.data.liveError).toMatch(/LinkedIn had a problem/);
    expect(r.data.items[0].live).toBeNull();
  });
});

/* ------------------------------------------------------------- lookups */

describe("targeting search, budget limits, campaign info", () => {
  it("searches a facet and keeps only valid URNs; short queries are refused", async () => {
    const r = await call("GET", `${A}/targeting?facet=locations&q=ind`);
    expect(r.status).toBe(200);
    expect(r.data.results).toEqual([
      { urn: "urn:li:geo:102713980", name: "India" },
      { urn: "urn:li:geo:103644278", name: "United States" },
    ]);
    expect(new URL(linked()[0]!.url).searchParams.get("facet")).toBe("urn:li:adTargetingFacet:locations");
    expect((await call("GET", `${A}/targeting?facet=locations&q=i`)).status).toBe(400);
    expect((await call("GET", `${A}/targeting?facet=skills&q=java`)).status).toBe(400);
  });

  it("budget: LinkedIn's minimum when it answers; the 10 USD rule for USD; unknown for other currencies", async () => {
    expect((await call("GET", `${A}/budget?locations=urn:li:geo:102713980`)).data).toEqual({ currency: "USD", minDaily: 10, source: "linkedin" });
    pricing = "fail";
    expect((await call("GET", `${A}/budget?locations=urn:li:geo:102713980`)).data).toEqual({ currency: "USD", minDaily: 10, source: "usd_rule" });
    account = { ...account, currency: "INR" };
    expect((await call("GET", `${A}/budget?locations=urn:li:geo:102713980`)).data).toEqual({ currency: "INR", minDaily: null, source: "unknown" });
  });

  it("an existing campaign: objective, budget, targeting summary and its group; no targeting is reported", async () => {
    const r = await call("GET", `${A}/campaigns/901`);
    expect(r.data).toMatchObject({ objective: "WEBSITE_VISIT", dailyBudget: 20, currency: "USD", supported: true, targeting: { hasTargeting: true, facets: { locations: 1 } }, group: { id: "801", status: "ACTIVE" } });
    const none = await call("GET", `${A}/campaigns/904`);
    expect(none.data.targeting.hasTargeting).toBe(false);
    const leads = await call("GET", `${A}/campaigns/902`);
    expect(leads.data).toMatchObject({ supported: false });
    expect(leads.data.unsupportedReason).toMatch(/Lead Gen Form/);
  });
});

/* ------------------------------------------------------------- uploads */

const jpeg = (n: number) => {
  const b = new Uint8Array(n).fill(7);
  b.set([0xff, 0xd8, 0xff, 0xe0]);
  return b;
};
const mp4 = (n: number) => {
  const b = new Uint8Array(n).fill(3);
  b.set([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]); // ....ftyp
  return b;
};

describe("image upload", () => {
  it("takes pieces in order, registers the image for the company page and PUTs the bytes; the temp file is gone", async () => {
    const file = jpeg(20);
    const start = await call("POST", `${A}/media/image`, "ADMIN", { fileName: "ad.jpg", fileSize: 20, mimeType: "image/jpeg" });
    expect(start.status).toBe(201);
    const id = start.data.uploadId;
    expect((await call("PUT", `${A}/media/${id}/chunk?offset=5`, "ADMIN", undefined, { bytes: file.subarray(0, 5) })).status).toBe(409);
    const a = await call("PUT", `${A}/media/${id}/chunk?offset=0`, "ADMIN", undefined, { bytes: file.subarray(0, 12) });
    expect(a.data).toEqual({ done: false, received: 12 });
    const b = await call("PUT", `${A}/media/${id}/chunk?offset=12`, "ADMIN", undefined, { bytes: file.subarray(12) });
    expect(b.data).toEqual({ done: true, received: 20, kind: "image", urn: "urn:li:image:C4E10AQimg1" });
    const init = linked().find((c) => c.url.includes("/rest/images?action=initializeUpload"))!;
    expect(init.json).toEqual({ initializeUploadRequest: { owner: "urn:li:organization:777" } });
    const put = linked().find((c) => c.method === "PUT")!;
    expect(put.url).toBe("https://www.linkedin.com/dms-uploads/img-1");
    expect(Array.from(put.bytes!)).toEqual(Array.from(file));
    expect(put.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
    const left = await readdir(join(tmpdir(), "kagzso-li-ad-uploads")).catch(() => []);
    expect(left.filter((f) => f.startsWith(id))).toEqual([]);
  });

  it("refuses wrong types, too-large files, fake images, other users' uploads, and no company page", async () => {
    expect((await call("POST", `${A}/media/image`, "ADMIN", { fileName: "a.gif", fileSize: 10, mimeType: "image/gif" })).status).toBe(400);
    expect((await call("POST", `${A}/media/image`, "ADMIN", { fileName: "a.jpg", fileSize: 6 * 1024 * 1024, mimeType: "image/jpeg" })).status).toBe(400);
    const s = await call("POST", `${A}/media/image`, "ADMIN", { fileName: "a.jpg", fileSize: 8, mimeType: "image/jpeg" });
    expect((await call("PUT", `${A}/media/${s.data.uploadId}/chunk?offset=0`, "ADMIN", undefined, { bytes: jpeg(8), user: 999 })).status).toBe(404);
    const fake = await call("PUT", `${A}/media/${s.data.uploadId}/chunk?offset=0`, "ADMIN", undefined, { bytes: new Uint8Array(8).fill(1) });
    expect(fake.status).toBe(400);
    expect(fake.data.error).toMatch(/isn't a real JPG/);
    account = { ...account, reference: "urn:li:person:1" };
    const noPage = await call("POST", `${A}/media/image`, "ADMIN", { fileName: "a.jpg", fileSize: 8, mimeType: "image/jpeg" });
    expect(noPage.status).toBe(409);
    expect(noPage.data.error).toMatch(/company page/);
  });
});

describe("video upload", () => {
  it("PUTs each part in LinkedIn's ranges as the pieces arrive, finalizes with the ETags, then reports ready", async () => {
    const size = 80 * 1024; // 81,920 bytes → LinkedIn parts of 30,000: 0–29,999 · 30,000–59,999 · 60,000–81,919
    const file = mp4(size);
    expect((await call("POST", `${A}/media/video`, "ADMIN", { fileName: "v.mov", fileSize: size, mimeType: "video/quicktime" })).status).toBe(400);
    expect((await call("POST", `${A}/media/video`, "ADMIN", { fileName: "v.mp4", fileSize: 1000, mimeType: "video/mp4" })).status).toBe(400);
    const start = await call("POST", `${A}/media/video`, "ADMIN", { fileName: "v.mp4", fileSize: size, mimeType: "video/mp4" });
    expect(start.status).toBe(201);
    expect(start.data.urn).toBe("urn:li:video:C5F10AQvid1");
    const id = start.data.uploadId;

    const first = await call("PUT", `${A}/media/${id}/chunk?offset=0`, "ADMIN", undefined, { bytes: file.subarray(0, 40_000) });
    expect(first.data).toEqual({ done: false, received: 40_000 });
    expect(linked().filter((c) => c.method === "PUT").map((c) => c.url)).toEqual(["https://www.linkedin.com/dms-uploads/vid-part-0"]);
    const last = await call("PUT", `${A}/media/${id}/chunk?offset=40000`, "ADMIN", undefined, { bytes: file.subarray(40_000) });
    expect(last.data).toEqual({ done: true, received: size, kind: "video", urn: "urn:li:video:C5F10AQvid1" });

    const puts = linked().filter((c) => c.method === "PUT");
    expect(puts.map((c) => c.bytes!.length)).toEqual([30_000, 30_000, size - 60_000]);
    expect(Array.from(puts[1]!.bytes!.subarray(0, 4))).toEqual(Array.from(file.subarray(30_000, 30_004)));
    const fin = linked().find((c) => c.url.includes("action=finalizeUpload"))!;
    expect(fin.json.finalizeUploadRequest).toEqual({ video: "urn:li:video:C5F10AQvid1", uploadToken: "", uploadedPartIds: ["etag-vid-part-0", "etag-vid-part-1", "etag-vid-part-2"] });

    const st = await call("GET", `${A}/media/status?urn=${encodeURIComponent("urn:li:video:C5F10AQvid1")}`);
    expect(st.data).toMatchObject({ state: "ready" });
  });
});

/* ------------------------------------------------------------- readiness */

describe("GET /readiness", () => {
  it("is ready when the account is active with a company page; post permission shows as untested", async () => {
    const r = await call("GET", `${A}/readiness`);
    expect(r.status).toBe(200);
    expect(r.data.ready).toBe(true);
    expect(r.data.canCreatePosts).toBe(true);
    const byId = Object.fromEntries(r.data.checks.map((c: any) => [c.id, c.state]));
    expect(byId).toEqual({ ads: "ok", billing: "ok", page: "ok", role: "ok", post_permission: "untested" });
  });

  it("is not ready for a viewer; warns on billing holds and a missing company page", async () => {
    role = "VIEWER";
    account = { ...account, servingStatuses: ["BILLING_HOLD"], reference: undefined };
    const r = await call("GET", `${A}/readiness?refresh=1`);
    expect(r.data.ready).toBe(false);
    expect(r.data.canCreatePosts).toBe(false);
    const byId = Object.fromEntries(r.data.checks.map((c: any) => [c.id, c]));
    expect(byId.role.state).toBe("fail");
    expect(byId.billing).toMatchObject({ state: "warn" });
    expect(byId.billing.message).toMatch(/BILLING_HOLD/);
    expect(byId.page.state).toBe("warn");
  });
});

/* ------------------------------------------------------------- secrets */

describe("secrets", () => {
  it("never puts the token in a response body or a log line, even when LinkedIn echoes it back", async () => {
    override = (c) => (new URL(c.url).pathname === "/rest/adAccounts/555/adCampaignGroups" && c.method === "POST" ? json({ message: `Bad token ${SECRET} in Bearer ${SECRET}` }, 400) : undefined);
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(400);
    await call("GET", `${A}/readiness`);
    await call("GET", A);
    expect(bodies.join("\n")).not.toContain(SECRET);
    expect(logLines.join("\n")).not.toContain(SECRET);
    expect(JSON.stringify(liAdsLog.rows)).not.toContain(SECRET);
  });
});
