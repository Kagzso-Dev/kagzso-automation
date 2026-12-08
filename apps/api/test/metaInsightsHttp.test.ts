import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// /api/automation/meta-insights (ENABLE_AUTOMATION + ENABLE_META_ADS_PAGE + ENABLE_META_INSIGHTS): Meta Ads → Insights.
//   - any of the three switches off: EVERY endpoint answers 404, signed in or not; nothing reaches Meta or the database
//   - ADMIN only (no token 401, EDITOR 403); only GET routes (POST etc. → 404)
//   - EVERY request to Meta is a GET; the token is only ever in the Authorization header — never in a URL, a response
//     body or a log line; Meta's `paging.next` URL (which can carry a token) is never followed — the `after` cursor is
//   - answers are cached 10 minutes; refresh skips the cache at most once a minute; Meta busy → last answer, stale
//   - a rejected token says so (META_ADS_ACCESS_TOKEN); one failing breakdown doesn't affect the others
//   - WhatsApp conversations per ad: one read-only SELECT on whatsapp_inbound_messages.raw (referral), counts only
// Meta is a fake behind fetch; Prisma is the in-memory fake with a controllable $queryRaw.

const queryRaw = vi.fn();
const touched: string[] = [];
vi.mock("../src/prisma.js", async () => {
  const { db } = await import("./fakePrismaPlus.js");
  return {
    prisma: new Proxy({} as Record<string, unknown>, {
      get: (_t, p) => {
        if (p === "$queryRaw") return queryRaw;
        if (typeof p === "string" && !p.startsWith("$") && p !== "then") touched.push(p);
        return (db as Record<string, unknown>)[p as string];
      },
    }),
  };
});

const SECRET = "META-INSIGHTS-SECRET-ffff6666";
const ENV: Record<string, string> = { META_ADS_ACCESS_TOKEN: SECRET, META_AD_ACCOUNT_ID: "222", AUTOMATION_META_GRAPH_VERSION: "v24.0" };
const FLAGS = ["ENABLE_AUTOMATION", "ENABLE_META_ADS_PAGE", "ENABLE_META_INSIGHTS", "ENABLE_AUTOMATION_CREDENTIAL_SETTINGS"];
const saved: Record<string, string | undefined> = {};
for (const k of [...Object.keys(ENV), ...FLAGS]) saved[k] = process.env[k];
const flags = (automation: boolean, metaPage: boolean, insights: boolean) => {
  process.env.ENABLE_AUTOMATION = String(automation);
  process.env.ENABLE_META_ADS_PAGE = String(metaPage);
  process.env.ENABLE_META_INSIGHTS = String(insights);
  process.env.ENABLE_AUTOMATION_CREDENTIAL_SETTINGS = "false";
};

/* ------------------------------------------------------------- fake Meta */

type Call = { url: string; method: string; headers: Headers; body: unknown };
let calls: Call[] = [];
const allCalls: Call[] = [];
let override: ((c: Call) => Response | undefined) | null = null;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const CONV = "onsite_conversion.messaging_conversation_started_7d";
const NEXT_WITH_TOKEN = `https://graph.facebook.com/v24.0/act_222/insights?access_token=${SECRET}&after=C1`;

const TOTAL = {
  impressions: "1432",
  reach: "1100",
  frequency: "1.301818",
  clicks: "13",
  inline_link_clicks: "9",
  spend: "86.35",
  cpc: "6.642308",
  ctr: "0.907821",
  cpm: "60.300279",
  actions: [
    { action_type: "link_click", value: "9" },
    { action_type: CONV, value: "4" },
  ],
  date_start: "2026-12-01",
  date_stop: "2026-12-04",
};

