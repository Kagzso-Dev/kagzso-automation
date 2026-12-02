import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adsLog } from "./fakePrismaAds.js";

// /api/automation/instagram/ads (ENABLE_AUTOMATION + ENABLE_AD_CREATION, migration 0043): ad creation.
//   - either flag off: EVERY endpoint answers 404, signed in or not; nothing reaches Meta or the database
//   - ADMIN only (no token 401, EDITOR 403)
//   - everything is created PAUSED; only /publish with confirmSpend turns on the ad + ad set, never the campaign
//   - every rule is checked before anything is created (objective, budget, goal/billing, media)
//   - a failed later step leaves what was made PAUSED, logged orphaned_paused, named in the error; nothing deleted
//   - uploads: in order, per user, real file types; video pieces relayed in the ranges Meta asks for
//   - tokens never in a response body or a log line
// Meta is a fake behind fetch; Prisma is an in-memory fake.

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaAds.js")).db }));

const SECRET = "META-ADS-SECRET-bbbb2222";
const ENV: Record<string, string> = {
  META_ADS_ACCESS_TOKEN: SECRET,
  META_AD_ACCOUNT_ID: "222",
  INSTAGRAM_PAGE_ID: "333",
  INSTAGRAM_ACCOUNT_ID: "444",
  INSTAGRAM_MESSAGING_ACCESS_TOKEN: "IG-MSG-SECRET-cccc3333",
  AUTOMATION_META_GRAPH_VERSION: "v24.0",
};
const FLAGS = ["ENABLE_AUTOMATION", "ENABLE_AD_CREATION"];
const saved: Record<string, string | undefined> = {};
for (const k of [...Object.keys(ENV), ...FLAGS]) saved[k] = process.env[k];
const flags = (automation: boolean, adCreation: boolean) => {
  process.env.ENABLE_AUTOMATION = automation ? "true" : "false";
  process.env.ENABLE_AD_CREATION = adCreation ? "true" : "false";
};

/* ------------------------------------------------------------- fake Meta */

type Call = { url: string; method: string; form: Record<string, string>; multipart: FormData | null; headers: Headers };
let calls: Call[] = [];
let override: ((c: Call) => Response | undefined | Promise<Response | undefined>) | null = null;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const CAMPAIGNS: Record<string, Record<string, unknown>> = {
  "601": { id: "601", name: "IG Traffic (CBO)", objective: "OUTCOME_TRAFFIC", status: "PAUSED", daily_budget: "2500", account_id: "222" },
  "603": { id: "603", name: "IG Traffic (no budget)", objective: "OUTCOME_TRAFFIC", status: "ACTIVE", account_id: "222" },
  "604": { id: "604", name: "IG Engagement", objective: "OUTCOME_ENGAGEMENT", status: "PAUSED", lifetime_budget: "90000", account_id: "222" },
  "602": { id: "602", name: "Leads", objective: "OUTCOME_LEADS", status: "PAUSED", daily_budget: "1000", account_id: "222" },
  "699": { id: "699", name: "Someone else's", objective: "OUTCOME_TRAFFIC", status: "PAUSED", account_id: "999" },
};
let permissions = [{ permission: "ads_read", status: "granted" }, { permission: "ads_management", status: "granted" }];
let pageIg: string | null = "444";
const META_VIDEO_RANGE = 7; // the fake Meta asks for 7-byte pieces

