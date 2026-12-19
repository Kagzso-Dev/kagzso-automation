// packages/shared/src/salutation.ts: the one place for Sir / Mam. The spelling cases are the voice backend's own file, so
// both sides must agree.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { greetingFor, normalizeMadam, normalizeMadamDeep, normalizeMadamIn, titleFor } from "@dispatch/shared";

const CASES = JSON.parse(readFileSync(new URL("../../../kagzso-voice-backend-english/tests/fixtures/madam_cases.json", import.meta.url), "utf8")) as [string, string][];

describe("every spelling of Madam is Mam", () => {
  it.each(CASES)("%j → %j", (text, expected) => {
    expect(normalizeMadam(text)).toBe(expected);
    expect(normalizeMadam(expected)).toBe(expected); // running it twice changes nothing
  });

  it("is quick on a long text", () => {
    const at = Date.now();
    normalizeMadam(`${"a".repeat(200_000)} ${"ma'".repeat(50_000)} <p>${"x.y-".repeat(50_000)}`);
    expect(Date.now() - at).toBeLessThan(2000);
  });

  it("goes through JSON values and leaves null alone", () => {
    expect(normalizeMadamDeep({ madam: ["Hi Ma'am", 3, null, { a: "MADAM" }] })).toEqual({ madam: ["Hi Mam", 3, null, { a: "Mam" }] });
    expect(normalizeMadamIn(null)).toBeNull();
    expect(normalizeMadamIn(undefined)).toBeUndefined();
  });
});

describe("title and greeting", () => {
  it.each([
    ["male", "Sir"], ["Male", "Sir"], ["female", "Mam"], ["unspecified", ""], ["unknown", ""], ["not specified", ""], ["", ""], [null, ""], [undefined, ""],
  ])("titleFor(%j) = %j", (gender, title) => expect(titleFor(gender)).toBe(title));

  it.each([
    ["Karthik", "male", "Hi Karthik Sir"],
    ["Priya", "female", "Hi Priya Mam"],
    ["Alex", "unspecified", "Hi Alex"],
    ["Alex", null, "Hi Alex"],
    ["Priya Madam", "female", "Hi Priya Mam"],
    ["Priya Madam", null, "Hi Priya Mam"],
    ["", null, "Hello"],
    [null, "unknown", "Hello"],
    ["", "female", "Hello Mam"],
  ])("greetingFor(%j, %j) = %j", (name, gender, expected) => expect(greetingFor({ name, gender })).toBe(expected));
});
