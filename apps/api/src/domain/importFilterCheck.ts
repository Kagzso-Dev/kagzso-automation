// Import filter step (ENABLE_IMPORT_FILTER_STEP): the Data Quality checks on rows that are NOT saved.
//
// Reuses Data Quality's own rules (checkRows, phoneType, tierFor, overallScore) and its read-only
// lookups (do not call, not interested, wrong person, already saved). Writes nothing: no staging job,
// no queue. The AI score comes afterwards, a few rows at a time (domain/importFilterAi.ts), and is not saved.
// The rows stay in the browser until "Import N selected" sends them to the page's own importer.

import { displayIndustry, EMAIL_HEADINGS, findHeading, normalizePhoneE164, readImportRows, resolveImportColumns, sanitizeCountryCode, toWhatsAppDigits, type ImportColumns } from "@dispatch/shared";
import {
  checkRows,
  loadLookups,
  overallScore,
  type DqExcludedReason,
  type DqMapping,
  type DqStatus,
} from "./dataQuality.js";
import { phoneType, tierFor, type PhoneType, type Tier } from "./dataQualityExport.js";
import { findUsed, type UsedInfo } from "./importFilterUsed.js";

/** One row as the page's importer reads it. */
export interface DraftRowInput {
  name?: string | null;
  phone?: string | null;
  business?: string | null;
  /** From an Industry / Business type / Category column. */
  industry?: string | null;
  email?: string | null;
}

/** The Data Quality result for one draft row (same fields and meaning as on the Data Quality page). */
export interface DraftCheck {
  rowIndex: number;
  name: string | null;
  phoneRaw: string | null;
  phone: string | null;
  /** Checked and scored: the business name, or the industry when the file has no business name. */
  businessName: string | null;
  /** Shown: the industry, else the business name (shared industry.ts). */
  industry: string | null;
  email: string | null;
  status: DqStatus;
  excludedReason: DqExcludedReason | null;
  issues: string[];
  flags: string[];
  ruleScore: number | null;
  /** The rules score (no AI score in this step). */
  score: number | null;
  phoneType: PhoneType;
  tier: Tier | null;
}

const MAPPING: DqMapping = { name: "name", phone: "phone", business: "business", email: "email" };

/** Data Quality's standard checks on rows held in memory. Reads existing tables only; writes nothing. */
export async function checkDraftRows(rows: DraftRowInput[], defaultCountryCode: string): Promise<DraftCheck[]> {
  const sheet = rows.map((r) => ({ name: r.name ?? "", phone: r.phone ?? "", business: r.business || r.industry || "", email: r.email ?? "" }));
  const phones = [...new Set(sheet.map((r) => normalizePhoneE164(r.phone, defaultCountryCode)).filter((p): p is string => !!p))];
  const emails = [...new Set(sheet.map((r) => r.email.trim().toLowerCase()).filter((e) => e.includes("@")))];
  const lookups = await loadLookups(phones, emails, defaultCountryCode);
  const { records } = checkRows(sheet, MAPPING, lookups, defaultCountryCode);
  return records.map((r) => {
    const score = overallScore(r.ruleScore, null);
    return {
      rowIndex: r.rowIndex,
      name: r.name,
      phoneRaw: r.phoneRaw,
      phone: r.phone,
      businessName: r.businessName,
      industry: displayIndustry({ industry: rows[r.rowIndex]?.industry, businessName: r.businessName }),
      email: r.email,
      status: r.status,
      excludedReason: r.excludedReason,
      issues: r.issues,
      flags: r.flags,
      ruleScore: r.ruleScore,
      score,
      phoneType: phoneType(r.phone, r.phoneRaw),
      tier: tierFor(score),
    };
  });
}

/* ------------------------------------------------------------------ WhatsApp Contacts */

export type WhatsAppDraftCheck = DraftCheck & {
  /** The WhatsApp importer would take this row (it has a number WhatsApp can use). */
  importable: boolean;
  importProblem: string | null;
  /** The number is already a WhatsApp contact: the importer updates that contact (its usual rule). */
  alreadySaved: boolean;
  /** "Exclude already used data": which checks match. */
  used: UsedInfo;
};

export const WHATSAPP_NO_NUMBER = "No usable WhatsApp number: the importer skips this row";

/**
 * Each row exactly as the WhatsApp importer reads it (the shared rules: the same name, number and business, with the
 * columns picked in the preview, else detected), checked and scored with Data Quality's own rules. So the name shown
 * here is the name that is saved. The email column is also used for "already sent" (email logs, Send Queue). Read-only.
 */
export async function checkWhatsAppDraft(
  headers: string[],
  rows: Record<string, string>[],
  defaultCountryCode: string | undefined,
  callCountryCode = "91",
  picked?: Partial<ImportColumns> | null,
): Promise<WhatsAppDraftCheck[]> {
  // The WhatsApp importer's own rule for the country code (an unusable setting counts as 91).
  const cc = sanitizeCountryCode(defaultCountryCode);
  const columns = resolveImportColumns("whatsapp", headers, rows, picked);
  const read = readImportRows("whatsapp", rows, columns, defaultCountryCode);
  const emailHeader = findHeading(headers, EMAIL_HEADINGS);
  // The cell as written; when the importer took the number from another phone column, that number.
  const phoneCell = (row: Record<string, string>, taken: string | null) => {
    const raw = columns.phone ? (row[columns.phone] ?? "").trim() : "";
    return taken && !toWhatsAppDigits(raw, defaultCountryCode) ? `+${taken}` : raw || null;
  };
  const inputs = read.map((r, i) => ({
    input: {
      name: r.name || null,
      phone: phoneCell(rows[i]!, r.phone),
      business: r.businessName,
      industry: r.industry,
      email: emailHeader ? (rows[i]![emailHeader] ?? "").trim() || null : null,
    },
    importable: !!r.phone,
    problem: r.skip,
  }));
  // The Data Quality page's country code for its checks (an unusable setting counts as 91).
  const checks = await checkDraftRows(
    inputs.map((i) => i.input),
    sanitizeCountryCode(callCountryCode),
  );
  const used = await findUsed(
    "whatsapp",
    checks.map((c, i) => ({ phone: c.phone, email: emailHeader ? (rows[i]![emailHeader] ?? null) : null, excludedReason: c.excludedReason })),
    { whatsappCountryCode: cc, callCountryCode },
  );
  return checks.map((c, i) => ({
    ...c,
    importable: inputs[i]!.importable,
    importProblem: inputs[i]!.importable ? null : `${WHATSAPP_NO_NUMBER}${inputs[i]!.problem ? ` (${inputs[i]!.problem})` : ""}`,
    alreadySaved: inputs[i]!.importable && !!used[i]!.inContacts,
    used: used[i]!,
  }));
}

/* ------------------------------------------------------------------ Voicecall Contact */

export type VoicecallDraftCheck = DraftCheck & { used: UsedInfo };

/** The Data Quality checks and the "already used" checks; "already in contacts" = this language's list. Read-only. */
export async function checkVoicecallDraft(
  rows: DraftRowInput[],
  language: string,
  callCountryCode: string,
  whatsappCountryCode: string | undefined,
): Promise<VoicecallDraftCheck[]> {
  const checks = await checkDraftRows(rows, callCountryCode);
  const used = await findUsed(
    "voicecall",
    checks.map((c) => ({ phone: c.phone, email: c.email, excludedReason: c.excludedReason })),
    { language, whatsappCountryCode: sanitizeCountryCode(whatsappCountryCode), callCountryCode },
  );
  return checks.map((c, i) => ({ ...c, used: used[i]! }));
}