function metaAnswer(c: Call): Response {
  const u = new URL(c.url);
  const p = u.pathname;
  if (u.host === "graph-video.facebook.com" && p === "/v24.0/act_222/advideos") {
    const phase = c.multipart?.get("upload_phase");
    const size = 20;
    if (phase === "start") return json({ upload_session_id: "sess-1", video_id: "8001", start_offset: "0", end_offset: String(META_VIDEO_RANGE) });
    if (phase === "transfer") {
      const start = Number(c.multipart?.get("start_offset"));
      const next = Math.min(start + META_VIDEO_RANGE, size);
      return json({ start_offset: String(next), end_offset: String(Math.min(next + META_VIDEO_RANGE, size)) });
    }
    if (phase === "finish") return json({ success: true });
  }
  if (u.host !== "graph.facebook.com") return json({ error: "unexpected host" }, 500);
  const fields = u.searchParams.get("fields") ?? "";
  if (p === "/v24.0/act_222" && fields.includes("funding_source_details"))
    return json({ name: "kagzso", currency: "USD", account_status: 1, funding_source_details: { id: "f1", display_string: "Visa *1234" } });
  if (p === "/v24.0/act_222") return json({ currency: "USD" });
  if (p === "/v24.0/me/permissions") return json({ data: permissions });
  if (p === "/v24.0/333") return json({ id: "333", name: "Kagzso Page", ...(pageIg ? { instagram_business_account: { id: pageIg } } : {}) });
  if (p === "/v24.0/act_222/instagram_accounts") return json({ data: [{ id: "444", username: "kagzso" }] });
  if (p === "/v24.0/act_222/promote_pages") return json({ data: [{ id: "333" }] });
  const camp = /^\/v24\.0\/(\d+)$/.exec(p);
  if (camp && c.method === "GET" && CAMPAIGNS[camp[1]!]) return json(CAMPAIGNS[camp[1]!]);
  if (p === "/v24.0/act_222/adsets" && c.method === "POST") return json({ id: "7001" });
  if (p === "/v24.0/act_222/adcreatives" && c.method === "POST") return json({ id: "7002" });
  if (p === "/v24.0/act_222/ads" && c.method === "POST") return json({ id: "7003" });
  if (p === "/v24.0/act_222/adimages" && c.method === "POST") return json({ images: { "photo.jpg": { hash: "abc123hash", url: "https://scontent.example/photo.jpg" } } });
  if (p === "/v24.0/8001/thumbnails") return json({ data: [{ uri: "https://scontent.example/thumb-a.jpg" }, { uri: "https://scontent.example/thumb-b.jpg", is_preferred: true }] });
  if (p === "/v24.0/8001" && fields === "status") return json({ id: "8001", status: { video_status: "ready", processing_progress: 100 } });
  if (p === "/v24.0/7003" && c.method === "GET")
    return json({ id: "7003", status: "PAUSED", adset_id: "7001", campaign_id: "601", account_id: "222", campaign: { status: "PAUSED" } });
  if ((p === "/v24.0/7003" || p === "/v24.0/7001") && c.method === "POST") return json({ success: true });
  if (p === "/v24.0/" && u.searchParams.get("ids"))
    return json({
      "7003": {
        id: "7003",
        name: "Reel ad",
        status: "ACTIVE",
        effective_status: "DISAPPROVED",
        ad_review_feedback: { global: { "Unacceptable business practices": "Ads can't promote deceptive practices." } },
      },
    });
  return json({ error: { message: `unexpected Meta call ${c.method} ${p}` } }, 500);
}

const realFetch = globalThis.fetch;
const meta = () => calls.filter((c) => !c.url.startsWith("http://127.0.0.1"));
const posts = (suffix: string) => meta().filter((c) => c.method === "POST" && new URL(c.url).pathname.endsWith(suffix));
const statusWrites = () => meta().filter((c) => c.method === "POST" && c.form.status !== undefined);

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

const A = "/api/automation/instagram/ads";

beforeAll(async () => {
  Object.assign(process.env, ENV);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
      const b = init?.body;
      const c: Call = {
        url,
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        form: typeof b === "string" ? Object.fromEntries(new URLSearchParams(b)) : {},
        multipart: b instanceof FormData ? b : null,
      };
      calls.push(c);
      return (await override?.(c)) ?? metaAnswer(c);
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
  adsLog.reset();
  calls = [];
  override = null;
  permissions = [{ permission: "ads_read", status: "granted" }, { permission: "ads_management", status: "granted" }];
  pageIg = "444";
  (await import("../src/services/automation/metaAdCreation.js")).resetAdCreationState();
});

