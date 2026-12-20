// Email follow-ups (migration 0063): the follow-up email of an interested customer. Viewing: ADMIN and EDITOR. Every
// change: ADMIN only. Choosing a lead's industry is shared with WhatsApp: POST /api/call-followups/leads/:id/industry.
//
//   GET  /config                            the Auto button's state, test mode, limits
//   PUT  /auto                       ADMIN  { enabled, confirmRisks? }   Turn ON / Turn OFF
//   PUT  /settings                   ADMIN  { dailyCap?, testMode?, confirmTestModeOff?, testAllowlist? }
//   GET  /leads?tab=leads|manual_check|all&language=&search=
//   GET  /leads/:id/preview?templateId=  ADMIN  the email as it will be sent and every rule it breaks now
//   PUT  /leads/:id/address          ADMIN  { email } (null = the saved one)
//   POST /leads/:id/dismiss          ADMIN
//   POST /send                       ADMIN  { leadIds, scheduledAt?, templateId? (one lead) }    now, or at a time; one result per lead
//   POST /cancel-schedule            ADMIN  { leadIds }
//   GET  /templates?language=               Generic and every industry with its template, and the templates to pick from
//   PUT  /templates                  ADMIN  { industryId ("" = Generic), language, templateId | null }
//   POST /templates/approve          ADMIN  { industryId, language }

import { Router, type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { AI_CALL_LANGUAGES } from "@dispatch/shared";
import { BULK_SEND_MAX } from "../../config/interestedLeads.js";
import * as service from "../../domain/emailFollowups/service.js";
import * as templates from "../../domain/emailFollowups/templates.js";
import { assertLeadNotDeleted } from "../../domain/interestedLeads/deleteLeads.js";
import { InterestedLeadsError } from "../../domain/interestedLeads/store.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { AppError, badRequest } from "../errors.js";

export const emailFollowupsRouter = Router();
emailFollowupsRouter.use(authRequired);
const admin = requireRole("ADMIN");
const viewer = requireRole("ADMIN", "EDITOR");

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

const safe =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch((err) => {
      if (err instanceof InterestedLeadsError) return next(new AppError(err.status, err.message, err.status === 404 ? "not_found" : err.status === 409 ? "conflict" : "bad_request", err.details));
      const code = (err as { code?: string })?.code;
      if (code === "P2021" || code === "P2022") return next(new AppError(503, "Email follow-ups tables are missing: run the database migration 0063_followups_by_industry_and_email.", "migration_missing"));
      next(err);
    });
const parse = <S extends z.ZodTypeAny>(schema: S, body: unknown): z.output<S> => {
  const r = schema.safeParse(body);
  if (!r.success) throw badRequest(r.error.issues[0]?.message ?? "Invalid request", r.error.flatten());
  return r.data;
};
const me = (req: Request) => ({ id: req.user!.id, email: req.user!.email });
const id = z.string().min(1).max(191);
const language = z.string().refine((l) => (AI_CALL_LANGUAGES as readonly string[]).includes(l), "Unknown language");
const leadIds = z.array(id).min(1, "Pick at least one lead.").max(BULK_SEND_MAX, `At most ${BULK_SEND_MAX} leads at a time.`);
const config = (req: Request) => service.emailConfig(req.user!.role === "ADMIN");

emailFollowupsRouter.get(
  "/config",
  read,
  viewer,
  safe(async (req, res) => {
    res.json(await config(req));
  }),
);
emailFollowupsRouter.put(
  "/auto",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(z.object({ enabled: z.boolean(), confirmRisks: z.boolean().optional() }), req.body);
    await service.setEmailAuto(b.enabled, b, me(req));
    res.json(await config(req));
  }),
);
emailFollowupsRouter.put(
  "/settings",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(
      z.object({ dailyCap: z.number().optional(), testMode: z.boolean().optional(), confirmTestModeOff: z.boolean().optional(), testAllowlist: z.array(z.string().max(191)).max(50).optional() }),
      req.body,
    );
    await service.saveEmailSettings(b, me(req));
    res.json(await config(req));
  }),
);

/* ------------------------------------------------------------------ the emails */

emailFollowupsRouter.get(
  "/leads",
  read,
  viewer,
  safe(async (req, res) => {
    const q = parse(
      z.object({
        tab: z.enum(["leads", "manual_check", "all"]).default("leads"),
        language: language.optional(),
        search: z.string().max(100).optional(),
        page: z.coerce.number().int().min(1).catch(1),
        pageSize: z.coerce.number().int().min(1).max(100).catch(25),
      }),
      req.query,
    );
    res.json(await service.listEmails({ ...q, search: q.search?.trim() || undefined }));
  }),
);
emailFollowupsRouter.get(
  "/leads/:id/preview",
  read,
  admin,
  safe(async (req, res) => {
    res.json(await service.previewEmail(req.params.id, parse(z.object({ templateId: id.optional() }), req.query).templateId));
  }),
);
emailFollowupsRouter.put(
  "/leads/:id/address",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(z.object({ email: z.string().max(191).nullable() }), req.body);
    await assertLeadNotDeleted(req.params.id);
    await service.setEmailAddress(req.params.id, b.email, me(req));
    res.json(await service.previewEmail(req.params.id));
  }),
);
emailFollowupsRouter.post(
  "/leads/:id/dismiss",
  write,
  admin,
  safe(async (req, res) => {
    await service.dismissEmail(req.params.id, me(req));
    res.json({ ok: true });
  }),
);
emailFollowupsRouter.post(
  "/send",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(z.object({ leadIds, scheduledAt: z.string().datetime({ offset: true }).nullish(), templateId: id.nullish() }), req.body);
    if (b.templateId && b.leadIds.length > 1) throw badRequest("A template can be picked for one email at a time.");
    res.json(await service.sendEmails({ leadIds: b.leadIds, at: b.scheduledAt ? new Date(b.scheduledAt) : null, templateId: b.templateId }, me(req)));
  }),
);
emailFollowupsRouter.post(
  "/cancel-schedule",
  write,
  admin,
  safe(async (req, res) => {
    res.json(await service.cancelEmailSchedules(parse(z.object({ leadIds }), req.body).leadIds, me(req)));
  }),
);

/* ------------------------------------------------------------------ templates per industry */

emailFollowupsRouter.get(
  "/templates",
  read,
  viewer,
  safe(async (req, res) => {
    res.json(await templates.listEmailTemplates(parse(z.object({ language }), req.query).language));
  }),
);
emailFollowupsRouter.put(
  "/templates",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(z.object({ industryId: z.string().max(191), language, templateId: id.nullable() }), req.body);
    await templates.setEmailTemplate(b, me(req));
    await service.refreshOpenRows(b.language);
    res.json(await templates.listEmailTemplates(b.language));
  }),
);
emailFollowupsRouter.post(
  "/templates/approve",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(z.object({ industryId: z.string().max(191), language }), req.body);
    await templates.approveEmailTemplate(b, me(req));
    await service.refreshOpenRows(b.language);
    res.json(await templates.listEmailTemplates(b.language));
  }),
);
