import { describe, expect, it } from "vitest";
import { cleanListSearch, listSearchWords, matchesListSearch, phoneSearchDigits } from "@dispatch/shared";
import { listSearchWhere } from "../src/domain/listSearch.js";

// The list pages' search box: the shared rules (@dispatch/shared listSearch.ts) and the Prisma filter the API builds
// from them (domain/listSearch.ts). No database: the filter's shape is checked, and the rules with matchesListSearch.

describe("cleanListSearch / listSearchWords", () => {
  it("trims, collapses spaces, drops hidden characters and cuts at 100", () => {
    expect(cleanListSearch("  ravi \t  kumar  ")).toBe("ravi kumar");
    expect(cleanListSearch("​ravi﻿")).toBe("ravi");
    expect(cleanListSearch("x".repeat(150))).toHaveLength(100);
    expect(cleanListSearch(undefined)).toBe("");
    expect(cleanListSearch(["a"])).toBe("");
  });

  it("keeps Tamil text whole and NFC-normalised", () => {
    const decomposed = "கொ"; // க + ொ as typed
    expect(cleanListSearch(` ${decomposed}  `)).toBe(decomposed.normalize("NFC"));
    expect(listSearchWords("முருகன் ஸ்டோர்ஸ்")).toEqual(["முருகன்", "ஸ்டோர்ஸ்"]);
  });
});

describe("phoneSearchDigits", () => {
  it("finds a number with or without +91, spaces and dashes", () => {
    expect(phoneSearchDigits("+91 98765 43210")).toEqual(["919876543210", "9876543210"]);
    expect(phoneSearchDigits("919876543210")).toEqual(["919876543210", "9876543210"]);
    expect(phoneSearchDigits("98765-43210")).toEqual(["9876543210"]);
    expect(phoneSearchDigits("098765 43210")).toEqual(["09876543210", "9876543210"]);
    expect(phoneSearchDigits("0091 98765 43210")).toEqual(["00919876543210", "919876543210", "9876543210"]);
    expect(phoneSearchDigits("(987) 654")).toEqual(["987654"]);
  });

  it("is not a phone search with letters or under 3 digits", () => {
    expect(phoneSearchDigits("ravi 98")).toEqual([]);
    expect(phoneSearchDigits("98")).toEqual([]);
    expect(phoneSearchDigits("+91")).toEqual([]);
    expect(phoneSearchDigits("")).toEqual([]);
  });

  it("keeps a 10-digit number that starts with 91 as typed (no +, not longer than 10)", () => {
    expect(phoneSearchDigits("9198765432")).toEqual(["9198765432"]);
  });
});

describe("matchesListSearch (the pages that hold every row)", () => {
  const row = { texts: ["Ravi", "Kumar", "Sri Balaji Stores", "ravi@example.test"], phones: ["+919876543210"] };
  const fits = (term: string, r = row) => matchesListSearch(term, r.texts, r.phones);

  it("an empty search fits every row", () => {
    expect(fits("")).toBe(true);
    expect(fits("   ")).toBe(true);
  });

  it("is case-insensitive and needs every word somewhere, in any order", () => {
    expect(fits("RAVI")).toBe(true);
    expect(fits("ravi kumar")).toBe(true);
    expect(fits("kumar ravi")).toBe(true);
    expect(fits("balaji")).toBe(true);
    expect(fits("ravi suresh")).toBe(false);
  });

  it("matches the phone with or without +91 and spaces, whatever format it is saved in", () => {
    for (const saved of ["+919876543210", "919876543210", "9876543210"]) {
      const r = { texts: [], phones: [saved] };
      expect(fits("+91 98765 43210", r)).toBe(true);
      expect(fits("98765 43210", r)).toBe(true);
      expect(fits("9876543210", r)).toBe(true);
      expect(fits("43210", r)).toBe(true);
      expect(fits("11111", r)).toBe(false);
    }
  });

  it("matches Tamil text", () => {
    const tamil = { texts: ["முருகன்", "முருகன் ஸ்டோர்ஸ்"], phones: [] };
    expect(fits("முருகன்", tamil)).toBe(true);
    expect(fits("ஸ்டோர்", tamil)).toBe(true);
    expect(fits("கண்ணன்", tamil)).toBe(false);
  });

  it("a phone-like search can still match a text field", () => {
    expect(matchesListSearch("2024", ["2024 Traders"], ["+919876543210"])).toBe(true);
  });
});

describe("listSearchWhere (the API's filter)", () => {
  it("no search → undefined (the list is not filtered)", () => {
    expect(listSearchWhere("", { text: ["firstName"] })).toBeUndefined();
    expect(listSearchWhere("   ", { text: ["firstName"] })).toBeUndefined();
    expect(listSearchWhere(undefined, { text: ["firstName"] })).toBeUndefined();
  });

  it("text: every word in one of the columns", () => {
    expect(listSearchWhere(" Ravi  Kumar ", { text: ["firstName", "lastName"] })).toEqual({
      AND: [
        { OR: [{ firstName: { contains: "Ravi" } }, { lastName: { contains: "Ravi" } }] },
        { OR: [{ firstName: { contains: "Kumar" } }, { lastName: { contains: "Kumar" } }] },
      ],
    });
  });

  it("a phone-like search also looks in the phone columns by digits", () => {
    expect(listSearchWhere("+91 98765 43210", { text: ["customerName"], phone: ["phone"] })).toEqual({
      OR: [
        { phone: { contains: "919876543210" } },
        { phone: { contains: "9876543210" } },
        { AND: [{ OR: [{ customerName: { contains: "+91" } }] }, { OR: [{ customerName: { contains: "98765" } }] }, { OR: [{ customerName: { contains: "43210" } }] }] },
      ],
    });
  });

  it("a name search never touches the phone columns", () => {
    expect(JSON.stringify(listSearchWhere("ravi", { text: ["customerName"], phone: ["phone"] }))).not.toContain("phone");
  });

  it("reaches a to-one relation's columns with a dotted path", () => {
    expect(listSearchWhere("98765", { text: ["customer.customerName"], phone: ["customer.phone"] })).toEqual({
      OR: [{ customer: { phone: { contains: "98765" } } }, { AND: [{ OR: [{ customer: { customerName: { contains: "98765" } } }] }] }],
    });
  });

  it("passes Tamil through as typed (the _ci collation handles case for English)", () => {
    expect(listSearchWhere("முருகன்", { text: ["businessName"] })).toEqual({ AND: [{ OR: [{ businessName: { contains: "முருகன்" } }] }] });
  });
});
