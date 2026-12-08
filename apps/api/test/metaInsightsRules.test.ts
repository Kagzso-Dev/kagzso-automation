import { describe, expect, it } from "vitest";
import {
  actionValue,
  breakdownRowOf,
  CONVERSATION_ACTION,
  metaDateParams,
  metricsOf,
  rangeQuery,
  sumMetrics,
  utcWindow,
} from "../src/domain/automation/metaInsightsRules.js";

// Meta Ads → Insights rules: the range a request may ask for, and Meta's rows → the page's numbers.

describe("metaInsightsRules", () => {
  it("ranges: presets map to Meta's date_preset; custom to time_range, at most 90 days", () => {
    expect(metaDateParams(rangeQuery.parse({ range: "today" }))).toEqual({ date_preset: "today" });
    expect(metaDateParams(rangeQuery.parse({}))).toEqual({ date_preset: "last_7d" });
    expect(metaDateParams(rangeQuery.parse({ range: "30d" }))).toEqual({ date_preset: "last_30d" });
    expect(metaDateParams(rangeQuery.parse({ range: "custom", since: "2026-09-02", until: "2026-11-30" }))).toEqual({
      time_range: JSON.stringify({ since: "2026-09-02", until: "2026-11-30" }),
    });
    expect(rangeQuery.safeParse({ range: "custom", since: "2026-09-01", until: "2026-11-30" }).success).toBe(false); // 91 days
    expect(rangeQuery.safeParse({ range: "custom", since: "2026-11-02", until: "2026-11-01" }).success).toBe(false);
    expect(rangeQuery.safeParse({ range: "custom", until: "2026-11-01" }).success).toBe(false);
    expect(rangeQuery.safeParse({ range: "yesterday" }).success).toBe(false);
  });

  it("conversations = the 7-day messaging action; cost per conversation = spend / conversations", () => {
    const m = metricsOf({ spend: "86.35", impressions: "1432", clicks: "13", ctr: "0.907821", actions: [{ action_type: CONVERSATION_ACTION, value: "4" }] });
    expect(m).toMatchObject({ spend: 86.35, impressions: 1432, clicks: 13, ctr: 0.91, conversations: 4, costPerConversation: 21.59, reach: null });
    expect(metricsOf({ spend: "10" }).costPerConversation).toBeNull();
    expect(actionValue([{ action_type: "link_click", value: "3" }], CONVERSATION_ACTION)).toBe(0);
    expect(actionValue("nonsense", CONVERSATION_ACTION)).toBe(0);
  });

  it("sums add counts and work rates out again; reach is never added up", () => {
    const s = sumMetrics([metricsOf({ spend: "30", impressions: "1000", clicks: "10", reach: "900" }), metricsOf({ spend: "10", impressions: "1000", clicks: "10", reach: "900" })]);
    expect(s).toMatchObject({ spend: 40, impressions: 2000, clicks: 20, cpc: 2, ctr: 1, cpm: 20, reach: null });
  });

  it("breakdown labels", () => {
    expect(breakdownRowOf("age_gender", { age: "35-44", gender: "female" })).toMatchObject({ label: "35-44", group: "Women" });
    expect(breakdownRowOf("placement", { publisher_platform: "facebook", platform_position: "feed" }).label).toBe("Facebook · Feed");
    expect(breakdownRowOf("placement", { publisher_platform: "instagram", platform_position: "something_new" }).label).toBe("Instagram · Something New");
    expect(breakdownRowOf("device", { device_platform: "desktop" }).label).toBe("Desktop");
    expect(breakdownRowOf("region", { region: "Tamil Nadu" }).label).toBe("Tamil Nadu");
  });

  it("the WhatsApp window: today, the 7 / 30 days before today, or the custom days inclusive", () => {
    const now = new Date("2026-12-08T15:00:00Z");
    expect(utcWindow(rangeQuery.parse({ range: "today" }), now)).toEqual({ from: new Date("2026-12-08T00:00:00Z"), to: new Date("2026-12-09T00:00:00Z") });
    expect(utcWindow(rangeQuery.parse({ range: "7d" }), now)).toEqual({ from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-08T00:00:00Z") });
    expect(utcWindow(rangeQuery.parse({ range: "custom", since: "2026-11-01", until: "2026-11-02" }), now)).toEqual({
      from: new Date("2026-11-01T00:00:00Z"),
      to: new Date("2026-11-03T00:00:00Z"),
    });
  });
});
