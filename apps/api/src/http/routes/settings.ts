import { Router } from "express";
import {
  aiAgentInstructionsSettingInput,
  aiCallNoAnswerRetryInput,
  allowedDomainInput,
  brandingInput,
  brandingResetQuery,
  bulkSendSettingsInput,
  costRatesInput,
  idParam,
  sidebarSettingsInput,
  smtpSettingsInput,
  smtpTestInput,
} from "@dispatch/shared";
import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { prisma } from "../../prisma.js";
import { env } from "../../env.js";
import {
  getAiAgentInstructionsMax,
  getBulkSendDelays,
  getSidebarHiddenItems,
  setAiAgentInstructionsMax,
  setBulkSendDelays,
  setSidebarHiddenItems,
} from "../../domain/settings.js";
import { logger } from "../../logger.js";
import {
  clearSmtpSettings,
  getSmtpSettingsView,
  setSmtpSettings,
} from "../../domain/smtpSettings.js";
import { isSmtpSettingsEnabled } from "../../config/smtpSettings.js";
import { isAutomationCredentialSettingsEnabled } from "../../config/automation.js";
import { isFailureHelpEnabled } from "../../config/failureHelp.js";
import { getFailureHelpState, setFailureHelpShown } from "../../domain/failureHelpSetting.js";
import { getNoAnswerRetryView, resetNoAnswerRetry, setNoAnswerRetry } from "../../domain/aiCallNoAnswerRetry.js";
import { z } from "zod";
import {
  automationCredentialsInput,
  clearAutomationCredentials,
  getAutomationCredentialsView,
  setAutomationCredentials,
} from "../../domain/automationCredentials.js";
import { getProvider } from "../../provider/index.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { conflict, notFound, wrap } from "../errors.js";
import { getCostRates, setCostRates } from "../../domain/dashboardCosts.js";
import { getBranding, resetBranding, setBranding } from "../../domain/branding.js";
import { recordApprovedListChange } from "../../domain/sendingDomainAudit.js";

export const settingsRouter = Router();
settingsRouter.use(authRequired);

/* ---------------------------------------------- sending / provider config */

// Read-only view of how this deployment sends mail — drives the Settings UI.
settingsRouter.get(
  "/config",
  wrap(async (_req, res) => {
    const failureHelp = await getFailureHelpState();
    res.json({
      emailProvider: env.EMAIL_PROVIDER, // "mock" | "smtp" (.env; Settings → Email (SMTP) may override it)
      emailFrom: env.EMAIL_FROM,
      senderAddress: env.EMAIL_SENDER_ADDRESS,
      smtpHost: env.EMAIL_PROVIDER === "smtp" ? env.SMTP_HOST ?? null : null,
      // Settings → Email (SMTP) is available (ENABLE_SMTP_SETTINGS not off). Only admins can open it.
      smtpSettings: isSmtpSettingsEnabled(),
      // Settings → Automation credentials is available (ENABLE_AUTOMATION_CREDENTIAL_SETTINGS on). Admins only.
      automationCredentialSettings: isAutomationCredentialSettingsEnabled(),
      // "Why it failed" boxes on failed calls, WhatsApp messages and emails. Display only. failureHelp = shown now
      // (FAILURE_HELP_ENABLED on AND the Settings switch on); failureHelpSwitch = the switch is offered (the .env gate);
      // failureHelpOn = the switch's saved position.
      failureHelp: failureHelp.shown,
      failureHelpSwitch: failureHelp.available,
      failureHelpOn: failureHelp.on,
      dailyCap: env.SEND_DAILY_CAP,
      ratePerSec: env.SEND_RATE_PER_SEC,
      // SMTP has no async delivery callbacks — bounce/complaint stats stay at 0.
      deliveryFeedback: false,
      // Random gap between the individual sends of a bulk ("drip") send.
      bulkSend: await getBulkSendDelays(),
    });
  }),
);

// Settings → "Why it failed" help: the admin's switch (display only, saved in the Setting table). 404 while
// FAILURE_HELP_ENABLED is off, so nothing can be turned on before the .env gate is opened.
settingsRouter.put(
  "/failure-help",
  requireRole("ADMIN"),
  wrap(async (req, res) => {
    if (!isFailureHelpEnabled()) throw notFound("Failure help");
    const { on } = z.object({ on: z.boolean() }).strict().parse(req.body);
    const saved = await setFailureHelpShown(on);
    logger.info({ on: saved, by: req.user!.email }, "failure help switch changed");
    res.json({ on: saved });
  }),
);

