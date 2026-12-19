// Automation → LinkedIn Outreach (ENABLE_AUTOMATION + LINKEDIN_OUTREACH_ASSISTANT_ENABLED, migration 0052). ADMIN only.
//
// Either flag off: EVERY endpoint here answers 404 — checked before sign-in, so it is 404 for everyone.
// A manual assistant: it keeps a list, fills drafts and records what the admin did. It NEVER sends anything and never
// contacts LinkedIn (or any other service): the admin copies each text and sends it on LinkedIn themselves.
//
//   GET    /config                              switches, limits, variables, actions
//   GET|PUT /settings                           daily goal, time zone, WhatsApp number + text
//   GET|POST /templates, PUT|DELETE /templates/:id
//   GET    /contacts, POST /contacts (manual), POST /contacts/import (CSV / XLSX / Connections.csv)
//   GET    /inbox-contacts, POST /contacts/from-inbox   copy people from LinkedIn Inbox (read only there)
//   PATCH  /contacts/:id, POST /contacts/:id/action, POST /contacts/:id/reopen
//   GET    /today, GET /follow-ups, GET /dashboard, GET /events
//   GET    /do-not-contact, DELETE /do-not-contact/:id

import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import multer from "multer";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { isAutomationEnabled } from "../../config/automation.js";
import {
  ASSISTANT_ADD_MAX,
  ASSISTANT_GOAL,
  ASSISTANT_MESSAGE_MAX,
  ASSISTANT_NOTE_MAX,
  ASSISTANT_NOTE_RAW_MAX,
  ASSISTANT_NOTE_WARN,
  ASSISTANT_NOTES_MAX,
  ASSISTANT_TEMPLATE_NAME_MAX,
  FOLLOW_UP_MAX_DAYS,
  FOLLOW_UP_MIN_DAYS,
  isLinkedInAssistantEnabled,
  MAX_FOLLOW_UPS,
  WHATSAPP_TEXT_MAX,
} from "../../config/linkedinAssistant.js";
import { formatFromFilename, LinkedInImportError, parseLinkedInContactFile } from "../../domain/linkedinInbox/import.js";
import { ASSISTANT_ACTIONS, ASSISTANT_VARIABLES, CONTACT_STATUSES, LABELS, STATUS_LABELS, type AssistantAction } from "../../domain/linkedinAssistant/rules.js";
import * as store from "../../domain/linkedinAssistant/store.js";
import { columnProblem, pickedColumns, pickedGenders } from "../importColumns.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { AppError, badRequest, notFound } from "../errors.js";

export const linkedinAssistantRouter = Router();

const flagOn: RequestHandler = (_req, _res, next) => next(isAutomationEnabled() && isLinkedInAssistantEnabled() ? undefined : notFound("LinkedIn Outreach"));
linkedinAssistantRouter.use(flagOn);
linkedinAssistantRouter.use(authRequired, requireRole("ADMIN"));

const limiter = (limit: number) =>
  rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: true,
    keyGenerator: (req) => req.user?.id ?? req.ip ?? "anon",
    message: { error: "Too many requests — wait a minute and try again.", code: "rate_limited" },
  });
const read = limiter(240);
const write = limiter(120);

/** Domain errors → HTTP; a database without migration 0052 → a clear 503 instead of a 500. */
function toHttp(err: unknown): never {
  if (err instanceof store.AssistantError) throw new AppError(err.status, err.message, err.status === 404 ? "not_found" : err.status === 409 ? "conflict" : "bad_request", err.details);
  if (err instanceof LinkedInImportError) throw badRequest(err.message);
  if ((err as { code?: string })?.code === "P2021") throw new AppError(503, "LinkedIn Outreach tables are missing: run the database migration 0052_linkedin_assistant.", "migration_missing");
  throw err;
}
const safe =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch((err) => {
      try {
        toHttp(err);
      } catch (e) {
        next(e);
      }
    });

const parse = <S extends z.ZodTypeAny>(schema: S, body: unknown): z.output<S> => {
  const r = schema.safeParse(body);
  if (!r.success) throw badRequest(r.error.issues[0]?.message ?? "Invalid request", r.error.flatten());
  return r.data;
};

const me = (req: Request) => ({ id: req.user!.id, email: req.user!.email });
const paging = (q: Request["query"], max = 100) => ({
  page: Math.max(1, Number.parseInt(String(q.page ?? "1"), 10) || 1),
  pageSize: Math.min(max, Math.max(1, Number.parseInt(String(q.pageSize ?? "25"), 10) || 25)),
});
const text = (q: unknown) => (typeof q === "string" && q.trim() ? q.trim().slice(0, 200) : undefined);