const ADSET = (over: Record<string, unknown> = {}) => ({
  campaignId: "601",
  name: "IG feed + reels, IN 18-35",
  countries: ["IN"],
  ageMin: 18,
  ageMax: 35,
  optimizationGoal: "LINK_CLICKS",
  billingEvent: "IMPRESSIONS",
  positions: ["feed", "reels"],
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
const BUILD = (adset: Record<string, unknown> = {}, creative: Record<string, unknown> = {}) => ({ adName: "Reel ad", adset: ADSET(adset), creative: CREATIVE(creative) });

/* ------------------------------------------------------------- flags + roles */

describe("flags and roles", () => {
  it("answers 404 for every endpoint when ENABLE_AD_CREATION is off — even signed out — and touches nothing", async () => {
    flags(true, false);
    for (const [m, p, who] of [
      ["GET", `${A}/config`, "ADMIN"],
      ["GET", `${A}/readiness`, null],
      ["POST", `${A}/build`, "ADMIN"],
      ["POST", `${A}/7003/publish`, "ADMIN"],
      ["GET", A, "ADMIN"],
    ] as const) {
      const r = await call(m, p, who, m === "POST" ? { confirmSpend: true } : undefined);
      expect(r.status, `${m} ${p}`).toBe(404);
    }
    expect(meta()).toHaveLength(0);
    expect(adsLog.touched).toBe(0);
  });

  it("answers 404 when ENABLE_AUTOMATION is off, even with ENABLE_AD_CREATION on", async () => {
    flags(false, true);
    expect((await call("GET", `${A}/config`)).status).toBe(404);
    expect(meta()).toHaveLength(0);
  });

  it("is ADMIN only: no token 401, EDITOR 403, ADMIN 200", async () => {
    expect((await call("GET", `${A}/config`, null)).status).toBe(401);
    expect((await call("GET", `${A}/config`, "EDITOR")).status).toBe(403);
    const ok = await call("GET", `${A}/config`);
    expect(ok.status).toBe(200);
    expect(ok.data.supportedObjectives).toEqual(["OUTCOME_TRAFFIC", "OUTCOME_AWARENESS", "OUTCOME_ENGAGEMENT"]);
    expect(ok.data.limits).toEqual({ imageMaxBytes: 30 * 1024 * 1024, videoMaxBytes: 1024 * 1024 * 1024, chunkBytes: 8 * 1024 * 1024 });
  });

  it("leaves the existing Automation endpoints unchanged (EDITOR still has them)", async () => {
    const r = await call("GET", "/api/automation/config", "EDITOR");
    expect(r.status).toBe(200);
    expect(r.data.instagram.adsConfigured).toBe(true);
  });
});

/* ------------------------------------------------------------- build */

describe("POST /build — ad set → creative → ad, all PAUSED", () => {
  it("creates all three PAUSED with Instagram-only placements, and logs the ids", async () => {
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(201);
    expect(r.data).toMatchObject({ adsetId: "7001", creativeId: "7002", adId: "7003", status: "PAUSED", campaignStatus: "PAUSED" });

    const [adset] = posts("/act_222/adsets");
    expect(adset!.form).toMatchObject({ campaign_id: "601", status: "PAUSED", optimization_goal: "LINK_CLICKS", billing_event: "IMPRESSIONS", destination_type: "WEBSITE" });
    expect(adset!.form.daily_budget).toBeUndefined(); // the campaign has its own budget
    expect(JSON.parse(adset!.form.targeting!)).toEqual({
      geo_locations: { countries: ["IN"] },
      age_min: 18,
      age_max: 35,
      publisher_platforms: ["instagram"],
      instagram_positions: ["stream", "reels"],
      targeting_automation: { advantage_audience: 0 },
    });

    const spec = JSON.parse(posts("/act_222/adcreatives")[0]!.form.object_story_spec!);
    expect(spec).toEqual({
      page_id: "333",
      instagram_user_id: "444",
      link_data: {
        image_hash: "abc123hash",
        link: "https://kagzso.com/",
        message: "Automate your outreach with Kagzso.",
        name: "Try Kagzso",
        call_to_action: { type: "LEARN_MORE", value: { link: "https://kagzso.com/" } },
      },
    });
    expect(posts("/act_222/ads")[0]!.form).toMatchObject({ adset_id: "7001", creative: JSON.stringify({ creative_id: "7002" }), status: "PAUSED" });

    // nothing was ever set to ACTIVE, nothing deleted
    expect(statusWrites().every((c) => c.form.status === "PAUSED")).toBe(true);
    expect(meta().some((c) => c.method === "DELETE")).toBe(false);

    expect(adsLog.rows).toHaveLength(1);
    expect(adsLog.rows[0]).toMatchObject({ adName: "Reel ad", campaignId: "601", adsetId: "7001", creativeId: "7002", adId: "7003", status: "created_paused", format: "image", createdByEmail: "admin@test" });
  });

  it("budget: refused when the campaign has its own; required when it doesn't; sent in cents when given", async () => {
    let r = await call("POST", `${A}/build`, "ADMIN", BUILD({ dailyBudget: 10 }));
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/campaign has its own budget/);
    r = await call("POST", `${A}/build`, "ADMIN", BUILD({ campaignId: "604", optimizationGoal: "POST_ENGAGEMENT", dailyBudget: 10 })); // lifetime budget counts too
    expect(r.status).toBe(400);
    r = await call("POST", `${A}/build`, "ADMIN", BUILD({ campaignId: "603" }));
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/no budget of its own/);
    expect(posts("/act_222/adsets")).toHaveLength(0);

    r = await call("POST", `${A}/build`, "ADMIN", BUILD({ campaignId: "603", dailyBudget: 12.5 }));
    expect(r.status).toBe(201);
    expect(posts("/act_222/adsets")[0]!.form).toMatchObject({ daily_budget: "1250", bid_strategy: "LOWEST_COST_WITHOUT_CAP", status: "PAUSED" });
  });

  it("refuses Leads campaigns (409, with the reason) and campaigns from another ad account (404) before creating anything", async () => {
    let r = await call("POST", `${A}/build`, "ADMIN", BUILD({ campaignId: "602" }));
    expect(r.status).toBe(409);
    expect(r.data.code).toBe("objective_not_supported");
    expect(r.data.error).toMatch(/Instant Form/);
    r = await call("POST", `${A}/build`, "ADMIN", BUILD({ campaignId: "699" }));
    expect(r.status).toBe(404);
    expect(meta().filter((c) => c.method === "POST")).toHaveLength(0);
    expect(adsLog.rows).toHaveLength(0);
  });

  it("validates every input before Meta is called", async () => {
    const bad: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ positions: [] }, {}],
      [{ ageMin: 40, ageMax: 30 }, {}],
      [{ countries: ["India"] }, {}],
      [{ optimizationGoal: "THRUPLAY", billingEvent: "IMPRESSIONS", campaignId: "604" }, {}], // ThruPlay needs a video
      [{ billingEvent: "THRUPLAY" }, {}], // not a billing event for link clicks
      [{ endTime: new Date(Date.now() + 3_600_000).toISOString() }, {}], // < 24 h
      [{}, { link: "http://kagzso.com" }],
      [{}, { format: "carousel" }], // one card
      [{}, { format: "video" }], // an image in a video ad
      [{}, { callToAction: "BUY_NOW_PLEASE" }],
      [{}, { primaryText: "x".repeat(2201) }],
    ];
    for (const [a, c] of bad) {
      const r = await call("POST", `${A}/build`, "ADMIN", BUILD(a, c));
      expect(r.status, JSON.stringify([a, c])).toBe(400);
    }
    expect(meta().filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("a failed creative leaves the ad set PAUSED, logs it orphaned_paused and names it — nothing is deleted", async () => {
    override = (c) =>
      c.method === "POST" && c.url.endsWith("/act_222/adcreatives")
        ? json({ error: { code: 100, message: "Invalid parameter", error_user_msg: "The image's aspect ratio isn't supported for this placement." } }, 400)
        : undefined;
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/1:1 or 4:5 for Feed and 9:16 for Stories/);
    expect(r.data.error).toMatch(/Already created and left PAUSED \(nothing spends\): ad set 7001/);
    expect(r.data.details).toMatchObject({ created: { adsetId: "7001" } });
    expect(posts("/act_222/ads")).toHaveLength(0);
    expect(meta().some((c) => c.method === "DELETE")).toBe(false);
    expect(adsLog.rows[0]).toMatchObject({ status: "orphaned_paused", failedStep: "creative", adsetId: "7001", creativeId: null });
  });

  it("a failed ad step names both the ad set and the creative", async () => {
    override = (c) => (c.method === "POST" && c.url.endsWith("/act_222/ads") ? json({ error: { code: 100, message: "No payment method on this account" } }, 400) : undefined);
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/no usable payment method/);
    expect(r.data.error).toMatch(/ad set 7001, creative 7002/);
    expect(adsLog.rows[0]).toMatchObject({ status: "orphaned_paused", failedStep: "ad", adsetId: "7001", creativeId: "7002", adId: null });
  });

  it("a failed first step is logged as failed (nothing was made)", async () => {
    override = (c) => (c.method === "POST" && c.url.endsWith("/act_222/adsets") ? json({ error: { code: 100, message: "Invalid targeting" } }, 400) : undefined);
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(400);
    expect(r.data.error).not.toMatch(/Already created/);
    expect(adsLog.rows[0]).toMatchObject({ status: "failed", failedStep: "adset" });
  });

  it("a video ad uses the video's preferred cover image; a carousel mixes images and videos", async () => {
    let r = await call("POST", `${A}/build`, "ADMIN", BUILD({ campaignId: "604", optimizationGoal: "THRUPLAY", billingEvent: "THRUPLAY" }, { format: "video", media: [{ kind: "video", videoId: "8001" }] }));
    expect(r.status).toBe(201);
    expect(posts("/act_222/adsets")[0]!.form.destination_type).toBe("ON_VIDEO");
    let spec = JSON.parse(posts("/act_222/adcreatives")[0]!.form.object_story_spec!);
    expect(spec.video_data).toMatchObject({ video_id: "8001", image_url: "https://scontent.example/thumb-b.jpg", title: "Try Kagzso" });

    calls = [];
    r = await call("POST", `${A}/build`, "ADMIN", BUILD({}, { format: "carousel", media: [{ kind: "image", hash: "abc123hash" }, { kind: "video", videoId: "8001" }] }));
    expect(r.status).toBe(201);
    spec = JSON.parse(posts("/act_222/adcreatives")[0]!.form.object_story_spec!);
    expect(spec.instagram_user_id).toBe("444");
    expect(spec.link_data.child_attachments).toEqual([
      expect.objectContaining({ image_hash: "abc123hash" }),
      expect.objectContaining({ video_id: "8001", picture: "https://scontent.example/thumb-b.jpg" }),
    ]);
    expect(spec.link_data.multi_share_end_card).toBe(false);
  });

  it("answers 503 (what to run) without migration 0043, before anything is created on Meta", async () => {
    adsLog.missing = true;
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(503);
    expect(r.data.code).toBe("needs_migration");
    expect(meta().filter((c) => c.method === "POST")).toHaveLength(0);
  });
});

