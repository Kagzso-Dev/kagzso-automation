// Call follow-ups (WhatsApp follow-ups after AI calls), Phase A — the catalogue (migration 0055). Viewing: ADMIN and
// EDITOR. Every change: ADMIN only. The leads themselves are served by /api/interested-leads (?language=).
//
//   GET    /catalog                         the tree Industry → Clients → Listings, with counts, and the AI agents
//   POST   /industries                      ADMIN  { name, keywords? }
//   PATCH  /industries/:id                  ADMIN  { name?, keywords?, autoSend? }   (a rename keeps the template map in step;
//                                                  autoSend 0061: Full auto may send this industry's leads, default off)
//   DELETE /industries/:id                  ADMIN  (its clients and listings too; refused while a copy uses it)
//   POST   /industries/:id/clients          ADMIN  { name, agentIds? }
//   PATCH  /clients/:id, DELETE /clients/:id
//   POST   /clients/:id/listings            ADMIN  { title, area?, location?, price?, details?, photoUrls?, active? }
//   PATCH  /listings/:id, DELETE /listings/:id
//   GET    /templates?language=             the template copies (+ ready / problems, + the placeholder sources)
//   GET    /templates/sources               ADMIN  WhatsApp templates that can be copied (read only)
//   POST   /templates                       ADMIN  { sourceTemplateId, name?, kind, industryId?, clientId?, listingId?, language?, placeholderMap? }
//   PATCH  /templates/:id                   ADMIN  (never the text: that is Meta's approved template)
//   DELETE /templates/:id                   ADMIN  (the WhatsApp template is unchanged)
//   POST   /templates/:id/recheck           ADMIN  ask Meta again for its approval and header
//
// Phase C (migration 0056) — the manual WhatsApp send of one interested lead:
//   GET    /leads/:id/send-options          ADMIN  the copies for the call's language, the listings (suggested first),
//                                                  the pre-selected copy and listing, the match
//   POST   /leads/:id/preview               ADMIN  { copyId?, listingId?, consentLines?, consentConfirmed? } the message as it will be sent
//                                                  and every rule it breaks now (nothing is written)
//   POST   /leads/:id/send                  ADMIN  { copyId?, listingId?, consentLines?, consentConfirmed? } checks every rule again (Meta's
//                                                  approval asked fresh) and queues ONE message; 409 + { code, blocks }
//
// Follow-ups by industry (migration 0063):
//   GET    /industry-options?language=             every industry and the template it would send in this language
//   POST   /leads/:id/industry              ADMIN  { industryId | null = Generic } the person's choice (Manual Check); both channels
//   POST   /bulk-send                       ADMIN  { items: [{ leadId, copyId?, listingId? }], scheduledAt? } now or at a time,
//                                                  one at a time with the gap; one result per lead
//   POST   /cancel-schedule                 ADMIN  { ids }

import { Router, type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { AI_CALL_LANGUAGES } from "@dispatch/shared";
import * as catalog from "../../domain/callFollowups/catalog.js";
import * as defaults from "../../domain/callFollowups/defaults.js";
import { convertTemplateMapOnce } from "../../domain/callFollowups/convert.js";
import { setLeadIndustry } from "../../domain/callFollowups/manualCheck.js";
import * as schedule from "../../domain/callFollowups/schedule.js";
import * as followUpSend from "../../domain/callFollowups/send.js";
import { refreshEmailRow } from "../../domain/emailFollowups/service.js";
import { InterestedLeadsError, leadView } from "../../domain/interestedLeads/store.js";
import { BULK_SEND_MAX } from "../../config/interestedLeads.js";
import { assertLeadNotDeleted } from "../../domain/interestedLeads/deleteLeads.js";
import { COPY_KINDS, PLACEHOLDER_SOURCES, SOURCE_LABEL } from "../../domain/callFollowups/rules.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { AppError, badRequest } from "../errors.js";

export const callFollowupsRouter = Router();
callFollowupsRouter.use(authRequired);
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
      if (err instanceof catalog.CatalogError)
        return next(new AppError(err.status, err.message, err.status === 404 ? "not_found" : err.status === 409 ? "conflict" : "bad_request"));
      if (err instanceof InterestedLeadsError)
        return next(new AppError(err.status, err.message, err.status === 404 ? "not_found" : err.status === 409 ? "conflict" : err.status === 502 ? "queue_error" : "bad_request", err.details));
      if ((err as { code?: string })?.code === "P2021") return next(new AppError(503, "Call follow-ups tables are missing: run the database migration 0055_call_followups.", "migration_missing"));
      if ((err as { code?: string })?.code === "P2022") return next(new AppError(503, "Call follow-ups columns are missing: run the database migration 0056_call_followups_matching.", "migration_missing"));
      next(err);
    });
