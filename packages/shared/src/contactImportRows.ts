// A contact file, row by row: which column is which, what each row gives, and why a row is skipped. Used by the importers
// (WhatsApp Contacts, Email Contacts, LinkedIn) and by the preview in the browser, so both always agree.

import { z } from "zod";
import { AI_CALL_CONTACT_GENDERS, normalizeContactGender, shortenedBySpreadsheet, type AiCallContactGender } from "./aiCalls.js";
import {
  BUSINESS_HEADINGS,
  cleanText,
  detectNameColumns,
  EMAIL_HEADINGS,
  findHeading,
  findHeadings,
  GENDER_HEADINGS,
  headingKey,
  INDUSTRY_HEADINGS,
  joinName,
  nameUpdate,
  PHONE_HEADINGS,
  readName,
} from "./contactFields.js";
import { cleanIndustry } from "./industry.js";
import { normalizeProfileUrl } from "./linkedinProfileUrl.js";
import { toContactPhone, toWhatsAppDigits } from "./phone.js";

export const IMPORT_KINDS = ["whatsapp", "email", "linkedin_inbox", "linkedin_assistant", "data_quality"] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];

export const IMPORT_COLUMN_FIELDS = ["name", "last_name", "phone", "email", "industry", "business_name", "profile_url", "gender"] as const;
export type ImportColumnField = (typeof IMPORT_COLUMN_FIELDS)[number];
/** Field → the file's column, or null when the file has none. */
export type ImportColumns = Record<ImportColumnField, string | null>;

export const PROFILE_URL_HEADINGS = [
  "linkedin url", "linkedin profile url", "linkedin profile", "linkedin link", "person linkedin url", "profile url", "profile link",
  "url", "profile", "linkedin",
] as const;

/** The columns each import reads, in the order the column picker shows them; `key` identifies the contact (required). */
export const IMPORT_FIELDS: Record<ImportKind, { key: ImportColumnField; fields: readonly ImportColumnField[] }> = {
  whatsapp: { key: "phone", fields: ["phone", "name", "last_name", "industry", "business_name", "gender"] },
  email: { key: "email", fields: ["email", "name", "last_name", "phone", "industry", "business_name", "gender"] },
  linkedin_inbox: { key: "profile_url", fields: ["profile_url", "name", "last_name", "gender"] },
  linkedin_assistant: { key: "profile_url", fields: ["profile_url", "name", "last_name", "gender"] },
  data_quality: { key: "phone", fields: ["phone", "name", "last_name", "business_name", "email"] },
};

// The WhatsApp number comes first for WhatsApp Contacts; a plain "WhatsApp" column is a phone here (not an opt-in).
const WHATSAPP_PHONE_HEADINGS = ["whatsapp number", "whatsapp no", "whatsapp phone", ...PHONE_HEADINGS, "whatsapp"];
// Email Contacts keeps every other column as a custom field for templates, so it takes only these as the business.
const EMAIL_BUSINESS_HEADINGS = ["business name", "business", "company name", "company", "organisation", "organization"];

/* The Industry column. Two fields (a file may have both "Business Name" and "Industry", and both are kept), one picker. */

type IndustryColumns = { industry?: string | null; business_name?: string | null };
const businessKeys = new Set(BUSINESS_HEADINGS.map(headingKey));

/** The column the Industry picker shows: the industry's, else the business name's. */
export const industryColumn = (columns: IndustryColumns): string | null => columns.industry ?? columns.business_name ?? null;

/** Another column picked as Industry: a "Business name" column is saved as the business name, any other as the industry. */
export function pickIndustryColumn<T extends IndustryColumns>(columns: T, header: string | null): T {
  if (!header) return { ...columns, industry: null, business_name: null };
  if (businessKeys.has(headingKey(header))) return { ...columns, industry: null, business_name: header };
  return { ...columns, industry: header, business_name: columns.business_name === header ? null : (columns.business_name ?? null) };
}