/* ------------------------------------------------------------- separate steps */

describe("separate endpoints (ad set, creative, ad)", () => {
  it("chain through one buildId into one log row", async () => {
    const s = await call("POST", `${A}/adsets`, "ADMIN", ADSET());
    expect(s.status).toBe(201);
    const c = await call("POST", `${A}/creatives`, "ADMIN", { ...CREATIVE(), buildId: s.data.buildId });
    expect(c.status).toBe(201);
    const a = await call("POST", A, "ADMIN", { name: "Ad 1", adsetId: s.data.adsetId, creativeId: c.data.creativeId, buildId: s.data.buildId });
    expect(a.status).toBe(201);
    expect(a.data).toMatchObject({ adId: "7003", status: "PAUSED" });
    expect(adsLog.rows).toHaveLength(1);
    expect(adsLog.rows[0]).toMatchObject({ adsetId: "7001", creativeId: "7002", adId: "7003", status: "created_paused" });
  });
});

/* ------------------------------------------------------------- publish */

describe("POST /:adId/publish", () => {
  const made = async () => (await call("POST", `${A}/build`, "ADMIN", BUILD())).data.adId as string;

  it("refuses without confirmSpend: true, and changes nothing", async () => {
    const adId = await made();
    calls = [];
    for (const body of [{}, { confirmSpend: false }, { confirmSpend: "yes" }]) {
      const r = await call("POST", `${A}/${adId}/publish`, "ADMIN", body);
      expect(r.status).toBe(400);
    }
    expect(statusWrites()).toHaveLength(0);
  });

  it("turns on the ad, then its ad set — never the campaign — and says the campaign is still paused", async () => {
    const adId = await made();
    calls = [];
    const r = await call("POST", `${A}/${adId}/publish`, "ADMIN", { confirmSpend: true });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ adId: "7003", adsetId: "7001", status: "ACTIVE", campaignStatus: "PAUSED" });
    expect(r.data.note).toMatch(/Resume the campaign/);
    expect(statusWrites().map((c) => [new URL(c.url).pathname, c.form.status])).toEqual([
      ["/v24.0/7003", "ACTIVE"],
      ["/v24.0/7001", "ACTIVE"],
    ]);
    expect(adsLog.rows[0]).toMatchObject({ status: "published", publishedByEmail: "admin@test" });
  });

  it("only publishes ads made on this page", async () => {
    const r = await call("POST", `${A}/9999/publish`, "ADMIN", { confirmSpend: true });
    expect(r.status).toBe(404);
    expect(statusWrites()).toHaveLength(0);
  });

  it("a failed ad set step is reported and logged publish_failed", async () => {
    const adId = await made();
    override = (c) => (c.method === "POST" && c.url.endsWith("/v24.0/7001") ? json({ error: { code: 100, message: "Payment method required" } }, 400) : undefined);
    const r = await call("POST", `${A}/${adId}/publish`, "ADMIN", { confirmSpend: true });
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/ad set 7001 couldn't be turned on, so nothing is delivering yet/);
    expect(adsLog.rows[0]).toMatchObject({ status: "publish_failed", failedStep: "publish" });
  });
});

