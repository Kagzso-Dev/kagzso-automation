// Interested leads (Interested customer → WhatsApp; migration 0053). PHASE 1. Settings and every change: ADMIN only.
// The lists and the Shadow decisions screen: ADMIN and EDITOR (view only).
//
//   GET  /config                      mode, whether Full auto can run on this server
//   GET  /settings, PUT /settings     ADMIN   threshold, cap (≤ Meta's messaging limit), gap, hours, fields → templates,
//                                             pause thresholds, Shadow → Full auto requirement; + FP rate, Shadow progress
//   PUT  /mode                        ADMIN   { mode, confirmRisks?, overrideShadow? } — Full auto: flag, Shadow run (no
//                                             override; FULL_AUTO_MIN_*), risks confirmed (Phase D: built; test mode on, industries off)
//   POST /stop-all                    ADMIN   kill switch: back to Review first, cancel this feature's waiting messages
//   PUT  /auto/settings               ADMIN   Phase D: { autoDailyCap?, testMode?, confirmTestModeOff?, testAllowlist?,
//                                             0067: stages?, confirmStages?, randomDelayEnabled?, randomDelayMinSec?, randomDelayMaxSec? }
//   POST /leads/:id/cancel-auto       ADMIN   0067: cancel a lead Full auto has waiting; it stays for a person
//   GET  /stage-customers?stage=              0067: the Voicecall customers of a call stage, with their last finished call
//   POST /stage-customers/add         ADMIN   0067: { ids, dryRun? } "Add to follow-ups" (at most 200; never sent automatically)
//   POST /auto/pause, /auto/resume    ADMIN   Phase D: pause Full auto by hand (cancels its waiting messages) / resume it
//   GET  /auto, /auto.csv                     Phase D: the Auto-sent review (?state=&from=&to=); number masked unless ADMIN
//   POST /auto/:id/feedback                   Phase D: { feedback: good | wrong_lead | opted_out }
//   GET  /why?callLogId= | leadId=             "Not sent because": the first check that keeps this call from an automatic message
//   GET  /templates                   ADMIN   WhatsApp templates + Meta approval
//   GET  /leads?tab=leads|needs_review|all|deleted&stage=   (deleted: ADMIN only; every other tab leaves deleted leads out)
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
//   POST /leads/:id/delete            ADMIN   SOFT delete (migration 0059): hidden from every list and counter; refused (409,
//                                             details.code has_sends) when the lead has any row in this feature's send log.
//                                             Changes nothing else: opt-out list, WhatsApp contact, AI call settings.
//   POST /leads/:id/restore           ADMIN   back as it was; { warning } when the number is on the opt-out list
//   POST /leads/bulk-delete           ADMIN   { ids } at most 50; one result per id
//                                     Every other /leads/:id action answers 409 (details.code lead_deleted) on a deleted lead.
//   GET  /opt-outs                    ADMIN   the opt-out list, number masked; GET /opt-outs/:id the full number
//   POST /opt-outs/:id/remove         ADMIN   the same removal and log as /leads/:id/remove-opt-out, with or without a lead
//   GET  /contact-tags                any signed-in user: the tag labels for the WhatsApp Contacts filter
//   GET  /shadow                      Shadow mode's "would send" decisions vs what a person did
//   GET  /events                      ADMIN   audit log (?settings=1: mode and settings changes only)

import { Router, type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { AI_CALL_LANGUAGE_NAMES, AI_CALL_STAGES } from "@dispatch/shared";
import { ADD_LEADS_MAX, MODES, optOutUnsubscribesContact } from "../../config/interestedLeads.js";
import { SHADOW_DECISIONS, type ShadowDecision } from "../../domain/interestedLeads/rules.js";
import * as contacts from "../../domain/interestedLeads/contacts.js";
import * as store from "../../domain/interestedLeads/store.js";
import * as auto from "../../domain/interestedLeads/autoSend.js";
import { whyNotSent } from "../../domain/interestedLeads/whyNotSent.js";
import * as autoReview from "../../domain/interestedLeads/autoReview.js";
import { sendFollowUp } from "../../domain/callFollowups/send.js";
import { addStageCustomers, listStageCustomers } from "../../domain/interestedLeads/stageCustomers.js";
import { undoDoNotCallFromStop } from "../../domain/interestedLeads/doNotCall.js";
import { assertLeadNotDeleted, BULK_DELETE_MAX, bulkDeleteLeads, deleteLead, restoreLead } from "../../domain/interestedLeads/deleteLeads.js";
import { SUPPRESSION_REASONS } from "../../domain/interestedLeads/rules.js";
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
/** 0059: every action on one lead is refused while it is deleted (after the role check, so editors still get 403). */
const liveLead = (req: Request, _res: Response, next: NextFunction) => {
  assertLeadNotDeleted(String(req.params.id)).then(
    () => next(),
    (err) => {
      try {
        toHttp(err);
      } catch (e) {
        next(e);
      }
    },
  );
};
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
  // Ignored: the Shadow run Full auto needs is set on the server (FULL_AUTO_MIN_DAYS / FULL_AUTO_MIN_DECISIONS).
  shadowMinDays: z.number().optional(),
  shadowMinDecisions: z.number().optional(),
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

/* ================================================================== Full auto (Phase D, 0061) */

interestedLeadsRouter.put(
  "/auto/settings",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(
      z.object({
        autoDailyCap: z.number().optional(),
        testMode: z.boolean().optional(),
        confirmTestModeOff: z.boolean().optional(),
        testAllowlist: z.array(z.string().max(32)).max(50).optional(),
        // 0067: the ticked call stages (all of them) and the random delay
        stages: z.array(z.string().max(24)).max(20).optional(),
        confirmStages: z.boolean().optional(),
        randomDelayEnabled: z.boolean().optional(),
        randomDelayMinSec: z.number().optional(),
        randomDelayMaxSec: z.number().optional(),
      }),
      req.body,
    );
    res.json(await store.settingsView(await auto.saveAutoSettings(b, me(req))));
  }),
);

