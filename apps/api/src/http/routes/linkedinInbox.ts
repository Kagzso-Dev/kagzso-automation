// Automation → LinkedIn Inbox (ENABLE_AUTOMATION + ENABLE_LINKEDIN_INBOX, migration 0049). Admins and editors;
// settings, mode, Resume and Full auto are ADMIN only.
//
// Either flag off: EVERY endpoint here answers 404 — checked before sign-in, so it is 404 for everyone.
// Assisted mode (default) never touches LinkedIn: the page hands out one card at a time and a person sends it on
// LinkedIn, then records what they did. Full auto (LINKEDIN_FULL_AUTO_ENABLED, off by default; its endpoints 404 while
// off) hands the SAME cards, through the SAME gate (pause, window, gap, caps), to a runner on the admin's own computer
// (tools/linkedin-inbox-runner), which signs in with a short-lived runner key — never with LinkedIn credentials.
//
//   GET    /config                         switches, limits, variables, the Full auto warning
//   GET    /overview                       settings, counters, what may happen next, runner status
//   PUT    /settings                       caps, gap, working window (ADMIN)
//   POST   /mode                           { mode: assisted | full_auto, confirm } (ADMIN; full_auto needs the flag)
//   POST   /pause | /resume                pause (anyone) / resume (ADMIN)
//   POST   /warning                        "LinkedIn showed a warning": pause at once
//   GET    /events                         audit trail (ADMIN)
//   GET|POST /templates, PUT|DELETE /templates/:id, POST /templates/:id/media, DELETE /templates/:id/media/:mediaId
//   GET    /media/:mediaId/file            a template file (thumbnail / download)
//   GET    /contacts, POST /contacts/import | /ids | /business | /connection-status | /replied | /delete
//   POST   /queue, GET /queue/next, POST /queue/:id/complete | /queue/:id/release, POST /queue/remove
//   GET    /actions, GET /actions/export.csv
//   POST|DELETE /full-auto/runner-key      (ADMIN, Full auto flag)
//   GET    /runs/current, POST /runs, POST /runs/:id/stop    Run DM (ADMIN, Full auto flag; migration 0050)
//   Runner (X-Runner-Key, Full auto flag; the helper on the admin's PC, only inside a Run DM run):
//     POST /runner/heartbeat (→ the run to do, if any), GET /runner/runs/:id, POST /runner/runs/:id/step,
//     GET /runner/runs/:id/next, POST /runner/runs/:id/check | /result | /end, GET /runner/media/:mediaId,
//     POST /runner/warning

import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import multer from "multer";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { isAutomationEnabled } from "../../config/automation.js";
import {
  CONNECTION_NOTE_MAX,
  FULL_AUTO_WARNING,
  isLinkedInFullAutoEnabled,
  isLinkedInInboxEnabled,
  LIMITS,
  MAX_CONSECUTIVE_FAILURES,
  MAX_MEDIA_PER_TEMPLATE,
  QUEUE_MAX_CONTACTS,
  RUN_DM_LIMITS,
  TEMPLATE_BODY_MAX,
  TEMPLATE_NAME_MAX,
} from "../../config/linkedinInbox.js";
import { formatFromFilename, LinkedInImportError, parseLinkedInContactFile } from "../../domain/linkedinInbox/import.js";
import { MEDIA_RULES, MEDIA_UPLOAD_MAX_BYTES, MediaError, readMedia, removeMedia, safeFilename, storeMedia, validateMedia } from "../../domain/linkedinInbox/media.js";
import {
  CONNECTION_STATUSES,
  connectionNoteProblem,
  MESSAGE_STATUSES,
  TEMPLATE_VARIABLES,
  unknownVariables,
  WARNING_KINDS,
  windowState,
} from "../../domain/linkedinInbox/rules.js";
import * as runs from "../../domain/linkedinInbox/runs.js";
import { LINKEDIN_RUN_STEP_KEYS, LINKEDIN_RUN_STEPS } from "../../domain/linkedinInbox/runRules.js";
import * as store from "../../domain/linkedinInbox/store.js";
import { prisma } from "../../prisma.js";
import { columnProblem, pickedColumns, pickedGenders } from "../importColumns.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { AppError, badRequest, forbidden, notFound, unauthorized, wrap } from "../errors.js";

export const linkedinInboxRouter = Router();

const flagOn: RequestHandler = (_req, _res, next) => next(isAutomationEnabled() && isLinkedInInboxEnabled() ? undefined : notFound("LinkedIn Inbox"));
const fullAutoOn: RequestHandler = (_req, _res, next) => next(isLinkedInFullAutoEnabled() ? undefined : notFound("Full auto"));
linkedinInboxRouter.use(flagOn);

