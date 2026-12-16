import { describe, expect, it } from "vitest";
import {
  breakdownGaql,
  breakdownQuery,
  breakdownRows,
  dailyGaql,
  dailyPoints,
  dateWindow,
  entityListGaql,
  entityMetricsGaql,
  entityOf,
  fractionToPercent,
  insightsQuery,
  isEmpty,
  locationNamesGaql,
  mergeEntities,
  metricsOf,
  microsToCurrency,
  todayIn,
  totalsGaql,
} from "../src/domain/automation/googleAdsInsightsRules.js";

// Google Ads → Insights: what may be asked, the GAQL for it, and micros / fractions → currency / percent.

const W = { since: "2026-12-01", until: "2026-12-07" };
const METRICS =
  "metrics.impressions, metrics.clicks, metrics.ctr, metrics.average_cpc, metrics.cost_micros, metrics.conversions, metrics.cost_per_conversion, metrics.conversions_from_interactions_rate";

describe("micros and fractions", () => {
  it("cost_micros ÷ 1,000,000, to two decimals; numbers or strings", () => {
    expect(microsToCurrency("125500000")).toBe(125.5);
    expect(microsToCurrency(1_000_000)).toBe(1);
    expect(microsToCurrency("4183333.3333")).toBe(4.18);
    expect(microsToCurrency("0")).toBe(0);
    expect(microsToCurrency(1)).toBe(0);
  });
  it("missing or unreadable is null, never 0 or NaN", () => {
    for (const v of [undefined, null, "", "abc", NaN, {}]) expect(microsToCurrency(v)).toBeNull();
    expect(fractionToPercent(undefined)).toBeNull();
  });
  it("fractions become percent", () => {
    expect(fractionToPercent(0.033333)).toBe(3.33);
    expect(fractionToPercent("0.5")).toBe(50);
  });
  it("a full row", () => {
    expect(metricsOf({ impressions: "900", clicks: "30", ctr: 0.0333333, averageCpc: 4183333.33, costMicros: "125500000", conversions: 2, costPerConversion: 62750000, conversionsFromInteractionsRate: 0.0666667 })).toEqual({
      spend: 125.5,
      impressions: 900,
      clicks: 30,
      ctr: 3.33,
      cpc: 4.18,
      conversions: 2,
      costPerConversion: 62.75,
      conversionRate: 6.67,
    });
  });
  it("nothing to divide by: rates are null, counts 0 (also for a missing row)", () => {
    const none = { spend: 0, impressions: 0, clicks: 0, ctr: null, cpc: null, conversions: 0, costPerConversion: null, conversionRate: null };
    expect(metricsOf(undefined)).toEqual(none);
    expect(metricsOf({ impressions: "0", clicks: "0", ctr: 0, averageCpc: 0, costMicros: "0", conversions: 0, costPerConversion: 0 })).toEqual(none);
    expect(isEmpty(metricsOf({}))).toBe(true);
    expect(isEmpty(metricsOf({ impressions: "1" }))).toBe(false);
  });
});

describe("date windows", () => {
  it("presets are full days up to yesterday; custom is taken as it is", () => {
    expect(dateWindow({ range: "7d" }, "2026-12-08")).toEqual(W);
    expect(dateWindow({ range: "30d" }, "2026-12-15")).toEqual({ since: "2026-11-15", until: "2026-12-14" });
    expect(dateWindow({ range: "90d" }, "2026-12-15")).toEqual({ since: "2026-09-16", until: "2026-12-14" });
    expect(dateWindow({ range: "custom", ...W }, "2026-12-15")).toEqual(W);
  });
  it("today is the ad account's day", () => {
    const now = new Date("2026-12-14T20:00:00Z");
    expect(todayIn("Asia/Kolkata", now)).toBe("2026-12-15");
    expect(todayIn("America/New_York", now)).toBe("2026-12-14");
    expect(todayIn("Not/AZone", now)).toBe("2026-12-14");
    expect(todayIn(null, now)).toBe("2026-12-14");
  });
  it("one point per day; days without delivery are zeros", () => {
    const p = dailyPoints([{ segments: { date: "2026-12-02" }, metrics: { costMicros: "2000000", impressions: "5" } }], { since: "2026-12-01", until: "2026-12-03" });
    expect(p.map((x) => [x.date, x.metrics.spend, x.metrics.impressions])).toEqual([
      ["2026-12-01", 0, 0],
      ["2026-12-02", 2, 5],
      ["2026-12-03", 0, 0],
    ]);
  });
});

