import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { automation, gAdsLog } from "./fakePrismaGoogleAds.js";

// /api/automation/google-ads (ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS, migration 0045): Search campaigns.
//   - either flag off: EVERY endpoint answers 404, signed in or not; nothing reaches Google or the database
//   - ADMIN only (no token 401, EDITOR 403); the other Automation routes are unaffected
//   - "Create campaign" = one atomic googleAds:mutate (checked with validateOnly first): budget → Search campaign (PAUSED,
//     Maximize clicks, end date, EU declaration) → locations / languages / negatives → ad group (PAUSED) → responsive
//     search ad (PAUSED) → keywords. A refusal means nothing was made.
//   - "Add ad group" = the same for one ad group in an existing Search campaign (PAUSED); refused for ended, no-end-date
//     and non-Search campaigns
//   - publish turns on ad + ad group in one atomic request, NEVER the campaign; needs confirmSpend when the campaign is
//     already running; only builds made here
//   - Pause / Resume logged in automation_campaign_actions as platform "google"
//   - readiness: refresh token, developer token (test-only), account (manager / not enabled), billing, access
//   - Settings → Google Ads credentials only with ENABLE_AUTOMATION_CREDENTIAL_SETTINGS; secrets never returned
//   - secrets and access tokens never in a response body or a log line
// Google is a fake behind fetch (OAuth + Google Ads REST); Prisma is an in-memory fake. Nothing here proves real
// Google behaviour: see the real-account checklist.

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaGoogleAds.js")).db }));

const DEV = "DEV-TOKEN-SECRET-ffff6666";
const CLIENT_SECRET = "GOCSPX-client-secret-gggg7777";
const REFRESH = "1//refresh-token-secret-hhhh8888xxxxxxxxxxxx";
const ACCESS = "ya29.fake-access-token-iiii9999";
const ENV: Record<string, string> = {
  GOOGLE_ADS_DEVELOPER_TOKEN: DEV,
  GOOGLE_ADS_CLIENT_ID: "123-abc.apps.googleusercontent.com",
  GOOGLE_ADS_CLIENT_SECRET: CLIENT_SECRET,
  GOOGLE_ADS_REFRESH_TOKEN: REFRESH,
  GOOGLE_ADS_CUSTOMER_ID: "123-456-7890",
};
const FLAGS = ["ENABLE_AUTOMATION", "ENABLE_GOOGLE_ADS", "ENABLE_AUTOMATION_CREDENTIAL_SETTINGS", "GOOGLE_ADS_LOGIN_CUSTOMER_ID", "GOOGLE_ADS_API_VERSION"];
const saved: Record<string, string | undefined> = {};
for (const k of [...Object.keys(ENV), ...FLAGS]) saved[k] = process.env[k];
const flags = (automationOn: boolean, googleOn: boolean) => {
  process.env.ENABLE_AUTOMATION = automationOn ? "true" : "false";
  process.env.ENABLE_GOOGLE_ADS = googleOn ? "true" : "false";
};

/* ------------------------------------------------------------- fake Google */

type Call = { url: string; method: string; json: any; form: Record<string, string>; headers: Headers };
let calls: Call[] = [];
let override: ((c: Call) => Response | undefined) | null = null;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
let customer: Record<string, unknown>;
/** The campaigns on the account, as Google answers them. */
let campaigns: any[];
const CAMPAIGN = (over: Record<string, unknown> = {}) => ({
  campaign: {
    id: "222",
    name: "Search · Kagzso",
    status: "PAUSED",
    advertisingChannelType: "SEARCH",
    biddingStrategyType: "TARGET_SPEND",
    networkSettings: { targetGoogleSearch: true, targetSearchNetwork: false, targetContentNetwork: false },
    endDateTime: "2036-01-31 23:59:59",
    ...over,
  },
  campaignBudget: { amountMicros: "500000000" },
});
let oauth: "ok" | "invalid_grant" = "ok";
const googleFailure = (status: number, kind: string, value: string, message: string, extra: Record<string, unknown> = {}) =>
  json(
    {
      error: {
        code: status,
        message: "Request contains an invalid argument.",
        status: "INVALID_ARGUMENT",
        details: [{ "@type": "type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure", errors: [{ errorCode: { [kind]: value }, message, ...extra }], requestId: "req-1" }],
      },
    },
    status,
  );

