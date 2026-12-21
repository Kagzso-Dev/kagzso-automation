// AI Call Customers (Contacts page → "AI Call Customers" tab). ADMIN and EDITOR;
// 404 while ENABLE_AI_CALLS is off, like /api/ai-calls.
//
//   GET    /api/ai-call-customers               list (search, gender, stage, page)
//   GET    /api/ai-call-customers/callable      every live customer (AI Call modal source)
//   GET    /api/ai-call-customers/export        the list as a CSV, with the same filters
//   GET    /api/ai-call-customers/sample        sample .xlsx for the import
//   POST   /api/ai-call-customers/parse         upload .xlsx/.csv → headers, rows, detected columns
//   POST   /api/ai-call-customers/import        import mapped rows (valid rows only)
//   POST   /api/ai-call-customers               add one
//   PUT    /api/ai-call-customers/:id           edit
//   POST   /api/ai-call-customers/delete        soft delete { ids }
//   POST   /api/ai-call-customers/:id/restore   bring one archived customer back to its list
//   POST   /api/ai-call-customers/restore       restore selected archived customers { ids }
//   GET    /api/ai-call-customers/:id           detail: calls, follow-ups, timeline
//   POST   /api/ai-call-customers/:id/stage     review: approve / reject / change stage
//   POST   /api/ai-call-customers/:id/followups add a follow-up (pending approval)
//   POST   /api/ai-call-customers/:id/do-not-call/remove  "Allow calls again": reason + consent (ADMIN)
//   POST   /api/ai-call-customers/call          start AI calls for saved customers
//   POST   /api/ai-call-customers/add-to-languages     add one customer to several language lists (ADMIN)
//   POST   /api/ai-call-customers/copy-to-languages    copy ticked customers to other lists, dryRun = preview (ADMIN)
//   POST   /api/ai-call-customers/import-to-languages  import rows into several language lists (ADMIN)
//
// Each language has its own list: ?language=ta on list / callable / import / add (absent =
// English, exactly as before), and `language` in the /call body (only that list is called).
// The same number may be in each list once; do-not-call set in any list blocks it in every list.

import { Router, type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import {
  addCustomerToLanguagesInput,
  aiCallCustomerInput,
  aiCallLanguageQuery,
  bulkIdsInput,
  callAiCallCustomersInput,
  copyCustomersToLanguagesInput,
  createFollowupInput,
  detectAiCallCustomerColumns,
  idParam,
  importAiCallCustomersInput,
  importAiCallCustomersToLanguagesInput,
  listAiCallCustomersQuery,
  removeDoNotCallInput,
  setAiCallStageInput,
} from "@dispatch/shared";
import { aiCallsConfig } from "../../config/aiCalls.js";
import { aiCallFormatFromFilename, readAiCallSheetUpload } from "../../domain/aiCallImport.js";
import { IMPORT_MAX_ROWS } from "../../domain/importLimit.js";
import { importUpload, removeUpload, unreadableFile } from "../importUpload.js";
import {
  addCustomerToLanguages,
  callableCustomers,
  copyCustomersToLanguages,
  createCustomer,
  CustomerError,
  customerDetail,
  exportCustomers,
  importCustomers,
  importCustomersToLanguages,
  listCustomers,
  removeDoNotCall,
  restoreCustomers,
  setCustomerStage,
  softDeleteCustomers,
  updateCustomer,
} from "../../domain/aiCallCustomers.js";
import { buildSampleCustomersWorkbook } from "../../domain/aiCallCustomerSample.js";
import { createManualFollowup, FollowupError } from "../../domain/aiCallFollowups.js";
import { prisma } from "../../prisma.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { AppError, badRequest, wrap } from "../errors.js";
import { planAndStartAiCallRun } from "./aiCalls.js";

export const aiCallCustomersRouter = Router();

const limiter = (limit: number) =>
  rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: true,
    keyGenerator: (req) => req.user?.id ?? req.ip ?? "anon",
    message: { error: "Too many requests — wait a minute and try again.", code: "rate_limited" },
  });
const readLimiter = limiter(240);
const writeLimiter = limiter(120);
const callLimiter = limiter(10);

function featureGate(_req: Request, _res: Response, next: NextFunction) {
  if (!aiCallsConfig.enabled) return next(new AppError(404, "AI calls are disabled (set ENABLE_AI_CALLS=true)", "not_found"));
  next();
}
aiCallCustomersRouter.use(authRequired, featureGate, requireRole("ADMIN", "EDITOR"));

