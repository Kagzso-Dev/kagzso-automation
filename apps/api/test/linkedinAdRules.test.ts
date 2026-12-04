import { describe, expect, it } from "vitest";
import {
  buildInput,
  campaignLocale,
  crossCheck,
  liReviewStateOf,
  liUnsupportedObjectiveReason,
  parsePostUrn,
  reasonLines,
  runDays,
  summarizeTargeting,
  targetingCriteriaFor,
} from "../src/domain/automation/linkedinAdRules.js";
import { explain } from "../src/services/automation/linkedinAdCreation.js";
import { AppError } from "../src/http/errors.js";

// LinkedIn ad creation rules (pure): objectives, post URNs, targeting, schedule, review states, error hints.

const DAY = 24 * 3_600_000;
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();

describe("objectives", () => {
  it("supports Brand awareness, Website visits, Engagement and Video views; explains the rest", () => {
    for (const o of ["BRAND_AWARENESS", "WEBSITE_VISIT", "ENGAGEMENT", "VIDEO_VIEW"]) expect(liUnsupportedObjectiveReason(o)).toBeNull();
    expect(liUnsupportedObjectiveReason("LEAD_GENERATION")).toMatch(/Lead Gen Form/);
    expect(liUnsupportedObjectiveReason("WEBSITE_CONVERSION")).toMatch(/conversion/);
    expect(liUnsupportedObjectiveReason("JOB_APPLICANT")).toMatch(/job post/);
    expect(liUnsupportedObjectiveReason(null)).toMatch(/Only Brand awareness/);
  });

  it("Video views needs a video when a new post is made (an existing post is taken as it is)", () => {
    const media = { kind: "image" as const, urn: "urn:li:image:abcd" };
    const post = { mode: "new" as const, commentary: "x", headline: "y", link: "https://a.co", callToAction: "LEARN_MORE" as const, media };
    expect(crossCheck("VIDEO_VIEW", post)).toMatch(/video/);
    expect(crossCheck("VIDEO_VIEW", { ...post, media: { kind: "video", urn: "urn:li:video:abcd" } })).toBeNull();
    expect(crossCheck("VIDEO_VIEW", { mode: "existing", urn: "urn:li:share:1" })).toBeNull();
    expect(crossCheck("LEAD_GENERATION", post)).toMatch(/Lead Gen Form/);
  });
});

describe("post URNs", () => {
  it("takes share / ugcPost URNs, typed or inside a (possibly encoded) link; refuses activity links", () => {
    expect(parsePostUrn("urn:li:share:123")).toBe("urn:li:share:123");
    expect(parsePostUrn(" https://www.linkedin.com/feed/update/urn:li:ugcPost:456/ ")).toBe("urn:li:ugcPost:456");
    expect(parsePostUrn("https://www.linkedin.com/feed/update/urn%3Ali%3Ashare%3A789")).toBe("urn:li:share:789");
    expect(parsePostUrn("https://www.linkedin.com/feed/update/urn:li:activity:111/")).toBeNull();
    expect(parsePostUrn("hello")).toBeNull();
  });
});