const RESULT_KEY: Record<string, [string, string]> = {
  campaignBudgetOperation: ["campaignBudgetResult", "campaignBudgets/111"],
  campaignOperation: ["campaignResult", "campaigns/222"],
  campaignCriterionOperation: ["campaignCriterionResult", "campaignCriteria/222~9"],
  adGroupOperation: ["adGroupResult", "adGroups/333"],
  adGroupAdOperation: ["adGroupAdResult", "adGroupAds/333~444"],
  adGroupCriterionOperation: ["adGroupCriterionResult", "adGroupCriteria/333~8"],
};

function googleAnswer(c: Call): Response {
  const u = new URL(c.url);
  if (u.host === "oauth2.googleapis.com" && u.pathname === "/token")
    return oauth === "ok" ? json({ access_token: ACCESS, expires_in: 3599, token_type: "Bearer" }) : json({ error: "invalid_grant", error_description: `Bad Request ${REFRESH}` }, 400);
  if (u.host !== "googleads.googleapis.com") return json({ error: "unexpected host" }, 500);
  const p = u.pathname;
  if (p === "/v26/customers:listAccessibleCustomers") return json({ resourceNames: ["customers/1234567890"] });
  if (p === "/v26/geoTargetConstants:suggest")
    return json({ geoTargetConstantSuggestions: [{ geoTargetConstant: { resourceName: "geoTargetConstants/2356", name: "India", canonicalName: "India", targetType: "Country", countryCode: "IN" } }] });
  if (p === "/v26/customers/1234567890/googleAds:search") {
    const q: string = c.json?.query ?? "";
    if (q.includes("FROM customer")) return json({ results: [{ customer }] });
    if (q.includes("FROM billing_setup")) return json({ results: [{ billingSetup: { id: "1", status: "APPROVED" } }] });
    if (q.includes("FROM ad_group_ad"))
      return json({
        results: [
          {
            adGroupAd: { ad: { id: "444" }, status: "ENABLED", policySummary: { approvalStatus: "DISAPPROVED", reviewStatus: "REVIEWED", policyTopicEntries: [{ topic: "DESTINATION_NOT_WORKING", type: "PROHIBITED" }] } },
            campaign: { status: "ENABLED" },
          },
        ],
      });
    if (q.includes("FROM campaign") && q.includes("segments.date")) return json({ results: [{ campaign: { id: "222" }, metrics: { costMicros: "125500000", impressions: "900", clicks: "30", conversions: 2 } }] });
    if (q.includes("FROM campaign")) {
      const one = /WHERE campaign\.id = (\d+)$/.exec(q)?.[1];
      return json({ results: campaigns.filter((c) => !one || c.campaign.id === one) });
    }
  }
  if (p === "/v26/customers/1234567890/googleAds:mutate") {
    if (c.json?.validateOnly) return json({});
    const ops: any[] = c.json?.mutateOperations ?? [];
    return json({
      mutateOperationResponses: ops.map((op) => {
        const [k] = Object.keys(op);
        const [rk, rn] = RESULT_KEY[k!]!;
        return { [rk]: { resourceName: `customers/1234567890/${rn}` } };
      }),
    });
  }
  return json({ error: { message: `unexpected Google call ${c.method} ${p}` } }, 500);
}

const realFetch = globalThis.fetch;
const google = () => calls.filter((c) => !c.url.startsWith("http://127.0.0.1"));
const mutates = () => google().filter((c) => c.url.endsWith(":mutate"));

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

const A = "/api/automation/google-ads";

beforeAll(async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
      const b = init?.body;
      let parsed: any = null;
      let form: Record<string, string> = {};
      if (typeof b === "string") {
        try {
          parsed = JSON.parse(b);
        } catch {
          form = Object.fromEntries(new URLSearchParams(b));
        }
      }
      const c: Call = { url, method: init?.method ?? "GET", headers: new Headers(init?.headers), json: parsed, form };
      calls.push(c);
      return override?.(c) ?? googleAnswer(c);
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
  Object.assign(process.env, ENV);
  delete process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
  delete process.env.GOOGLE_ADS_API_VERSION;
  process.env.ENABLE_AUTOMATION_CREDENTIAL_SETTINGS = "false";
  flags(true, true);
  gAdsLog.reset();
  automation.reset();
  calls = [];
  override = null;
  oauth = "ok";
  campaigns = [CAMPAIGN()];
  customer = { id: "1234567890", descriptiveName: "Kagzso", currencyCode: "INR", timeZone: "Asia/Calcutta", status: "ENABLED", manager: false, testAccount: false };
  (await import("../src/services/automation/googleAds.js")).resetGoogleAdsState();
  (await import("../src/domain/googleAdsCredentials.js")).forgetCachedGoogleAdsCredentials();
});