/** Which column holds which field, from the headings (and, for a tie between name columns, from the rows). */
export function detectImportColumns(kind: ImportKind, headers: readonly string[], rows: readonly Record<string, unknown>[] = []): ImportColumns {
  const out: ImportColumns = { name: null, last_name: null, phone: null, email: null, industry: null, business_name: null, profile_url: null, gender: null };
  const used = new Set<string>();
  const take = (field: ImportColumnField, aliases: readonly string[]) => {
    if (!IMPORT_FIELDS[kind].fields.includes(field)) return;
    const hit = findHeading(headers, aliases, used);
    if (!hit) return;
    out[field] = hit;
    used.add(hit);
  };
  take("profile_url", PROFILE_URL_HEADINGS);
  take("email", EMAIL_HEADINGS);
  take("phone", kind === "whatsapp" ? WHATSAPP_PHONE_HEADINGS : [...PHONE_HEADINGS, "whatsapp"]);
  take("gender", GENDER_HEADINGS);
  take("business_name", kind === "email" ? EMAIL_BUSINESS_HEADINGS : BUSINESS_HEADINGS);
  take("industry", INDUSTRY_HEADINGS);
  return { ...out, ...detectNameColumns(headers, used, rows) };
}

const column = z.string().min(1).max(300).nullable();
/** The columns picked in the preview, sent with the file as JSON. */
export const importColumnsInput = z
  .object({ name: column, last_name: column, phone: column, email: column, industry: column, business_name: column, profile_url: column, gender: column })
  .partial()
  .strict();

/** Genders picked by hand in the preview, by contact key (ImportRow.key), sent with the file as JSON. Saved as manual. */
export const importGendersInput = z.record(z.string().min(1).max(500), z.enum(AI_CALL_CONTACT_GENDERS)).refine((v) => Object.keys(v).length <= 5000, "Too many rows");
export type ImportGenders = z.infer<typeof importGendersInput>;

/** The columns to use: those picked in the preview, else detected. A picked column that the file doesn't have throws. */
export function resolveImportColumns(
  kind: ImportKind,
  headers: readonly string[],
  rows: readonly Record<string, unknown>[],
  picked?: Partial<ImportColumns> | null,
): ImportColumns {
  if (!picked) return detectImportColumns(kind, headers, rows);
  const out: ImportColumns = { name: null, last_name: null, phone: null, email: null, industry: null, business_name: null, profile_url: null, gender: null };
  for (const f of IMPORT_FIELDS[kind].fields) {
    const h = picked[f] ?? null;
    if (h && !headers.includes(h)) throw new ImportColumnError(`The file has no column named "${h.slice(0, 80)}"`);
    out[f] = h;
  }
  return out;
}

export class ImportColumnError extends Error {}

/* ------------------------------------------------------------------ phones */

export type PhoneRead = { phone: string; problem: null } | { phone: null; problem: string | null };
export const NO_PHONE = "No phone number";
const SHORTENED = "Excel shortened this number and its last digits are lost. Format the column as Number or Text in Excel and save the file again";

/**
 * A phone cell in the format the list stores (that is also how a saved contact is found: always with the country code
 * worked out the same way), or why it can't be used. `problem` is null only for an empty cell.
 */
export function readPhone(kind: ImportKind, raw: unknown, countryCode?: string | null): PhoneRead {
  const text = cleanText(raw);
  if (!text) return { phone: null, problem: null };
  if (shortenedBySpreadsheet(text)) return { phone: null, problem: `${SHORTENED} (${text.slice(0, 20)})` };
  if (kind === "email") {
    const r = toContactPhone(text);
    return r.ok ? { phone: r.phone, problem: null } : { phone: null, problem: `Not a valid phone number: ${text.slice(0, 30)}` };
  }
  const digits = toWhatsAppDigits(text, countryCode);
  return digits ? { phone: digits, problem: null } : { phone: null, problem: `Not a mobile number WhatsApp can use: ${text.slice(0, 30)}` };
}

/** A number for a spreadsheet: "+91 98765 43210". The spaces keep Excel from turning it into 9.19877E+11. */
export function spreadsheetPhone(digits: string): string {
  const d = digits.replace(/\D/g, "");
  if (!d) return "";
  return /^91\d{10}$/.test(d) ? `+91 ${d.slice(2, 7)} ${d.slice(7)}` : `+${d.slice(0, -6)} ${d.slice(-6)}`;
}

/* ------------------------------------------------------------------ rows */

export interface ImportRow {
  /** Data row in the file, from 1 (blank rows not counted). */
  row: number;
  firstName: string | null;
  lastName: string | null;
  /** First and last joined; "" = no name in the file. */
  name: string;
  /** As stored (WhatsApp: digits with the country code). */
  phone: string | null;
  email: string | null;
  /** From an Industry / Business type / Category column. */
  industry: string | null;
  /** From a Business name / Company column. */
  businessName: string | null;
  profileUrl: string | null;
  /** From the file's gender column; "unspecified" = none, guessed from the name. */
  gender: AiCallContactGender;
  /** What identifies the contact: its phone, email or profile link. Null when skipped. */
  key: string | null;
  /** Why the row is not imported; null = imported. */
  skip: string | null;
  /** Something to know about an imported row. */
  note: string | null;
  /** The earlier row with the same key. */
  sameAs: number | null;
}

