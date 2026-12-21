import { parse as parseCsv } from "csv-parse/sync";
import { readImportRows, resolveImportColumns, skippedRows, toContactPhone, type ImportColumns, type SkippedRow } from "@dispatch/shared";
import ExcelJS from "exceljs";
// pdf-parse's package entry runs a debug block when required as the main module;
// the lib path is the plain function with no side effects.
import pdfParse from "pdf-parse/lib/pdf-parse.js";
import { readFile } from "node:fs/promises";
import { headersOf, sheetHeaders, sheetRecord } from "./importCells.js";
import { applyImportLimit, hasData, IMPORT_MAX_ROWS, streamedLimit, type ImportLimit } from "./importLimit.js";
import { ImportFileError, streamCsvRows, streamXlsxRows } from "./importStream.js";

/** Files up to this size are read into memory, exactly as before; bigger ones are streamed (a pdf can't be). */
export const CONTACT_FILE_IN_MEMORY_BYTES = 10 * 1024 * 1024;

const CSV_OPTIONS = { columns: true, bom: true, skip_empty_lines: true, trim: true, relax_column_count: true } as const;

export interface ParsedContact {
  email: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  industry?: string;
  businessName?: string;
  /** From the file's gender column; absent = none given. */
  gender?: "male" | "female";
  customFields: Record<string, string>;
}

export type ImportFormat = "csv" | "xlsx" | "pdf";

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

export function formatFromFilename(filename: string): ImportFormat | null {
  const ext = filename.toLowerCase().split(".").pop();
  if (ext === "csv") return "csv";
  if (ext === "xlsx") return "xlsx";
  if (ext === "pdf") return "pdf";
  return null;
}

/**
 * Phone in email-contact format (shared rules): Indian numbers as 10 digits,
 * other countries as E.164 "+…". No country code = India. Undefined if invalid.
 */
export function normalizePhone(raw: string): string | undefined {
  const r = toContactPhone(raw);
  return r.ok ? r.phone : undefined;
}

/** Every distinct email address found in free text, lowercased. */
export function extractEmails(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.match(EMAIL_RE) ?? []) seen.add(m.toLowerCase());
  return [...seen];
}

/**
 * Header-keyed rows → contacts (the shared rules, @dispatch/shared contactImportRows.ts), with the columns picked in the
 * preview, else detected. Every other column is kept as a custom field. Rows without an email are left out, with the reason.
 */
export function readContactRows(
  rows: Record<string, unknown>[],
  picked?: Partial<ImportColumns> | null,
  headers: string[] = headersOf(rows),
): { contacts: ParsedContact[]; skipped: SkippedRow[] } {
  const columns = resolveImportColumns("email", headers, rows, picked);
  // The gender and industry columns stay custom fields as well, so templates that use {{gender}} or {{category}} keep working.
  const taken = new Set(Object.entries(columns).flatMap(([field, h]) => (h && field !== "gender" && field !== "industry" ? [h] : [])));
  const read = readImportRows("email", rows, columns);
  const contacts: ParsedContact[] = [];
  read.forEach((r, i) => {
    if (r.skip) return;
    const customFields: Record<string, string> = {};
    for (const [key, raw] of Object.entries(rows[i]!)) {
      const val = raw == null ? "" : String(raw).trim();
      if (val && !taken.has(key)) customFields[key.trim()] = val;
    }
    contacts.push({
      email: r.email!,
      ...(r.firstName ? { firstName: r.firstName } : {}),
      ...(r.lastName ? { lastName: r.lastName } : {}),
      ...(r.phone ? { phone: r.phone } : {}),
      ...(r.industry ? { industry: r.industry } : {}),
      ...(r.businessName ? { businessName: r.businessName } : {}),
      ...(r.gender !== "unspecified" ? { gender: r.gender } : {}),
      customFields,
    });
  });
  return { contacts, skipped: skippedRows(read) };
}