const date = (daysFromNow: number) => new Date(Date.now() + daysFromNow * 86_400_000).toISOString().slice(0, 10);
const BUILD = (over: { campaign?: Record<string, unknown>; ad?: Record<string, unknown>; [k: string]: unknown } = {}) => {
  const { campaign, ad, ...rest } = over;
  return {
    adName: "Kagzso search ad",
    campaign: { name: "Search · Kagzso", dailyBudget: 1000, startDate: date(2), endDate: date(11), locations: ["geoTargetConstants/2356"], languages: ["languageConstants/1000"], ...campaign },
    adGroupName: "Outreach automation",
    keywords: [
      { text: "email automation", matchType: "PHRASE" },
      { text: "whatsapp marketing tool", matchType: "BROAD" },
    ],
    negativeKeywords: [{ text: "free", matchType: "BROAD" }],
    ad: {
      headlines: ["Automate Your Outreach", "Email + WhatsApp + Calls", "Try Kagzso Today"],
      descriptions: ["One place for email, WhatsApp and AI calls.", "Start in minutes. No credit card needed."],
      finalUrl: "https://kagzso.com/",
      path1: "outreach",
      ...ad,
    },
    ...rest,
  };
};

describe("flags and roles", () => {
  it("answers 404 for every endpoint when ENABLE_GOOGLE_ADS is off — even signed out — and touches nothing", async () => {
    flags(true, false);
    for (const [m, p, who] of [
      ["GET", `${A}/config`, "ADMIN"],
      ["GET", `${A}/readiness`, null],
      ["GET", `${A}/campaigns`, "ADMIN"],
      ["POST", `${A}/build`, "ADMIN"],
      ["GET", `${A}/credentials`, "ADMIN"],
    ] as const) {
      expect((await call(m, p, who, m === "POST" ? {} : undefined)).status, `${m} ${p}`).toBe(404);
    }
    expect(google()).toHaveLength(0);
    expect(gAdsLog.touched).toBe(0);
  });

  it("answers 404 when ENABLE_AUTOMATION is off", async () => {
    flags(false, true);
    expect((await call("GET", `${A}/config`)).status).toBe(404);
  });

  it("is ADMIN only; config lists the v1 limits; the other Automation routes are unaffected", async () => {
    expect((await call("GET", `${A}/config`, null)).status).toBe(401);
    expect((await call("GET", `${A}/config`, "EDITOR")).status).toBe(403);
    const ok = await call("GET", `${A}/config`);
    expect(ok.status).toBe(200);
    expect(ok.data).toMatchObject({ matchTypes: ["BROAD", "PHRASE", "EXACT"], warnDaily: { USD: 50, INR: 4000 }, credentialSettings: false, rsa: { headlinesMin: 3, headlineChars: 30, descriptionChars: 90 } });
    expect((await call("GET", "/api/automation/config", "EDITOR")).status).toBe(200);
    expect((await call("GET", "/api/automation/meta-ads/config")).status).toBe(404);
  });
});