const parse = <S extends z.ZodTypeAny>(schema: S, body: unknown): z.output<S> => {
  const r = schema.safeParse(body);
  if (!r.success) throw badRequest(r.error.issues[0]?.message ?? "Invalid request", r.error.flatten());
  return r.data;
};
const me = (req: Request) => ({ id: req.user!.id, email: req.user!.email });
/** Migration 0059: a deleted interested lead can't be previewed or sent (409, details.code lead_deleted). */
const liveLead = (req: Request, res: Response, next: NextFunction) => {
  assertLeadNotDeleted(String(req.params.id)).then(
    () => next(),
    (err: unknown) => safe(() => Promise.reject(err))(req, res, next), // the same error answers as the routes
  );
};
const id = z.string().min(1).max(191);
const text = (max: number) => z.string().max(max * 4); // the domain checks the exact limits and says which

/* ================================================================== the tree */

callFollowupsRouter.get(
  "/catalog",
  read,
  viewer,
  safe(async (_req, res) => {
    res.json(await catalog.catalogTree());
  }),
);

const industryBody = z.object({ name: text(60), keywords: z.array(text(40)).max(200).optional() });
callFollowupsRouter.post(
  "/industries",
  write,
  admin,
  safe(async (req, res) => {
    res.status(201).json(await catalog.createIndustry(parse(industryBody, req.body), me(req)));
  }),
);
callFollowupsRouter.patch(
  "/industries/:id",
  write,
  admin,
  safe(async (req, res) => {
    res.json(await catalog.updateIndustry(req.params.id, parse(industryBody.partial().extend({ autoSend: z.boolean().optional(), emailAutoSend: z.boolean().optional() }), req.body ?? {}), me(req)));
  }),
);
callFollowupsRouter.delete(
  "/industries/:id",
  write,
  admin,
  safe(async (req, res) => {
    res.json(await catalog.deleteIndustry(req.params.id, me(req)));
  }),
);

const clientBody = z.object({ name: text(160), agentIds: z.array(id).max(100).optional() });
callFollowupsRouter.post(
  "/industries/:id/clients",
  write,
  admin,
  safe(async (req, res) => {
    res.status(201).json(await catalog.createClient({ ...parse(clientBody, req.body), industryId: req.params.id }, me(req)));
  }),
);
callFollowupsRouter.patch(
  "/clients/:id",
  write,
  admin,
  safe(async (req, res) => {
    res.json(await catalog.updateClient(req.params.id, parse(clientBody.partial(), req.body ?? {}), me(req)));
  }),
);
callFollowupsRouter.delete(
  "/clients/:id",
  write,
  admin,
  safe(async (req, res) => {
    res.json(await catalog.deleteClient(req.params.id, me(req)));
  }),
);

const listingBody = z.object({
  title: text(160),
  area: text(80).nullish(),
  location: text(160).nullish(),
  price: text(60).nullish(),
  details: text(1000).nullish(),
  photoUrls: z.array(text(1000)).max(50).optional(),
  active: z.boolean().optional(),
});
callFollowupsRouter.post(
  "/clients/:id/listings",
  write,
  admin,
  safe(async (req, res) => {
    res.status(201).json(await catalog.createListing(req.params.id, parse(listingBody, req.body), me(req)));
  }),
);
callFollowupsRouter.patch(
  "/listings/:id",
  write,
  admin,
  safe(async (req, res) => {
    res.json(await catalog.updateListing(req.params.id, parse(listingBody.partial(), req.body ?? {}), me(req)));
  }),
);
callFollowupsRouter.delete(
  "/listings/:id",
  write,
  admin,
  safe(async (req, res) => {
    await catalog.deleteListing(req.params.id, me(req));
    res.json({ ok: true });
  }),
);

/* ================================================================== template copies */

const sources = PLACEHOLDER_SOURCES.map((value) => ({ value, label: SOURCE_LABEL[value] }));

callFollowupsRouter.get(
  "/templates",
  read,
  viewer,
  safe(async (req, res) => {
    const language = typeof req.query.language === "string" && req.query.language ? req.query.language : undefined;
    if (language && !(AI_CALL_LANGUAGES as readonly string[]).includes(language)) throw badRequest("Unknown language");
    await convertTemplateMapOnce(); // Phase C: Settings' old map becomes copies, once (never throws)
    res.json({ items: await catalog.listCopies(language), sources });
  }),
);
callFollowupsRouter.get(
  "/templates/sources",
  read,
  admin,
  safe(async (_req, res) => {
    res.json({ items: await catalog.copyableTemplates() });
  }),
);

