import { describe, expect, it } from "vitest";
import {
  approvalOf,
  callLanguageOf,
  cleanKeywords,
  defaultPlaceholderMap,
  industryNameProblem,
  LIMITS,
  photoUrlProblem,
  placeholderMapProblems,
  stringList,
  tidy,
} from "../src/domain/callFollowups/rules.js";

// Call follow-ups, Phase A — the catalogue's pure rules, table-driven.

describe("tidy", () => {
  it.each([
    ["  Real   estate ", "Real estate"],
    ["", ""],
    [null, ""],
    [undefined, ""],
  ])("%j → %j", (input, out) => expect(tidy(input as string | null | undefined)).toBe(out));
});

describe("industryNameProblem", () => {
  it.each([
    ["Restaurant", [], null],
    ["  Real estate  ", ["Restaurant"], null],
    ["", [], /Enter the industry's name/],
    ["   ", [], /Enter the industry's name/],
    ["x".repeat(LIMITS.industryName), [], null],
    ["x".repeat(LIMITS.industryName + 1), [], /at most 60/],
    ["restaurant", ["Restaurant"], /already exists/],
    [" RESTAURANT ", ["Restaurant"], /already exists/],
  ] as const)("%j (others %j)", (name, others, want) => {
    const p = industryNameProblem(name, others);
    if (want === null) expect(p).toBeNull();
    else expect(p).toMatch(want);
  });
});

describe("cleanKeywords", () => {
  it.each<{ raw: string[]; others: Record<string, string[]>; keywords: string[] | null; problem: RegExp | null }>([
    { raw: [" KOT ", "billing", "kot", ""], others: {}, keywords: ["KOT", "billing"], problem: null },
    { raw: ["HMS"], others: { Hospital: ["hms"] }, keywords: ["HMS"], problem: /already a keyword of Hospital/ },
    { raw: ["x".repeat(41)], others: {}, keywords: ["x".repeat(41)], problem: /too long/ },
    { raw: Array.from({ length: 51 }, (_, i) => `k${i}`), others: {}, keywords: null, problem: /At most 50 keywords/ },
    { raw: [], others: { Hospital: ["HMS"] }, keywords: [], problem: null },
  ])("$raw.length keyword(s) → $problem", ({ raw, others, keywords, problem }) => {
    const r = cleanKeywords(raw, others);
    if (keywords) expect(r.keywords).toEqual(keywords);
    if (problem === null) expect(r.problem).toBeNull();
    else expect(r.problem).toMatch(problem);
  });
});

describe("photoUrlProblem", () => {
  it.each([
    ["https://cdn.example.com/a.jpg", null],
    ["  https://cdn.example.com/a.jpg  ", null],
    ["http://cdn.example.com/a.jpg", /must start with https/],
    ["ftp://x/a.jpg", /must start with https/],
    ["not a link", /is not a web address/],
    [`https://x.test/${"a".repeat(LIMITS.photoUrl)}`, /too long/],
  ] as const)("%s", (url, want) => {
    const p = photoUrlProblem(url);
    if (want === null) expect(p).toBeNull();
    else expect(p).toMatch(want);
  });
});

describe("callLanguageOf (Meta language code → call language)", () => {
  it.each([
    ["en_US", "en"],
    ["en", "en"],
    ["ta", "ta"],
    ["TA_IN", "ta"],
    ["hi", "hi"],
    ["fr", null],
    ["", null],
    [null, null],
  ] as const)("%j → %j", (code, lang) => expect(callLanguageOf(code)).toBe(lang));
});

describe("defaultPlaceholderMap", () => {
  it.each([
    [["first_name", "business_name"], { first_name: "contact.first_name", business_name: "contact.business_name" }],
    [["title", "photo"], {}],
    [["phone", "price"], { phone: "contact.phone" }],
    [[], {}],
  ] as const)("%j", (placeholders, map) => expect(defaultPlaceholderMap(placeholders)).toEqual(map));
});

describe("placeholderMapProblems (checked against the template's placeholders)", () => {
  const none = { industry: false, client: false, listing: false };
  const all = { industry: true, client: true, listing: true };
  it.each<{ name: string; ph: string[]; map: Record<string, string>; has: { industry: boolean; client: boolean; listing: boolean }; want: RegExp[] }>([
    { name: "all mapped to contact values", ph: ["first_name"], map: { first_name: "contact.first_name" }, has: none, want: [] },
    { name: "one left unmapped", ph: ["first_name", "title"], map: { first_name: "contact.first_name" }, has: all, want: [/Choose what fills \{\{title\}\}/] },
    { name: "a placeholder the template doesn't have", ph: ["first_name"], map: { first_name: "contact.first_name", extra: "contact.phone" }, has: none, want: [/no placeholder \{\{extra\}\}/] },
    { name: "an unknown source", ph: ["x"], map: { x: "contact.email" }, has: none, want: [/unknown value "contact.email"/] },
    { name: "listing value without a listing", ph: ["title"], map: { title: "listing.title" }, has: { industry: true, client: true, listing: false }, want: [/pick the copy's listing first/] },
    { name: "client name without a client", ph: ["c"], map: { c: "client.name" }, has: { industry: true, client: false, listing: false }, want: [/pick the copy's client first/] },
    { name: "industry name on a company template", ph: ["i"], map: { i: "industry.name" }, has: none, want: [/company template has no industry/] },
    { name: "the photo link as a body placeholder", ph: ["photo"], map: { photo: "listing.photo_url" }, has: all, want: [] },
  ])("$name", ({ ph, map, has, want }) => {
    const p = placeholderMapProblems(ph, map, has);
    expect(p).toHaveLength(want.length);
    want.forEach((w, i) => expect(p[i]).toMatch(w));
  });
});

describe("approvalOf", () => {
  it.each([
    [{ approved: true, checked: true }, "approved"],
    [{ approved: false, checked: true }, "not_approved"],
    [{ approved: false, checked: false }, "unchecked"],
    [{ approved: true, checked: false }, "unchecked"],
  ] as const)("%j → %s", (check, want) => expect(approvalOf(check)).toBe(want));
});

describe("stringList", () => {
  it.each([
    [["a", 1, "b", null], ["a", "b"]],
    ["a", []],
    [null, []],
    [{ a: 1 }, []],
  ] as const)("%j → %j", (v, out) => expect(stringList(v)).toEqual(out));
});