describe("GAQL", () => {
  const between = "segments.date BETWEEN '2026-12-01' AND '2026-12-07'";
  it("account totals and days", () => {
    expect(totalsGaql(W)).toBe(`SELECT ${METRICS} FROM customer WHERE ${between}`);
    expect(dailyGaql(W)).toBe(`SELECT segments.date, ${METRICS} FROM customer WHERE ${between} ORDER BY segments.date`);
  });
  it("one campaign", () => {
    expect(totalsGaql(W, "222")).toBe(`SELECT ${METRICS} FROM campaign WHERE ${between} AND campaign.id = 222`);
    expect(dailyGaql(W, "222")).toBe(`SELECT segments.date, ${METRICS} FROM campaign WHERE ${between} AND campaign.id = 222 ORDER BY segments.date`);
  });
  it("each level reads its own resource, without removed ones in the list", () => {
    expect(entityListGaql("campaign")).toBe(
      "SELECT campaign.id, campaign.name, campaign.status, campaign.end_date_time FROM campaign WHERE campaign.status != 'REMOVED' ORDER BY campaign.id DESC LIMIT 2001",
    );
    expect(entityListGaql("adgroup", "222")).toContain("FROM ad_group WHERE ad_group.status != 'REMOVED' AND campaign.status != 'REMOVED' AND campaign.id = 222 ");
    expect(entityListGaql("ad")).toContain("FROM ad_group_ad WHERE ad_group_ad.status != 'REMOVED' AND ad_group.status != 'REMOVED' AND campaign.status != 'REMOVED' ");
    expect(entityMetricsGaql("campaign", W)).toBe(
      `SELECT campaign.id, campaign.name, campaign.status, campaign.end_date_time, ${METRICS} FROM campaign WHERE ${between} ORDER BY metrics.cost_micros DESC LIMIT 2001`,
    );
  });
  it("breakdowns: device, location (campaign.id selected when filtered on), keyword", () => {
    const sums = "metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions";
    expect(breakdownGaql("device", W)).toBe(`SELECT segments.device, ${sums} FROM customer WHERE ${between}`);
    expect(breakdownGaql("device", W, "222")).toBe(`SELECT segments.device, ${sums} FROM campaign WHERE ${between} AND campaign.id = 222`);
    expect(breakdownGaql("location", W, "222")).toBe(`SELECT segments.geo_target_region, campaign.id, ${sums} FROM geographic_view WHERE ${between} AND campaign.id = 222 ORDER BY metrics.impressions DESC LIMIT 2001`);
    expect(breakdownGaql("keyword", W)).toBe(`SELECT ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ${sums} FROM keyword_view WHERE ${between} ORDER BY metrics.impressions DESC LIMIT 2001`);
  });
  it("location names: only well-formed ids are asked for", () => {
    expect(locationNamesGaql(["geoTargetConstants/1", "geoTargetConstants/1", "x') OR ('1", ""])).toBe("SELECT geo_target_constant.resource_name, geo_target_constant.name FROM geo_target_constant WHERE geo_target_constant.resource_name IN ('geoTargetConstants/1')");
    expect(locationNamesGaql(["", "nope"])).toBeNull();
  });
  it("is only ever a SELECT", () => {
    const all = [...(["device", "location", "keyword"] as const).flatMap((b) => [breakdownGaql(b, W), breakdownGaql(b, W, "1")]), totalsGaql(W), dailyGaql(W), ...(["campaign", "adgroup", "ad"] as const).flatMap((l) => [entityListGaql(l), entityMetricsGaql(l, W, "1")])];
    for (const q of all) expect(q).toMatch(/^SELECT [a-z_., ]+ FROM (customer|campaign|ad_group|ad_group_ad|geographic_view|keyword_view) WHERE /);
  });
});

