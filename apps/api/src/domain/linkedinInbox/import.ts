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
import { detectImportColumns, headingKey, normalizeProfileUrl, PROFILE_URL_HEADINGS, readImportRows, resolveImportColumns, skippedRows, type ImportColumns, type SkippedRow } from "@dispatch/shared";
import type { ConnectionStatus } from "./rules.js";

export type LinkedInImportFormat = "csv" | "xlsx";
export type LinkedInImportSource = "connections" | "csv" | "xlsx";

export interface ParsedLinkedInContact {
  profileUrl: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  company?: string;
  position?: string;
  /** From the file's gender column; absent = none given. */
  gender?: "male" | "female";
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
  /** The rows without a usable link and the repeated ones, with the reason. */
  skipped: SkippedRow[];
}

export class LinkedInImportError extends Error {}

type Field = "email" | "company" | "position" | "connectedOn" | "status";

// Profile link and name columns: the shared heading rules (@dispatch/shared contactFields.ts / contactImportRows.ts).
const OTHER_HEADINGS: Record<Field, string[]> = {
  email: ["email address", "email"], // "e-mail" reads the same
  company: ["company", "company name", "organization", "organisation"],
  position: ["position", "title", "job title", "headline"],
  connectedOn: ["connected on"],
  status: ["connection status", "status"],
};
const fieldsByKey = new Map((Object.entries(OTHER_HEADINGS) as [Field, string[]][]).flatMap(([f, list]) => list.map((h) => [headingKey(h), f] as const)));
const urlKeys = new Set(PROFILE_URL_HEADINGS.map(headingKey));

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
  for (let i = 0; i < Math.min(rows.length, 25); i++) if (rows[i].some((c) => urlKeys.has(headingKey(c)))) return i;
  return -1;
}

export interface LinkedInTable {
  headers: string[];
  /** Every data row (blank rows left out), keyed by header. */
  rows: Record<string, string>[];
  /** Detected columns; `profile_url` is null when no column looks like a LinkedIn link. */
  columns: ImportColumns;
}

/**
 * A grid (header row somewhere in the first 25 rows, data under it) as a table. Without a known link header, the first
 * column whose values look like linkedin.com profile links is used, with the first row as the header.
 */
export function gridToTable(grid: string[][]): LinkedInTable {
  const cells = grid.map((r) => r.map((c) => (c == null ? "" : String(c))));
  const found = findHeaderRow(cells);
  const headerAt = Math.max(0, found);
  const width = Math.max(0, ...cells.slice(headerAt, headerAt + 50).map((r) => r.length));
  // Two columns with the same heading (or none) must not overwrite each other.
  const headers: string[] = [];
  for (let i = 0; i < width; i++) {
    const h = (cells[headerAt]?.[i] ?? "").replace(/^\uFEFF/, "").trim() || `Column ${i + 1}`;
    headers.push(headers.includes(h) ? `${h} (${i + 1})` : h);
  }
  const rows = cells
    .slice(headerAt + 1)
    .filter((r) => r.some((c) => c.trim() !== ""))
    .map((r) => Object.fromEntries(headers.map((h, i) => [h, (r[i] ?? "").trim()])));
  const columns = detectImportColumns("linkedin_inbox", headers, rows);
  if (found < 0) columns.profile_url = headers.find((h) => rows.slice(0, 49).some((r) => normalizeProfileUrl(r[h]))) ?? null;
  return { headers, rows, columns };
}

/** The table's rows as contacts, with the columns picked in the preview, else detected. */
export function tableToContacts(table: LinkedInTable, format: LinkedInImportFormat, maxRows = IMPORT_MAX_ROWS, picked?: Partial<ImportColumns> | null): LinkedInFileRead {
  const { headers, rows } = table;
  const columns = picked ? resolveImportColumns("linkedin_inbox", headers, rows, picked) : table.columns;
  if (!columns.profile_url) throw new LinkedInImportError("No LinkedIn profile URL column found. Add a column named \"URL\" or \"LinkedIn URL\".");
  const fields = headers.map((h) => ([columns.profile_url, columns.name, columns.last_name].includes(h) ? undefined : fieldsByKey.get(headingKey(h))));
  const isConnections = headers.includes("Connected On") && !!columns.name;

  const taken = rows.slice(0, maxRows);
  const read = readImportRows("linkedin_inbox", taken, columns);
  const contacts: ParsedLinkedInContact[] = [];
  read.forEach((r, n) => {
    if (r.skip) return;
    const rec: Partial<Record<Field, string>> = {};
    fields.forEach((f, i) => {
      const v = taken[n]![headers[i]!];
      if (f && v && rec[f] === undefined) rec[f] = v;
    });
    const c: ParsedLinkedInContact = { profileUrl: r.profileUrl! };
    if (r.firstName) c.firstName = r.firstName;
    if (r.lastName) c.lastName = r.lastName;
    if (r.gender !== "unspecified") c.gender = r.gender;
    if (rec.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rec.email)) c.email = rec.email.slice(0, 255);
    if (rec.company) c.company = rec.company.slice(0, 255);
    if (rec.position) c.position = rec.position.slice(0, 255);
    if (rec.connectedOn) c.connectedOn = rec.connectedOn.slice(0, 32);
    const status = isConnections ? "connected" : rec.status ? statusFrom(rec.status) : undefined;
    if (status) c.connectionStatus = status;
    contacts.push(c);
  });
  const duplicatesInFile = read.filter((r) => r.sameAs !== null).length;
  return {
    source: isConnections ? "connections" : format,
    contacts,
    totalRows: rows.length,
    invalidUrl: read.filter((r) => r.skip).length - duplicatesInFile,
    duplicatesInFile,
    skippedOverLimit: rows.length - taken.length,
    skipped: skippedRows(read),
  };
}

export const gridToContacts = (grid: string[][], format: LinkedInImportFormat, maxRows = IMPORT_MAX_ROWS): LinkedInFileRead =>
  tableToContacts(gridToTable(grid), format, maxRows);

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

/** An uploaded file (bytes) as a table: the import preview and the importer read it the same way. */
export async function readLinkedInTable(buf: Buffer, format: LinkedInImportFormat): Promise<LinkedInTable> {
  let grid: string[][];
  if (format === "csv") {
    try {
      grid = parseCsv(buf.toString("utf8").replace(/^\uFEFF/, ""), {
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
  return gridToTable(grid);
}

/** Read an uploaded file (bytes) into contacts. */
export async function parseLinkedInContactFile(
  buf: Buffer,
  format: LinkedInImportFormat,
  maxRows = IMPORT_MAX_ROWS,
  picked?: Partial<ImportColumns> | null,
): Promise<LinkedInFileRead> {
  return tableToContacts(await readLinkedInTable(buf, format), format, maxRows, picked);
}
