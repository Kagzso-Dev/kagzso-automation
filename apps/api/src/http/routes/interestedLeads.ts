// Interested leads (Interested customer → WhatsApp; migration 0053). PHASE 1. Settings and every change: ADMIN only.
// The lists and the Shadow decisions screen: ADMIN and EDITOR (view only).
//
//   GET  /config                      mode, whether Full auto can run on this server
//   GET  /settings, PUT /settings     ADMIN   threshold, cap (≤ Meta's messaging limit), gap, hours, fields → templates,
//                                             pause thresholds, Shadow → Full auto requirement; + FP rate, Shadow progress
//   PUT  /mode                        ADMIN   { mode, confirmRisks?, overrideShadow? } — Full auto: flag, Shadow run (or
//                                             override), risks confirmed, and Phase 2 (refused in Phase 1)
//   POST /stop-all                    ADMIN   kill switch: back to Review first, cancel this feature's waiting messages
//   GET  /templates                   ADMIN   WhatsApp templates + Meta approval
//   GET  /leads?tab=leads|needs_review|all
//   GET  /leads/:id/transcript        ADMIN   numbered transcript lines (to tick consent evidence)
//   POST /leads/:id/send              ADMIN   { copyId?, listingId?, consentLines?, consentConfirmed? } — Phase C: the same as
//                                             /api/call-followups/leads/:id/send (template copies only; a templateId is ignored)
//   POST /leads/:id/dismiss           ADMIN
//   POST /leads/:id/approve           ADMIN   { consentLines?, consentConfirmed? } — Phase 2a: a person confirms the lead (→ WhatsApp Contacts)
//                                             ticked lines need consentConfirmed: true ("I confirm this line shows the customer agreed to WhatsApp")
//   POST /leads/:id/undo-do-not-call  ADMIN   lift the Do not call a stop request set (only if this feature set it, unchanged since)
//   POST /leads/:id/opt-out           { reason?: opted_out | do_not_contact, note? } — Phase 2a: the number on the opt-out list
//   POST /leads/:id/wrong-lead        { note? } — Phase 2a: the false-positive flag (+ the number on the list)
//   POST /leads/:id/remove-opt-out    ADMIN   the number off the opt-out list (restores nothing; logged, number masked)
//   GET  /contact-tags                any signed-in user: the tag labels for the WhatsApp Contacts filter
//   GET  /shadow                      Shadow mode's "would send" decisions vs what a person did
//   GET  /events                      ADMIN   audit log (?settings=1: mode and settings changes only)

import { Router, type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { AI_CALL_LANGUAGE_NAMES } from "@dispatch/shared";
import { MODES, optOutUnsubscribesContact } from "../../config/interestedLeads.js";
import { SHADOW_DECISIONS, type ShadowDecision } from "../../domain/interestedLeads/rules.js";
import * as contacts from "../../domain/interestedLeads/contacts.js";
import * as store from "../../domain/interestedLeads/store.js";
import { sendFollowUp } from "../../domain/callFollowups/send.js";
import { undoDoNotCallFromStop } from "../../domain/interestedLeads/doNotCall.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { AppError, badRequest } from "../errors.js";

export const interestedLeadsRouter = Router();
interestedLeadsRouter.use(authRequired);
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
const write = limiter(60);

function toHttp(err: unknown): never {
  if (err instanceof store.InterestedLeadsError)
    throw new AppError(err.status, err.message, err.status === 404 ? "not_found" : err.status === 409 ? "conflict" : err.status === 403 ? "forbidden" : "bad_request", err.details);
  if ((err as { code?: string })?.code === "P2021") throw new AppError(503, "Interested leads tables are missing: run the database migrations 0053_interested_leads and 0054_interested_leads_contacts.", "migration_missing");
  if ((err as { code?: string })?.code === "P2022") throw new AppError(503, "Interested leads columns are missing: run the database migration 0054_interested_leads_contacts.", "migration_missing");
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
const str = (v: unknown, max = 100) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const languages = Object.entries(AI_CALL_LANGUAGE_NAMES).map(([code, name]) => ({ code, name }));

/* ================================================================== config + settings */

interestedLeadsRouter.get(
  "/config",
  read,
  safe(async (req, res) => {
    res.json({
      ...(await store.publicConfig()),
      canEdit: req.user!.role === "ADMIN",
      canFlag: ["ADMIN", "EDITOR"].includes(req.user!.role),
      optOutUnsubscribes: optOutUnsubscribesContact(),
      languages,
      decisions: SHADOW_DECISIONS,
    });
  }),
);

interestedLeadsRouter.get(
  "/settings",
  read,
  admin,
  safe(async (_req, res) => {
    res.json(await store.settingsView(await store.getSettings()));
  }),
);

const settingsBody = z.object({
  confidenceThreshold: z.number(),
  dailyCap: z.number(),
  gapMinSec: z.number(),
  gapMaxSec: z.number(),
  startTime: z.string().max(5),
  endTime: z.string().max(5),
  timezone: z.string().min(1).max(64),
  fields: z.array(z.string().max(200)).max(50).optional(), // ignored: the industries are the fields (Call follow-ups)
  templateMap: z.record(z.string().max(200), z.record(z.string().max(8), z.string().max(191))),
  optOutPausePct: z.number(),
  failurePauseCount: z.number(),
  shadowMinDays: z.number(),
  shadowMinDecisions: z.number(),
});
interestedLeadsRouter.put(
  "/settings",
  write,
  admin,
  safe(async (req, res) => {
    res.json(await store.settingsView(await store.saveSettings(parse(settingsBody, req.body), me(req))));
  }),
);

interestedLeadsRouter.put(
  "/mode",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(z.object({ mode: z.enum(MODES), confirmRisks: z.boolean().optional(), overrideShadow: z.boolean().optional() }), req.body);
    res.json(await store.settingsView(await store.setMode(b.mode, { confirmRisks: b.confirmRisks, overrideShadow: b.overrideShadow }, me(req))));
  }),
);