/* ------------------------------------------------------------- list */

describe("GET / — ads made here", () => {
  it("shows live status, rejected state and Meta's reasons", async () => {
    await call("POST", `${A}/build`, "ADMIN", BUILD());
    const r = await call("GET", A);
    expect(r.status).toBe(200);
    expect(r.data.total).toBe(1);
    expect(r.data.items[0]).toMatchObject({ adName: "Reel ad", adId: "7003", status: "created_paused" });
    expect(r.data.items[0].live).toMatchObject({ effectiveStatus: "DISAPPROVED", reviewState: "rejected" });
    expect(r.data.items[0].live.feedback).toEqual(["Unacceptable business practices: Ads can't promote deceptive practices."]);
  });

  it("still lists the log when Meta can't be reached", async () => {
    await call("POST", `${A}/build`, "ADMIN", BUILD());
    override = (c) => (new URL(c.url).searchParams.get("ids") ? json({ error: { code: 2, message: "Service temporarily unavailable" } }, 503) : undefined);
    const r = await call("GET", A);
    expect(r.status).toBe(200);
    expect(r.data.items[0].live).toBeNull();
    expect(r.data.liveError).toMatch(/Meta had a problem/);
  });
});

/* ------------------------------------------------------------- uploads */

const JPG = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i < 3 ? [0xff, 0xd8, 0xff][i]! : i % 251));
const MP4 = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i >= 4 && i < 8 ? "ftyp".charCodeAt(i - 4) : (i * 7) % 256));

