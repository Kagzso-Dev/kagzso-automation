// LinkedIn Automation → is the "Inbox" tab visible? (LINKEDIN_INBOX_TAB_VISIBLE, default true). UI only.
//
//   GET /api/automation/linkedin-inbox-tab   → { visible: boolean }
//
// 404 for everyone while ENABLE_AUTOMATION is off (checked before sign-in), like the rest of Automation; otherwise
// any signed-in user. Reads one switch and nothing else: no database, no Inbox or Run DM code.

import { Router, type RequestHandler } from "express";
import { isAutomationEnabled } from "../../config/automation.js";
import { isLinkedInInboxTabVisible } from "../../config/linkedinInboxTab.js";
import { authRequired } from "../middleware/auth.js";
import { notFound } from "../errors.js";

export const linkedinInboxTabRouter = Router();

const flagOn: RequestHandler = (_req, _res, next) => next(isAutomationEnabled() ? undefined : notFound("Automation"));
linkedinInboxTabRouter.use(flagOn);

linkedinInboxTabRouter.get("/", authRequired, (_req, res) => {
  res.json({ visible: isLinkedInInboxTabVisible() });
});