// Min/max seconds waited between drip sends. Admin-only; stored in the Setting
// table so it can be changed without a redeploy.
settingsRouter.put(
  "/bulk-send",
  requireRole("ADMIN"),
  wrap(async (req, res) => {
    const range = bulkSendSettingsInput.parse(req.body);
    res.json(await setBulkSendDelays(range));
  }),
);

// The most characters an AI agent's instructions may have when it is saved (every language). Admin-only; stored in
// the Setting table. Agents saved under a higher limit keep their text, calls and publishing (see routes/aiAgents.ts).
// The current value is read through GET /api/ai-calls/config (aiAgentInstructions).
settingsRouter.put(
  "/ai-agent-instructions",
  requireRole("ADMIN"),
  wrap(async (req, res) => {
    const { maxChars } = aiAgentInstructionsSettingInput.parse(req.body);
    const from = await getAiAgentInstructionsMax();
    const saved = await setAiAgentInstructionsMax(maxChars);
    logger.info({ from, to: saved, by: req.user!.email }, "ai agent instructions limit changed");
    res.json({ maxChars: saved });
  }),
);

// AI calls → No answer retry (every call language): attempts before Not interested (0 = off) and hours between
// attempts. Saved in the Setting table; nothing saved = the .env values. Applies at once (API and worker), no restart.
// Lowering the limit moves the No answer customers already at or past it to Not interested (the response says how many).
settingsRouter.get(
  "/ai-call-no-answer-retry",
  wrap(async (_req, res) => {
    res.json(await getNoAnswerRetryView());
  }),
);

settingsRouter.put(
  "/ai-call-no-answer-retry",
  requireRole("ADMIN"),
  wrap(async (req, res) => {
    const input = aiCallNoAnswerRetryInput.parse(req.body);
    res.json(await setNoAnswerRetry(input, req.user!.email));
  }),
);

// Back to the .env values.
settingsRouter.delete(
  "/ai-call-no-answer-retry",
  requireRole("ADMIN"),
  wrap(async (req, res) => {
    res.json(await resetNoAnswerRetry(req.user!.email));
  }),
);

/* ---------------------------------------------- email (SMTP) account — admins only */

// ENABLE_SMTP_SETTINGS=false: every endpoint below answers 404 and nothing saved is used.
const smtpSettingsOn: RequestHandler = (_req, _res, next) =>
  isSmtpSettingsEnabled() ? next() : next(notFound("SMTP settings"));
const noStore: RequestHandler = (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
};

/* ---------------------------------------------- automation (LinkedIn / Instagram) credentials — admins only */

// ENABLE_AUTOMATION_CREDENTIAL_SETTINGS off (default): every endpoint below answers 404 and nothing saved is used.
const automationCredentialsOn: RequestHandler = (_req, _res, next) =>
  isAutomationCredentialSettingsEnabled() ? next() : next(notFound("Automation credentials"));

// Tokens are never returned — only whether each one is saved here, set in .env, or not set.
settingsRouter.get(
  "/automation-credentials",
  requireRole("ADMIN"),
  automationCredentialsOn,
  noStore,
  wrap(async (_req, res) => {
    res.json(await getAutomationCredentialsView());
  }),
);

settingsRouter.put(
  "/automation-credentials",
  requireRole("ADMIN"),
  automationCredentialsOn,
  noStore,
  wrap(async (req, res) => {
    res.json(await setAutomationCredentials(automationCredentialsInput.parse(req.body), req.user!.email));
  }),
);

// "Reset to .env values".
settingsRouter.delete(
  "/automation-credentials",
  requireRole("ADMIN"),
  automationCredentialsOn,
  noStore,
  wrap(async (req, res) => {
    res.json(await clearAutomationCredentials(req.user!.email));
  }),
);

// The SMTP server, login and From address email is sent with. The password is never returned.
settingsRouter.get(
  "/smtp",
  requireRole("ADMIN"),
  smtpSettingsOn,
  noStore,
  wrap(async (_req, res) => {
    res.json(await getSmtpSettingsView());
  }),
);

settingsRouter.put(
  "/smtp",
  requireRole("ADMIN"),
  smtpSettingsOn,
  noStore,
  wrap(async (req, res) => {
    res.json(await setSmtpSettings(smtpSettingsInput.parse(req.body), req.user!.email));
  }),
);

// "Reset to .env values".
settingsRouter.delete(
  "/smtp",
  requireRole("ADMIN"),
  smtpSettingsOn,
  noStore,
  wrap(async (req, res) => {
    res.json(await clearSmtpSettings(req.user!.email));
  }),
);

