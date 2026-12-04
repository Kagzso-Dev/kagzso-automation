import { describe, expect, it } from "vitest";
import { endDateTime, fromMicros, googleReviewStateOf, policyLines, runDays, startDateTime, toMicros } from "../src/domain/automation/googleAdsRules.js";
import { toGoogleError } from "../src/services/automation/googleAds.js";

// Google Ads rules (pure): money ↔ micros, run days, campaign time fields, review states, error translation.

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
    expect(toGoogleError(403, failure("authorizationError", "USER_PERMISSION_DENIED"), "1234567890").message).toMatch(/GOOGLE_ADS_LOGIN_CUSTOMER_ID/);
    const auth = toGoogleError(401, failure("authenticationError", "OAUTH_TOKEN_EXPIRED"));
    expect(auth.status).toBe(502);
    expect(auth.code).toBe("token_invalid");
    expect(toGoogleError(429, failure("quotaError", "RESOURCE_EXHAUSTED")).code).toBe("rate_limited");
    expect(toGoogleError(400, failure("policyFindingError", "POLICY_FINDING")).code).toBe("policy");
    expect(toGoogleError(500, {}).code).toBe("upstream_error");
  });
});