describe("POST /build — one atomic request, everything PAUSED", () => {
  it("checks with validateOnly, then creates the same operations; headers carry the tokens; ids are logged", async () => {
    const body = BUILD();
    const r = await call("POST", `${A}/build`, "ADMIN", body);
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    expect(r.data).toMatchObject({ budgetId: "111", campaignId: "222", adGroupId: "333", adId: "444", status: "PAUSED" });

    const [check, create] = mutates();
    expect(check!.json.validateOnly).toBe(true);
    expect(create!.json.validateOnly).toBeUndefined();
    expect(create!.json.mutateOperations).toEqual(check!.json.mutateOperations);
    expect(create!.headers.get("developer-token")).toBe(DEV);
    expect(create!.headers.get("authorization")).toBe(`Bearer ${ACCESS}`);
    expect(create!.headers.get("login-customer-id")).toBeNull();

    const ops: any[] = create!.json.mutateOperations;
    expect(ops.map((o) => Object.keys(o)[0])).toEqual([
      "campaignBudgetOperation",
      "campaignOperation",
      "campaignCriterionOperation",
      "campaignCriterionOperation",
      "campaignCriterionOperation",
      "adGroupOperation",
      "adGroupAdOperation",
      "adGroupCriterionOperation",
      "adGroupCriterionOperation",
    ]);
    expect(ops[0].campaignBudgetOperation.create).toMatchObject({ resourceName: "customers/1234567890/campaignBudgets/-1", amountMicros: "1000000000", deliveryMethod: "STANDARD", explicitlyShared: false });
    expect(ops[1].campaignOperation.create).toEqual({
      resourceName: "customers/1234567890/campaigns/-2",
      name: "Search · Kagzso",
      status: "PAUSED",
      advertisingChannelType: "SEARCH",
      campaignBudget: "customers/1234567890/campaignBudgets/-1",
      targetSpend: {},
      networkSettings: { targetGoogleSearch: true, targetSearchNetwork: false, targetPartnerSearchNetwork: false, targetContentNetwork: false },
      startDateTime: `${body.campaign.startDate} 00:00:00`,
      endDateTime: `${body.campaign.endDate} 23:59:59`,
      containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
    });
    expect(ops[2].campaignCriterionOperation.create).toEqual({ campaign: "customers/1234567890/campaigns/-2", location: { geoTargetConstant: "geoTargetConstants/2356" } });
    expect(ops[3].campaignCriterionOperation.create.language).toEqual({ languageConstant: "languageConstants/1000" });
    expect(ops[4].campaignCriterionOperation.create).toMatchObject({ negative: true, keyword: { text: "free", matchType: "BROAD" } });
    expect(ops[5].adGroupOperation.create).toMatchObject({ status: "PAUSED", type: "SEARCH_STANDARD", name: "Outreach automation" });
    expect(ops[6].adGroupAdOperation.create).toMatchObject({
      status: "PAUSED",
      ad: { finalUrls: ["https://kagzso.com/"], responsiveSearchAd: { headlines: [{ text: "Automate Your Outreach" }, { text: "Email + WhatsApp + Calls" }, { text: "Try Kagzso Today" }], path1: "outreach" } },
    });
    expect(ops[7].adGroupCriterionOperation.create).toEqual({ adGroup: "customers/1234567890/adGroups/-3", status: "ENABLED", keyword: { text: "email automation", matchType: "PHRASE" } });

    expect(gAdsLog.rows[0]).toMatchObject({ status: "created_paused", customerId: "1234567890", campaignId: "222", budgetId: "111", adGroupId: "333", adId: "444", keywordCount: 2, dailyBudget: 1000, currency: "INR" });
  });

  it("a max CPC caps Maximize clicks; a manager login id is sent; the API version can be changed", async () => {
    process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID = "999-888-7777";
    process.env.GOOGLE_ADS_API_VERSION = "v26";
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD({ campaign: { maxCpc: 25.5 } }));
    expect(r.status).toBe(201);
    expect(mutates()[1]!.json.mutateOperations[1].campaignOperation.create.targetSpend).toEqual({ cpcBidCeilingMicros: "25500000" });
    expect(mutates()[1]!.headers.get("login-customer-id")).toBe("9998887777");
  });

  it("validates before Google is called", async () => {
    for (const [body, needle] of [
      [BUILD({ campaign: { endDate: undefined } }), "end date"],
      [BUILD({ campaign: { endDate: date(-3), startDate: undefined } }), "in the past"],
      [BUILD({ campaign: { startDate: date(5), endDate: date(3) } }), "before the start"],
      [BUILD({ campaign: { locations: [] } }), "location"],
      [BUILD({ ad: { headlines: ["One", "Two"] } }), "at least 3 headline"],
      [BUILD({ ad: { headlines: ["A headline that is far too long for Google", "B", "C"] } }), "30 characters"],
      [BUILD({ ad: { finalUrl: "http://kagzso.com" } }), "https://"],
      [BUILD({ keywords: [{ text: "best tool!", matchType: "EXACT" }] }), "can't contain"],
      [BUILD({ keywords: [] }), "at least one keyword"],
    ] as const) {
      const r = await call("POST", `${A}/build`, "ADMIN", body);
      expect(r.status, needle).toBe(400);
      expect(JSON.stringify(r.data), needle).toContain(needle);
    }
    expect(mutates()).toHaveLength(0);
    expect(gAdsLog.rows).toHaveLength(0);
  });

  it("a refusal at the check step: nothing is created, the log says failed at check", async () => {
    override = (c) =>
      c.url.endsWith(":mutate") && c.json?.validateOnly
        ? googleFailure(400, "policyFindingError", "POLICY_FINDING", "The resource has been disapproved since the policy summary includes policy topics of type PROHIBITED.")
        : undefined;
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/ad policies flagged this ad/);
    expect(r.data.error).toMatch(/Nothing was created in Google Ads/);
    expect(mutates()).toHaveLength(1); // the real create never ran
    expect(gAdsLog.rows[0]).toMatchObject({ status: "failed", failedStep: "check", errorCode: "policy" });
  });

  it("Google's field errors are passed on with the field; budget hints are added", async () => {
    override = (c) =>
      c.url.endsWith(":mutate") ? googleFailure(400, "campaignBudgetError", "NON_MULTIPLE_OF_MINIMUM_CURRENCY_UNIT", "Budget amount must be a multiple of the minimum unit.", { location: { fieldPathElements: [{ fieldName: "operations" }, { fieldName: "amount_micros" }] } }) : undefined;
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/^Google didn't accept the budget\. Google Ads rejected the request: Budget amount must be a multiple of the minimum unit\. \(field: operations\.amount_micros\)/);
  });

  it("a test-only developer token on a real account is explained (readiness and build)", async () => {
    override = (c) => (c.url.endsWith(":search") ? googleFailure(403, "authorizationError", "DEVELOPER_TOKEN_NOT_APPROVED", "The developer token is only approved for use with test accounts.") : undefined);
    const ready = await call("GET", `${A}/readiness`);
    expect(ready.data.ready).toBe(false);
    expect(ready.data.checks.find((c: any) => c.label === "Developer token")).toMatchObject({ state: "fail" });
    expect(JSON.stringify(ready.data)).toMatch(/test-only: it works with Google Ads test accounts only/);
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(502);
    expect(mutates()).toHaveLength(0);
  });

  it("refuses a manager account before anything is created", async () => {
    customer = { ...customer, manager: true };
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(409);
    expect(mutates()).toHaveLength(0);
  });

  it("answers 503 without migration 0045, before anything is sent to Google's mutate", async () => {
    gAdsLog.missing = true;
    const r = await call("POST", `${A}/build`, "ADMIN", BUILD());
    expect(r.status).toBe(503);
    expect(r.data.error).toMatch(/0045_automation_google_ads_log/);
    expect(mutates()).toHaveLength(0);
  });
});