const limiter = (limit: number) =>
  rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: true,
    keyGenerator: (req) => req.user?.id ?? req.ip ?? "anon",
    message: { error: "Too many requests — wait a minute and try again.", code: "rate_limited" },
  });

/** Domain errors → HTTP; a database without migration 0049 → a clear 503 instead of a 500. */
function toHttp(err: unknown): never {
  if (err instanceof store.InboxError) throw new AppError(err.status, err.message, err.status === 404 ? "not_found" : err.status === 409 ? "conflict" : "bad_request", err.details);
  if (err instanceof MediaError) throw new AppError(err.status, err.message, err.status === 404 ? "not_found" : "bad_request");
  if (err instanceof LinkedInImportError) throw badRequest(err.message);
  if ((err as { code?: string })?.code === "P2021")
    throw new AppError(503, "LinkedIn Inbox tables are missing: run the database migrations (0049_linkedin_inbox, 0050_linkedin_inbox_runs).", "migration_missing");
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

const parse = <T>(schema: z.ZodType<T>, body: unknown): T => {
  const r = schema.safeParse(body);
  if (!r.success) throw badRequest(r.error.issues[0]?.message ?? "Invalid request", r.error.flatten());
  return r.data;
};

/* ================================================================== Full auto runner (no user session) */
// Mounted before sign-in: the runner has no user token, only the runner key. Full auto flag off → 404.

const runnerLimiter = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, keyGenerator: (req) => req.ip ?? "anon" });
const runnerAuth: RequestHandler = (req, _res, next) => {
  store
    .getSettings()
    .then((s) => next(store.runnerKeyValid(s, req.header("x-runner-key") ?? undefined) ? undefined : unauthorized("Runner key missing, wrong or expired, or Full auto is off")))
    .catch((err) => {
      try {
        toHttp(err);
      } catch (e) {
        next(e);
      }
    });
};
const runner = Router();
runner.use(fullAutoOn, runnerLimiter, runnerAuth);
linkedinInboxRouter.use("/runner", runner);

runner.post(
  "/heartbeat",
  safe(async (req, res) => {
    const { loggedIn } = parse(z.object({ loggedIn: z.boolean() }), req.body);
    res.json({ ok: true, ...(await runs.helperPoll(loggedIn)) });
  }),
);

// Run DM: the helper acts ONLY inside a run an admin started with "Run DM"; every answer may say stop.
runner.get(
  "/runs/:id",
  safe(async (req, res) => {
    res.json(await runs.helperState(req.params.id));
  }),
);

const stepBody = z.object({
  step: z.enum(LINKEDIN_RUN_STEP_KEYS as unknown as [string, ...string[]]),
  result: z.string().max(24).nullish(),
  detail: z.string().max(500).nullish(),
  error: z.string().max(500).nullish(),
  actionId: z.string().max(191).nullish(),
});
runner.post(
  "/runs/:id/step",
  safe(async (req, res) => {
    const body = parse(stepBody, req.body);
    res.json(await runs.helperStep(req.params.id, { ...body, step: body.step as (typeof LINKEDIN_RUN_STEP_KEYS)[number] }));
  }),
);

runner.get(
  "/runs/:id/next",
  safe(async (req, res) => {
    const r = await runs.helperNext(req.params.id, req.query.from === "messaging" ? "messaging" : "next");
    if ("card" in r && r.card) res.json({ stop: false, card: runCardView(r.card) });
    else res.json(r);
  }),
);

runner.post(
  "/runs/:id/check",
  safe(async (req, res) => {
    const body = parse(z.object({ actionId: z.string().min(1).max(191), kind: z.enum(["dm", "request"]) }), req.body);
    res.json(await runs.helperCheck(req.params.id, body));
  }),
);

runner.post(
  "/runs/:id/result",
  safe(async (req, res) => {
    const body = parse(
      z.object({
        actionId: z.string().min(1).max(191),
        outcome: z.enum(["sent_dm", "sent_request", "request_pending", "failed"]),
        error: z.string().max(500).nullish(),
        selectorMissing: z.boolean().optional(),
      }),
      req.body,
    );
    res.json(await runs.helperResult(req.params.id, body));
  }),
);

runner.post(
  "/runs/:id/end",
  safe(async (req, res) => {
    const body = parse(z.object({ reason: z.enum(["stopped", "browser_closed", "login_lost", "error"]), message: z.string().max(300).nullish() }), req.body);
    res.json(await runs.helperEnd(req.params.id, body));
  }),
);