describe("the request", () => {
  const ok = (q: Record<string, string>) => insightsQuery.safeParse(q).success;
  it("defaults to the account, last 30 days", () => {
    expect(insightsQuery.parse({})).toMatchObject({ level: "account", range: "30d" });
  });
  it("refuses anything that could end up as GAQL", () => {
    expect(ok({ campaignId: "222" })).toBe(true);
    expect(ok({ campaignId: "222 OR campaign.id > 0" })).toBe(false);
    expect(ok({ range: "custom", since: "2026-11-01' OR", until: "2026-11-02" })).toBe(false);
    expect(ok({ level: "keyword" })).toBe(false);
    expect(ok({ range: "LAST_30_DAYS" })).toBe(false);
    expect(breakdownQuery.safeParse({ by: "device" }).success).toBe(true);
    for (const q of [{}, { by: "age" }, { by: "device", campaignId: "1 OR 1" }, { by: "device", range: "custom" }]) expect(breakdownQuery.safeParse(q).success).toBe(false);
  });
  it("custom ranges: both dates, real, in order, at most 90 days, not in the future", () => {
    const c = (since?: string, until?: string) => ok({ range: "custom", ...(since ? { since } : {}), ...(until ? { until } : {}) });
    expect(c("2026-01-01", "2026-03-31")).toBe(true); // 90 days
    expect(c("2026-01-01", "2026-04-01")).toBe(false); // 91
    expect(c("2026-01-01")).toBe(false);
    expect(c("2026-01-02", "2026-01-01")).toBe(false);
    expect(c("2026-02-30", "2026-03-02")).toBe(false);
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    expect(c(day(0), day(5))).toBe(false);
  });
});

describe("rows", () => {
  it("breakdowns: the same bar is added up, zeros are left out, most seen first", () => {
    const k = (text: string, matchType: string, impressions: string, costMicros = "0") => ({ adGroupCriterion: { keyword: { text, matchType } }, metrics: { impressions, costMicros } });
    expect(breakdownRows("keyword", [k("a", "EXACT", "1", "400000"), k("b", "BROAD", "9"), k("a", "EXACT", "2", "400000"), k("c", "EXACT", "0"), {}]).map((r) => [r.label, r.metrics.impressions, r.metrics.spend])).toEqual([["b (broad)", 9, 0], ["a (exact)", 3, 0.8]]);
    const g = (geoTargetRegion: string | undefined) => ({ segments: { geoTargetRegion }, metrics: { impressions: "1" } });
    expect(breakdownRows("location", [g("geoTargetConstants/1"), g("geoTargetConstants/2"), g(undefined)], new Map([["geoTargetConstants/1", "Kerala"]])).map((r) => [r.label, r.metrics.impressions])).toEqual([["Unknown", 2], ["Kerala", 1]]);
  });
  it("an ad without a name shows its first headline; policy review is read", () => {
    const e = entityOf("ad", {
      adGroupAd: { ad: { id: "444", responsiveSearchAd: { headlines: [{ text: "AI calls" }] } }, status: "ENABLED", policySummary: { approvalStatus: "DISAPPROVED", policyTopicEntries: [{ topic: "DESTINATION_NOT_WORKING", type: "PROHIBITED" }] } },
      adGroup: { id: "333", name: "Group" },
      campaign: { id: "222", name: "Search", status: "ENABLED" },
    });
    expect(e).toMatchObject({ id: "444", name: "AI calls", reviewState: "rejected", feedback: ["Destination not working (prohibited)"], adsetId: "333", adsetName: "Group", campaignId: "222" });
    expect(entityOf("ad", { adGroupAd: { ad: { id: "5" } } }).name).toBe("Ad 5");
  });
  it("list + numbers: biggest spend first; no delivery = null; a removed one only if it spent", () => {
    const c = (id: string, status: string) => ({ campaign: { id, name: `C${id}`, status } });
    const { entities } = mergeEntities(
      "campaign",
      [c("1", "PAUSED"), c("2", "ENABLED")],
      [
        { ...c("2", "ENABLED"), metrics: { costMicros: "5000000", impressions: "10" } },
        { ...c("8", "REMOVED"), metrics: { costMicros: "9000000", impressions: "20" } },
        { ...c("9", "REMOVED"), metrics: { costMicros: "0", impressions: "0" } },
      ],
    );
    expect(entities.map((e) => [e.id, e.metrics?.spend ?? null, e.reviewState])).toEqual([
      ["8", 9, "archived"],
      ["2", 5, "active"],
      ["1", null, "paused"],
    ]);
  });
});