describe("image upload", () => {
  it("takes pieces in order, then sends one file to /adimages and returns its hash; the temp file is gone", async () => {
    const bytes = JPG(25);
    const s = await call("POST", `${A}/media/image`, "ADMIN", { fileName: "photo.jpg", fileSize: 25, mimeType: "image/jpeg" });
    expect(s.status).toBe(201);
    const id = s.data.uploadId as string;

    const outOfOrder = await call("PUT", `${A}/media/${id}/chunk?offset=10`, "ADMIN", undefined, { bytes: bytes.subarray(10) });
    expect(outOfOrder.status).toBe(409);
    const p1 = await call("PUT", `${A}/media/${id}/chunk?offset=0`, "ADMIN", undefined, { bytes: bytes.subarray(0, 10) });
    expect(p1.data).toEqual({ done: false, received: 10 });
    expect(posts("/adimages")).toHaveLength(0);
    const p2 = await call("PUT", `${A}/media/${id}/chunk?offset=10`, "ADMIN", undefined, { bytes: bytes.subarray(10) });
    expect(p2.status).toBe(200);
    expect(p2.data).toMatchObject({ done: true, kind: "image", hash: "abc123hash" });

    const sent = posts("/adimages");
    expect(sent).toHaveLength(1);
    const file = sent[0]!.multipart!.get("filename") as File;
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
    expect(sent[0]!.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
    expect(sent[0]!.url).not.toContain(SECRET);
    const left = await readdir(join(tmpdir(), "kagzso-ad-uploads")).catch(() => []);
    expect(left.filter((f) => f.startsWith(id))).toEqual([]);
  });

  it("refuses wrong types, too-large files, fake images and other users' uploads", async () => {
    expect((await call("POST", `${A}/media/image`, "ADMIN", { fileName: "a.gif", fileSize: 10, mimeType: "image/gif" })).status).toBe(400);
    expect((await call("POST", `${A}/media/image`, "ADMIN", { fileName: "a.jpg", fileSize: 31 * 1024 * 1024, mimeType: "image/jpeg" })).status).toBe(400);
    expect((await call("POST", `${A}/media/video`, "ADMIN", { fileName: "a.avi", fileSize: 10, mimeType: "video/x-msvideo" })).status).toBe(400);
    expect((await call("POST", `${A}/media/video`, "ADMIN", { fileName: "a.mp4", fileSize: 1025 * 1024 * 1024, mimeType: "video/mp4" })).status).toBe(400);

    const s = await call("POST", `${A}/media/image`, "ADMIN", { fileName: "fake.jpg", fileSize: 8, mimeType: "image/jpeg" });
    const other = await call("PUT", `${A}/media/${s.data.uploadId}/chunk?offset=0`, "ADMIN", undefined, { bytes: JPG(8), user: userSeq + 1000 });
    expect(other.status).toBe(404);
    const fake = await call("PUT", `${A}/media/${s.data.uploadId}/chunk?offset=0`, "ADMIN", undefined, { bytes: new TextEncoder().encode("GIF89a!!") });
    expect(fake.status).toBe(400);
    expect(fake.data.error).toMatch(/isn't a real JPG/);
    expect(posts("/adimages")).toHaveLength(0);
  });
});

describe("video upload", () => {
  it("relays the pieces in the ranges Meta asks for, finishes, then reports processing state", async () => {
    const bytes = MP4(20);
    const s = await call("POST", `${A}/media/video`, "ADMIN", { fileName: "reel.mp4", fileSize: 20, mimeType: "video/mp4" });
    expect(s.status).toBe(201);
    expect(s.data.videoId).toBe("8001");
    const id = s.data.uploadId as string;

    // browser pieces of 10 bytes; fake Meta wants 7-byte ranges
    const p1 = await call("PUT", `${A}/media/${id}/chunk?offset=0`, "ADMIN", undefined, { bytes: bytes.subarray(0, 10) });
    expect(p1.data).toEqual({ done: false, received: 10 });
    const p2 = await call("PUT", `${A}/media/${id}/chunk?offset=10`, "ADMIN", undefined, { bytes: bytes.subarray(10) });
    expect(p2.data).toMatchObject({ done: true, kind: "video", videoId: "8001" });

    const phases = posts("/act_222/advideos").map((c) => c.multipart!.get("upload_phase"));
    expect(phases).toEqual(["start", "transfer", "transfer", "transfer", "finish"]);
    const transfers = posts("/act_222/advideos").filter((c) => c.multipart!.get("upload_phase") === "transfer");
    const sent = await Promise.all(transfers.map(async (c) => [Number(c.multipart!.get("start_offset")), new Uint8Array(await (c.multipart!.get("video_file_chunk") as Blob).arrayBuffer())] as const));
    expect(sent.map(([o]) => o)).toEqual([0, 7, 14]);
    expect(Uint8Array.from(sent.flatMap(([, b]) => [...b]))).toEqual(bytes);
    expect(transfers.every((c) => new URL(c.url).host === "graph-video.facebook.com")).toBe(true);

    const st = await call("GET", `${A}/media/video/8001/status`);
    expect(st.data).toMatchObject({ videoId: "8001", state: "ready", progress: 100 });
  });
});

/* ------------------------------------------------------------- readiness */

describe("GET /readiness", () => {
  it("is ready when the token, Page, Instagram account and ad account line up", async () => {
    const r = await call("GET", `${A}/readiness`);
    expect(r.status).toBe(200);
    expect(r.data.ready).toBe(true);
    expect(r.data.account).toEqual({ name: "kagzso", currency: "USD" });
    expect(r.data.checks.map((c: any) => [c.id, c.state])).toEqual([
      ["ads", "ok"],
      ["payment", "ok"],
      ["permission", "ok"],
      ["identity", "ok"],
      ["ig_ad_account", "ok"],
      ["page_ad_account", "ok"],
    ]);
  });

  it("is not ready without ads_management, or when the Page is linked to another Instagram account", async () => {
    permissions = [{ permission: "ads_read", status: "granted" }, { permission: "ads_management", status: "declined" }];
    let r = await call("GET", `${A}/readiness?refresh=1`);
    expect(r.data.ready).toBe(false);
    expect(r.data.checks.find((c: any) => c.id === "permission")).toMatchObject({ state: "fail" });

    permissions = [{ permission: "ads_management", status: "granted" }];
    pageIg = "555";
    r = await call("GET", `${A}/readiness?refresh=1`);
    expect(r.data.ready).toBe(false);
    expect(r.data.checks.find((c: any) => c.id === "identity").message).toMatch(/linked to Instagram account 555, not 444/);
  });
});

/* ------------------------------------------------------------- secrets */

describe("secrets", () => {
  it("never puts the token in a response body or a log line, even when Meta echoes it back", async () => {
    override = (c) =>
      c.method === "POST" && c.url.endsWith("/act_222/adsets")
        ? json({ error: { code: 100, message: `Bad request for access_token=${SECRET} (Bearer ${SECRET})` } }, 400)
        : undefined;
    await call("POST", `${A}/build`, "ADMIN", BUILD());
    for (const b of bodies) expect(b).not.toContain(SECRET);
    for (const l of logLines) expect(l).not.toContain(SECRET);
    for (const row of adsLog.rows) expect(JSON.stringify(row)).not.toContain(SECRET);
  });
});