const copyBody = z.object({
  name: text(120).optional(),
  kind: z.enum(COPY_KINDS).optional(),
  industryId: id.nullish(),
  clientId: id.nullish(),
  listingId: id.nullish(),
  language: z.string().max(8).optional(),
  placeholderMap: z.record(z.string().max(100), z.string().max(40)).optional(),
});
callFollowupsRouter.post(
  "/templates",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(copyBody.extend({ sourceTemplateId: id }), req.body);
    const row = await catalog.createCopy(b, me(req));
    res.status(201).json((await catalog.listCopies()).find((c) => c.id === row.id));
  }),
);
callFollowupsRouter.patch(
  "/templates/:id",
  write,
  admin,
  safe(async (req, res) => {
    const row = await catalog.updateCopy(req.params.id, parse(copyBody, req.body ?? {}), me(req));
    res.json((await catalog.listCopies()).find((c) => c.id === row.id));
  }),
);
callFollowupsRouter.delete(
  "/templates/:id",
  write,
  admin,
  safe(async (req, res) => {
    await catalog.deleteCopy(req.params.id, me(req));
    res.json({ ok: true });
  }),
);
callFollowupsRouter.post(
  "/templates/:id/recheck",
  write,
  admin,
  safe(async (req, res) => {
    res.json(await catalog.recheckCopy(req.params.id, me(req)));
  }),
);

/* ================================================================== the default message (0065), WhatsApp and Email */

const defaultChannel = z.enum(["whatsapp", "email"]);
const callLanguage = z.string().refine((l) => (AI_CALL_LANGUAGES as readonly string[]).includes(l), "Unknown language");
callFollowupsRouter.get(
  "/default-message",
  read,
  viewer,
  safe(async (req, res) => {
    const q = parse(z.object({ channel: defaultChannel, language: callLanguage }), req.query);
    res.json(await defaults.defaultMessageView(q.channel, q.language));
  }),
);
// WhatsApp only: Email's is the Generic row of PUT /api/email-followups/templates (and its approval).
callFollowupsRouter.put(
  "/default-message/template",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(z.object({ language: callLanguage, copyId: id.nullable() }), req.body ?? {});
    await defaults.setWaDefault(b, me(req));
    res.json(await defaults.defaultMessageView("whatsapp", b.language));
  }),
);
callFollowupsRouter.put(
  "/default-message/options",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(z.object({ channel: defaultChannel, language: callLanguage, missing: z.boolean().optional(), unclear: z.boolean().optional(), confirm: z.boolean().optional() }), req.body ?? {});
    await defaults.setDefaultOptions(b.channel, b, me(req));
    res.json(await defaults.defaultMessageView(b.channel, b.language));
  }),
);

/* ================================================================== Phase C: the manual WhatsApp send */

/* 0063: the industry a person chooses (Manual Check, the row's dropdown), and sending or scheduling several leads. */

callFollowupsRouter.get(
  "/industry-options",
  read,
  viewer,
  safe(async (req, res) => {
    const language = String(req.query.language ?? "");
    if (!(AI_CALL_LANGUAGES as readonly string[]).includes(language)) throw badRequest("Unknown language");
    res.json({ items: await followUpSend.industryOptions(language) });
  }),
);
callFollowupsRouter.post(
  "/leads/:id/industry",
  write,
  admin,
  liveLead,
  safe(async (req, res) => {
    const b = parse(z.object({ industryId: id.nullable() }), req.body ?? {}); // null = Generic
    const lead = await setLeadIndustry(req.params.id, b.industryId, me(req));
    await refreshEmailRow(lead.id);
    res.json(leadView(lead, new Map()));
  }),
);
callFollowupsRouter.post(
  "/bulk-send",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(
      z.object({
        items: z.array(z.object({ leadId: id, copyId: id.nullish(), listingId: id.nullish() })).min(1, "Pick at least one lead.").max(BULK_SEND_MAX, `At most ${BULK_SEND_MAX} leads at a time.`),
        scheduledAt: z.string().datetime({ offset: true }).nullish(), // none = now
      }),
      req.body ?? {},
    );
    res.json(await schedule.scheduleFollowUps({ items: b.items, at: b.scheduledAt ? new Date(b.scheduledAt) : null }, me(req)));
  }),
);
callFollowupsRouter.post(
  "/cancel-schedule",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(z.object({ ids: z.array(id).min(1, "Pick at least one lead.").max(BULK_SEND_MAX) }), req.body ?? {});
    res.json(await schedule.cancelSchedules(b.ids, me(req)));
  }),
);

const sendBody = z.object({
  copyId: id.nullish(),
  listingId: id.nullish(),
  consentLines: z.array(z.number().int().min(0).max(100_000)).max(20).optional(),
  consentConfirmed: z.boolean().optional(),
});

callFollowupsRouter.get(
  "/leads/:id/send-options",
  read,
  admin,
  liveLead,
  safe(async (req, res) => {
    res.json(await followUpSend.sendOptions(req.params.id));
  }),
);
callFollowupsRouter.post(
  "/leads/:id/preview",
  read,
  admin,
  liveLead,
  safe(async (req, res) => {
    res.json(await followUpSend.previewSend(req.params.id, parse(sendBody, req.body ?? {}), me(req)));
  }),
);
callFollowupsRouter.post(
  "/leads/:id/send",
  write,
  admin,
  liveLead,
  safe(async (req, res) => {
    res.json(await followUpSend.sendFollowUp(req.params.id, parse(sendBody, req.body ?? {}), me(req)));
  }),
);