interestedLeadsRouter.post(
  "/auto/pause",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(z.object({ reason: z.string().max(200).optional() }), req.body ?? {});
    const r = await auto.pauseFullAuto(`Paused by an admin${b.reason?.trim() ? `: ${b.reason.trim()}` : ""}`, me(req));
    res.json({ ...r, settings: await store.settingsView(await store.getSettings()) });
  }),
);

interestedLeadsRouter.post(
  "/auto/resume",
  write,
  admin,
  safe(async (req, res) => {
    res.json(await store.settingsView(await auto.resumeFullAuto(me(req))));
  }),
);

// Read only: nothing is sent, saved or changed (whyNotSent.ts).
interestedLeadsRouter.get(
  "/why",
  read,
  viewer,
  safe(async (req, res) => {
    const callLogId = str(req.query.callLogId, 191);
    const leadId = str(req.query.leadId, 191);
    if (!callLogId && !leadId) throw badRequest("Give a callLogId or a leadId");
    res.json(await whyNotSent({ callLogId, leadId }));
  }),
);

const autoFilters = (q: Request["query"]): autoReview.AutoFilters => {
  const state = str(q.state, 16);
  if (state && !(auto.AUTO_STATES as readonly string[]).includes(state)) throw badRequest(`state must be one of ${auto.AUTO_STATES.join(", ")}`);
  return { state: state as auto.AutoState | undefined, from: str(q.from, 10), to: str(q.to, 10), search: str(q.search) };
};

interestedLeadsRouter.get(
  "/auto",
  read,
  viewer,
  safe(async (req, res) => {
    const p = paging(req.query);
    res.json(await autoReview.listAuto(autoFilters(req.query), p.page, p.pageSize, req.user!.role === "ADMIN"));
  }),
);

interestedLeadsRouter.get(
  "/auto.csv",
  read,
  viewer,
  safe(async (req, res) => {
    const csv = await autoReview.autoCsv(autoFilters(req.query), req.user!.role === "ADMIN");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="auto-sent.csv"');
    res.send(csv);
  }),
);

interestedLeadsRouter.post(
  "/auto/:id/feedback",
  write,
  viewer,
  safe(async (req, res) => {
    const b = parse(z.object({ feedback: z.enum(autoReview.AUTO_FEEDBACK) }), req.body);
    res.json(await autoReview.setAutoFeedback(String(req.params.id), b.feedback, me(req), req.user!.role === "ADMIN"));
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
    if (!(tab in store.LEAD_TABS)) throw badRequest("tab must be leads, needs_review, all or deleted");
    if (tab === "deleted" && req.user!.role !== "ADMIN") throw new AppError(403, "Only admins can see deleted leads.", "forbidden");
    const language = str(req.query.language, 8);
    if (language && !languages.some((l) => l.code === language)) throw badRequest("Unknown language");
    res.json(await store.listLeads({ tab: tab as store.LeadTab, search: str(req.query.search), language, stage: stageParam(req.query.stage), ...paging(req.query) }));
  }),
);

/** 0067: a call stage, or ARCHIVED (the Voicecall page's "Call completed" list). */
const stageParam = (v: unknown): string | undefined => {
  const stage = str(v, 24);
  if (stage && stage !== "ARCHIVED" && !(AI_CALL_STAGES as readonly string[]).includes(stage)) throw badRequest("Unknown call stage");
  return stage;
};

