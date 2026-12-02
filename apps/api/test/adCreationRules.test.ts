import { describe, expect, it } from "vitest";
import {
  adsetInput,
  crossCheck,
  reviewFeedbackLines,
  reviewStateOf,
  targetingFor,
  unsupportedObjectiveReason,
  type AdsetInput,
  type CreativeInput,
} from "../src/domain/automation/adCreationRules.js";
import { explain } from "../src/services/automation/metaAdCreation.js";
import { AppError } from "../src/http/errors.js";

// Ad creation rules (ENABLE_AD_CREATION): pure checks done before Meta is called.

const adset = (over: Partial<AdsetInput> = {}): AdsetInput => ({
  campaignId: "1",
  name: "s",
  countries: ["IN"],
  ageMin: 18,
  ageMax: 65,
  optimizationGoal: "REACH",
  billingEvent: "IMPRESSIONS",
  positions: ["stories"],
  ...over,
});
const image: CreativeInput = { name: "c", format: "image", media: [{ kind: "image", hash: "abcdef" }], primaryText: "t", headline: "h", callToAction: "LEARN_MORE", link: "https://a.io" };

describe("objectives", () => {
  it("supports Traffic, Awareness, Engagement; explains the rest", () => {
    for (const o of ["OUTCOME_TRAFFIC", "OUTCOME_AWARENESS", "OUTCOME_ENGAGEMENT"]) expect(unsupportedObjectiveReason(o)).toBeNull();
    expect(unsupportedObjectiveReason("OUTCOME_LEADS")).toMatch(/Instant Form or a website Pixel/);
    expect(unsupportedObjectiveReason("OUTCOME_SALES")).toMatch(/Pixel or catalog/);
    expect(unsupportedObjectiveReason(null)).toMatch(/Traffic, Awareness and Engagement/);
  });

  it("checks goal and billing against the objective, and ThruPlay needs a video", () => {
    expect(crossCheck("OUTCOME_AWARENESS", adset(), image)).toBeNull();
    expect(crossCheck("OUTCOME_AWARENESS", adset({ optimizationGoal: "LINK_CLICKS" }), image)).toMatch(/isn't an optimization goal/);
    expect(crossCheck("OUTCOME_TRAFFIC", adset({ optimizationGoal: "LINK_CLICKS", billingEvent: "THRUPLAY" }), image)).toMatch(/doesn't work with Link clicks/);
    expect(crossCheck("OUTCOME_AWARENESS", adset({ optimizationGoal: "THRUPLAY" }), image)).toMatch(/needs a single-video ad/);
    expect(crossCheck("OUTCOME_LEADS", adset(), image)).toMatch(/Instant Form/);
  });
});

describe("ad set input", () => {
  it("needs an end time at least 24 h after the start", () => {
    const start = new Date(Date.now() + 3_600_000).toISOString();
    const end = (h: number) => new Date(Date.parse(start) + h * 3_600_000).toISOString();
    expect(adsetInput.safeParse({ ...adset(), startTime: start, endTime: end(23) }).success).toBe(false);
    expect(adsetInput.safeParse({ ...adset(), startTime: start, endTime: end(24) }).success).toBe(true);
  });

  it("targets Instagram only, with Meta's position names", () => {
    expect(targetingFor(adset({ positions: ["feed", "stories", "reels"] }))).toMatchObject({
      publisher_platforms: ["instagram"],
      instagram_positions: ["stream", "story", "reels"],
    });
  });
});

describe("review state + feedback", () => {
  it("maps Meta's effective status", () => {
    expect(reviewStateOf("PENDING_REVIEW")).toBe("in_review");
    expect(reviewStateOf("IN_PROCESS")).toBe("in_review");
    expect(reviewStateOf("DISAPPROVED")).toBe("rejected");
    expect(reviewStateOf("CAMPAIGN_PAUSED")).toBe("paused");
    expect(reviewStateOf("ACTIVE")).toBe("active");
    expect(reviewStateOf("WITH_ISSUES")).toBe("issues");
    expect(reviewStateOf(undefined)).toBe("unknown");
  });

  it("turns ad_review_feedback into readable lines", () => {
    expect(reviewFeedbackLines({ global: { "Text in image": "Too much text." }, placement_specific: { instagram: { "Low quality": "" } } })).toEqual([
      "Text in image: Too much text.",
      "Low quality",
    ]);
    expect(reviewFeedbackLines(null)).toEqual([]);
  });
});

describe("Meta error hints", () => {
  it("adds what to do for payment, aspect ratio and policy refusals, keeping status and code", () => {
    const e = (m: string) => explain(new AppError(400, `Meta rejected the request: ${m}`, "upstream_rejected")) as AppError;
    expect(e("No payment method").message).toMatch(/^The ad account has no usable payment method/);
    expect(e("aspect ratio 3:1 not allowed").message).toMatch(/9:16 for Stories/);
    expect(e("violates our Advertising Policies").message).toMatch(/advertising policies/);
    expect(e("something else").message).toBe("Meta rejected the request: something else");
    const kept = e("No payment method");
    expect([kept.status, kept.code]).toEqual([400, "upstream_rejected"]);
    const other = new AppError(502, "token", "token_invalid");
    expect(explain(other)).toBe(other);
  });
});
