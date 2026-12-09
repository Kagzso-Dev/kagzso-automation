// LinkedIn Inbox — reading contact files. Standalone (no other import module changes):
//   - LinkedIn's own "Connections.csv" (Settings → Data privacy → Get a copy of your data → Connections). It starts with
//     a few "Notes:" lines before the real header "First Name,Last Name,URL,Email Address,Company,Position,Connected On";
//     everyone in it is a 1st-degree connection, so they import as connected.
//   - any CSV / XLSX with a LinkedIn profile URL column (header names below; or, failing those, the first column whose
//     values look like linkedin.com/in/ links). Connection status comes from a "Connection status" column if there is
//     one, else unknown.
// Profile links are normalised (rules.normalizeProfileUrl) and the file is de-duplicated by that link (first row wins).

import { parse as parseCsv } from "csv-parse/sync";
import ExcelJS from "exceljs";
import { IMPORT_MAX_ROWS } from "../../config/linkedinInbox.js";
import { normalizeProfileUrl, type ConnectionStatus } from "./rules.js";

export type LinkedInImportFormat = "csv" | "xlsx";
export type LinkedInImportSource = "connections" | "csv" | "xlsx";

export interface ParsedLinkedInContact {
  profileUrl: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  company?: string;
  position?: string;
  connectedOn?: string;
  connectionStatus?: ConnectionStatus;
}

export interface LinkedInFileRead {
  source: LinkedInImportSource;
  contacts: ParsedLinkedInContact[];
  /** Data rows read (after the header, blank rows not counted). */
  totalRows: number;
  /** Rows with no usable LinkedIn profile link. */
  invalidUrl: number;
  /** Rows whose link appeared earlier in the same file. */
  duplicatesInFile: number;
  /** Rows past IMPORT_MAX_ROWS, not read. */
  skippedOverLimit: number;
}

export class LinkedInImportError extends Error {}

type Field = keyof ParsedLinkedInContact | "status" | "fullName";

const HEADER_ALIASES: Record<string, Field> = {
  url: "profileUrl",
  "profile url": "profileUrl",
  "profile link": "profileUrl",
  profile: "profileUrl",
  linkedin: "profileUrl",
  "linkedin url": "profileUrl",
  "linkedin profile": "profileUrl",
  "linkedin profile url": "profileUrl",
  "linkedin link": "profileUrl",
  "person linkedin url": "profileUrl",
  linkedin_url: "profileUrl",
  linkedinurl: "profileUrl",
  "first name": "firstName",
  firstname: "firstName",
  first_name: "firstName",
  "last name": "lastName",
  lastname: "lastName",
  last_name: "lastName",
  name: "fullName",
  "full name": "fullName",
  "email address": "email",
  email: "email",
  "e-mail": "email",
  company: "company",
  "company name": "company",
  organization: "company",
  organisation: "company",
  position: "position",
  title: "position",
  "job title": "position",
  headline: "position",
  "connected on": "connectedOn",
  "connection status": "status",
  status: "status",
};

const headerField = (h: string): Field | undefined => HEADER_ALIASES[h.replace(/^﻿/, "").trim().toLowerCase().replace(/\s+/g, " ")];

export function formatFromFilename(filename: string): LinkedInImportFormat | null {
  const ext = filename.toLowerCase().split(".").pop();
  return ext === "csv" ? "csv" : ext === "xlsx" ? "xlsx" : null;
}

function statusFrom(raw: string): ConnectionStatus | undefined {
  const s = raw.trim().toLowerCase().replace(/[_-]+/g, " ");
  if (!s) return undefined;
  if (s === "connected" || s === "1st" || s === "yes") return "connected";
  if (s.includes("pending") || s.includes("invited") || s.includes("request sent")) return "request_pending";
  if (s.startsWith("not") || s === "2nd" || s === "3rd" || s === "no") return "not_connected";
  return undefined;
}

/** Index of the header row among `rows` (the first one with a profile-link column), or -1. */
function findHeaderRow(rows: string[][]): number {
  for (let i = 0; i < Math.min(rows.length, 25); i++) if (rows[i].some((c) => headerField(c) === "profileUrl")) return i;
  return -1;
}

/**
 * Turn a grid (header row somewhere in the first 25 rows, data under it) into contacts. Without a known link header,
 * the first column whose values look like linkedin.com profile links is used, with the first row as the header.
 */
