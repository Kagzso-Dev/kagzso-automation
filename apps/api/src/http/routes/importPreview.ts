// The preview shown before every contact import. READ ONLY: nothing is saved, queued, called or sent.
//
//   POST /api/import-preview/:kind         upload → the headings, the detected columns and the rows (the same first rows
//                                          the importer takes). The browser works out names, numbers and skipped rows with
//                                          the shared rules (@dispatch/shared contactImportRows.ts), which the importers use too.
//   POST /api/import-preview/:kind/check   { keys } → rows that the saved lists would skip (archived, refused domain,
//                                          do not contact, already listed), with the reason
//
// kind: whatsapp | email | linkedin_inbox | linkedin_assistant | data_quality (and voicecall for /check).
// Signed-in ADMIN and EDITOR, as the importers; LinkedIn Outreach and Data Quality are ADMIN only. Off features answer 404.

import { readFile } from "node:fs/promises";
import { Router, type Request, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { aiCallLanguage, detectImportColumns, IMPORT_KINDS, type ImportColumns, type ImportKind } from "@dispatch/shared";
import { aiCallsConfig } from "../../config/aiCalls.js";
import { isAutomationEnabled } from "../../config/automation.js";
import { ASSISTANT_ADD_MAX, isLinkedInAssistantEnabled } from "../../config/linkedinAssistant.js";
import { IMPORT_MAX_ROWS as LINKEDIN_MAX_ROWS, isLinkedInInboxEnabled } from "../../config/linkedinInbox.js";
import { whatsappConfig } from "../../config/whatsapp.js";
import { AI_CALL_IMPORT_MAX_ROWS, aiCallFormatFromFilename, readAiCallSheetUpload } from "../../domain/aiCallImport.js";
import { formatFromFilename, parseContactUpload } from "../../domain/contactImport.js";
import { savedRowNotes, type CheckKind } from "../../domain/importPreview.js";
import { IMPORT_MAX_ROWS } from "../../domain/importLimit.js";
import { LinkedInImportError, readLinkedInTable } from "../../domain/linkedinInbox/import.js";
import { importUpload, removeUpload, unreadableFile } from "../importUpload.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { badRequest, notFound, wrap } from "../errors.js";

export const importPreviewRouter = Router();
importPreviewRouter.use(authRequired, requireRole("ADMIN", "EDITOR"));
importPreviewRouter.use(
  rateLimit({
    windowMs: 60_000,
    limit: 60,
    standardHeaders: true,
    keyGenerator: (req) => req.user?.id ?? req.ip ?? "anon",
    message: { error: "Too many requests — wait a minute and try again.", code: "rate_limited" },
  }),
);

const ADMIN_ONLY = new Set<string>(["linkedin_assistant", "data_quality"]);
const isOn = (kind: string): boolean => {
  if (kind === "linkedin_inbox") return isAutomationEnabled() && isLinkedInInboxEnabled();
  if (kind === "linkedin_assistant") return isAutomationEnabled() && isLinkedInAssistantEnabled();
  if (kind === "voicecall") return aiCallsConfig.enabled;
  return true;
};
const allowed =
  (kinds: readonly string[]): RequestHandler =>
  (req, res, next) => {
    const kind = String(req.params.kind);
    if (!kinds.includes(kind) || !isOn(kind)) return next(notFound("Import preview"));
    return ADMIN_ONLY.has(kind) ? requireRole("ADMIN")(req, res, next) : next();
  };

interface Preview {
  headers: string[];
  rows: Record<string, string>[];
  columns: ImportColumns;
  totalRows: number;
  maxRows: number;
}

async function readPreview(kind: ImportKind, file: NonNullable<Request["file"]>): Promise<Preview> {
  if (kind === "email" && formatFromFilename(file.originalname) === "pdf") {
    // A PDF gives email addresses only: there are no names to read.
    const { contacts, limit } = await parseContactUpload(file.path, file.size, "pdf").catch(unreadableFile);
    const headers = ["Email"];
    return { headers, rows: contacts.map((c) => ({ Email: c.email })), columns: detectImportColumns("email", headers), totalRows: limit.totalRows, maxRows: limit.maxRows };
  }
  const format = aiCallFormatFromFilename(file.originalname);
  if (!format) throw badRequest(`Unsupported file type — upload a .csv${kind === "email" ? ", .xlsx or .pdf" : " or .xlsx"} file`);
  if (kind === "linkedin_inbox" || kind === "linkedin_assistant") {
    const maxRows = kind === "linkedin_inbox" ? LINKEDIN_MAX_ROWS : ASSISTANT_ADD_MAX;
    const table = await readLinkedInTable(await readFile(file.path), format).catch((err) => {
      throw err instanceof LinkedInImportError ? badRequest(err.message) : err;
    });
    return { headers: table.headers, rows: table.rows.slice(0, maxRows), columns: table.columns, totalRows: table.rows.length, maxRows };
  }
  const maxRows = kind === "data_quality" ? AI_CALL_IMPORT_MAX_ROWS : IMPORT_MAX_ROWS;
  const sheet = await readAiCallSheetUpload(file.path, file.size, format, maxRows).catch(unreadableFile);
  return { headers: sheet.headers, rows: sheet.rows, columns: detectImportColumns(kind, sheet.headers, sheet.rows), totalRows: sheet.totalRows, maxRows };
}

// The importers' own file limits.
const bigUpload = importUpload();
const smallUpload = importUpload(20 * 1024 * 1024);
const upload: RequestHandler = (req, res, next) => (["whatsapp", "email"].includes(String(req.params.kind)) ? bigUpload : smallUpload)(req, res, next);

importPreviewRouter.post(
  "/:kind",
  allowed(IMPORT_KINDS),
  upload,
  wrap(async (req, res) => {
    if (!req.file) throw badRequest("File required (multipart field 'file')");
    const kind = req.params.kind as ImportKind;
    let p: Preview;
    try {
      p = await readPreview(kind, req.file);
    } finally {
      await removeUpload(req.file);
    }
    if (p.headers.length === 0) throw badRequest("The file has no header row");
    if (p.rows.length === 0) throw badRequest("The file has no data rows");
    res.json({ filename: req.file.originalname, ...p, countryCode: whatsappConfig.defaultCountryCode ?? null });
  }),
);

const CHECK_KINDS = ["whatsapp", "email", "linkedin_assistant", "voicecall"] as const satisfies readonly CheckKind[];
const checkInput = z.object({ keys: z.array(z.string().min(1).max(500)).max(AI_CALL_IMPORT_MAX_ROWS), language: aiCallLanguage.default("en") }).strict();

importPreviewRouter.post(
  "/:kind/check",
  allowed(CHECK_KINDS),
  wrap(async (req, res) => {
    const { keys, language } = checkInput.parse(req.body);
    res.json({ rows: await savedRowNotes(req.params.kind as CheckKind, [...new Set(keys)], language) });
  }),
);