// Sends one short email through exactly what campaigns and manual sends use right now. Not logged as a send,
// not counted toward the daily cap. A failure comes back as { ok: false, error } so the admin can read it.
settingsRouter.post(
  "/smtp/test",
  requireRole("ADMIN"),
  smtpSettingsOn,
  noStore,
  wrap(async (req, res) => {
    const { to } = smtpTestInput.parse(req.body);
    const provider = getProvider();
    try {
      const { providerMessageId } = await provider.send({
        to,
        from: env.EMAIL_FROM,
        subject: "Test email from Settings → Email (SMTP)",
        text: "This test email was sent from Settings → Email (SMTP). If you can read it, sending works.",
        html: "<p>This test email was sent from <b>Settings → Email (SMTP)</b>. If you can read it, sending works.</p>",
        headers: {},
        tags: { emailLogId: `smtp-test-${randomUUID()}` },
      });
      res.json({ ok: true, provider: provider.name, providerMessageId });
    } catch (err) {
      res.json({ ok: false, provider: provider.name, error: err instanceof Error ? err.message : String(err) });
    }
  }),
);

/* ---------------------------------------------- sidebar menu */

// Which optional menu items are hidden, for the whole workspace. Every signed-in
// user reads it (the sidebar needs it); only admins can change it.
settingsRouter.get(
  "/sidebar",
  wrap(async (_req, res) => {
    res.json({ hiddenItems: await getSidebarHiddenItems() });
  }),
);

settingsRouter.put(
  "/sidebar",
  requireRole("ADMIN"),
  wrap(async (req, res) => {
    const { hiddenItems } = sidebarSettingsInput.parse(req.body);
    res.json({ hiddenItems: await setSidebarHiddenItems(hiddenItems) });
  }),
);

/* ---------------------------------------------- branding & labels */

// Display names (app name, sidebar labels). Every signed-in user reads them (the
// sidebar needs them); only admins can change or reset them.
settingsRouter.get(
  "/branding",
  wrap(async (_req, res) => {
    res.json(await getBranding());
  }),
);

settingsRouter.put(
  "/branding",
  requireRole("ADMIN"),
  wrap(async (req, res) => {
    res.json(await setBranding(brandingInput.parse(req.body), req.user!.id));
  }),
);

settingsRouter.delete(
  "/branding",
  requireRole("ADMIN"),
  wrap(async (req, res) => {
    const { key } = brandingResetQuery.parse(req.query);
    res.json(await resetBranding(req.user!.id, key));
  }),
);

/* ---------------------------------------------- approved sending domains */

// Any signed-in user can see the list; only admins can change it.
settingsRouter.get(
  "/allowed-domains",
  wrap(async (_req, res) => {
    const items = await prisma.allowedDomain.findMany({ orderBy: { domain: "asc" } });
    res.json({ items });
  }),
);

settingsRouter.post(
  "/allowed-domains",
  requireRole("ADMIN"),
  wrap(async (req, res) => {
    const { domain } = allowedDomainInput.parse(req.body);
    const existing = await prisma.allowedDomain.findUnique({ where: { domain } });
    if (existing) throw conflict(`${domain} is already approved`);
    const item = await prisma.allowedDomain.create({ data: { domain } });
    await recordApprovedListChange(req.user!, "APPROVED_ADDED", domain); // only while ENABLE_DOMAIN_BLOCKLIST is on
    res.status(201).json(item);
  }),
);

settingsRouter.delete(
  "/allowed-domains/:id",
  requireRole("ADMIN"),
  wrap(async (req, res) => {
    const { id } = idParam.parse(req.params);
    const existing = await prisma.allowedDomain.findUnique({ where: { id } });
    if (!existing) throw notFound("Approved domain");
    await prisma.allowedDomain.delete({ where: { id } });
    await recordApprovedListChange(req.user!, "APPROVED_REMOVED", existing.domain); // only while the flag is on
    res.status(204).end();
  }),
);

/* ---------------------------------------------- cost rates (Dashboard estimates) */

// The rate card the Dashboard cost cards use. Admins only (read and write).
settingsRouter.get(
  "/cost-rates",
  requireRole("ADMIN"),
  wrap(async (_req, res) => {
    res.json(await getCostRates());
  }),
);

settingsRouter.put(
  "/cost-rates",
  requireRole("ADMIN"),
  wrap(async (req, res) => {
    res.json(await setCostRates(costRatesInput.parse(req.body)));
  }),
);