/** Every row as the importer reads it. */
export function readImportRows(
  kind: ImportKind,
  rows: readonly Record<string, unknown>[],
  columns: ImportColumns,
  countryCode?: string | null,
): ImportRow[] {
  const firstRow = new Map<string, number>();
  const nameSoFar = new Map<string, { firstName: string | null; lastName: string | null }>(); // the name each contact has so far
  const keyField = IMPORT_FIELDS[kind].key;
  const linkedin = keyField === "profile_url";
  // A file with both "Phone" and "Mobile": where the chosen column has no usable number, the other one is read.
  const usedColumns = new Set(Object.values(columns).filter((c): c is string => !!c));
  const otherPhones =
    columns.phone && (kind === "whatsapp" || kind === "email") ? findHeadings([...new Set(rows.flatMap((r) => Object.keys(r)))], PHONE_HEADINGS, usedColumns) : [];
  const phoneOf = (r: Record<string, unknown>): PhoneRead => {
    const main = readPhone(kind, columns.phone ? r[columns.phone] : "", countryCode);
    if (main.phone) return main;
    for (const h of otherPhones) {
      const other = readPhone(kind, r[h], countryCode);
      if (other.phone) return other;
    }
    return main;
  };
  return rows.map((r, i) => {
    const cell = (f: ImportColumnField) => (columns[f] ? cleanText(r[columns[f]!]) : "");
    const { firstName, lastName } = readName(r, columns);
    const read = phoneOf(r);
    const email = cell("email").toLowerCase() || null;
    const profileUrl = linkedin ? normalizeProfileUrl(cell("profile_url")) : null;
    let key: string | null;
    let skip: string | null = null;
    if (linkedin) {
      key = profileUrl;
      if (!key) skip = cell("profile_url") ? "Not a LinkedIn profile link" : "No LinkedIn profile link";
    } else if (keyField === "email") {
      key = email?.includes("@") ? email : null;
      if (!key) skip = email ? `Not an email address: ${email.slice(0, 60)}` : "No email address";
    } else {
      key = read.phone;
      if (!key) skip = read.problem ?? NO_PHONE;
    }
    const sameAs = key ? (firstRow.get(key) ?? null) : null;
    if (key && sameAs === null) firstRow.set(key, i + 1);
    const before = (key && nameSoFar.get(key)) || { firstName: null, lastName: null };
    const change = nameUpdate(before, { firstName, lastName });
    const renamed = kind !== "data_quality" && !!joinName(before.firstName, before.lastName) && Object.keys(change).length > 0;
    if (key) nameSoFar.set(key, { ...before, ...change });
    const notes: string[] = [];
    if (!skip) {
      // LinkedIn keeps the first row of a link; the other lists apply a repeated row to the same contact.
      if (sameAs !== null && linkedin) skip = `Same profile as row ${sameAs}`;
      else if (sameAs !== null) notes.push(`Same ${keyField === "email" ? "email" : "number"} as row ${sameAs}: one contact${renamed ? ", saved with this row's name" : ""}`);
      if (keyField === "email" && read.problem) notes.push(`Phone not saved. ${read.problem}`);
      if (!firstName && !lastName) notes.push("No name in the file: a saved name is kept");
    }
    return {
      row: i + 1,
      firstName,
      lastName,
      name: joinName(firstName, lastName),
      phone: read.phone,
      email,
      industry: cleanIndustry(cell("industry").slice(0, 191)),
      businessName: cell("business_name").slice(0, 191) || null,
      profileUrl,
      gender: normalizeContactGender(cell("gender")),
      key,
      skip,
      note: notes.join(". ") || null,
      sameAs,
    };
  });
}

/** A skipped row, for the summary and the log (the log gets only the row number and the reason). */
export interface SkippedRow {
  row: number;
  name: string;
  reason: string;
}
export const skippedRows = (rows: readonly ImportRow[]): SkippedRow[] =>
  rows.filter((r) => r.skip).map((r) => ({ row: r.row, name: r.name, reason: r.skip! }));

/** How many rows per reason, without the cell's own text (no personal data): for logs. */
export function skipReasons(skipped: readonly { reason: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of skipped) {
    const reason = s.reason.replace(/(: | \().*$/, "").replace(/row \d+/, "an earlier row");
    out[reason] = (out[reason] ?? 0) + 1;
  }
  return out;
}
