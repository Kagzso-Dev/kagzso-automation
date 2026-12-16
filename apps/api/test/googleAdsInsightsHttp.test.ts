import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// /api/automation/google-ads/insights (ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS + ENABLE_GOOGLE_ADS_INSIGHTS). READ-ONLY.
//   - any switch off: 404, signed in or not, nothing reaches Google; ADMIN only; only GET
//   - account level = Meta's overview shape (totals + a point per day); campaign / adgroup / ad = Meta's entities shape
//   - not enabled / test-only token or project / missing keys / manager / expired sign-in: a clear message, never a 500
//   - no delivery: totals null, daily empty; cached 10 min; the last answer is shown while Google is busy
//   - breakdowns (device / location / keyword) = Meta's breakdown shape; locations get their names from Google
//   - only googleAds:search is ever called; secrets never in a body or a log line
// Google is a fake behind fetch.

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaGoogleAds.js")).db }));

const ENV: Record<string, string> = {
  GOOGLE_ADS_DEVELOPER_TOKEN: "DEV-TOKEN-SECRET-ffff6666",
  GOOGLE_ADS_CLIENT_ID: "123-abc.apps.googleusercontent.com",
  GOOGLE_ADS_CLIENT_SECRET: "GOCSPX-client-secret-gggg7777",
  GOOGLE_ADS_REFRESH_TOKEN: "1//refresh-token-secret-hhhh8888xxxxxxxxxxxx",
  GOOGLE_ADS_CUSTOMER_ID: "123-456-7890",
};
const ACCESS = "ya29.fake-access-token-iiii9999";
const SWITCHES = ["ENABLE_AUTOMATION", "ENABLE_GOOGLE_ADS", "ENABLE_GOOGLE_ADS_INSIGHTS"];
const OTHER = ["ENABLE_AUTOMATION_CREDENTIAL_SETTINGS", "GOOGLE_ADS_LOGIN_CUSTOMER_ID", "GOOGLE_ADS_API_VERSION"];
const saved = Object.fromEntries([...Object.keys(ENV), ...SWITCHES, ...OTHER].map((k) => [k, process.env[k]]));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const failure = (status: number, kind: string, value: string) =>
  json({ error: { code: status, message: "The caller does not have permission", details: [{ errors: [{ errorCode: { [kind]: value }, message: "Google says no." }], requestId: "req-1" }] } }, status);

const M = { impressions: "900", clicks: "30", ctr: 0.0333333, averageCpc: 4183333.33, costMicros: "125500000", conversions: 2, costPerConversion: 62750000, conversionsFromInteractionsRate: 0.0666667 };
const ZERO = { impressions: "0", clicks: "0", costMicros: "0", conversions: 0 };

let queries: string[] = [];
let urls: string[] = [];
let delivery = true;
let customer: Record<string, unknown>;
let override: ((query: string, url: string) => Response | undefined) | null = null;

function googleAnswer(url: string, query: string): Response {
  if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: ACCESS, expires_in: 3599 });
  if (!url.endsWith("/v26/customers/1234567890/googleAds:search")) return json({ error: { message: "unexpected" } }, 500);
  if (query.includes("customer.currency_code")) return json({ results: [{ customer }] });
  if (query.startsWith("SELECT segments.date")) return json({ results: delivery ? [{ segments: { date: "2026-12-02" }, metrics: M }] : [] });
  if (query.startsWith("SELECT segments.device"))
    return json({ results: delivery ? [{ segments: { device: "DESKTOP" }, metrics: { impressions: "100", clicks: "5", costMicros: "25500000", conversions: 1 } }, { segments: { device: "MOBILE" }, metrics: { impressions: "800", clicks: "25", costMicros: "100000000", conversions: 1 } }] : [] });
  if (query.includes("FROM geographic_view")) return json({ results: delivery ? [{ segments: { geoTargetRegion: "geoTargetConstants/20462" }, metrics: M }] : [] });
  if (query.includes("FROM geo_target_constant")) return json({ results: [{ geoTargetConstant: { resourceName: "geoTargetConstants/20462", name: "Tamil Nadu" } }] });
  if (query.includes("FROM keyword_view")) return json({ results: delivery ? [{ adGroupCriterion: { keyword: { text: "email automation", matchType: "PHRASE" } }, metrics: M }] : [] });
  const row = query.includes("FROM ad_group_ad")
    ? { adGroupAd: { ad: { id: "444", responsiveSearchAd: { headlines: [{ text: "AI calls" }] } }, status: "PAUSED" }, adGroup: { id: "333", name: "Group" }, campaign: { id: "222", name: "Search", status: "PAUSED" } }
    : query.includes("FROM ad_group ")
      ? { adGroup: { id: "333", name: "Group", status: "PAUSED" }, campaign: { id: "222", name: "Search", status: "PAUSED" } }
      : { campaign: { id: "222", name: "Search", status: "PAUSED", endDateTime: "2027-01-31 23:59:59" } };
  return json({ results: [query.includes("metrics.") ? { ...row, metrics: delivery ? M : ZERO } : row] });
}