function metaAnswer(c: Call): Response {
  const u = new URL(c.url);
  const p = u.pathname;
  const q = (k: string) => u.searchParams.get(k);
  if (u.host !== "graph.facebook.com") return json({ error: "unexpected host" }, 500);
  if (p === "/v24.0/act_222") return json({ id: "act_222", name: "kagzso", currency: "INR", timezone_name: "Asia/Kolkata", account_status: 1 });
  if (p === "/v24.0/act_222/insights" && q("breakdowns") === "age,gender")
    return json({
      data: [
        { age: "25-34", gender: "male", impressions: "600", clicks: "6", spend: "40" },
        { age: "25-34", gender: "female", impressions: "300", clicks: "3", spend: "20" },
        { age: "18-24", gender: "unknown", impressions: "50", clicks: "0", spend: "2" },
      ],
    });
  if (p === "/v24.0/act_222/insights" && q("breakdowns") === "region") return json({ error: { message: "Region breakdown not available with these actions", code: 100 } }, 400);
  if (p === "/v24.0/act_222/insights" && q("breakdowns") === "publisher_platform,platform_position")
    return json({ data: [{ publisher_platform: "instagram", platform_position: "instagram_reels", impressions: "900", clicks: "8", spend: "50" }] });
  if (p === "/v24.0/act_222/insights" && q("breakdowns") === "device_platform")
    return json({ data: [{ device_platform: "mobile_app", impressions: "1400", clicks: "13", spend: "86.35" }] });
  if (p === "/v24.0/act_222/insights" && q("level") === "ad")
    return json({ data: [{ ad_id: "7003", impressions: "1000", clicks: "10", spend: "60", actions: [{ action_type: CONV, value: "3" }] }] });
  if (p === "/v24.0/act_222/insights" && q("level") === "campaign") return json({ data: [{ campaign_id: "601", impressions: "1432", clicks: "13", spend: "86.35" }] });
  if (p === "/v24.0/act_222/insights" && q("time_increment") === "1") {
    if (q("after") === "C1")
      return json({ data: [{ date_start: "2026-12-03", impressions: "732", clicks: "7", spend: "46.35" }], paging: { cursors: { before: "C1", after: "C2" } } });
    return json({ data: [{ date_start: "2026-12-01", impressions: "700", clicks: "6", spend: "40" }], paging: { cursors: { before: "C0", after: "C1" }, next: NEXT_WITH_TOKEN } });
  }
  if (p === "/v24.0/act_222/insights") return json({ data: [TOTAL] });
  if (p === "/v24.0/act_222/campaigns") return json({ data: [{ id: "601", name: "WhatsApp leads", status: "ACTIVE", effective_status: "ACTIVE", created_time: "2026-11-30T10:00:00+0530", stop_time: "2026-12-31T00:00:00+0530" }] });
  if (p === "/v24.0/act_222/ads")
    return json({
      data: [
        {
          id: "7003",
          name: "Made in Ads Manager",
          status: "ACTIVE",
          effective_status: "DISAPPROVED",
          created_time: "2026-12-01T09:00:00+0530",
          campaign_id: "601",
          adset_id: "7001",
          campaign: { name: "WhatsApp leads", id: "601" },
          adset: { name: "IN 18-35", end_time: "2026-12-31T00:00:00+0530", id: "7001" },
          ad_review_feedback: { global: { ADULT_CONTENT: "Ads can't show adult content." } },
          issues_info: [{ error_message: "Payment method declined" }],
        },
        { id: "7004", name: "No delivery yet", status: "PAUSED", effective_status: "PAUSED", created_time: "2026-12-02T09:00:00+0530", campaign_id: "601", adset_id: "7001" },
      ],
    });
  if (p === "/v24.0/7003" && q("fields") === "account_id") return json({ account_id: "222", id: "7003" });
  if (p === "/v24.0/9999" && q("fields") === "account_id") return json({ account_id: "555", id: "9999" });
  if (p === "/v24.0/7003/insights") return json({ data: [{ ...TOTAL, spend: "60", impressions: "1000" }] });
  return json({ error: { message: `unexpected Meta call ${c.method} ${p}` } }, 500);
}

const realFetch = globalThis.fetch;

/* ------------------------------------------------------------- server + auth */

