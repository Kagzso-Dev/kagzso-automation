import { describe, expect, it } from "vitest";
import {
  cleanName,
  detectAiCallColumns,
  detectAiCallCustomerColumns,
  detectImportColumns,
  displayName,
  headingKey,
  joinName,
  nameUpdate,
  normalizePhoneE164,
  readImportRows,
  readPhone,
  resolveImportColumns,
  spreadsheetPhone,
  splitName,
  toContactPhone,
} from "@dispatch/shared";

// The one set of rules for names, headings and phones (packages/shared contactFields.ts, contactImportRows.ts).

describe("headings", () => {
  it.each(["Customer Name", "customer_name", "  CUSTOMER   NAME ", "Customer-Name", "CustomerName", "﻿Customer Name", "customer name", "Customer Name:"])(
    "%j reads the same",
    (h) => expect(headingKey(h)).toBe("customername"),
  );

  it.each([
    [["Name", "Phone"], "Name", null],
    [["Phone", "Customer Name"], "Customer Name", null],
    [["full_name", "Phone"], "full_name", null],
    [["CONTACT  NAME", "Phone"], "CONTACT  NAME", null],
    [["First Name", "Last Name", "Phone"], "First Name", "Last Name"],
    [["first_name", "LAST_NAME", "Phone"], "first_name", "LAST_NAME"],
    [["﻿Name", "Phone"], "﻿Name", null],
    [["First Name", "Phone"], "First Name", null],
    [["Surname", "Phone"], null, "Surname"],
    [["Company Name", "Phone"], null, null], // a business is not the person's name
    [["Ref", "Phone"], null, null],
  ])("%j → name %j, last name %j, for every importer", (headers, name, last) => {
    for (const kind of ["whatsapp", "email", "linkedin_inbox", "linkedin_assistant", "data_quality"] as const) {
      expect(detectImportColumns(kind, headers), kind).toMatchObject({ name, last_name: last });
    }
    for (const m of [detectAiCallCustomerColumns(headers), detectAiCallColumns(headers)]) {
      expect([m.customer_name, m.last_name ?? null, m.phone]).toEqual([name, last, "Phone"]);
    }
  });

  it("Name and First / Last together: the one that is filled in", () => {
    const headers = ["Name", "First Name", "Last Name", "Phone"];
    const split = { name: "First Name", last_name: "Last Name" };
    expect(detectImportColumns("whatsapp", headers, [{ Name: "Priya K", "First Name": "Priya", "Last Name": "K" }])).toMatchObject(split);
    expect(detectImportColumns("whatsapp", headers, [{ Name: "Priya K", "First Name": "", "Last Name": "" }])).toMatchObject({ name: "Name", last_name: null });
  });

  it("a plain WhatsApp column is the phone for WhatsApp Contacts and the opt-in for Voicecall", () => {
    expect(detectImportColumns("whatsapp", ["WhatsApp", "Name"]).phone).toBe("WhatsApp");
    expect(detectAiCallCustomerColumns(["WhatsApp", "Mobile"])).toMatchObject({ whatsapp_opt_in: "WhatsApp", phone: "Mobile" });
  });

  it("a picked column must be in the file", () => {
    expect(resolveImportColumns("whatsapp", ["A", "B"], [], { phone: "A", name: "B" })).toMatchObject({ phone: "A", name: "B", last_name: null });
    expect(() => resolveImportColumns("whatsapp", ["A"], [], { phone: "Z" })).toThrow('no column named "Z"');
  });
});