const realFetch = globalThis.fetch;
let server: Server;
let base = "";
let userSeq = 0;
const bodies: string[] = [];
const logLines: string[] = [];
const P = "/api/automation/google-ads/insights";
const RANGE = "range=custom&since=2026-12-01&until=2026-12-03";

async function call(path: string, who: "ADMIN" | "EDITOR" | null = "ADMIN", method = "GET") {
  const headers: Record<string, string> = who ? { Authorization: `Bearer ${jwt.sign({ sub: `u-${userSeq}`, email: "a@test", role: who }, process.env.JWT_ACCESS_SECRET!)}` } : {};
  const res = await realFetch(`${base}${path}`, { method, headers });
  const text = await res.text();
  bodies.push(text);
  return { status: res.status, data: JSON.parse(text) };
}

beforeAll(async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
      urls.push(url);
      const query = url.includes("oauth2") ? "" : String(JSON.parse(String(init?.body ?? "{}")).query ?? "");
      if (query) queries.push(query);
      return override?.(query, url) ?? googleAnswer(url, query);
    }),
  );
  const { logger } = await import("../src/logger.js");
  for (const level of ["info", "warn", "error", "debug"] as const) vi.spyOn(logger, level).mockImplementation(((...a: unknown[]) => logLines.push(JSON.stringify(a))) as never);
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);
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
  Object.assign(process.env, ENV);
  for (const k of SWITCHES) process.env[k] = "true";
  for (const k of OTHER) delete process.env[k];
  queries = [];
  urls = [];
  delivery = true;
  override = null;
  customer = { id: "1234567890", descriptiveName: "Kagzso", currencyCode: "INR", timeZone: "Asia/Calcutta", status: "ENABLED", manager: false, testAccount: false };
  (await import("../src/services/automation/googleAds.js")).resetGoogleAdsState();
  (await import("../src/services/automation/googleAdsInsights.js")).resetGoogleInsightsState();
  (await import("../src/domain/googleAdsCredentials.js")).forgetCachedGoogleAdsCredentials();
});

describe("switches and access", () => {
  it.each(SWITCHES)("%s off: 404 for everyone, nothing reaches Google", async (name) => {
    process.env[name] = "false";
    for (const path of [P, `${P}/config`, `${P}/breakdowns?by=device`]) for (const who of ["ADMIN", null] as const) expect((await call(path, who)).status).toBe(404);
    expect(urls).toEqual([]);
  });
  it("unset is off; the Google Ads page itself still answers", async () => {
    delete process.env.ENABLE_GOOGLE_ADS_INSIGHTS;
    expect((await call(P)).status).toBe(404);
    expect((await call("/api/automation/google-ads/config")).status).toBe(200);
  });
  it("401 without a sign-in, 403 for an editor, 404 for anything but GET", async () => {
    expect((await call(P, null)).status).toBe(401);
    expect((await call(P, "EDITOR")).status).toBe(403);
    expect((await call(`${P}/breakdowns?by=device`, "EDITOR")).status).toBe(403);
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) for (const path of [P, `${P}/breakdowns?by=device`]) expect((await call(path, "ADMIN", m)).status).toBe(404);
    expect(urls).toEqual([]);
  });
  it("config", async () => {
    expect((await call(`${P}/config`)).data).toMatchObject({ enabled: true, maxRangeDays: 90, cacheMinutes: 10 });
  });
});