describe("targeting and schedule", () => {
  it("ANDs the facets, ORs the values, and adds the language; locale follows the language", () => {
    expect(targetingCriteriaFor({ locations: ["urn:li:geo:1", "urn:li:geo:2"], language: "hi_IN", titles: [], industries: ["urn:li:industry:4"] })).toEqual({
      include: {
        and: [
          { or: { "urn:li:adTargetingFacet:locations": ["urn:li:geo:1", "urn:li:geo:2"] } },
          { or: { "urn:li:adTargetingFacet:interfaceLocales": ["urn:li:locale:hi_IN"] } },
          { or: { "urn:li:adTargetingFacet:industries": ["urn:li:industry:4"] } },
        ],
      },
    });
    expect(campaignLocale("hi_IN")).toEqual({ country: "IN", language: "hi" });
  });

  it("summarizes an existing campaign's targeting; no locations = no targeting yet", () => {
    expect(summarizeTargeting(undefined)).toEqual({ hasTargeting: false, facets: {} });
    expect(
      summarizeTargeting({ include: { and: [{ or: { "urn:li:adTargetingFacet:locations": ["a", "b"] } }, { or: { "urn:li:adTargetingFacet:titles": ["t"] } }] } }),
    ).toEqual({ hasTargeting: true, facets: { locations: 2, titles: 1 } });
  });

  it("needs an end date at least 24 hours after the start, and a start that isn't in the past", () => {
    const base = {
      adName: "a",
      post: { mode: "existing", urn: "urn:li:share:1" },
      campaign: { mode: "new", group: { mode: "existing", id: "1" }, name: "c", objective: "WEBSITE_VISIT", dailyBudget: 10, targeting: { locations: ["urn:li:geo:1"], language: "en_US" } },
    };
    const parse = (campaign: Record<string, unknown>) => buildInput.safeParse({ ...base, campaign: { ...base.campaign, ...campaign } });
    expect(parse({ endTime: iso(3 * DAY) }).success).toBe(true);
    expect(parse({}).success).toBe(false);
    expect(parse({ endTime: iso(2 * 3_600_000) }).success).toBe(false);
    expect(parse({ endTime: iso(-DAY) }).success).toBe(false);
    expect(parse({ startTime: iso(-DAY), endTime: iso(3 * DAY) }).success).toBe(false);
    expect(parse({ endTime: iso(3 * DAY), dailyBudget: 0 }).success).toBe(false);
  });

  it("counts whole days for the total possible spend", () => {
    expect(runDays(0, DAY)).toBe(1);
    expect(runDays(0, DAY + 1)).toBe(2);
    expect(runDays(0, 10)).toBe(1);
  });
});

describe("review state and reasons", () => {
  it("maps LinkedIn's creative state", () => {
    expect(liReviewStateOf({ intendedStatus: "DRAFT" })).toBe("draft");
    expect(liReviewStateOf({ intendedStatus: "ACTIVE", reviewStatus: "PENDING" })).toBe("in_review");
    expect(liReviewStateOf({ intendedStatus: "ACTIVE", reviewStatus: "REJECTED" })).toBe("rejected");
    expect(liReviewStateOf({ intendedStatus: "ACTIVE", reviewStatus: "APPROVED", isServing: true })).toBe("active");
    expect(liReviewStateOf({ intendedStatus: "ACTIVE", isServing: false, holdReasons: ["CAMPAIGN_GROUP_DRAFT"] })).toBe("issues");
    expect(liReviewStateOf({ intendedStatus: "PAUSED" })).toBe("paused");
    expect(liReviewStateOf({ intendedStatus: "ARCHIVED", reviewStatus: "REJECTED" })).toBe("archived");
    expect(reasonLines(["LANDING_PAGE_NOT_WORKING", { reason: "ADULT_CONTENT" }, 4])).toEqual(["Landing page not working", "Adult content"]);
  });
});

describe("error hints", () => {
  it("adds what to do for bids, budgets, audiences and refused posts; leaves other errors alone", () => {
    const rej = (m: string) => new AppError(400, `LinkedIn rejected the request: ${m}`, "upstream_rejected");
    expect((explain(rej("unitCost is required")) as AppError).message).toMatch(/Bid \(optional\)/);
    expect((explain(rej("Daily budget is less than the minimum")) as AppError).message).toMatch(/below LinkedIn's minimum/);
    expect((explain(rej("Audience size too small for targeting")) as AppError).message).toMatch(/300 members/);
    const denied = new AppError(502, "LinkedIn refused: the token is missing a permission", "permission_denied");
    const post = explain(denied, "post") as AppError;
    expect(post.code).toBe("post_permission");
    expect(post.message).toMatch(/w_organization_social/);
    expect(explain(denied)).toBe(denied);
    const other = new AppError(429, "rate", "rate_limited");
    expect(explain(other)).toBe(other);
  });
});