/* ================================================================== config + settings */

linkedinAssistantRouter.get("/config", read, (_req, res) => {
  res.json({
    enabled: true,
    sendsNothing: true,
    variables: ASSISTANT_VARIABLES,
    statuses: CONTACT_STATUSES.map((s) => ({ key: s, label: STATUS_LABELS[s] })),
    actions: ASSISTANT_ACTIONS.map((a) => ({ key: a, label: LABELS[a] })),
    limits: {
      noteMax: ASSISTANT_NOTE_MAX,
      noteWarn: ASSISTANT_NOTE_WARN,
      messageMax: ASSISTANT_MESSAGE_MAX,
      nameMax: ASSISTANT_TEMPLATE_NAME_MAX,
      notesMax: ASSISTANT_NOTES_MAX,
      whatsappTextMax: WHATSAPP_TEXT_MAX,
      goal: ASSISTANT_GOAL,
      addMax: ASSISTANT_ADD_MAX,
    },
    followUps: { minDays: FOLLOW_UP_MIN_DAYS, maxDays: FOLLOW_UP_MAX_DAYS, max: MAX_FOLLOW_UPS },
  });
});

linkedinAssistantRouter.get(
  "/settings",
  read,
  safe(async (_req, res) => {
    res.json(store.settingsView(await store.getSettings()));
  }),
);

const settingsBody = z.object({
  dailyGoal: z.number().int(),
  timezone: z.string().min(1).max(64),
  whatsappNumber: z.string().trim().max(20),
  whatsappText: z.string().max(WHATSAPP_TEXT_MAX),
});
linkedinAssistantRouter.put(
  "/settings",
  write,
  safe(async (req, res) => {
    res.json(store.settingsView(await store.saveSettings(parse(settingsBody, req.body), me(req))));
  }),
);

/* ================================================================== templates */

const optionalMessage = z
  .string()
  .max(ASSISTANT_MESSAGE_MAX)
  .nullish()
  .transform((v) => (v && v.trim() ? v.trim() : null));
const templateBody = z.object({
  name: z.string().max(ASSISTANT_TEMPLATE_NAME_MAX).transform((v) => v.trim()),
  note: z.string().max(ASSISTANT_NOTE_RAW_MAX).transform((v) => v.trim()),
  followUp1: optionalMessage,
  followUp2: optionalMessage,
});

linkedinAssistantRouter.get(
  "/templates",
  read,
  safe(async (req, res) => {
    res.json({ items: await store.listTemplates(me(req)) });
  }),
);
linkedinAssistantRouter.post(
  "/templates",
  write,
  safe(async (req, res) => {
    res.status(201).json(await store.createTemplate(parse(templateBody, req.body), me(req)));
  }),
);
linkedinAssistantRouter.put(
  "/templates/:id",
  write,
  safe(async (req, res) => {
    res.json(await store.updateTemplate(req.params.id, parse(templateBody, req.body), me(req)));
  }),
);
linkedinAssistantRouter.delete(
  "/templates/:id",
  write,
  safe(async (req, res) => {
    await store.deleteTemplate(req.params.id, me(req));
    res.status(204).end();
  }),
);

/* ================================================================== the outreach list */

linkedinAssistantRouter.get(
  "/contacts",
  read,
  safe(async (req, res) => {
    const status = text(req.query.status);
    if (status && !(CONTACT_STATUSES as readonly string[]).includes(status)) throw badRequest("Unknown status");
    res.json(await store.listContacts({ status, search: text(req.query.search), ...paging(req.query) }));
  }),
);

const field = (max: number) => z.string().max(max).nullish();
const templateId = z.string().min(1).max(191).nullish().transform((v) => v ?? null);
const contactBody = z.object({
  profileUrl: z.string().min(1, "Paste the LinkedIn profile link").max(500),
  firstName: field(120),
  lastName: field(120),
  company: field(255),
  role: field(255),
  notes: field(ASSISTANT_NOTES_MAX),
  templateId,
});
linkedinAssistantRouter.post(
  "/contacts",
  write,
  safe(async (req, res) => {
    const { templateId: t, ...c } = parse(contactBody, req.body);
    const r = await store.addContacts([c], "manual", t, me(req));
    if (r.invalidUrl) throw badRequest("That isn't a LinkedIn profile link (https://www.linkedin.com/in/…).");
    res.status(r.added ? 201 : 200).json(r);
  }),
);