describe("names", () => {
  it.each([
    ["  Priya   Kumar ", "Priya Kumar"],
    ["பிரியா குமார்", "பிரியா குமார்"],
    ["﻿கவிதா", "கவிதா"],
    ["Ravi 👨‍👩‍👧 🌸", "Ravi 👨‍👩‍👧 🌸"], // the joiner inside the emoji is kept
    ["क्‍ष", "क्‍ष"],
    ["प्रिया", "प्रिया"],
    ["José", "José".normalize("NFC")],
    ["'=Ravi", "=Ravi"],
    ["", ""],
    ["   ", ""],
    ["-", ""],
    ["N/A", ""],
    ["null", ""],
    ["+91 98765 43210", ""], // a number is never a name
    ["9876543210", ""],
    ["🌸", "🌸"],
    ["O'Brien", "O'Brien"],
  ])("cleanName(%j) = %j", (raw, want) => expect(cleanName(raw)).toBe(want));

  it.each([
    ["Ravi Kumar", "Ravi", "Kumar"],
    ["Ravi", "Ravi", null],
    ["S. Ravi Kumar", "S. Ravi", "Kumar"],
    ["Dr Priya Raj", "Dr Priya", "Raj"],
    ["பிரியா குமார்", "பிரியா", "குமார்"],
    ["", null, null],
  ])("splitName(%j)", (full, firstName, lastName) => {
    expect(splitName(full)).toEqual({ firstName, lastName });
    expect(joinName(firstName, lastName)).toBe(full);
  });

  it.each([
    ["empty keeps the saved name", { firstName: "Priya", lastName: "Kumar" }, { firstName: null, lastName: null }, {}],
    ["same name, other split: kept as saved", { firstName: "Mary Ann", lastName: "Lee" }, { firstName: "Mary", lastName: "Ann Lee" }, {}],
    ["only the start of the saved name", { firstName: "Priya", lastName: "Kumar" }, { firstName: "Priya", lastName: null }, {}],
    ["another name replaces both parts", { firstName: "Priya", lastName: "Kumar" }, { firstName: "Anu", lastName: null }, { firstName: "Anu", lastName: null }],
    ["fills an empty name", { firstName: null, lastName: null }, { firstName: "Anu", lastName: "Raj" }, { firstName: "Anu", lastName: "Raj" }],
    ["adds a last name", { firstName: "Anu", lastName: null }, { firstName: "Anu", lastName: "Raj" }, { firstName: "Anu", lastName: "Raj" }],
    ["last name only", { firstName: "Anu", lastName: null }, { firstName: null, lastName: "Raj" }, { lastName: "Raj" }],
  ])("nameUpdate: %s", (_l, saved, incoming, want) => expect(nameUpdate(saved, incoming)).toEqual(want));

  it("shows the profile name only when no name is saved", () => {
    expect(displayName({ firstName: "Priya", lastName: "Kumar" }, "pri 🌸")).toBe("Priya Kumar");
    expect(displayName({ firstName: "", lastName: null }, "pri 🌸")).toBe("pri 🌸");
    expect(displayName(null, null)).toBe("");
  });

  it("a long name is cut without breaking an emoji", () => {
    const [r] = readImportRows("whatsapp", [{ n: `${"a".repeat(119)}🌸🌸`, p: "9876543210" }], resolveImportColumns("whatsapp", ["n", "p"], [], { name: "n", phone: "p" }));
    expect(r!.firstName).toBe("a".repeat(119));
  });
});

describe("phones", () => {
  it("every way of writing one number gives one key", () => {
    for (const raw of ["9876543210", "+91 98765 43210", "091-9876543210".slice(1), "09876543210", "919876543210", "0091 9876543210", "'+919876543210", "‪+91 98765 43210‬", "9.87654321E9"]) {
      expect(readPhone("whatsapp", raw, "91").phone, raw).toBe("919876543210");
    }
    expect(readPhone("whatsapp", "+971 50 123 4567", "91").phone).toBe("971501234567");
  });

  it("a number Excel shortened is refused, never guessed", () => {
    for (const raw of ["9.19877E+11", "9.2E+11", "9,19877E+11"]) {
      expect(normalizePhoneE164(raw), raw).toBeNull();
      expect(toContactPhone(raw)).toEqual({ ok: false });
      expect(readPhone("whatsapp", raw, "91").problem).toContain("Excel shortened this number");
    }
  });

  it("the export's number is text in Excel and reads back the same", () => {
    for (const d of ["919876543210", "971501234567", "14155552671"]) {
      const cell = spreadsheetPhone(d);
      expect(Number.isNaN(Number(cell)), cell).toBe(true);
      expect(readPhone("whatsapp", cell, "91").phone).toBe(d);
    }
  });
});

describe("rows", () => {
  const read = (rows: Record<string, string>[]) => readImportRows("whatsapp", rows, detectImportColumns("whatsapp", Object.keys(rows[0]!), rows), "91");

  it("says why a row is skipped, and marks repeated numbers", () => {
    const r = read([
      { Name: "Priya", Phone: "9876543210" },
      { Name: "No phone", Phone: "" },
      { Name: "Short", Phone: "12345" },
      { Name: "Landline", Phone: "044 2345 6789" },
      { Name: "Priya K", Phone: "+91 98765 43210" },
      { Name: "", Phone: "9876543211" },
    ]);
    expect(r.map((x) => [x.row, x.phone, x.skip, x.sameAs])).toEqual([
      [1, "919876543210", null, null],
      [2, null, "No phone number", null],
      [3, null, "Not a mobile number WhatsApp can use: 12345", null],
      [4, null, "Not a mobile number WhatsApp can use: 044 2345 6789", null],
      [5, "919876543210", null, 1],
      [6, "919876543211", null, null],
    ]);
    expect(r[5]!.note).toContain("a saved name is kept");
  });

  it("Phone empty but Mobile filled: Mobile is read", () => {
    expect(read([{ Phone: "", Mobile: "9876543210", Name: "A" }])[0]!.phone).toBe("919876543210");
  });

  it("a First Name column on its own is not split", () => {
    expect(read([{ "First Name": "Mary Ann", Phone: "9876543210" }])[0]).toMatchObject({ firstName: "Mary Ann", lastName: null });
  });

  it('"Name" + "Last Name" does not repeat the last name', () => {
    expect(read([{ Name: "Priya Kumar", "Last Name": "Kumar", Phone: "9876543210" }])[0]!.name).toBe("Priya Kumar");
    expect(read([{ Name: "Priya", "Last Name": "Kumar", Phone: "9876543210" }])[0]!.name).toBe("Priya Kumar");
  });
});