describe("publish", () => {
  it("paused campaign: turns on ad + ad group in ONE request and never the campaign; only builds made here; once", async () => {
    const built = await call("POST", `${A}/build`, "ADMIN", BUILD());
    const id = built.data.buildId;
    expect((await call("POST", `${A}/builds/00000000-0000-4000-8000-000000000000/publish`, "ADMIN", { confirmSpend: true })).status).toBe(404);
    calls = [];
    const r = await call("POST", `${A}/builds/${id}/publish`, "ADMIN", {});
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ status: "ENABLED", campaignRunning: false });
    expect(mutates()).toHaveLength(1);
    expect(mutates()[0]!.json.mutateOperations).toEqual([
      { adGroupAdOperation: { update: { resourceName: "customers/1234567890/adGroupAds/333~444", status: "ENABLED" }, updateMask: "status" } },
      { adGroupOperation: { update: { resourceName: "customers/1234567890/adGroups/333", status: "ENABLED" }, updateMask: "status" } },
    ]);
    expect(gAdsLog.rows[0]).toMatchObject({ status: "published", publishedByEmail: "admin@test" });
    expect((await call("POST", `${A}/builds/${id}/publish`, "ADMIN", { confirmSpend: true })).status).toBe(409);
  });

  it.each([{}, { confirmSpend: false }, { confirmSpend: true }])("never enables a paused campaign, whatever is sent (%o)", async (body) => {
    const built = await call("POST", `${A}/build`, "ADMIN", BUILD());
    calls = [];
    expect((await call("POST", `${A}/builds/${built.data.buildId}/publish`, "ADMIN", body)).status).toBe(200);
    const sent = mutates().flatMap((m) => m.json.mutateOperations as Record<string, unknown>[]);
    expect(sent.flatMap((op) => Object.keys(op))).toEqual(["adGroupAdOperation", "adGroupOperation"]);
    expect(JSON.stringify(sent)).not.toContain("/campaigns/");
    expect(automation.actions).toHaveLength(0); // and it isn't a Resume either
  });

  it("running campaign: refused with the warning until it is confirmed; nothing is sent to Google before that", async () => {
    const built = await call("POST", `${A}/build`, "ADMIN", BUILD());
    campaigns = [CAMPAIGN({ status: "ENABLED" })]; // resumed after the page loaded
    calls = [];
    for (const body of [{}, { confirmSpend: false }]) {
      const no = await call("POST", `${A}/builds/${built.data.buildId}/publish`, "ADMIN", body);
      expect(no.status).toBe(409);
      expect(no.data).toMatchObject({ code: "campaign_running", details: { campaignRunning: true } });
      expect(no.data.error).toMatch(/already running.*can start spending immediately/);
    }
    expect(mutates()).toHaveLength(0);
    expect(gAdsLog.rows[0]).toMatchObject({ status: "created_paused" }); // not counted as a failed publish
    const yes = await call("POST", `${A}/builds/${built.data.buildId}/publish`, "ADMIN", { confirmSpend: true });
    expect(yes.status).toBe(200);
    expect(yes.data.campaignRunning).toBe(true);
    expect(JSON.stringify(mutates()[0]!.json)).not.toContain("campaignOperation");
  });

  it("a campaign that is gone, or another account: refused, without account numbers", async () => {
    const built = await call("POST", `${A}/build`, "ADMIN", BUILD());
    for (const list of [[], [CAMPAIGN({ status: "REMOVED" })]]) {
      campaigns = list;
      expect((await call("POST", `${A}/builds/${built.data.buildId}/publish`, "ADMIN", {})).status).toBe(409);
    }
    gAdsLog.rows[0]!.customerId = "5555555555";
    const other = await call("POST", `${A}/builds/${built.data.buildId}/publish`, "ADMIN", {});
    expect(other.status).toBe(409);
    expect(other.data.error).not.toMatch(/\d{3}/);
    expect(mutates()).toHaveLength(2); // only the build
  });

  it("a refused publish turns nothing on and is logged publish_failed", async () => {
    const built = await call("POST", `${A}/build`, "ADMIN", BUILD());
    override = (c) => (c.url.endsWith(":mutate") ? googleFailure(400, "campaignError", "CANNOT_SET_DATE_TO_PAST", "The end date is in the past.") : undefined);
    const r = await call("POST", `${A}/builds/${built.data.buildId}/publish`, "ADMIN", { confirmSpend: true });
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/Nothing was turned on/);
    expect(gAdsLog.rows[0]).toMatchObject({ status: "publish_failed", failedStep: "publish" });
  });
});