let server: Server;
let base = "";
let userSeq = 0;
type Who = "ADMIN" | "EDITOR";
const auth = (who: Who | null): Record<string, string> =>
  who ? { Authorization: `Bearer ${jwt.sign({ sub: `u-${who}-${userSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!)}` } : {};
const bodies: string[] = [];
const logLines: string[] = [];

async function call(path: string, who: Who | null = "ADMIN", method = "GET") {
  const res = await realFetch(`${base}${path}`, { method, headers: auth(who) });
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

const A = "/api/automation/meta-insights";
const ENDPOINTS = [`${A}/config`, `${A}/overview?range=7d`, `${A}/breakdowns?by=age_gender&range=7d`, `${A}/entities?level=ad&range=7d`, `${A}/whatsapp-leads?range=7d`];

beforeAll(async () => {
  Object.assign(process.env, ENV);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
      const c: Call = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body };
      calls.push(c);
      allCalls.push(c);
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
  // Across EVERY test: only GETs reached Meta, with no body, the token in the header only and never in a URL;
  // Meta's `next` URL was never requested; the token is in no response and no log line.
  expect(allCalls.length).toBeGreaterThan(0);
  for (const c of allCalls) {
    expect(c.method, c.url).toBe("GET");
    expect(c.body ?? undefined).toBeUndefined();
    expect(c.url).not.toContain(SECRET);
    expect(c.url).not.toContain("access_token");
    expect(c.headers.get("authorization")).toBe(`Bearer ${SECRET}`);
  }
  expect(allCalls.some((c) => c.url === NEXT_WITH_TOKEN)).toBe(false);
  for (const b of bodies) expect(b).not.toContain(SECRET);
  for (const l of logLines) expect(l).not.toContain(SECRET);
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
  flags(true, true, true);
  Object.assign(process.env, ENV);
  calls = [];
  override = null;
  touched.length = 0;
  queryRaw.mockReset();
  queryRaw.mockResolvedValue([]);
  (await import("../src/services/automation/metaInsights.js")).resetMetaInsightsState();
});

/* ------------------------------------------------------------- switches + roles */

describe("switches and roles", () => {
  for (const [label, f] of [
    ["ENABLE_META_INSIGHTS off", [true, true, false]],
    ["ENABLE_META_ADS_PAGE off", [true, false, true]],
    ["ENABLE_AUTOMATION off", [false, true, true]],
  ] as const) {
    it(`${label}: every endpoint answers 404 — even signed out — and touches nothing`, async () => {
      flags(f[0], f[1], f[2]);
      for (const path of ENDPOINTS) {
        expect((await call(path, "ADMIN")).status, path).toBe(404);
        expect((await call(path, null)).status, path).toBe(404);
      }
      expect(calls).toHaveLength(0);
      expect(queryRaw).not.toHaveBeenCalled();
      expect(touched).toHaveLength(0);
    });
  }

  it("ADMIN only: no token 401, EDITOR 403", async () => {
    expect((await call(`${A}/config`, null)).status).toBe(401);
    expect((await call(`${A}/overview?range=7d`, "EDITOR")).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("has no write routes: POST / PUT / DELETE answer 404 and reach nothing", async () => {
    for (const m of ["POST", "PUT", "DELETE", "PATCH"]) expect((await call(`${A}/overview?range=7d`, "ADMIN", m)).status, m).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it("the existing Meta Ads page routes are unaffected by this switch", async () => {
    flags(true, true, false);
    // The Meta Ads page's own config still answers (its own router, its own switch).
    expect((await call("/api/automation/meta-ads/config")).status).toBe(200);
  });

  it("config says on, with the range limit", async () => {
    const r = await call(`${A}/config`);
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ enabled: true, maxRangeDays: 90, cacheMinutes: 10 });
    expect(calls).toHaveLength(0);
  });
});

/* ------------------------------------------------------------- overview */

describe("overview", () => {
  it("KPIs, account currency, conversations and cost per conversation; daily points follow the cursor and fill gaps", async () => {
    const r = await call(`${A}/overview?range=7d`);
    expect(r.status).toBe(200);
    expect(r.data.account).toMatchObject({ id: "act_222", currency: "INR", timezone: "Asia/Kolkata" });
    expect(r.data.totals).toMatchObject({ spend: 86.35, impressions: 1432, reach: 1100, frequency: 1.3, clicks: 13, linkClicks: 9, ctr: 0.91, conversations: 4, costPerConversation: 21.59 });
    expect(r.data.range).toMatchObject({ key: "7d", since: "2026-12-01", until: "2026-12-04" });
    expect(r.data.daily.map((d: any) => [d.date, d.metrics.spend])).toEqual([
      ["2026-12-01", 40],
      ["2026-12-02", 0],
      ["2026-12-03", 46.35],
      ["2026-12-04", 0],
    ]);
    expect(r.data.stale).toBe(false);
    // Presets go to Meta as date_preset; the second daily page came from the `after` cursor.
    const daily = calls.filter((c) => new URL(c.url).searchParams.get("time_increment") === "1");
    expect(daily.map((c) => new URL(c.url).searchParams.get("after"))).toEqual([null, "C1"]);
    expect(new URL(daily[0]!.url).searchParams.get("date_preset")).toBe("last_7d");
  });

  it("custom range goes as time_range; more than 90 days, reversed or future dates are refused before Meta", async () => {
    const ok = await call(`${A}/overview?range=custom&since=2026-11-01&until=2026-11-30`);
    expect(ok.status).toBe(200);
    expect(JSON.parse(new URL(calls.find((c) => c.url.includes("/insights"))!.url).searchParams.get("time_range")!)).toEqual({ since: "2026-11-01", until: "2026-11-30" });
    calls = [];
    for (const qs of ["since=2026-01-01&until=2026-11-30", "since=2026-11-30&until=2026-11-01", "since=2026-11-01", "since=2099-01-01&until=2099-01-02", "since=2026-13-45&until=2026-13-46"]) {
      expect((await call(`${A}/overview?range=custom&${qs}`)).status, qs).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  it("only this ad: insights come from the ad itself; an id from another ad account is refused", async () => {
    const r = await call(`${A}/overview?range=7d&id=7003`);
    expect(r.status).toBe(200);
    expect(r.data.totals).toMatchObject({ spend: 60, impressions: 1000 });
    expect(calls.some((c) => new URL(c.url).pathname === "/v24.0/7003/insights")).toBe(true);
    const other = await call(`${A}/overview?range=7d&id=9999`);
    expect(other.status).toBe(404);
    expect(other.data.code).toBe("not_in_account");
    expect(calls.some((c) => new URL(c.url).pathname === "/v24.0/9999/insights")).toBe(false);
  });

  it("no delivery: totals null and no daily points", async () => {
    override = (c) => (new URL(c.url).pathname === "/v24.0/act_222/insights" ? json({ data: [] }) : undefined);
    const r = await call(`${A}/overview?range=today`);
    expect(r.status).toBe(200);
    expect(r.data.totals).toBeNull();
    expect(r.data.daily).toEqual([]);
  });

  it("a rejected token says so, naming META_ADS_ACCESS_TOKEN (and never 401, which would sign the user out)", async () => {
    override = () => json({ error: { message: `Error validating access token: Session has expired ${SECRET}`, code: 190, error_subcode: 463 } }, 400);
    const r = await call(`${A}/overview?range=7d`);
    expect(r.status).toBe(502);
    expect(r.data.code).toBe("token_invalid");
    expect(r.data.error).toContain("META_ADS_ACCESS_TOKEN");
  });

  it("not connected: a clear 409, nothing sent", async () => {
    delete process.env.META_ADS_ACCESS_TOKEN;
    const r = await call(`${A}/overview?range=7d`);
    expect(r.status).toBe(409);
    expect(r.data.code).toBe("not_connected");
    expect(calls).toHaveLength(0);
  });
});

/* ------------------------------------------------------------- cache + rate limits */

describe("cache and Meta rate limits", () => {
  it("the same question within 10 minutes is answered from the cache; refresh skips it at most once a minute", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await call(`${A}/overview?range=30d`);
      const first = calls.length;
      expect(first).toBeGreaterThan(0);
      const again = await call(`${A}/overview?range=30d`);
      expect(calls.length).toBe(first);
      expect(again.data.cachedAt).toBe(new Date(now).toISOString());
      // Refresh right away: still the cache (at most once a minute).
      await call(`${A}/overview?range=30d&refresh=1`);
      expect(calls.length).toBe(first);
      // 61 s later: refresh reads Meta again.
      clock.mockReturnValue(now + 61_000);
      await call(`${A}/overview?range=30d&refresh=1`);
      expect(calls.length).toBeGreaterThan(first);
      // 11 minutes after that, the cache has expired.
      const before = calls.length;
      clock.mockReturnValue(now + 61_000 + 11 * 60_000);
      await call(`${A}/overview?range=30d`);
      expect(calls.length).toBeGreaterThan(before);
    } finally {
      clock.mockRestore();
    }
  });

  it("Meta rate limit: the last answer is shown, marked stale; with nothing cached, a 429 with the wait", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await call(`${A}/breakdowns?by=device&range=7d`);
      clock.mockReturnValue(now + 11 * 60_000);
      override = () => json({ error: { message: "User request limit reached", code: 17 } }, 400);
      const r = await call(`${A}/breakdowns?by=device&range=7d`);
      expect(r.status).toBe(200);
      expect(r.data.stale).toBe(true);
      expect(r.data.staleReason).toMatch(/rate limit/);
      expect(r.data.rows[0]).toMatchObject({ label: "Mobile app" });
      const none = await call(`${A}/breakdowns?by=placement&range=7d`);
      expect(none.status).toBe(429);
      expect(none.data.code).toBe("rate_limited");
    } finally {
      clock.mockRestore();
    }
  });
});

/* ------------------------------------------------------------- breakdowns */

describe("breakdowns", () => {
  it("age × gender, placement and device are labelled; one failing breakdown doesn't affect the others", async () => {
    const ag = await call(`${A}/breakdowns?by=age_gender&range=7d`);
    expect(ag.status).toBe(200);
    expect(ag.data.rows.map((r: any) => [r.label, r.group, r.metrics.impressions])).toEqual([
      ["25-34", "Men", 600],
      ["25-34", "Women", 300],
      ["18-24", "Unknown", 50],
    ]);
    const region = await call(`${A}/breakdowns?by=region&range=7d`);
    expect(region.status).toBe(400);
    expect(region.data.error).toContain("Region breakdown not available");
    const place = await call(`${A}/breakdowns?by=placement&range=7d`);
    expect(place.status).toBe(200);
    expect(place.data.rows[0]).toMatchObject({ label: "Instagram · Reels" });
    expect((await call(`${A}/breakdowns?by=device&range=7d`)).data.rows[0].label).toBe("Mobile app");
    expect((await call(`${A}/breakdowns?by=gender&range=7d`)).status).toBe(400);
  });
});

/* ------------------------------------------------------------- entities */

describe("campaigns / ad sets / ads", () => {
  it("every ad in the account (incl. Ads Manager), with review feedback, issues, end time and its numbers", async () => {
    const r = await call(`${A}/entities?level=ad&range=7d`);
    expect(r.status).toBe(200);
    expect(r.data.metricsError).toBeNull();
    const [a, b] = r.data.entities;
    expect(a).toMatchObject({
      id: "7003",
      name: "Made in Ads Manager",
      effectiveStatus: "DISAPPROVED",
      reviewState: "rejected",
      feedback: ["ADULT_CONTENT: Ads can't show adult content."],
      issues: ["Payment method declined"],
      endTime: "2026-12-31T00:00:00+0530",
      campaignName: "WhatsApp leads",
      adsetName: "IN 18-35",
      metrics: { spend: 60, conversations: 3, costPerConversation: 20 },
    });
    expect(b).toMatchObject({ id: "7004", metrics: null, reviewState: "paused" });
  });

  it("the list still shows when its numbers fail", async () => {
    override = (c) => (new URL(c.url).pathname === "/v24.0/act_222/insights" ? json({ error: { message: "Service temporarily unavailable", code: 2 } }, 500) : undefined);
    const r = await call(`${A}/entities?level=campaign&range=7d`);
    expect(r.status).toBe(200);
    expect(r.data.entities).toHaveLength(1);
    expect(r.data.metricsError).toMatch(/Meta/);
  });

  it("follows the `after` cursor across pages, never the `next` URL", async () => {
    override = (c) => {
      const u = new URL(c.url);
      if (u.pathname !== "/v24.0/act_222/campaigns") return undefined;
      return u.searchParams.get("after") === "P2"
        ? json({ data: [{ id: "602", name: "Second page" }], paging: { cursors: { after: "P3" } } })
        : json({ data: [{ id: "601", name: "First page" }], paging: { cursors: { after: "P2" }, next: `https://graph.facebook.com/v24.0/act_222/campaigns?access_token=${SECRET}&after=P2` } });
    };
    const r = await call(`${A}/entities?level=campaign&range=7d`);
    expect(r.data.entities.map((e: any) => e.name).sort()).toEqual(["First page", "Second page"]);
    expect(calls.filter((c) => c.url.includes("/campaigns")).map((c) => new URL(c.url).searchParams.get("after"))).toEqual([null, "P2"]);
  });
});

