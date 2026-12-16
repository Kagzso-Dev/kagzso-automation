import { describe, expect, it } from "vitest";
import { adGroupBlock, campaignStateOf, endDateOf, endDateTime, fromMicros, googleReviewStateOf, networkOf, objectiveOf, policyLines, runDays, startDateTime, toMicros } from "../src/domain/automation/googleAdsRules.js";
import { toGoogleError } from "../src/services/automation/googleAds.js";

// Google Ads rules (pure): money ↔ micros, run days, campaign time fields, review states, what the Campaigns
// table says (objective, network, end date, state), error translation.

describe("money and dates", () => {
  it("rounds to whole cents in micros", () => {
    expect(toMicros(10)).toBe("10000000");
    expect(toMicros(12.345)).toBe("12350000");
    expect(toMicros(0.1 + 0.2)).toBe("300000");
    expect(fromMicros("1500000")).toBe(1.5);
    expect(fromMicros(undefined)).toBeNull();
  });

  it("counts start and end days; uses Google's whole-day time fields", () => {
    expect(runDays("2027-01-01", "2027-01-01")).toBe(1);
    expect(runDays("2027-01-01", "2027-01-10")).toBe(10);
    expect(startDateTime("2027-01-01")).toBe("2027-01-01 00:00:00");
    expect(endDateTime("2027-01-10")).toBe("2027-01-10 23:59:59");
  });
});

describe("the Campaigns table", () => {
  it("objective comes from the bidding type; anything else is Other, never a guess", () => {
    const table = { TARGET_SPEND: "Website traffic", MAXIMIZE_CONVERSIONS: "Conversions", TARGET_CPA: "Conversions", MAXIMIZE_CONVERSION_VALUE: "Conversion value", TARGET_ROAS: "Conversion value", TARGET_IMPRESSION_SHARE: "Visibility" };
    for (const [bidding, objective] of Object.entries(table)) expect(objectiveOf(bidding), bidding).toBe(objective);
    for (const other of ["MANUAL_CPC", "MANUAL_CPM", "PERCENT_CPC", "COMMISSION", "UNKNOWN", "SOMETHING_NEW", "constructor", "", null]) expect(objectiveOf(other), String(other)).toBe("Other");
  });
  it("network: a Search campaign's own switches, else the campaign type", () => {
    expect(networkOf("SEARCH", { targetGoogleSearch: true, targetSearchNetwork: false, targetContentNetwork: false })).toBe("Google Search");
    expect(networkOf("SEARCH", { targetGoogleSearch: true, targetSearchNetwork: true, targetContentNetwork: true })).toBe("Google Search + Search partners + Display");
    expect(networkOf("SEARCH", undefined)).toBeNull();
    expect(networkOf("PERFORMANCE_MAX", undefined)).toBe("Performance Max");
    expect(networkOf("SOMETHING_NEW", undefined)).toBe("Other");
    expect(networkOf(null, undefined)).toBeNull();
  });
  it("end date and state: the last day still counts; Google's 2037 date means none", () => {
    expect(endDateOf("2027-01-31 23:59:59")).toBe("2027-01-31");
    for (const none of ["2037-12-30 23:59:59", "", undefined, null]) expect(endDateOf(none)).toBeNull();
    expect(campaignStateOf("ENABLED", "2026-12-15", "2026-12-15")).toBe("active");
    expect(campaignStateOf("ENABLED", "2026-12-14", "2026-12-15")).toBe("ended");
    expect(campaignStateOf("PAUSED", null, "2026-12-15")).toBe("paused");
    expect(campaignStateOf("REMOVED", null, "2026-12-15")).toBe("ended");
    expect(campaignStateOf("UNKNOWN", null, "2026-12-15")).toBe("other");
    expect(adGroupBlock({ channel: "SEARCH", state: "paused", endDate: "2027-01-31" })).toBeNull();
  });
});

describe("review state", () => {
  it("maps ad status + policy summary", () => {
    expect(googleReviewStateOf({ adStatus: "ENABLED", approvalStatus: "DISAPPROVED" })).toBe("rejected");
    expect(googleReviewStateOf({ adStatus: "ENABLED", reviewStatus: "REVIEW_IN_PROGRESS" })).toBe("in_review");
    expect(googleReviewStateOf({ adStatus: "PAUSED", approvalStatus: "APPROVED" })).toBe("paused");
    expect(googleReviewStateOf({ adStatus: "ENABLED", campaignStatus: "PAUSED", approvalStatus: "APPROVED" })).toBe("paused");
    expect(googleReviewStateOf({ adStatus: "ENABLED", campaignStatus: "ENABLED", approvalStatus: "APPROVED_LIMITED" })).toBe("limited");
    expect(googleReviewStateOf({ adStatus: "ENABLED", campaignStatus: "ENABLED", approvalStatus: "APPROVED" })).toBe("active");
    expect(googleReviewStateOf({ adStatus: "REMOVED" })).toBe("archived");
    expect(policyLines([{ topic: "TRADEMARKS_IN_AD_TEXT", type: "LIMITED" }, { nope: 1 }])).toEqual(["Trademarks in ad text (limited)"]);
  });
});

describe("Google errors", () => {
  const failure = (kind: string, value: string, message = "msg") => ({ error: { details: [{ errors: [{ errorCode: { [kind]: value }, message }] }] } });
  it("explains the common refusals, never as a 401", () => {
    expect(toGoogleError(403, failure("authorizationError", "DEVELOPER_TOKEN_NOT_APPROVED")).code).toBe("developer_token_test_only");
    expect(toGoogleError(403, failure("authorizationError", "USER_PERMISSION_DENIED")).message).toMatch(/GOOGLE_ADS_LOGIN_CUSTOMER_ID/);
    const auth = toGoogleError(401, failure("authenticationError", "OAUTH_TOKEN_EXPIRED"));
    expect(auth.status).toBe(502);
    expect(auth.code).toBe("token_invalid");
    expect(toGoogleError(429, failure("quotaError", "RESOURCE_EXHAUSTED")).code).toBe("rate_limited");
    expect(toGoogleError(400, failure("policyFindingError", "POLICY_FINDING")).code).toBe("policy");
    expect(toGoogleError(500, {}).code).toBe("upstream_error");
  });
  it("account numbers in Google's text are hidden", () => {
    for (const [status, kind, value] of [[400, "requestError", "INVALID_INPUT"], [403, "authorizationError", "SOMETHING"], [403, "authorizationError", "USER_PERMISSION_DENIED"]] as const) {
      const { message } = toGoogleError(status, failure(kind, value, "Customer 123-456-7890 (1234567890) can't do this."));
      expect(message, value).not.toMatch(/123-?456-?7890/);
    }
  });
});