describe("campaigns, pause / resume, locations, list", () => {
  it("lists campaigns with last-30-day spend; Resume is one status update, logged as google", async () => {
    const r = await call("GET", `${A}/campaigns`);
    expect(r.data.campaigns[0]).toMatchObject({ id: "222", status: "PAUSED", objective: "Website traffic", network: "Google Search", dailyBudget: 500, spend: 125.5, impressions: 900, clicks: 30, conversions: 2, canResume: true, canPause: false, endDate: "2036-01-31", addAdGroupBlocked: null });
    expect(r.data.account).toEqual({ name: "Kagzso", currency: "INR", status: "ENABLED" }); // no account number
    const res = await call("POST", `${A}/campaigns/222/resume`, "ADMIN", { name: "Search · Kagzso" });
    expect(res.status).toBe(200);
    expect(mutates()[0]!.json.mutateOperations).toEqual([{ campaignOperation: { update: { resourceName: "customers/1234567890/campaigns/222", status: "ENABLED" }, updateMask: "status" } }]);
    expect(automation.actions[0]).toMatchObject({ platform: "google", campaignId: "222", action: "resume", status: "ok" });
  });

  it("ended, no end date and other campaign types: ENDED without Pause / Resume, and why an ad group can't be added", async () => {
    campaigns = [
      CAMPAIGN({ id: "1", status: "ENABLED", endDateTime: "2025-01-31 23:59:59" }),
      CAMPAIGN({ id: "2", endDateTime: undefined }),
      CAMPAIGN({ id: "3", endDateTime: "2037-12-30 23:59:59", biddingStrategyType: "MANUAL_CPC" }),
      CAMPAIGN({ id: "4", advertisingChannelType: "PERFORMANCE_MAX", biddingStrategyType: "MAXIMIZE_CONVERSIONS" }),
    ];
    const rows = (await call("GET", `${A}/campaigns`)).data.campaigns;
    expect(rows.map((c: any) => [c.id, c.state, c.endDate, c.objective, c.network, c.canPause, c.canResume, c.addAdGroupBlocked])).toEqual([
      ["1", "ended", "2025-01-31", "Website traffic", "Google Search", false, false, "This campaign has ended."],
      ["2", "paused", null, "Website traffic", "Google Search", false, true, "This campaign has no end date. Set one in Google Ads first."],
      ["3", "paused", null, "Other", "Google Search", false, true, "This campaign has no end date. Set one in Google Ads first."],
      ["4", "paused", "2036-01-31", "Conversions", "Performance Max", false, true, "Only Search campaigns can get an ad group here."],
    ]);
  });

  it("a query Google refuses is one plain sentence: no GAQL, no account number", async () => {
    override = (c) => (c.json?.query?.includes("FROM campaign") ? googleFailure(400, "queryError", "UNRECOGNIZED_FIELD", "Unrecognized field in the query: 'campaign.nope' for customer 123-456-7890.") : undefined);
    const r = await call("GET", `${A}/campaigns`);
    expect(r.status).toBe(400);
    expect(r.data.error).toMatch(/^Google Ads couldn't answer this request\. Try again/);
    expect(JSON.stringify(r.data)).not.toMatch(/campaign\.nope|123-456-7890/);
  });

  it("suggests locations", async () => {
    const r = await call("GET", `${A}/locations?q=ind`);
    expect(r.data.results).toEqual([{ resourceName: "geoTargetConstants/2356", name: "India", type: "Country", countryCode: "IN" }]);
    expect((await call("GET", `${A}/locations?q=i`)).status).toBe(400);
  });

  it("lists ads made here with Google's policy review", async () => {
    await call("POST", `${A}/build`, "ADMIN", BUILD());
    const r = await call("GET", A);
    expect(r.data.items[0]).toMatchObject({ adId: "444", status: "created_paused", live: { reviewState: "rejected", campaignStatus: "ENABLED", feedback: ["Destination not working (prohibited)"] } });
  });
});

describe("POST /campaigns/:id/ad-groups — \"Add ad group\"", () => {
  const GROUP = (over: Record<string, unknown> = {}) => {
    const { campaign: _campaign, ...group } = BUILD();
    return { ...group, ...over };
  };

  it("one atomic request, checked first: ad group and ad PAUSED, keywords and its own negatives; no campaign or budget", async () => {
    const r = await call("POST", `${A}/campaigns/222/ad-groups`, "ADMIN", GROUP());
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    expect(r.data).toMatchObject({ campaignId: "222", adGroupId: "333", adId: "444", status: "PAUSED", endDate: "2036-01-31" });
    const [check, create] = mutates();
    expect(mutates()).toHaveLength(2);
    expect(check!.json.validateOnly).toBe(true);
    expect(create!.json.mutateOperations).toEqual(check!.json.mutateOperations);
    const ops: any[] = create!.json.mutateOperations;
    expect(ops.map((o) => Object.keys(o)[0])).toEqual(["adGroupOperation", "adGroupAdOperation", "adGroupCriterionOperation", "adGroupCriterionOperation", "adGroupCriterionOperation"]);
    expect(ops[0].adGroupOperation.create).toMatchObject({ campaign: "customers/1234567890/campaigns/222", status: "PAUSED", name: "Outreach automation" });
    expect(ops[1].adGroupAdOperation.create.status).toBe("PAUSED");
    expect(ops[4].adGroupCriterionOperation.create).toEqual({ adGroup: "customers/1234567890/adGroups/-3", negative: true, keyword: { text: "free", matchType: "BROAD" } });
    expect(gAdsLog.rows[0]).toMatchObject({ status: "created_paused", campaignId: "222", campaignName: "Search · Kagzso", adGroupId: "333", dailyBudget: 500, currency: "INR" });
  });

  it("still paused in a running campaign; publishing it then needs the confirmation", async () => {
    campaigns = [CAMPAIGN({ status: "ENABLED" })];
    const r = await call("POST", `${A}/campaigns/222/ad-groups`, "ADMIN", GROUP());
    expect(r.status).toBe(201);
    expect(mutates()[1]!.json.mutateOperations[0].adGroupOperation.create.status).toBe("PAUSED");
    expect((await call("POST", `${A}/builds/${r.data.buildId}/publish`, "ADMIN", {})).data.code).toBe("campaign_running");
  });

  it.each([
    ["ended", { endDateTime: "2025-01-31 23:59:59" }, /has ended/],
    ["without an end date", { endDateTime: undefined }, /no end date/],
    ["not a Search campaign", { advertisingChannelType: "DISPLAY" }, /Only Search campaigns/],
  ])("%s: refused before anything is created", async (_name, over, text) => {
    campaigns = [CAMPAIGN(over)];
    const r = await call("POST", `${A}/campaigns/222/ad-groups`, "ADMIN", GROUP());
    expect(r.status).toBe(409);
    expect(r.data.error).toMatch(text);
    expect(mutates()).toHaveLength(0);
    expect(gAdsLog.rows).toHaveLength(0);
  });

  it("an unknown campaign, a bad body, an editor, the switch off", async () => {
    expect((await call("POST", `${A}/campaigns/999/ad-groups`, "ADMIN", GROUP())).status).toBe(404);
    expect((await call("POST", `${A}/campaigns/222/ad-groups`, "ADMIN", GROUP({ keywords: [] }))).status).toBe(400);
    expect((await call("POST", `${A}/campaigns/222/ad-groups`, "EDITOR", GROUP())).status).toBe(403);
    flags(true, false);
    expect((await call("POST", `${A}/campaigns/222/ad-groups`, "ADMIN", GROUP())).status).toBe(404);
    expect(mutates()).toHaveLength(0);
  });
});

describe("readiness", () => {
  it("ready: sign-in, developer token, account, billing, access; policy shows as untested", async () => {
    const r = await call("GET", `${A}/readiness`);
    expect(r.data.ready).toBe(true);
    expect(Object.fromEntries(r.data.checks.map((c: any) => [c.id, c.state]))).toEqual({ oauth: "ok", developer_token: "ok", account: "ok", billing: "ok", access: "ok", policy: "untested" });
    expect(r.data.account).toMatchObject({ currency: "INR", timeZone: "Asia/Calcutta" });
  });

  it("not configured / refresh token refused (with the 7-day hint) / manager account", async () => {
    delete process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
    const none = await call("GET", `${A}/readiness?refresh=1`);
    expect(none.data.ready).toBe(false);
    expect(none.data.checks[0].message).toMatch(/GOOGLE_ADS_DEVELOPER_TOKEN/);
    expect(google()).toHaveLength(0);

    process.env.GOOGLE_ADS_DEVELOPER_TOKEN = DEV;
    oauth = "invalid_grant";
    const bad = await call("GET", `${A}/readiness?refresh=1`);
    expect(bad.data.checks.find((c: any) => c.id === "oauth")).toMatchObject({ state: "fail" });
    expect(bad.data.checks.find((c: any) => c.id === "oauth").message).toMatch(/7 days/);

    oauth = "ok";
    customer = { ...customer, manager: true };
    const mgr = await call("GET", `${A}/readiness?refresh=1`);
    expect(mgr.data.ready).toBe(false);
    expect(mgr.data.checks.find((c: any) => c.id === "account").message).toMatch(/manager account/);
  });
});

describe("Settings → Google Ads credentials", () => {
  it("404 unless ENABLE_AUTOMATION_CREDENTIAL_SETTINGS is on; saved values win; secrets are never returned", async () => {
    expect((await call("GET", `${A}/credentials`)).status).toBe(404);
    process.env.ENABLE_AUTOMATION_CREDENTIAL_SETTINGS = "true";
    const view = await call("GET", `${A}/credentials`);
    expect(view.status).toBe(200);
    expect(view.data.fields.find((f: any) => f.name === "GOOGLE_ADS_DEVELOPER_TOKEN")).toMatchObject({ secret: true, source: "environment", value: null });
    expect(view.data.fields.find((f: any) => f.name === "GOOGLE_ADS_CUSTOMER_ID")).toMatchObject({ source: "environment", value: "123-456-7890" });

    const saved = await call("PUT", `${A}/credentials`, "ADMIN", { GOOGLE_ADS_DEVELOPER_TOKEN: "SAVED-DEV-TOKEN-jjjj0000", GOOGLE_ADS_LOGIN_CUSTOMER_ID: "111-222-3333" });
    expect(saved.status).toBe(200);
    expect(JSON.stringify(saved.data)).not.toContain("SAVED-DEV-TOKEN");
    expect(saved.data.fields.find((f: any) => f.name === "GOOGLE_ADS_DEVELOPER_TOKEN")).toMatchObject({ source: "database", value: null });
    expect((await call("PUT", `${A}/credentials`, "ADMIN", { GOOGLE_ADS_CUSTOMER_ID: "12345" })).status).toBe(400);
    expect((await call("PUT", `${A}/credentials`, "EDITOR", {})).status).toBe(403);

    calls = [];
    await call("GET", `${A}/campaigns`);
    const req = google().find((c) => c.url.endsWith(":search"))!;
    expect(req.headers.get("developer-token")).toBe("SAVED-DEV-TOKEN-jjjj0000");
    expect(req.headers.get("login-customer-id")).toBe("1112223333");
    expect(bodies.join("\n")).not.toContain("SAVED-DEV-TOKEN");
  });
});

describe("secrets", () => {
  it("never puts a token or secret in a response body or a log line, even when Google echoes them", async () => {
    override = (c) => (c.url.endsWith(":mutate") ? googleFailure(400, "requestError", "INVALID_INPUT", `bad ${DEV} ${ACCESS} ${CLIENT_SECRET}`) : undefined);
    await call("POST", `${A}/build`, "ADMIN", BUILD());
    oauth = "invalid_grant";
    (await import("../src/services/automation/googleAds.js")).resetGoogleAdsState();
    await call("GET", `${A}/readiness?refresh=1`);
    const all = bodies.join("\n") + logLines.join("\n") + JSON.stringify(gAdsLog.rows);
    for (const s of [DEV, ACCESS, CLIENT_SECRET, REFRESH]) expect(all).not.toContain(s);
  });
});