/** The contacts only: rows with no `@` are left out. */
export function rowsToContacts(rows: Record<string, unknown>[], picked?: Partial<ImportColumns> | null): ParsedContact[] {
  return readContactRows(rows, picked).contacts;
}

async function readXlsxRows(buf: Buffer): Promise<Record<string, string>[]> {
  const wb = new ExcelJS.Workbook();
  // ExcelJS ships older Buffer typings than @types/node; a Uint8Array is accepted at runtime.
  await (wb.xlsx.load as unknown as (data: Uint8Array) => Promise<unknown>)(buf);
  const ws = wb.worksheets[0];
  if (!ws) return [];

  const headers = sheetHeaders(ws.getRow(1));
  if (headers.filter(Boolean).length === 0) return [];

  const rows: Record<string, string>[] = [];
  ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber === 1) return;
    const obj = sheetRecord(row, headers);
    if (obj) rows.push(obj);
  });
  return rows;
}

export interface ContactFileRead {
  /** Selected rows that have an email address, in file order. */
  contacts: ParsedContact[];
  /** Selected rows without an email address. Not imported. */
  noEmail: number;
  /** Those rows, with the reason (absent on a job queued by an older version). */
  skipped?: SkippedRow[];
  /** Rows in the file, and how many were taken (the first maxRows) or left for another file. */
  limit: ImportLimit;
}

/**
 * Read an import file. Only the first `maxRows` data rows (a pdf: distinct email addresses, in
 * the order they appear) are taken; `limit` counts the rest. Rows without an email are counted
 * in `noEmail`, not dropped silently.
 */
export async function parseContactFile(
  buf: Buffer,
  format: ImportFormat,
  maxRows: number = IMPORT_MAX_ROWS,
  picked?: Partial<ImportColumns> | null,
): Promise<ContactFileRead> {
  if (format === "pdf") {
    const { text } = await pdfParse(buf);
    const { rows: emails, limit } = applyImportLimit(extractEmails(text), maxRows);
    return { contacts: emails.map((email) => ({ email, customFields: {} })), noEmail: 0, limit };
  }
  const all =
    format === "csv"
      ? (parseCsv(buf.toString("utf8"), CSV_OPTIONS) as Record<string, string>[])
      : await readXlsxRows(buf);
  const { rows, limit } = applyImportLimit(all.filter(hasData), maxRows);
  const { contacts, skipped } = readContactRows(rows, picked);
  return { contacts, noEmail: skipped.length, skipped, limit };
}

/**
 * Read an uploaded import file from disk. Up to CONTACT_FILE_IN_MEMORY_BYTES: parseContactFile,
 * as before. Bigger csv / xlsx files are streamed: the first `maxRows` rows are kept and the rest
 * only counted, whatever the size. A bigger pdf is refused (it can only be read whole).
 */
export async function parseContactUpload(
  path: string,
  size: number,
  format: ImportFormat,
  maxRows: number = IMPORT_MAX_ROWS,
  picked?: Partial<ImportColumns> | null,
): Promise<ContactFileRead> {
  if (size <= CONTACT_FILE_IN_MEMORY_BYTES) return parseContactFile(await readFile(path), format, maxRows, picked);
  if (format === "pdf") {
    throw new ImportFileError("A PDF can be up to 10 MB. Save the list as .csv or .xlsx (any size up to 500 MB), or split the PDF.");
  }
  let rows: Record<string, string>[];
  let counted: number;
  if (format === "csv") {
    ({ rows, totalRows: counted } = await streamCsvRows(path, CSV_OPTIONS, maxRows, (r) => (hasData(r) ? r : null)));
  } else {
    const sheet = await streamXlsxRows(path, maxRows);
    const headers = sheetHeaders(sheet.header);
    rows = sheet.rows.map((r) => sheetRecord(r, headers)).filter((r): r is Record<string, string> => r !== null && hasData(r));
    counted = sheet.totalRows;
  }
  const { contacts, skipped } = readContactRows(rows, picked);
  return { contacts, noEmail: skipped.length, skipped, limit: streamedLimit(rows.length, counted, maxRows) };
}