describe("numbers", () => {
  it("account: totals in currency and percent, one point per day", async () => {
    const { status, data } = await call(`${P}?${RANGE}`);
    expect(status).toBe(200);
    expect(data).toMatchObject({
      account: { id: "1234567890", name: "Kagzso", currency: "INR", timezone: "Asia/Calcutta" },
      range: { key: "custom", since: "2026-12-01", until: "2026-12-03" },
      scopeId: null,
      totals: { spend: 125.5, impressions: 900, clicks: 30, ctr: 3.33, cpc: 4.18, conversions: 2, costPerConversion: 62.75, conversionRate: 6.67 },
      stale: false,
    });
    expect(data.daily.map((d: any) => [d.date, d.metrics.spend])).toEqual([["2026-12-01", 0], ["2026-12-02", 125.5], ["2026-12-03", 0]]);
  });
  it("one campaign only", async () => {
    expect((await call(`${P}?${RANGE}&campaignId=222`)).data.scopeId).toBe("222");
    expect(queries.filter((q) => q.includes("campaign.id = 222"))).toHaveLength(2);
  });
  it.each([
    ["campaign", "222", "Search"],
    ["adgroup", "333", "Group"],
    ["ad", "444", "AI calls"],
  ])("level=%s: one row each", async (level, id, name) => {
    const { status, data } = await call(`${P}?${RANGE}&level=${level}`);
    expect(status).toBe(200);
    expect(data).toMatchObject({ level, truncated: false, metricsError: null });
    expect(data.entities).toHaveLength(1);
    expect(data.entities[0]).toMatchObject({ id, name, status: "PAUSED", metrics: { spend: 125.5 } });
  });
  it("no delivery: totals null and no days; rows without numbers", async () => {
    delivery = false;
    expect((await call(`${P}?${RANGE}`)).data).toMatchObject({ totals: null, daily: [] });
    expect((await call(`${P}?${RANGE}&level=campaign`)).data.entities[0].metrics).toBeNull();
  });
  it("an empty answer from Google is empty too", async () => {
    override = (q) => (q && !q.includes("currency_code") ? json({}) : undefined);
    expect((await call(`${P}?${RANGE}`)).data).toMatchObject({ totals: null, daily: [] });
    expect((await call(`${P}?${RANGE}&level=ad`)).data.entities).toEqual([]);
  });
  it("a bad request never reaches Google", async () => {
    for (const q of ["level=keyword", "campaignId=1%20OR%201", "range=custom", "range=custom&since=2026-01-01&until=2026-06-01"]) expect((await call(`${P}?${q}`)).status).toBe(400);
    expect(urls).toEqual([]);
  });
});

describe("breakdowns", () => {
  it("device: most seen first", async () => {
    const { status, data } = await call(`${P}/breakdowns?${RANGE}&by=device`);
    expect(status).toBe(200);
    expect(data).toMatchObject({ by: "device", truncated: false, stale: false });
    expect(data.rows).toEqual([
      { label: "Mobile", group: null, metrics: { spend: 100, impressions: 800, clicks: 25, conversions: 1 } },
      { label: "Computers", group: null, metrics: { spend: 25.5, impressions: 100, clicks: 5, conversions: 1 } },
    ]);
  });
  it("location: Google's id is replaced by its name; keyword: text and match type; one campaign only", async () => {
    const place = await call(`${P}/breakdowns?${RANGE}&by=location&campaignId=222`);
    expect(place.data.rows).toEqual([{ label: "Tamil Nadu", group: null, metrics: { spend: 125.5, impressions: 900, clicks: 30, conversions: 2 } }]);
    expect((await call(`${P}/breakdowns?${RANGE}&by=keyword&campaignId=222`)).data.rows[0].label).toBe("email automation (phrase)");
    expect(queries.filter((q) => q.includes("campaign.id = 222"))).toHaveLength(2);
  });
  it("no delivery: no rows, and no names are looked up; cached like the rest", async () => {
    delivery = false;
    expect((await call(`${P}/breakdowns?${RANGE}&by=location`)).data.rows).toEqual([]);
    expect(queries.some((q) => q.includes("geo_target_constant.name"))).toBe(false);
    const n = queries.length;
    await call(`${P}/breakdowns?${RANGE}&by=location`);
    expect(queries.length).toBe(n);
  });
  it("a bad request never reaches Google; a refused query is a plain message", async () => {
    for (const q of ["", "by=age", "by=device&campaignId=1%20OR%201", "by=device&range=custom"]) expect((await call(`${P}/breakdowns?${q}`)).status).toBe(400);
    expect(urls).toEqual([]);
    override = (q) => (q.includes("geographic_view") ? failure(400, "queryError", "PROHIBITED_SEGMENT_IN_SELECT_OR_WHERE_CLAUSE") : undefined);
    const r = await call(`${P}/breakdowns?${RANGE}&by=location`);
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/^Google Ads couldn't answer this request/);
    expect((await call(`${P}/breakdowns?${RANGE}&by=device`)).status).toBe(200); // the others still work
  });
});