interestedLeadsRouter.post(
  "/stop-all",
  write,
  admin,
  safe(async (req, res) => {
    const r = await store.stopAllNow(me(req));
    res.json({ ...r, settings: await store.settingsView(await store.getSettings()) });
  }),
);

interestedLeadsRouter.get(
  "/templates",
  read,
  admin,
  safe(async (_req, res) => {
    res.json({ items: await store.templateOptions() });
  }),
);

/* ================================================================== leads */

interestedLeadsRouter.get(
  "/leads",
  read,
  viewer,
  safe(async (req, res) => {
    const tab = String(req.query.tab ?? "leads");
    if (!(tab in store.LEAD_TABS)) throw badRequest("tab must be leads, needs_review or all");
    const language = str(req.query.language, 8);
    if (language && !languages.some((l) => l.code === language)) throw badRequest("Unknown language");
    res.json(await store.listLeads({ tab: tab as store.LeadTab, search: str(req.query.search), language, ...paging(req.query) }));
  }),
);

interestedLeadsRouter.get(
  "/leads/:id/transcript",
  read,
  admin,
  safe(async (req, res) => {
    res.json(await store.leadTranscript(req.params.id));
  }),
);

interestedLeadsRouter.post(
  "/leads/:id/send",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(
      z.object({
        templateId: z.string().max(191).nullish(), // Phase C: ignored (template copies are the only source)
        copyId: z.string().max(191).nullish(),
        listingId: z.string().max(191).nullish(),
        consentLines: z.array(z.number().int().min(0).max(100_000)).max(20).optional(),
        consentConfirmed: z.boolean().optional(),
      }),
      req.body ?? {},
    );
    res.json(await sendFollowUp(req.params.id, { copyId: b.copyId, listingId: b.listingId, consentLines: b.consentLines, consentConfirmed: b.consentConfirmed }, me(req)));
  }),
);

interestedLeadsRouter.post(
  "/leads/:id/dismiss",
  write,
  admin,
  safe(async (req, res) => {
    await store.dismissLead(req.params.id, me(req));
    res.json({ ok: true });
  }),
);

/* ================================================================== Phase 2a: approve, opt-out, wrong lead, contact tags */

interestedLeadsRouter.post(
  "/leads/:id/approve",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(z.object({ consentLines: z.array(z.number().int().min(0).max(100_000)).max(20).optional(), consentConfirmed: z.boolean().optional() }), req.body ?? {});
    res.json(await store.approveLead(req.params.id, b, me(req)));
  }),
);

// A verified stop request set Do not call on the call's AI Call Customer (INTERESTED_LEADS_STOP_AUTO_OPTOUT on):
// admins may lift it ONLY when this feature set it and nobody changed the customer afterwards; the stage it had before is
// restored (doNotCall.ts). Logged with who and when, here and on the customer's timeline.
interestedLeadsRouter.post(
  "/leads/:id/undo-do-not-call",
  write,
  admin,
  safe(async (req, res) => {
    res.json(await undoDoNotCallFromStop(req.params.id, me(req)));
  }),
);

interestedLeadsRouter.post(
  "/leads/:id/opt-out",
  write,
  viewer,
  safe(async (req, res) => {
    const b = parse(z.object({ reason: z.enum(["opted_out", "do_not_contact"]).optional(), note: z.string().trim().max(300).nullish() }), req.body ?? {});
    res.json(await contacts.addLeadToOptOut(req.params.id, b, me(req)));
  }),
);

interestedLeadsRouter.post(
  "/leads/:id/wrong-lead",
  write,
  viewer,
  safe(async (req, res) => {
    const b = parse(z.object({ note: z.string().trim().max(300).nullish() }), req.body ?? {});
    res.json(await contacts.markWrongLead(req.params.id, b, me(req)));
  }),
);

// "Remove from opt-out list" (admins only): deletes this lead's number from the list. Restores nothing; a WhatsApp
// contact the opt-out set to Unsubscribed stays so (the answer's contactNote says to change it by hand).
interestedLeadsRouter.post(
  "/leads/:id/remove-opt-out",
  write,
  admin,
  safe(async (req, res) => {
    res.json(await contacts.removeLeadFromOptOut(req.params.id, me(req)));
  }),
);

// The WhatsApp Contacts page's tag filter (labels only, no contact data). Any signed-in user, like that page.
interestedLeadsRouter.get(
  "/contact-tags",
  read,
  safe(async (_req, res) => {
    res.json({ items: await contacts.tagLabels() });
  }),
);

/* ================================================================== Shadow decisions */

interestedLeadsRouter.get(
  "/shadow",
  read,
  viewer,
  safe(async (req, res) => {
    const decision = str(req.query.decision, 16);
    if (decision && !(SHADOW_DECISIONS as readonly string[]).includes(decision)) throw badRequest(`decision must be one of ${SHADOW_DECISIONS.join(", ")}`);
    const p = paging(req.query);
    const f: store.ShadowFilters = { from: str(req.query.from, 10), to: str(req.query.to, 10), decision: decision as ShadowDecision | undefined, field: str(req.query.field, 60), language: str(req.query.language, 8) };
    res.json(await store.shadowList(f, p.page, p.pageSize));
  }),
);

interestedLeadsRouter.get(
  "/events",
  read,
  admin,
  safe(async (req, res) => {
    const p = paging(req.query);
    res.json(await store.listEvents(p.page, p.pageSize, String(req.query.settings ?? "") === "1"));
  }),
);