/** Domain errors → HTTP errors. */
function toHttp(err: unknown): never {
  if (err instanceof CustomerError || err instanceof FollowupError) {
    const code = err.status === 404 ? "not_found" : err.status === 409 ? "conflict" : err.status >= 500 ? "unavailable" : "bad_request";
    throw new AppError(err.status, err.message, code, err instanceof CustomerError ? err.details : undefined);
  }
  throw err;
}
const guarded = <T>(p: Promise<T>) => p.catch(toHttp);

aiCallCustomersRouter.get(
  "/",
  readLimiter,
  wrap(async (req, res) => {
    const { stage, ...q } = listAiCallCustomersQuery.parse(req.query);
    res.json(await listCustomers({ ...q, ...(stage === "ARCHIVED" ? { archived: true } : { stage }) }));
  }),
);

aiCallCustomersRouter.get(
  "/callable",
  readLimiter,
  wrap(async (req, res) => {
    const { language } = aiCallLanguageQuery.parse(req.query);
    res.json({ items: await callableCustomers(language) });
  }),
);

// The list on screen as a CSV: the same filters and search, every page.
aiCallCustomersRouter.get(
  "/export",
  readLimiter,
  wrap(async (req, res) => {
    const { stage, page: _page, pageSize: _size, ...q } = listAiCallCustomersQuery.parse(req.query);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="voicecall-contacts-${q.language}-${new Date().toISOString().slice(0, 10)}.csv"`);
    try {
      for await (const part of exportCustomers({ ...q, ...(stage === "ARCHIVED" ? { archived: true } : { stage }) })) res.write(part);
      res.end();
    } catch (err) {
      if (!res.headersSent) throw err;
      res.destroy(err instanceof Error ? err : undefined); // a cut-off download must not look complete
    }
  }),
);

aiCallCustomersRouter.get(
  "/sample",
  readLimiter,
  wrap(async (_req, res) => {
    const buf = await buildSampleCustomersWorkbook();
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="sample-ai-call-customers.xlsx"');
    res.send(buf);
  }),
);

aiCallCustomersRouter.post(
  "/parse",
  readLimiter,
  importUpload(),
  wrap(async (req, res) => {
    if (!req.file) throw badRequest("File required (multipart field 'file')");
    const file = req.file;
    let sheet;
    try {
      const format = aiCallFormatFromFilename(file.originalname);
      if (!format) throw badRequest("Unsupported file type — upload a .xlsx or .csv file");
      // A file over 5 MB is read row by row (up to 500 MB).
      sheet = await readAiCallSheetUpload(file.path, file.size, format, IMPORT_MAX_ROWS).catch(unreadableFile);
    } finally {
      await removeUpload(file);
    }
    if (sheet.headers.length === 0) throw badRequest("The file has no header row");
    if (sheet.rows.length === 0) throw badRequest("The file has no data rows");
    // rows: the first maxRows data rows of the file; totalRows: all of them (the import summary shows the rest as not imported).
    res.json({
      headers: sheet.headers,
      rows: sheet.rows,
      truncated: sheet.truncated,
      totalRows: sheet.totalRows,
      maxRows: sheet.maxRows,
      mapping: detectAiCallCustomerColumns(sheet.headers),
    });
  }),
);

aiCallCustomersRouter.post(
  "/import",
  writeLimiter,
  wrap(async (req, res) => {
    const { rows } = importAiCallCustomersInput.parse(req.body);
    const { language } = aiCallLanguageQuery.parse(req.query);
    res.json(await guarded(importCustomers(rows, req.user!.email, language)));
  }),
);

// Restore: an archived customer goes back to the main list (0048), in the stage it had. The call history is kept, so
// the schedule still never calls it again with the same flow. Not archived (e.g. restored already): { restored: false }.
aiCallCustomersRouter.post(
  "/:id/restore",
  writeLimiter,
  wrap(async (req, res) => {
    const id = String(req.params.id ?? "");
    const restored = (await restoreCustomers([id], req.user!.email)).length > 0;
    if (!restored) {
      const exists = await prisma.aiCallCustomer.findFirst({ where: { id, deletedAt: null }, select: { id: true } });
      if (!exists) throw new AppError(404, "Customer not found", "not_found");
    }
    res.json({ restored });
  }),
);

// Restore selected (the "Archived" filter): { ids } → how many came back. Ids not archived are skipped.
aiCallCustomersRouter.post(
  "/restore",
  writeLimiter,
  wrap(async (req, res) => {
    const { ids } = bulkIdsInput.parse(req.body);
    res.json({ restored: (await restoreCustomers(ids, req.user!.email)).length });
  }),
);

/* ------------------------------------------------------------------ several language lists (ADMIN) */

const adminOnly = requireRole("ADMIN");

aiCallCustomersRouter.post(
  "/add-to-languages",
  writeLimiter,
  adminOnly,
  wrap(async (req, res) => {
    const { customer, languages } = addCustomerToLanguagesInput.parse(req.body);
    res.json({ results: await guarded(addCustomerToLanguages(customer, req.user!.email, languages)) });
  }),
);

aiCallCustomersRouter.post(
  "/copy-to-languages",
  writeLimiter,
  adminOnly,
  wrap(async (req, res) => {
    const { ids, targets, dryRun } = copyCustomersToLanguagesInput.parse(req.body);
    res.json(await guarded(copyCustomersToLanguages(ids, targets, req.user!.email, dryRun)));
  }),
);

aiCallCustomersRouter.post(
  "/import-to-languages",
  writeLimiter,
  adminOnly,
  wrap(async (req, res) => {
    const { rows, languages } = importAiCallCustomersToLanguagesInput.parse(req.body);
    res.json({ results: await guarded(importCustomersToLanguages(rows, req.user!.email, languages)) });
  }),
);

aiCallCustomersRouter.post(
  "/delete",
  writeLimiter,
  wrap(async (req, res) => {
    const { ids } = bulkIdsInput.parse(req.body);
    res.json({ deleted: await softDeleteCustomers(ids, req.user!.email) });
  }),
);

aiCallCustomersRouter.post(
  "/call",
  callLimiter,
  wrap(async (req, res) => {
    const body = callAiCallCustomersInput.parse(req.body);
    // Rows in exactly the order the browser sent, so selectedIndexes line up.
    // A missing / deleted id, or a customer of another language's list, becomes an empty row
    // (reported as invalid, never dialled).
    const found = await prisma.aiCallCustomer.findMany({
      where: { id: { in: body.customerIds }, deletedAt: null, language: body.language },
      select: { id: true, customerName: true, gender: true, genderSource: true, followUpDetail: true, phone: true },
    });
    const byId = new Map(found.map((c) => [c.id, c]));
    const rows = body.customerIds.map((id) => {
      const c = byId.get(id);
      // genderEdited: the saved gender is final ("Not specified" too); only one nobody looked at yet is guessed.
      return { customerName: c?.customerName ?? null, gender: c?.gender ?? null, genderEdited: c?.genderSource != null, followUpDetail: c?.followUpDetail ?? null, phone: c?.phone ?? "" };
    });
    const { customerIds, ...rest } = body;
    const out = await planAndStartAiCallRun(
      { ...rest, rows },
      req.user!,
      customerIds.map((id) => (byId.has(id) ? id : null)),
    );
    res.status(out.status).json(out.json);
  }),
);

aiCallCustomersRouter.post(
  "/",
  writeLimiter,
  wrap(async (req, res) => {
    const input = aiCallCustomerInput.parse(req.body);
    const { language } = aiCallLanguageQuery.parse(req.query);
    res.status(201).json(await guarded(createCustomer(input, req.user!.email, language)));
  }),
);

aiCallCustomersRouter.get(
  "/:id",
  readLimiter,
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    res.json(await guarded(customerDetail(id)));
  }),
);

aiCallCustomersRouter.put(
  "/:id",
  writeLimiter,
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const input = aiCallCustomerInput.parse(req.body);
    res.json(await guarded(updateCustomer(id, input, req.user!.email)));
  }),
);

aiCallCustomersRouter.post(
  "/:id/stage",
  writeLimiter,
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const { stage, note } = setAiCallStageInput.parse(req.body);
    res.json(await guarded(setCustomerStage(id, stage, req.user!.email, note)));
  }),
);

// "Allow calls again": ADMIN only, with a reason and the customer's consent. 409 when the number is opted out on another
// channel (email / WhatsApp), which is lifted only on that channel's page.
aiCallCustomersRouter.post(
  "/:id/do-not-call/remove",
  writeLimiter,
  adminOnly,
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const { reason } = removeDoNotCallInput.parse(req.body);
    res.json(await guarded(removeDoNotCall(id, reason, req.user!.email)));
  }),
);

aiCallCustomersRouter.post(
  "/:id/followups",
  writeLimiter,
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const input = createFollowupInput.parse(req.body);
    res.status(201).json(await guarded(createManualFollowup(id, input, req.user!.email)));
  }),
);