runner.get(
  "/media/:mediaId",
  safe(async (req, res) => {
    // Only a file of the template of the queue item the helper holds right now (Run DM decides 5A/5B on the profile).
    const media = await prisma.linkedInInboxMedia.findUnique({ where: { id: req.params.mediaId } });
    const held = media && (await prisma.linkedInInboxAction.findFirst({ where: { status: "in_progress", claimedBy: "runner", templateId: media.templateId } }));
    if (!media || !held) throw notFound("File");
    sendFile(res, media, await readMedia(media.storageKey), true);
  }),
);

const warningBody = z.object({ kind: z.enum(WARNING_KINDS), text: z.string().max(1000).nullish(), actionId: z.string().max(191).nullish(), runId: z.string().max(191).nullish() });
runner.post(
  "/warning",
  safe(async (req, res) => {
    const body = parse(warningBody, req.body);
    res.json(await runs.helperWarning(body.runId ?? null, body.kind, body.text ?? null, body.actionId ?? null));
  }),
);

/* ================================================================== signed-in routes */

linkedinInboxRouter.use(authRequired, requireRole("ADMIN", "EDITOR"));
const read = limiter(240);
const write = limiter(60);
const adminOnly = requireRole("ADMIN");
const me = (req: Request) => ({ id: req.user!.id, email: req.user!.email });

function settingsView(s: Awaited<ReturnType<typeof store.getSettings>>) {
  return {
    mode: isLinkedInFullAutoEnabled() ? s.mode : "assisted",
    savedMode: s.mode,
    dailyDmCap: s.dailyDmCap,
    dailyRequestCap: s.dailyRequestCap,
    weeklyRequestCap: s.weeklyRequestCap,
    gapMinSeconds: s.gapMinSeconds,
    gapMaxSeconds: s.gapMaxSeconds,
    startTime: s.startTime,
    endTime: s.endTime,
    timezone: s.timezone,
    startDate: s.startDate,
    endDate: s.endDate,
    paused: s.paused,
    pauseReason: s.pauseReason,
    pausedAt: s.pausedAt,
    consecutiveFailures: s.consecutiveFailures,
    nextActionAt: s.nextActionAt,
    fullAutoConsent: s.fullAutoConsentAt ? { email: s.fullAutoConsentByEmail, at: s.fullAutoConsentAt } : null,
  };
}

function gateView(g: Awaited<ReturnType<typeof store.currentGate>>["gate"]) {
  return g.ok ? { ok: true as const, kinds: g.kinds } : { ok: false as const, reason: g.reason, message: g.message, until: g.until };
}

function mediaView(m: { id: string; kind: string; mimeType: string; filename: string; sizeBytes: number }) {
  return { id: m.id, kind: m.kind, mimeType: m.mimeType, filename: m.filename, sizeBytes: m.sizeBytes };
}

function cardView(c: store.Card) {
  const { contact, action, template } = c;
  return {
    actionId: action.id,
    kind: action.kind,
    contact: {
      id: contact.id,
      name: action.contactName,
      firstName: contact.firstName,
      lastName: contact.lastName,
      company: contact.company,
      position: contact.position,
      profileUrl: contact.profileUrl,
      connectionStatus: contact.connectionStatus,
    },
    template: { id: template.id, name: template.name },
    message: c.message,
    note: c.note,
    missing: c.missing,
    media: action.kind === "dm" ? template.media.map(mediaView) : [], // a connection request carries no media
    openUrl: contact.profileUrl,
  };
}

/** A Run DM card for the helper: both texts and the template's files; the profile decides Step 5A or 5B. */
function runCardView(c: store.Card) {
  return { ...cardView(c), plannedKind: c.action.kind, media: c.template.media.map(mediaView) };
}

