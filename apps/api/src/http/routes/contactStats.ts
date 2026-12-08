// GET /api/contacts/stats?channel=email|whatsapp|calls-<language>: the Contacts pages' stats bar
// (domain/contactStats.ts). Read-only. Mounted before /api/contacts so "/stats" never reaches GET /api/contacts/:id.
//
// Allow-list: any other channel value → 400. Who may read: the same people as that page's list, so email and WhatsApp
// need a login; calls also need ENABLE_AI_CALLS (else 404) and ADMIN or EDITOR (like /api/ai-call-customers).

import { Router } from "express";
import { isContactStatsChannel } from "@dispatch/shared";
import { aiCallsConfig } from "../../config/aiCalls.js";
import { getContactStats } from "../../domain/contactStats.js";
import { authRequired } from "../middleware/auth.js";
import { AppError, badRequest, forbidden, wrap } from "../errors.js";

export const contactStatsRouter = Router();
contactStatsRouter.use(authRequired);

contactStatsRouter.get(
  "/stats",
  wrap(async (req, res) => {
    const channel = typeof req.query.channel === "string" ? req.query.channel.trim() : "";
    if (!isContactStatsChannel(channel)) {
      throw badRequest("channel must be one of: email, whatsapp, calls-<language> (e.g. calls-en, calls-ta)");
    }
    if (channel.startsWith("calls-")) {
      if (!aiCallsConfig.enabled) throw new AppError(404, "AI calls are disabled (set ENABLE_AI_CALLS=true)", "not_found");
      if (req.user?.role !== "ADMIN" && req.user?.role !== "EDITOR") throw forbidden("Requires role: ADMIN/EDITOR");
    }
    res.set("Cache-Control", "no-store");
    res.json(await getContactStats(channel));
  }),
);
