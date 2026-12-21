// WhatsApp contact import (csv / xlsx): reads the file. Which column is the name / phone, and what each row gives, is
// decided by the shared rules (@dispatch/shared contactImportRows.ts), the same ones the preview uses.

import { parse as parseCsv } from "csv-parse/sync";
import ExcelJS from "exceljs";
import { readFile } from "node:fs/promises";
import { readImportRows, resolveImportColumns, skippedRows, type ImportColumns, type SkippedRow } from "@dispatch/shared";
import { headersOf, sheetHeaders, sheetRecord } from "./importCells.js";
import { applyImportLimit, hasData, IMPORT_MAX_ROWS, streamedLimit, type ImportLimit } from "./importLimit.js";
import { streamCsvRows, streamXlsxRows } from "./importStream.js";

/** Files up to this size are read into memory, exactly as before; bigger ones are streamed. */
export const WHATSAPP_FILE_IN_MEMORY_BYTES = 10 * 1024 * 1024;

const CSV_OPTIONS = { columns: true, bom: true, skip_empty_lines: true, trim: true, relax_column_count: true } as const;

export type WhatsAppImportFormat = "csv" | "xlsx";

export interface ParsedWhatsAppContact {
  phone: string; // normalised digits
  firstName?: string;
  lastName?: string;
  industry?: string;
  businessName?: string;
  /** From the file's gender column; absent = none given. */
  gender?: "male" | "female";
}

export function formatFromFilename(filename: string): WhatsAppImportFormat | null {
  const ext = filename.toLowerCase().split(".").pop();
  if (ext === "csv") return "csv";
  if (ext === "xlsx") return "xlsx";
  return null;
}

export interface WhatsAppRowsRead {
  contacts: ParsedWhatsAppContact[];
  /** Rows not imported, with the reason. */
  skipped: SkippedRow[];
}

/** Header-keyed rows → contacts, with the columns picked in the preview (else detected), and the rows left out. */
export function readWhatsAppRows(
  rows: Record<string, unknown>[],
  defaultCountryCode?: string,
  picked?: Partial<ImportColumns> | null,
  headers: string[] = headersOf(rows),
): WhatsAppRowsRead {
  const read = readImportRows("whatsapp", rows, resolveImportColumns("whatsapp", headers, rows, picked), defaultCountryCode);
  return {
    contacts: read
      .filter((r) => r.phone)
      .map((r) => ({
        phone: r.phone!,
        ...(r.firstName ? { firstName: r.firstName } : {}),
        ...(r.lastName ? { lastName: r.lastName } : {}),
        ...(r.industry ? { industry: r.industry } : {}),
        ...(r.businessName ? { businessName: r.businessName } : {}),
        ...(r.gender !== "unspecified" ? { gender: r.gender } : {}),
      })),
    skipped: skippedRows(read),
  };
}

/** The contacts only: rows without a usable phone number are left out. */
export function rowsToWhatsAppContacts(rows: Record<string, unknown>[], defaultCountryCode?: string, picked?: Partial<ImportColumns> | null): ParsedWhatsAppContact[] {
  return readWhatsAppRows(rows, defaultCountryCode, picked).contacts;
}

async function readXlsxRows(buf: Buffer): Promise<Record<string, string>[]> {
  const wb = new ExcelJS.Workbook();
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

export interface WhatsAppContactFileRead {
  /** Selected rows that have a usable phone number, in file order. */
  contacts: ParsedWhatsAppContact[];
  /** Selected rows without a usable phone number. Not imported. */
  noPhone: number;
  /** Those rows, with the reason. */
  skipped: SkippedRow[];
  /** The file's headings that hold data. */
  headers: string[];
  /** Rows in the file, and how many were taken (the first maxRows) or left for another file. */
  limit: ImportLimit;
}

function fileRead(rows: Record<string, string>[], limit: ImportLimit, defaultCountryCode?: string, picked?: Partial<ImportColumns> | null): WhatsAppContactFileRead {
  const headers = headersOf(rows);
  const { contacts, skipped } = readWhatsAppRows(rows, defaultCountryCode, picked, headers);
  return { contacts, noPhone: skipped.length, skipped, headers, limit };
}

/**
 * Read an import file. Only the first `maxRows` data rows are taken; `limit` counts the rest.
 * Rows without a usable phone number are counted in `noPhone`, not dropped silently.
 */
export async function parseWhatsAppContactFile(
  buf: Buffer,
  format: WhatsAppImportFormat,
  defaultCountryCode?: string,
  maxRows: number = IMPORT_MAX_ROWS,
  picked?: Partial<ImportColumns> | null,
): Promise<WhatsAppContactFileRead> {
  const all =
    format === "csv"
      ? (parseCsv(buf.toString("utf8"), CSV_OPTIONS) as Record<string, string>[])
      : await readXlsxRows(buf);
  const { rows, limit } = applyImportLimit(all.filter(hasData), maxRows);
  return fileRead(rows, limit, defaultCountryCode, picked);
}

/**
 * Read an uploaded import file from disk. Up to WHATSAPP_FILE_IN_MEMORY_BYTES:
 * parseWhatsAppContactFile, as before. Bigger files are streamed: the first `maxRows` rows are
 * kept and the rest only counted, whatever the size.
 */
export async function parseWhatsAppContactUpload(
  path: string,
  size: number,
  format: WhatsAppImportFormat,
  defaultCountryCode?: string,
  maxRows: number = IMPORT_MAX_ROWS,
  picked?: Partial<ImportColumns> | null,
): Promise<WhatsAppContactFileRead> {
  if (size <= WHATSAPP_FILE_IN_MEMORY_BYTES) {
    return parseWhatsAppContactFile(await readFile(path), format, defaultCountryCode, maxRows, picked);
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
  return fileRead(rows, streamedLimit(rows.length, counted, maxRows), defaultCountryCode, picked);
}
