// Reading .xlsx cells for the contact imports (WhatsApp Contacts, Email Contacts, AI calls, Voicecall Contact): one copy.

import type ExcelJS from "exceljs";

const richText = (v: unknown): string => {
  if (typeof v === "string") return v;
  const runs = (v as { richText?: { text: string }[] } | null)?.richText;
  return Array.isArray(runs) ? runs.map((r) => r.text).join("") : String(v ?? "");
};

/** ExcelJS cell values can be strings, numbers, dates, or rich objects. */
export function cellText(cell: ExcelJS.Cell): string {
  const v = cell.value;
  if (v == null) return "";
  if (typeof v === "string" || typeof v === "boolean") return String(v);
  // Long numbers (phones) must not turn into 9.87654321E9.
  if (typeof v === "number") return Number.isInteger(v) ? v.toFixed(0) : String(v);
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") {
    if ("text" in v && v.text != null) return richText(v.text); // a hyperlink's text can be rich text
    if ("result" in v && v.result != null) return typeof v.result === "number" && Number.isInteger(v.result) ? v.result.toFixed(0) : String(v.result);
    if ("richText" in v && Array.isArray(v.richText)) return richText(v);
    if ("hyperlink" in v && v.hyperlink) return String(v.hyperlink).replace(/^mailto:/i, "");
  }
  return "";
}

/** Header name by column number (row 1). */
export function sheetHeaders(row: ExcelJS.Row | undefined): string[] {
  const headers: string[] = [];
  row?.eachCell({ includeEmpty: false }, (cell, col) => {
    headers[col] = cellText(cell).trim();
  });
  return headers;
}

/** One data row keyed by header; null when nothing is under a header. */
export function sheetRecord(row: ExcelJS.Row, headers: string[]): Record<string, string> | null {
  const obj: Record<string, string> = {};
  row.eachCell({ includeEmpty: false }, (cell, col) => {
    const header = headers[col];
    if (header) obj[header] = cellText(cell);
  });
  return Object.keys(obj).length > 0 ? obj : null;
}

/** Every heading that has a value in some row, in file order (rows read from .xlsx leave empty cells out). */
export function headersOf(rows: readonly Record<string, unknown>[]): string[] {
  const seen = new Set<string>();
  for (const r of rows) for (const h of Object.keys(r)) seen.add(h);
  return [...seen];
}
