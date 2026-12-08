// Scheduled sending (migration 0046), one independent schedule per channel: email (ENABLE_SEND_SCHEDULE), WhatsApp
// (ENABLE_WHATSAPP_SCHEDULE), AI calls per language (ENABLE_CALL_SCHEDULE). domain/sendSchedule*.ts.
//
//   GET /api/send-schedule/config               { email, whatsapp, calls }: which switches are on (always answers)
//   GET /api/send-schedule/:channel             the saved schedule, next start, contacts waiting, the last 20 runs
//   GET /api/send-schedule/:channel/pending     ?templateId= (&listId= for email): how many the schedule would pick
//                                               now, for the card's live summary ("9 waiting"); __default = default agent
//   GET /api/send-schedule/email/list-pending   ?templateId=: the "List (optional)" counts { all, lists: {id: n} } —
//                                               active contacts that have not had this template from the schedule
//   PUT /api/send-schedule/:channel             ADMIN, EDITOR: Save & Start (saved switched on)
//   PUT /api/send-schedule/:channel/enabled     ADMIN, EDITOR: the Enable/Disable switch { on }
//
// :channel = email | whatsapp | calls-<language> (calls-en, calls-ta, …). A channel whose .env switch is off: 404.

import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { isSendScheduleChannel, type SendScheduleChannel } from "@dispatch/shared";
import { isChannelScheduleEnabled, sendScheduleFlags } from "../../config/sendSchedule.js";
import { getSendScheduleView, pendingForChoice, saveSendSchedule, SendScheduleError, setSendScheduleEnabled } from "../../domain/sendSchedule.js";
import { emailListPending } from "../../domain/sendScheduleEmail.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { badRequest, notFound, wrap } from "../errors.js";

export const sendScheduleRouter = Router();
sendScheduleRouter.use(authRequired);

const channelOn: RequestHandler = (req, _res, next) => {
  const channel = String(req.params.channel ?? "");
  next(isSendScheduleChannel(channel) && isChannelScheduleEnabled(channel) ? undefined : notFound("Scheduled sending"));
};
const channelOf = (req: { params: Record<string, string> }) => req.params.channel as SendScheduleChannel;

function asBadRequest(err: unknown): never {
  if (err instanceof SendScheduleError) throw badRequest(err.message);
  throw err;
}

sendScheduleRouter.get(
  "/config",
  wrap(async (_req, res) => {
    res.json(sendScheduleFlags());
  }),
);

sendScheduleRouter.get(
  "/:channel",
  channelOn,
  wrap(async (req, res) => {
    res.json(await getSendScheduleView(channelOf(req)));
  }),
);

sendScheduleRouter.get(
  "/:channel/pending",
  channelOn,
  wrap(async (req, res) => {
    const q = z
      .object({ templateId: z.string().trim().max(191).optional(), listId: z.string().trim().max(191).optional() })
      .parse(req.query);
    const templateId = !q.templateId || q.templateId === "__default" ? null : q.templateId;
    res.json({ pending: await pendingForChoice(channelOf(req), templateId, q.listId || null) });
  }),
);

sendScheduleRouter.get(
  "/:channel/list-pending",
  channelOn,
  wrap(async (req, res) => {
    if (channelOf(req) !== "email") throw notFound("List counts");
    const q = z.object({ templateId: z.string().trim().max(191).optional() }).parse(req.query);
    res.json(await emailListPending(q.templateId || null));
  }),
);

sendScheduleRouter.put(
  "/:channel",
  channelOn,
  requireRole("ADMIN", "EDITOR"),
  wrap(async (req, res) => {
    const schedule = await saveSendSchedule(channelOf(req), req.body, req.user?.email ?? null).catch(asBadRequest);
    res.json({ schedule });
  }),
);

sendScheduleRouter.put(
  "/:channel/enabled",
  channelOn,
  requireRole("ADMIN", "EDITOR"),
  wrap(async (req, res) => {
    const { on } = z.object({ on: z.boolean() }).parse(req.body);
    const schedule = await setSendScheduleEnabled(channelOf(req), on, req.user?.email ?? null).catch(asBadRequest);
    res.json({ schedule });
  }),
);