const IMPORT_MAX_BYTES = 20 * 1024 * 1024;
const importUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: IMPORT_MAX_BYTES, files: 1, fields: 3 } });
linkedinAssistantRouter.post(
  "/contacts/import",
  limiter(10),
  (req, res, next) =>
    importUpload.single("file")(req, res, (err: unknown) =>
      next(err ? badRequest((err as { code?: string }).code === "LIMIT_FILE_SIZE" ? "File is larger than 20 MB." : "Could not read the uploaded file") : undefined),
    ),
  safe(async (req, res) => {
    if (!req.file) throw badRequest("Choose a CSV or XLSX file");
    const format = formatFromFilename(req.file.originalname);
    if (!format) throw badRequest("Only .csv and .xlsx files can be imported.");
    const t = typeof req.body?.templateId === "string" && req.body.templateId ? String(req.body.templateId).slice(0, 191) : null;
    const genders = pickedGenders(req.body);
    const file = await parseLinkedInContactFile(req.file.buffer, format, ASSISTANT_ADD_MAX, pickedColumns(req.body)).catch(columnProblem);
    const saved = await store.addContacts(file.contacts.map(store.fromParsed), file.source, t, me(req), genders);
    res.json({
      source: file.source,
      totalRows: file.totalRows,
      invalidUrl: file.invalidUrl + saved.invalidUrl,
      duplicatesInFile: file.duplicatesInFile,
      skippedOverLimit: file.skippedOverLimit,
      skippedRows: file.skipped.slice(0, 200),
      added: saved.added,
      alreadyListed: saved.alreadyListed,
      doNotContact: saved.doNotContact,
    });
  }),
);

linkedinAssistantRouter.get(
  "/inbox-contacts",
  read,
  safe(async (req, res) => {
    res.json(await store.inboxContacts({ search: text(req.query.search), ...paging(req.query) }));
  }),
);
linkedinAssistantRouter.post(
  "/contacts/from-inbox",
  write,
  safe(async (req, res) => {
    const body = parse(z.object({ ids: z.array(z.string().min(1).max(191)).min(1, "Select at least one contact").max(ASSISTANT_ADD_MAX), templateId }), req.body);
    res.json(await store.addFromInbox(body.ids, body.templateId, me(req)));
  }),
);

const patchBody = z.object({ firstName: field(120), lastName: field(120), company: field(255), role: field(255), notes: field(ASSISTANT_NOTES_MAX), templateId: z.string().min(1).max(191).nullish() });
linkedinAssistantRouter.patch(
  "/contacts/:id",
  write,
  safe(async (req, res) => {
    res.json(store.contactView(await store.updateContact(req.params.id, parse(patchBody, req.body), me(req))));
  }),
);

linkedinAssistantRouter.post(
  "/contacts/:id/action",
  write,
  safe(async (req, res) => {
    const { action } = parse(z.object({ action: z.enum(ASSISTANT_ACTIONS as [AssistantAction, ...AssistantAction[]]) }), req.body);
    res.json(await store.applyAction(req.params.id, action, me(req)));
  }),
);
linkedinAssistantRouter.post(
  "/contacts/:id/reopen",
  write,
  safe(async (req, res) => {
    res.json(await store.reopen(req.params.id, me(req)));
  }),
);

/* ================================================================== today, follow-ups, dashboard, log */

linkedinAssistantRouter.get(
  "/today",
  read,
  safe(async (_req, res) => {
    res.json(await store.today());
  }),
);
linkedinAssistantRouter.get(
  "/follow-ups",
  read,
  safe(async (_req, res) => {
    res.json(await store.followUps());
  }),
);
linkedinAssistantRouter.get(
  "/dashboard",
  read,
  safe(async (_req, res) => {
    res.json(await store.dashboard());
  }),
);
linkedinAssistantRouter.get(
  "/events",
  read,
  safe(async (req, res) => {
    res.json(await store.events({ contactId: text(req.query.contactId), ...paging(req.query) }));
  }),
);

/* ================================================================== do-not-contact */

linkedinAssistantRouter.get(
  "/do-not-contact",
  read,
  safe(async (req, res) => {
    res.json(await store.doNotContact(paging(req.query)));
  }),
);
linkedinAssistantRouter.delete(
  "/do-not-contact/:id",
  write,
  safe(async (req, res) => {
    await store.removeDoNotContact(req.params.id, me(req));
    res.status(204).end();
  }),
);