/* ------------------------------------------------------------- WhatsApp */

describe("WhatsApp conversations per ad", () => {
  it("one read-only SELECT on the stored referral; counts only (no phone numbers or names)", async () => {
    queryRaw.mockResolvedValue([
      { adId: "7003", conversations: 2n, firstAt: new Date("2026-12-02T10:00:00Z"), lastAt: new Date("2026-12-03T10:00:00Z") },
      { adId: "not-an-id", conversations: 1n, firstAt: null, lastAt: null },
    ]);
    const r = await call(`${A}/whatsapp-leads?range=30d`);
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ available: true, ads: [{ adId: "7003", conversations: 2, firstAt: "2026-12-02T10:00:00.000Z" }] });
    expect(JSON.stringify(r.data)).not.toMatch(/phone|profileName/);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const sql = (queryRaw.mock.calls[0]![0] as string[]).join("?");
    expect(sql.trim().startsWith("SELECT")).toBe(true);
    expect(sql).toContain("whatsapp_inbound_messages");
    expect(sql).toContain("$.referral.source_id");
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP)\b/i);
    expect(touched).toHaveLength(0); // no Prisma model was touched — only the one SELECT
    expect(calls).toHaveLength(0); // Meta isn't needed for this
  });

  it("a database problem shows 'not available', never a 500", async () => {
    queryRaw.mockRejectedValue(Object.assign(new Error("Table doesn't exist"), { code: "P2010" }));
    const r = await call(`${A}/whatsapp-leads?range=today`);
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ available: false, ads: [] });
  });
});
