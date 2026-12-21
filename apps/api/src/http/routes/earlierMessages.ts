// "Already received" (domain/earlierMessagesCheck.ts). READ ONLY: a POST because a selection can be 200 leads. The answer
// has no phone number and no address: per id the earlier messages, and whether the same-template block will refuse it.
//
//   POST /api/earlier-messages   { channel, leads: [{ leadId, templateId? }] }   Follow-ups pages      ADMIN, EDITOR
//                                { followupId }                                  Send Queue → Approve  ADMIN, EDITOR
//                                { customerId }                                  Call detail badge     ADMIN
//   → { items: [{ id, received, lastAt, blocked, messages }] }

import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { BULK_SEND_MAX } from "../../config/interestedLeads.js";
import { earlierForCustomer, earlierForFollowup, earlierForLeads } from "../../domain/earlierMessagesCheck.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { badRequest, forbidden, wrap } from "../errors.js";

export const earlierMessagesRouter = Router();

const limiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: true,
  keyGenerator: (req) => req.user?.id ?? req.ip ?? "anon",
  message: { error: "Too many requests — wait a minute and try again.", code: "rate_limited" },
});
earlierMessagesRouter.use(authRequired, requireRole("ADMIN", "EDITOR"), limiter);

const id = z.string().min(1).max(191);
const body = z.union([
  z.object({ channel: z.enum(["whatsapp", "email"]), leads: z.array(z.object({ leadId: id, templateId: id.nullish() })).min(1).max(BULK_SEND_MAX) }),
  z.object({ followupId: id }),
  z.object({ customerId: id }),
]);

earlierMessagesRouter.post(
  "/",
  wrap(async (req, res) => {
    const r = body.safeParse(req.body);
    if (!r.success) throw badRequest(`Pick 1 to ${BULK_SEND_MAX} leads, a follow-up or a customer.`);
    const b = r.data;
    // Voicecall contacts are the admins' page.
    if ("customerId" in b && req.user!.role !== "ADMIN") throw forbidden("Admins only");
    res.json({ items: "leads" in b ? await earlierForLeads(b.channel, b.leads) : "followupId" in b ? await earlierForFollowup(b.followupId) : await earlierForCustomer(b.customerId) });
  }),
);