describe("problems: a clear message, never a 500", () => {
  const refuse = (r: () => Response) => (override = (q) => (q ? r() : undefined));
  it.each([
    ["CUSTOMER_NOT_ENABLED", 409, "account_not_enabled", /isn't enabled/],
    ["DEVELOPER_TOKEN_NOT_APPROVED", 502, "developer_token_test_only", /test-only/],
    ["CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION", 502, "developer_token_test_only", /test accounts only.*console\.cloud\.google\.com\/google\/ads-apis/],
    ["USER_PERMISSION_DENIED", 502, "permission_denied", /GOOGLE_ADS_LOGIN_CUSTOMER_ID/],
  ])("%s", async (value, status, code, text) => {
    refuse(() => failure(403, "authorizationError", value));
    for (const level of ["account", "campaign"]) {
      const r = await call(`${P}?level=${level}`);
      expect(r.status).toBe(status);
      expect(r.data.code).toBe(code);
      expect(r.data.error).toMatch(text);
    }
  });
  it("missing keys", async () => {
    delete process.env.GOOGLE_ADS_REFRESH_TOKEN;
    const r = await call(P);
    expect(r).toMatchObject({ status: 409, data: { code: "not_connected" } });
    expect(r.data.error).toContain("GOOGLE_ADS_REFRESH_TOKEN");
    expect(urls).toEqual([]);
  });
  it("an expired refresh token is not a 401 (that would sign the user out)", async () => {
    override = (_q, url) => (url.includes("oauth2") ? json({ error: "invalid_grant" }, 400) : undefined);
    expect(await call(P)).toMatchObject({ status: 502, data: { code: "token_invalid" } });
  });
  it("a manager account", async () => {
    customer.manager = true;
    expect(await call(P)).toMatchObject({ status: 409, data: { code: "manager_account" } });
  });
  it("only the numbers fail: the list still shows", async () => {
    override = (q) => (q.includes("metrics.") ? failure(400, "queryError", "BAD_FIELD_NAME") : undefined);
    const r = await call(`${P}?${RANGE}&level=campaign`);
    expect(r.status).toBe(200);
    expect(r.data.entities[0]).toMatchObject({ id: "222", metrics: null });
    expect(r.data.metricsError).toMatch(/Google Ads couldn't answer this request/);
  });
});

describe("cache", () => {
  it("a second load doesn't ask Google again; refresh doesn't either within a minute", async () => {
    await call(`${P}?${RANGE}`);
    const n = queries.length;
    await call(`${P}?${RANGE}`);
    await call(`${P}?${RANGE}&refresh=1`);
    expect(queries.length).toBe(n);
  });
  it("after a minute refresh asks again; while Google is busy the last answer is shown as old", async () => {
    await call(`${P}?${RANGE}`);
    const n = queries.length;
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now + 61_000);
    try {
      await call(`${P}?${RANGE}&refresh=1`);
      expect(queries.length).toBe(n * 2);
      clock.mockImplementation(() => now + 130_000);
      override = (q) => (q ? failure(429, "quotaError", "RESOURCE_EXHAUSTED") : undefined);
      const r = await call(`${P}?${RANGE}&refresh=1`);
      expect(r).toMatchObject({ status: 200, data: { stale: true, totals: { spend: 125.5 } } });
      expect(r.data.staleReason).toMatch(/rate limit/);
      // An account problem is never hidden behind old numbers.
      override = (q) => (q ? failure(403, "authorizationError", "CUSTOMER_NOT_ENABLED") : undefined);
      expect((await call(`${P}?${RANGE}&refresh=1`)).status).toBe(409);
    } finally {
      clock.mockRestore();
    }
  });
});

it("read-only and no secrets: only sign-in and googleAds:search with SELECTs", async () => {
  for (const level of ["account", "campaign", "adgroup", "ad"]) await call(`${P}?${RANGE}&level=${level}`);
  for (const by of ["device", "location", "keyword"]) await call(`${P}/breakdowns?${RANGE}&by=${by}`);
  expect(new Set(urls)).toEqual(new Set(["https://oauth2.googleapis.com/token", "https://googleads.googleapis.com/v26/customers/1234567890/googleAds:search"]));
  expect(queries.every((q) => q.startsWith("SELECT "))).toBe(true);
  const text = [...bodies, ...logLines].join("\n");
  for (const secret of [ENV.GOOGLE_ADS_DEVELOPER_TOKEN!, ENV.GOOGLE_ADS_CLIENT_SECRET!, ENV.GOOGLE_ADS_REFRESH_TOKEN!, ACCESS]) expect(text).not.toContain(secret);
});