// 0067: the Voicecall customers of a stage with their last finished call, and "Add to follow-ups" (dryRun: only the counts,
// for the confirmation). Adding sends nothing and is never sent automatically.
interestedLeadsRouter.get(
  "/stage-customers",
  read,
  viewer,
  safe(async (req, res) => {
    const stage = stageParam(req.query.stage);
    if (!stage) throw badRequest("Pick a call stage");
    const language = str(req.query.language, 8);
    if (language && !languages.some((l) => l.code === language)) throw badRequest("Unknown language");
    res.json(await listStageCustomers({ stage, language, search: str(req.query.search), ...paging(req.query) }));
  }),
);

interestedLeadsRouter.post(
  "/stage-customers/add",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(z.object({ ids: z.array(z.string().min(1).max(191)).min(1, "Pick at least one customer.").max(ADD_LEADS_MAX, `At most ${ADD_LEADS_MAX} customers at a time.`), dryRun: z.boolean().optional() }), req.body ?? {});
    res.json(await addStageCustomers(b.ids, me(req), b.dryRun === true));
  }),
);

// 0067: "Cancel" on a lead Full auto has waiting (the random delay, the hours, the cap): it stays for a person.
interestedLeadsRouter.post(
  "/leads/:id/cancel-auto",
  write,
  admin,
  liveLead,
  safe(async (req, res) => {
    res.json(await auto.cancelAutoLead(String(req.params.id), me(req)));
  }),
);

interestedLeadsRouter.get(
  "/leads/:id/transcript",
  read,
  admin,
  liveLead,
  safe(async (req, res) => {
    res.json(await store.leadTranscript(req.params.id));
  }),
);

interestedLeadsRouter.post(
  "/leads/:id/send",
  write,
  admin,
  liveLead,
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
  liveLead,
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
  liveLead,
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
  liveLead,
  safe(async (req, res) => {
    res.json(await undoDoNotCallFromStop(req.params.id, me(req)));
  }),
);

interestedLeadsRouter.post(
  "/leads/:id/opt-out",
  write,
  viewer,
  liveLead,
  safe(async (req, res) => {
    const b = parse(z.object({ reason: z.enum(["opted_out", "do_not_contact"]).optional(), note: z.string().trim().max(300).nullish() }), req.body ?? {});
    res.json(await contacts.addLeadToOptOut(req.params.id, b, me(req)));
  }),
);

interestedLeadsRouter.post(
  "/leads/:id/wrong-lead",
  write,
  viewer,
  liveLead,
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
  liveLead,
  safe(async (req, res) => {
    res.json(await contacts.removeLeadFromOptOut(req.params.id, me(req)));
  }),
);

/* ================================================================== 0059: delete / restore (soft), the Opt-outs tab */

interestedLeadsRouter.post(
  "/leads/bulk-delete",
  write,
  admin,
  safe(async (req, res) => {
    const b = parse(
      z.object({ ids: z.array(z.string().min(1).max(191)).min(1, "Pick at least one lead.").max(BULK_DELETE_MAX, `At most ${BULK_DELETE_MAX} leads can be deleted at a time.`) }),
      req.body ?? {},
    );
    res.json(await bulkDeleteLeads(b.ids, me(req)));
  }),
);

interestedLeadsRouter.post(
  "/leads/:id/delete",
  write,
  admin,
  safe(async (req, res) => {
    res.json(await deleteLead(req.params.id, me(req)));
  }),
);

interestedLeadsRouter.post(
  "/leads/:id/restore",
  write,
  admin,
  safe(async (req, res) => {
    res.json(await restoreLead(req.params.id, me(req)));
  }),
);

interestedLeadsRouter.get(
  "/opt-outs",
  read,
  admin,
  safe(async (req, res) => {
    const reason = str(req.query.reason, 16);
    if (reason && !(SUPPRESSION_REASONS as readonly string[]).includes(reason)) throw badRequest(`reason must be one of ${SUPPRESSION_REASONS.join(", ")}`);
    res.json(await contacts.listOptOuts({ reason: reason as (typeof SUPPRESSION_REASONS)[number] | undefined, search: str(req.query.search), ...paging(req.query) }));
  }),
);

interestedLeadsRouter.get(
  "/opt-outs/:id",
  read,
  admin,
  safe(async (req, res) => {
    res.json(await contacts.optOutDetail(req.params.id));
  }),
);

interestedLeadsRouter.post(
  "/opt-outs/:id/remove",
  write,
  admin,
  safe(async (req, res) => {
    res.json(await contacts.removeOptOut(req.params.id, me(req)));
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
    const f: store.ShadowFilters = { from: str(req.query.from, 10), to: str(req.query.to, 10), decision: decision as ShadowDecision | undefined, field: str(req.query.field, 60), language: str(req.query.language, 8), search: str(req.query.search) };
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