function sendFile(res: Response, m: { mimeType: string; filename: string }, buf: Buffer, download = false) {
  res.setHeader("Content-Type", m.mimeType);
  res.setHeader("Content-Length", String(buf.length));
  res.setHeader("Cache-Control", "private, max-age=300");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Disposition", `${download ? "attachment" : "inline"}; filename="${m.filename.replace(/"/g, "")}"`);
  res.end(buf);
}

linkedinInboxRouter.get(
  "/config",
  read,
  wrap(async (req, res) => {
    res.json({
      enabled: true,
      fullAutoAvailable: isLinkedInFullAutoEnabled() && req.user!.role === "ADMIN",
      fullAutoWarning: FULL_AUTO_WARNING,
      limits: LIMITS,
      runDmLimits: RUN_DM_LIMITS,
      noteMax: CONNECTION_NOTE_MAX,
      maxMediaPerTemplate: MAX_MEDIA_PER_TEMPLATE,
      maxConsecutiveFailures: MAX_CONSECUTIVE_FAILURES,
      queueMaxContacts: QUEUE_MAX_CONTACTS,
      media: { image: { maxBytes: MEDIA_RULES.image.maxBytes, types: Object.keys(MEDIA_RULES.image.types) }, video: { maxBytes: MEDIA_RULES.video.maxBytes, types: Object.keys(MEDIA_RULES.video.types) } },
      variables: TEMPLATE_VARIABLES,
      connectionStatuses: CONNECTION_STATUSES,
      messageStatuses: MESSAGE_STATUSES,
    });
  }),
);

linkedinInboxRouter.get(
  "/overview",
  read,
  safe(async (_req, res) => {
    const s = await store.getSettings();
    const now = new Date();
    const { gate } = await store.currentGate(s, now);
    const fullAuto = isLinkedInFullAutoEnabled();
    res.json({
      settings: settingsView(s),
      stats: await store.stats(now),
      gate: gateView(gate),
      window: windowState(s, now),
      runner:
        fullAuto && s.mode === "full_auto"
          ? { keyActive: !!s.runnerKeyHash && !!s.runnerKeyExpiresAt && s.runnerKeyExpiresAt > now, keyExpiresAt: s.runnerKeyExpiresAt, seenAt: s.runnerSeenAt, loggedIn: s.runnerLoggedIn }
          : null,
    });
  }),
);

/* ------------------------------------------------------------------ settings, mode, pause */

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:mm");
const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").nullable();
const settingsBody = z.object({
  dailyDmCap: z.number().int(),
  dailyRequestCap: z.number().int(),
  weeklyRequestCap: z.number().int(),
  gapMinSeconds: z.number().int(),
  gapMaxSeconds: z.number().int(),
  startTime: hhmm,
  endTime: hhmm,
  timezone: z.string().min(1).max(64),
  startDate: dateKey,
  endDate: dateKey,
});

linkedinInboxRouter.put(
  "/settings",
  adminOnly,
  write,
  safe(async (req, res) => {
    const s = await store.saveSettings(parse(settingsBody, req.body), me(req));
    res.json({ settings: settingsView(s) });
  }),
);

/* ------------------------------------------------------------------ Settings → Run DM (migration 0051; ADMIN; Full auto flag) */
// Run DM's own keys. The helper token is never returned and never accepted in this body: it is created by POST
// /settings/run-dm/token (shown once, only its sha256 and last 4 characters kept) and removed by DELETE.

function runDmSettingsView(s: Awaited<ReturnType<typeof store.getSettings>>) {
  return {
    enabled: s.runDmEnabled,
    helperUrl: s.runDmHelperUrl,
    helperToken: s.runDmHelperTokenHash
      ? { set: true as const, masked: `lir_••••••••${s.runDmHelperTokenHint ?? ""}`, createdAt: s.runDmHelperTokenAt, createdBy: s.runDmHelperTokenBy }
      : { set: false as const },
    dailyDmCap: s.runDmDailyDmCap,
    dailyRequestCap: s.runDmDailyRequestCap,
    weeklyRequestCap: s.runDmWeeklyRequestCap,
    gapMinSeconds: s.runDmGapMinSeconds,
    gapMaxSeconds: s.runDmGapMaxSeconds,
    startTime: s.runDmStartTime,
    endTime: s.runDmEndTime,
    timezone: s.runDmTimezone,
    fallbackCompany: s.runDmFallbackCompany,
    fallbackPosition: s.runDmFallbackPosition,
  };
}

const optionalText = (max: number) =>
  z
    .string()
    .max(max)
    .nullable()
    .transform((v) => (v == null || v.trim() === "" ? null : v.trim()));
const runDmSettingsBody = z
  .object({
    enabled: z.boolean(),
    helperUrl: optionalText(500),
    dailyDmCap: z.number().int(),
    dailyRequestCap: z.number().int(),
    weeklyRequestCap: z.number().int(),
    gapMinSeconds: z.number().int(),
    gapMaxSeconds: z.number().int(),
    startTime: hhmm,
    endTime: hhmm,
    timezone: z.string().min(1).max(64),
    fallbackCompany: optionalText(500),
    fallbackPosition: optionalText(500),
  })
  .strict();

linkedinInboxRouter.get(
  "/settings/run-dm",
  fullAutoOn,
  adminOnly,
  read,
  safe(async (_req, res) => {
    res.json({ settings: runDmSettingsView(await store.getSettings()), limits: RUN_DM_LIMITS });
  }),
);

linkedinInboxRouter.put(
  "/settings/run-dm",
  fullAutoOn,
  adminOnly,
  write,
  safe(async (req, res) => {
    const s = await store.saveRunDmSettings(parse(runDmSettingsBody, req.body), me(req));
    if (!s.runDmEnabled) await runs.pauseActiveRun("run_dm_off", `Run DM was turned off in Settings by ${req.user!.email}.`);
    res.json({ settings: runDmSettingsView(s) });
  }),
);

linkedinInboxRouter.post(
  "/settings/run-dm/token",
  fullAutoOn,
  adminOnly,
  limiter(10),
  safe(async (req, res) => {
    const { token } = await store.createRunDmHelperToken(me(req));
    // The only response that carries the token; it is not logged and can't be read again.
    res.status(201).json({ token, settings: runDmSettingsView(await store.getSettings()) });
  }),
);

linkedinInboxRouter.delete(
  "/settings/run-dm/token",
  fullAutoOn,
  adminOnly,
  write,
  safe(async (req, res) => {
    await store.removeRunDmHelperToken(me(req));
    res.json({ settings: runDmSettingsView(await store.getSettings()) });
  }),
);

linkedinInboxRouter.post(
  "/mode",
  adminOnly,
  write,
  safe(async (req, res) => {
    const body = parse(z.object({ mode: z.enum(["assisted", "full_auto"]), confirm: z.boolean().optional() }), req.body);
    if (body.mode === "full_auto" && !isLinkedInFullAutoEnabled()) throw notFound("Full auto");
    const s = await store.setMode(body.mode, body.confirm === true, me(req));
    if (body.mode === "assisted") await runs.pauseActiveRun("mode_changed", `Switched to Assisted by ${req.user!.email}.`);
    res.json({ settings: settingsView(s) });
  }),
);

linkedinInboxRouter.post(
  "/pause",
  write,
  safe(async (req, res) => {
    const { reason } = parse(z.object({ reason: z.string().max(300).optional() }), req.body ?? {});
    const s = await store.pause(reason?.trim() ? `Paused by ${req.user!.email}: ${reason.trim()}` : `Paused by ${req.user!.email}`, me(req));
    await runs.pauseActiveRun("inbox_paused", s.pauseReason ?? "Paused.");
    res.json({ settings: settingsView(s) });
  }),
);

linkedinInboxRouter.post(
  "/resume",
  adminOnly,
  write,
  safe(async (req, res) => {
    res.json({ settings: settingsView(await store.resume(me(req))) });
  }),
);

linkedinInboxRouter.post(
  "/warning",
  write,
  safe(async (req, res) => {
    const body = parse(warningBody, req.body);
    const s = await store.reportWarning(body.kind, body.text ?? null, body.actionId ?? null, me(req));
    await runs.pauseActiveRun("warning", s.pauseReason ?? "LinkedIn showed a warning.");
    res.json({ settings: settingsView(s) });
  }),
);

linkedinInboxRouter.get(
  "/events",
  adminOnly,
  read,
  safe(async (_req, res) => {
    res.json({ items: await store.recentEvents(30) });
  }),
);

/* ------------------------------------------------------------------ templates */

const templateBody = z.object({
  name: z.string().trim().min(1, "Give the template a name").max(TEMPLATE_NAME_MAX),
  body: z.string().trim().min(1, "Write the message").max(TEMPLATE_BODY_MAX),
  connectionNote: z.string().trim().max(1000).nullish(),
});

function checkTemplate(input: z.infer<typeof templateBody>) {
  const note = input.connectionNote?.trim() || null;
  const unknown = [...unknownVariables(input.body), ...unknownVariables(note ?? "")];
  if (unknown.length) throw badRequest(`Unknown variable${unknown.length > 1 ? "s" : ""}: ${unknown.map((v) => `{{${v}}}`).join(", ")}. Use {{first_name}}, {{last_name}}, {{company}} or {{position}}.`);
  const problem = connectionNoteProblem(note);
  if (problem) throw badRequest(problem);
  return { name: input.name, body: input.body, connectionNote: note };
}

const templateView = (t: Awaited<ReturnType<typeof store.getTemplate>>) => ({
  id: t.id,
  name: t.name,
  body: t.body,
  connectionNote: t.connectionNote,
  createdByEmail: t.createdByEmail,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
  media: t.media.map(mediaView),
});

linkedinInboxRouter.get(
  "/templates",
  read,
  safe(async (_req, res) => {
    res.json({ items: (await store.listTemplates()).map(templateView) });
  }),
);

linkedinInboxRouter.post(
  "/templates",
  write,
  safe(async (req, res) => {
    res.status(201).json(templateView(await store.createTemplate(checkTemplate(parse(templateBody, req.body)), me(req))));
  }),
);

linkedinInboxRouter.put(
  "/templates/:id",
  write,
  safe(async (req, res) => {
    res.json(templateView(await store.updateTemplate(req.params.id, checkTemplate(parse(templateBody, req.body)))));
  }),
);

linkedinInboxRouter.delete(
  "/templates/:id",
  write,
  safe(async (req, res) => {
    res.json(await store.deleteTemplate(req.params.id, me(req)));
  }),
);

const mediaUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MEDIA_UPLOAD_MAX_BYTES, files: 1, fields: 2 } });
const acceptMedia = (req: Request, res: Response, next: NextFunction) =>
  mediaUpload.single("file")(req, res, (err: unknown) => {
    if (!err) return next();
    const code = (err as { code?: string }).code;
    next(badRequest(code === "LIMIT_FILE_SIZE" ? "File is too large: images up to 5 MB, videos up to 20 MB." : "Could not read the uploaded file"));
  });

linkedinInboxRouter.post(
  "/templates/:id/media",
  write,
  acceptMedia,
  safe(async (req, res) => {
    const t = await store.getTemplate(req.params.id);
    if (!req.file) throw badRequest("Choose a file to attach");
    if (t.media.length >= MAX_MEDIA_PER_TEMPLATE) throw badRequest(`A template can have at most ${MAX_MEDIA_PER_TEMPLATE} files.`);
    const v = validateMedia(req.file.buffer);
    if (v.kind === "video" && t.media.some((m) => m.kind === "video")) throw badRequest("A template can have one video.");
    const key = await storeMedia(req.file.buffer, v.ext);
    try {
      const m = await prisma.linkedInInboxMedia.create({
        data: {
          templateId: t.id,
          kind: v.kind,
          mimeType: v.mimeType,
          filename: safeFilename(req.file.originalname, v.ext),
          sizeBytes: v.sizeBytes,
          sha256: v.sha256,
          storageKey: key,
          position: t.media.length,
        },
      });
      res.status(201).json(mediaView(m));
    } catch (err) {
      await removeMedia(key);
      throw err;
    }
  }),
);

linkedinInboxRouter.delete(
  "/templates/:id/media/:mediaId",
  write,
  safe(async (req, res) => {
    const m = await prisma.linkedInInboxMedia.findUnique({ where: { id: req.params.mediaId } });
    if (!m || m.templateId !== req.params.id) throw notFound("File");
    await prisma.linkedInInboxMedia.delete({ where: { id: m.id } });
    await removeMedia(m.storageKey);
    res.json({ ok: true });
  }),
);

linkedinInboxRouter.get(
  "/media/:mediaId/file",
  read,
  safe(async (req, res) => {
    const m = await prisma.linkedInInboxMedia.findUnique({ where: { id: req.params.mediaId } });
    if (!m) throw notFound("File");
    sendFile(res, m, await readMedia(m.storageKey), req.query.download === "1");
  }),
);

/* ------------------------------------------------------------------ contacts */

const boolParam = (v: unknown) => (v === "true" ? true : v === "false" ? false : undefined);
const filtersFrom = (q: Record<string, unknown>): store.ContactFilters => ({
  search: typeof q.search === "string" ? q.search.slice(0, 200) : undefined,
  company: typeof q.company === "string" ? q.company.slice(0, 200) : undefined,
  position: typeof q.position === "string" ? q.position.slice(0, 200) : undefined,
  connectionStatus: typeof q.connectionStatus === "string" && (CONNECTION_STATUSES as readonly string[]).includes(q.connectionStatus) ? q.connectionStatus : undefined,
  messageStatus:
    typeof q.messageStatus === "string" && ([...MESSAGE_STATUSES, "none"] as readonly string[]).includes(q.messageStatus) ? q.messageStatus : undefined,
  business: boolParam(q.business),
});
const pageOf = (q: Record<string, unknown>, max = 200) => {
  const page = Math.max(1, Number.parseInt(String(q.page ?? "1"), 10) || 1);
  const pageSize = Math.min(max, Math.max(1, Number.parseInt(String(q.pageSize ?? "50"), 10) || 50));
  return { page, pageSize };
};

linkedinInboxRouter.get(
  "/contacts",
  read,
  safe(async (req, res) => {
    const { page, pageSize } = pageOf(req.query);
    res.json(await store.listContacts(filtersFrom(req.query), page, pageSize));
  }),
);

linkedinInboxRouter.post(
  "/contacts/ids",
  read,
  safe(async (req, res) => {
    res.json({ ids: await store.contactIdsMatching(filtersFrom(req.body ?? {})), cap: QUEUE_MAX_CONTACTS });
  }),
);

const IMPORT_MAX_BYTES = 20 * 1024 * 1024;
const importUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: IMPORT_MAX_BYTES, files: 1, fields: 3 } });
linkedinInboxRouter.post(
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
    const genders = pickedGenders(req.body);
    const read = await parseLinkedInContactFile(req.file.buffer, format, undefined, pickedColumns(req.body)).catch(columnProblem);
    const saved = await store.importContacts(read.contacts, read.source, genders);
    res.json({
      source: read.source,
      totalRows: read.totalRows,
      invalidUrl: read.invalidUrl,
      duplicatesInFile: read.duplicatesInFile,
      skippedOverLimit: read.skippedOverLimit,
      skippedRows: read.skipped.slice(0, 200),
      ...saved,
    });
  }),
);

const idsBody = z.object({ ids: z.array(z.string().min(1).max(191)).min(1, "Select at least one contact").max(QUEUE_MAX_CONTACTS) });

linkedinInboxRouter.post(
  "/contacts/business",
  write,
  safe(async (req, res) => {
    const body = parse(idsBody.extend({ value: z.boolean() }), req.body);
    res.json({ updated: await store.setBusinessTag(body.ids, body.value) });
  }),
);

linkedinInboxRouter.post(
  "/contacts/connection-status",
  write,
  safe(async (req, res) => {
    const body = parse(idsBody.extend({ status: z.enum(CONNECTION_STATUSES) }), req.body);
    res.json(await store.setConnectionStatus(body.ids, body.status));
  }),
);

linkedinInboxRouter.post(
  "/contacts/replied",
  write,
  safe(async (req, res) => {
    res.json({ updated: await store.markReplied(parse(idsBody, req.body).ids, me(req)) });
  }),
);

linkedinInboxRouter.post(
  "/contacts/delete",
  write,
  safe(async (req, res) => {
    res.json({ deleted: await store.deleteContacts(parse(idsBody, req.body).ids) });
  }),
);

/* ------------------------------------------------------------------ queue */

linkedinInboxRouter.post(
  "/queue",
  write,
  safe(async (req, res) => {
    const body = parse(z.object({ contactIds: idsBody.shape.ids, templateId: z.string().min(1).max(191) }), req.body);
    res.json(await store.addToQueue(body.contactIds, body.templateId));
  }),
);

/** Assisted only: while Full auto is on, the cards belong to the runner. */
async function assistedOnly() {
  const s = await store.getSettings();
  if (isLinkedInFullAutoEnabled() && s.mode === "full_auto") throw new AppError(409, "Full auto is on: the runner sends the queue. Switch to Assisted to send by hand.", "conflict");
}

linkedinInboxRouter.get(
  "/queue/next",
  read,
  safe(async (req, res) => {
    await assistedOnly();
    const { card, gate, counts } = await store.nextCard(`user:${req.user!.id}`);
    res.json({ card: card ? cardView(card) : null, gate: gateView(gate), counts });
  }),
);

const completeBody = z.object({ outcome: z.enum(["sent_dm", "sent_request", "skipped"]), reason: z.string().max(300).optional() });
linkedinInboxRouter.post(
  "/queue/:id/complete",
  write,
  safe(async (req, res) => {
    await assistedOnly();
    const body = parse(completeBody, req.body);
    const action = await prisma.linkedInInboxAction.findUnique({ where: { id: req.params.id } });
    if (!action) throw notFound("Queue item");
    if (action.status === "in_progress" && action.claimedBy && action.claimedBy !== `user:${req.user!.id}`) throw forbidden("Someone else has this card open.");
    const outcome: store.Outcome =
      body.outcome === "skipped" ? { type: "skipped", reason: body.reason?.trim() || "Skipped" } : { type: "sent", as: body.outcome === "sent_dm" ? "dm" : "request" };
    res.json(await store.completeAction(action.id, outcome, me(req), "assisted"));
  }),
);

linkedinInboxRouter.post(
  "/queue/:id/release",
  write,
  safe(async (req, res) => {
    await store.releaseCard(req.params.id, `user:${req.user!.id}`);
    res.json({ ok: true });
  }),
);

linkedinInboxRouter.post(
  "/queue/remove",
  write,
  safe(async (req, res) => {
    res.json({ removed: await store.removeFromQueue(parse(idsBody, req.body).ids) });
  }),
);

/* ------------------------------------------------------------------ log */

linkedinInboxRouter.get(
  "/actions",
  read,
  safe(async (req, res) => {
    const { page, pageSize } = pageOf(req.query);
    const q = req.query as Record<string, unknown>;
    const status = typeof q.status === "string" && ["open", "waiting", "queued", "in_progress", "sent", "skipped", "failed"].includes(q.status) ? q.status : undefined;
    const kind = q.kind === "dm" || q.kind === "request" ? q.kind : undefined;
    res.json(await store.listActions({ status, kind, search: typeof q.search === "string" ? q.search.slice(0, 200) : undefined }, page, pageSize));
  }),
);

linkedinInboxRouter.get(
  "/actions/export.csv",
  limiter(10),
  safe(async (_req, res) => {
    const s = await store.getSettings();
    const csv = await store.exportActionsCsv(s.timezone);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="linkedin-inbox-log-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(csv);
  }),
);

/* ------------------------------------------------------------------ Full auto: runner key (admin) */

linkedinInboxRouter.post(
  "/full-auto/runner-key",
  fullAutoOn,
  adminOnly,
  limiter(10),
  safe(async (req, res) => {
    const s = await store.getSettings();
    if (s.mode !== "full_auto") throw new AppError(409, "Turn on Full auto first.", "conflict");
    const { key, expiresAt } = await store.createRunnerKey(me(req));
    res.status(201).json({ key, expiresAt });
  }),
);

linkedinInboxRouter.delete(
  "/full-auto/runner-key",
  fullAutoOn,
  adminOnly,
  safe(async (req, res) => {
    await store.revokeRunnerKey(me(req));
    res.json({ ok: true });
  }),
);

/* ------------------------------------------------------------------ Run DM (ADMIN, Full auto flag, migration 0050) */

function runView(r: Awaited<ReturnType<typeof runs.latestRun>>) {
  if (!r) return null;
  return {
    id: r.id,
    status: r.status,
    templateId: r.templateId,
    templateName: r.templateName,
    requestedCount: r.requestedCount,
    maxCount: r.maxCount,
    processed: r.processed,
    counts: { sentDm: r.sentDm, sentRequest: r.sentRequest, skipped: r.skipped, pending: r.pending, failed: r.failed, replied: r.replied },
    currentStep: r.currentStep,
    currentContactName: r.currentContactName,
    nextActionAt: r.nextActionAt,
    endReason: r.endReason,
    endMessage: r.endMessage,
    startedByEmail: r.startedByEmail,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    helperSeenAt: r.helperSeenAt,
  };
}

linkedinInboxRouter.get(
  "/runs/current",
  fullAutoOn,
  adminOnly,
  read,
  safe(async (_req, res) => {
    const now = new Date();
    const run = (await runs.activeRun(now)) ?? (await runs.latestRun());
    const s = await store.getSettings();
    res.json({
      run: runView(run),
      steps: run ? await runs.runSteps(run.id) : [],
      flow: LINKEDIN_RUN_STEPS,
      options: await runs.runOptions(now),
      helper: {
        keyActive: !!s.runnerKeyHash && !!s.runnerKeyExpiresAt && s.runnerKeyExpiresAt > now,
        keyExpiresAt: s.runnerKeyExpiresAt,
        seenAt: s.runnerSeenAt,
        loggedIn: s.runnerLoggedIn,
        url: s.runDmHelperUrl, // Settings → Run DM
        tokenSet: !!s.runDmHelperTokenHash,
      },
    });
  }),
);

linkedinInboxRouter.post(
  "/runs",
  fullAutoOn,
  adminOnly,
  limiter(10),
  safe(async (req, res) => {
    const body = parse(z.object({ templateId: z.string().min(1).max(191), count: z.number().int().min(1, "At least 1 contact").max(1000), confirm: z.boolean() }), req.body);
    const run = await runs.startRun(body, me(req));
    res.status(201).json({ run: runView(run) });
  }),
);

linkedinInboxRouter.post(
  "/runs/:id/stop",
  fullAutoOn,
  adminOnly,
  write,
  safe(async (req, res) => {
    res.json({ run: runView(await runs.stopRun(req.params.id, me(req))) });
  }),
);
