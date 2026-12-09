import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { formatFromFilename, LinkedInImportError, parseLinkedInContactFile } from "../src/domain/linkedinInbox/import.js";

// LinkedIn Inbox import: LinkedIn's own Connections.csv (with its "Notes:" lines above the header), a generic CSV / XLSX
// with a LinkedIn URL column, de-duplication by the normalised profile link, rows without a link counted, not lost.

const CONNECTIONS = [
  "Notes:",
  '"When exporting your connection data, you may notice that some of the email addresses are missing. You will only see email addresses for connections who have allowed their connections to see or download their email address using this setting https://www.linkedin.com/psettings/privacy/email. You can learn more here https://www.linkedin.com/help/linkedin/answer/261"',
  "",
  "First Name,Last Name,URL,Email Address,Company,Position,Connected On",
  "Priya,Raman,https://www.linkedin.com/in/priya-raman,,Acme Pvt Ltd,CTO,05 Dec 2026",
  'Arun,Kumar,https://www.linkedin.com/in/arun-kumar-9/,arun@example.com,"Beta, Inc.",Head of Sales,01 Nov 2026',
  "Meena,S,https://in.linkedin.com/in/Priya-Raman?trk=x,,Acme,CTO,05 Dec 2026",
  "No,Link,,,Gamma,CEO,02 Oct 2026",
  ",,,,,,",
].join("\n");

describe("Connections.csv", () => {
  it("skips the Notes lines, imports everyone as connected, de-duplicates by link", async () => {
    const r = await parseLinkedInContactFile(Buffer.from("﻿" + CONNECTIONS), "csv");
    expect(r.source).toBe("connections");
    expect(r.totalRows).toBe(4);
    expect(r.duplicatesInFile).toBe(1); // in.linkedin.com/in/Priya-Raman = the first row
    expect(r.invalidUrl).toBe(1);
    expect(r.contacts).toEqual([
      { profileUrl: "https://www.linkedin.com/in/priya-raman", firstName: "Priya", lastName: "Raman", company: "Acme Pvt Ltd", position: "CTO", connectedOn: "05 Dec 2026", connectionStatus: "connected" },
      {
        profileUrl: "https://www.linkedin.com/in/arun-kumar-9",
        firstName: "Arun",
        lastName: "Kumar",
        email: "arun@example.com",
        company: "Beta, Inc.",
        position: "Head of Sales",
        connectedOn: "01 Nov 2026",
        connectionStatus: "connected",
      },
    ]);
  });

  it("caps the rows read and counts the rest", async () => {
    const r = await parseLinkedInContactFile(Buffer.from(CONNECTIONS), "csv", 1);
    expect(r.contacts).toHaveLength(1);
    expect(r.skippedOverLimit).toBe(3);
  });
});

describe("generic CSV / XLSX", () => {
  it("reads a LinkedIn URL column, a full name and a status column; unknown without one", async () => {
    const csv = [
      "Name,LinkedIn URL,Title,Company Name,Connection Status",
      "Kavya Iyer,linkedin.com/in/kavya-iyer,Founder,Delta,Not connected",
      "Ravi,https://www.linkedin.com/in/ravi,Manager,Echo,pending",
      "Sam Lee,https://www.linkedin.com/in/samlee,Engineer,Foxtrot,",
    ].join("\r\n");
    const r = await parseLinkedInContactFile(Buffer.from(csv), "csv");
    expect(r.source).toBe("csv");
    expect(r.contacts.map((c) => [c.firstName, c.lastName, c.profileUrl, c.connectionStatus])).toEqual([
      ["Kavya", "Iyer", "https://www.linkedin.com/in/kavya-iyer", "not_connected"],
      ["Ravi", undefined, "https://www.linkedin.com/in/ravi", "request_pending"],
      ["Sam", "Lee", "https://www.linkedin.com/in/samlee", undefined],
    ]);
  });

  it("finds the link column by its values when the header is unusual", async () => {
    const csv = "Who,Where\nA B,https://www.linkedin.com/in/ab\nC D,https://www.linkedin.com/in/cd\n";
    const r = await parseLinkedInContactFile(Buffer.from(csv), "csv");
    expect(r.contacts.map((c) => c.profileUrl)).toEqual(["https://www.linkedin.com/in/ab", "https://www.linkedin.com/in/cd"]);
  });

  it("says clearly when there is no LinkedIn column", async () => {
    await expect(parseLinkedInContactFile(Buffer.from("Name,Phone\nA,123\n"), "csv")).rejects.toBeInstanceOf(LinkedInImportError);
    await expect(parseLinkedInContactFile(Buffer.from(""), "csv")).rejects.toThrow(/empty/);
  });

  it("reads XLSX, including hyperlink cells, and de-duplicates", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Leads");
    ws.addRow(["First Name", "Last Name", "Profile URL", "Company", "Position"]);
    ws.addRow(["Asha", "N", "https://www.linkedin.com/in/asha-n", "Golf", "COO"]);
    ws.addRow(["Asha", "N", { text: "profile", hyperlink: "https://www.linkedin.com/in/ASHA-N/" }, "Golf", "COO"]);
    ws.addRow(["Bala", "K", { text: "https://www.linkedin.com/in/bala-k", hyperlink: "https://www.linkedin.com/in/bala-k" }, "Hotel", "CFO"]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const r = await parseLinkedInContactFile(buf, "xlsx");
    expect(r.source).toBe("xlsx");
    expect(r.duplicatesInFile).toBe(1);
    expect(r.contacts.map((c) => [c.firstName, c.profileUrl, c.company])).toEqual([
      ["Asha", "https://www.linkedin.com/in/asha-n", "Golf"],
      ["Bala", "https://www.linkedin.com/in/bala-k", "Hotel"],
    ]);
  });

  it("file types", () => {
    expect(formatFromFilename("Connections.csv")).toBe("csv");
    expect(formatFromFilename("leads.XLSX")).toBe("xlsx");
    expect(formatFromFilename("leads.xls")).toBeNull();
  });
});