export function gridToContacts(grid: string[][], format: LinkedInImportFormat, maxRows = IMPORT_MAX_ROWS): LinkedInFileRead {
  const rows = grid.map((r) => r.map((c) => (c == null ? "" : String(c))));
  let headerAt = findHeaderRow(rows);
  let fields: (Field | undefined)[];
  if (headerAt >= 0) {
    fields = rows[headerAt].map(headerField);
  } else {
    headerAt = 0;
    const header = rows[0] ?? [];
    fields = header.map(headerField);
    const sample = rows.slice(1, 50);
    const width = Math.max(0, ...rows.slice(0, 50).map((r) => r.length));
    const urlCol = Array.from({ length: width }, (_, i) => i).find((i) => sample.some((r) => normalizeProfileUrl(r[i])));
    if (urlCol === undefined) throw new LinkedInImportError("No LinkedIn profile URL column found. Add a column named \"URL\" or \"LinkedIn URL\".");
    fields[urlCol] = "profileUrl";
  }
  const isConnections =
    fields.includes("profileUrl") && fields.includes("firstName") && fields.includes("connectedOn") && rows[headerAt].some((h) => h.trim() === "Connected On");

  const data = rows.slice(headerAt + 1).filter((r) => r.some((c) => c.trim() !== ""));
  const taken = data.slice(0, maxRows);
  const seen = new Set<string>();
  const contacts: ParsedLinkedInContact[] = [];
  let invalidUrl = 0;
  let duplicatesInFile = 0;
  for (const row of taken) {
    const rec: Partial<Record<Field, string>> = {};
    fields.forEach((f, i) => {
      const v = (row[i] ?? "").trim();
      if (f && v && rec[f] === undefined) rec[f] = v;
    });
    const url = normalizeProfileUrl(rec.profileUrl);
    if (!url) {
      invalidUrl++;
      continue;
    }
    if (seen.has(url)) {
      duplicatesInFile++;
      continue;
    }
    seen.add(url);
    let { firstName, lastName } = rec;
    if (!firstName && !lastName && rec.fullName) {
      const [first, ...rest] = rec.fullName.split(/\s+/);
      firstName = first;
      lastName = rest.join(" ") || undefined;
    }
    const c: ParsedLinkedInContact = { profileUrl: url };
    if (firstName) c.firstName = firstName.slice(0, 120);
    if (lastName) c.lastName = lastName.slice(0, 120);
    if (rec.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rec.email)) c.email = rec.email.slice(0, 255);
    if (rec.company) c.company = rec.company.slice(0, 255);
    if (rec.position) c.position = rec.position.slice(0, 255);
    if (rec.connectedOn) c.connectedOn = rec.connectedOn.slice(0, 32);
    const status = isConnections ? "connected" : rec.status ? statusFrom(rec.status) : undefined;
    if (status) c.connectionStatus = status;
    contacts.push(c);
  }
  return {
    source: isConnections ? "connections" : format,
    contacts,
    totalRows: data.length,
    invalidUrl,
    duplicatesInFile,
    skippedOverLimit: data.length - taken.length,
  };
}

function cellText(cell: ExcelJS.Cell): string {
  const v = cell.value;
  if (v == null) return "";
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return String(v);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "object") {
    if ("hyperlink" in v && typeof v.hyperlink === "string" && /linkedin\.com/i.test(v.hyperlink)) return v.hyperlink;
    if ("text" in v && v.text != null) return typeof v.text === "string" ? v.text : String((v.text as { richText?: { text: string }[] }).richText?.map((r) => r.text).join("") ?? "");
    if ("result" in v && v.result != null) return String(v.result);
    if ("richText" in v && Array.isArray(v.richText)) return v.richText.map((r) => r.text).join("");
  }
  return "";
}

async function xlsxGrid(buf: Buffer): Promise<string[][]> {
  const wb = new ExcelJS.Workbook();
  try {
    await (wb.xlsx.load as unknown as (data: Uint8Array) => Promise<unknown>)(buf);
  } catch {
    throw new LinkedInImportError("This file is not a valid .xlsx workbook.");
  }
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const grid: string[][] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const cells: string[] = [];
    row.eachCell({ includeEmpty: true }, (cell, col) => {
      cells[col - 1] = cellText(cell);
    });
    grid.push(Array.from(cells, (c) => c ?? ""));
  });
  return grid;
}

/** Read an uploaded file (bytes) into contacts. */
export async function parseLinkedInContactFile(buf: Buffer, format: LinkedInImportFormat, maxRows = IMPORT_MAX_ROWS): Promise<LinkedInFileRead> {
  let grid: string[][];
  if (format === "csv") {
    try {
      grid = parseCsv(buf.toString("utf8").replace(/^﻿/, ""), {
        relax_column_count: true,
        relax_quotes: true,
        skip_empty_lines: true,
        bom: true,
      }) as string[][];
    } catch (err) {
      throw new LinkedInImportError(`Couldn't read the CSV: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    grid = await xlsxGrid(buf);
  }
  if (grid.length === 0) throw new LinkedInImportError("The file is empty.");
  return gridToContacts(grid, format, maxRows);
}
