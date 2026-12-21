import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import { pinoHttp } from "pino-http";
import { randomUUID } from "node:crypto";
import { env } from "../env.js";
import { logger } from "../logger.js";
import { uploadsRoot } from "../domain/imageUpload.js";
import { errorHandler, wrap } from "./errors.js";
import { getBranding } from "../domain/branding.js";
import { securityHeaders } from "./securityHeaders.js";
import { authRouter } from "./routes/auth.js";
import { contactsRouter } from "./routes/contacts.js";
import { contactStatsRouter } from "./routes/contactStats.js";
import { whatsappRouter } from "./routes/whatsapp.js";
import { whatsappMediaRouter } from "./routes/whatsappMedia.js";
import { whatsappTemplateSyncRouter } from "./routes/whatsappTemplateSync.js";
import { callCostByFlowRouter } from "./routes/callCostByFlow.js";
import { listsRouter } from "./routes/lists.js";
import { templatesRouter } from "./routes/templates.js";
import { campaignsRouter } from "./routes/campaigns.js";
import { triggersRouter } from "./routes/triggers.js";
import { webhooksRouter } from "./routes/webhooks.js";
import { whatsappWebhookRouter } from "./routes/whatsappWebhook.js";
import { trackRouter } from "./routes/track.js";
import { unsubscribeRouter } from "./routes/unsubscribe.js";
import { apiKeysRouter } from "./routes/apiKeys.js";
import { usersRouter } from "./routes/users.js";
import { healthRouter } from "./routes/health.js";
import { statsRouter } from "./routes/stats.js";
import { jobsRouter } from "./routes/jobs.js";
import { settingsRouter } from "./routes/settings.js";
import { sendingDomainsRouter } from "./routes/sendingDomains.js";
import { aiCallsRouter } from "./routes/aiCalls.js";
import { aiCallRecordingsRouter } from "./routes/aiCallRecordings.js";
import { aiCallWebhookRouter } from "./routes/aiCallWebhook.js";
import { callFlowsRouter } from "./routes/callFlows.js";
import { aiAgentsRouter } from "./routes/aiAgents.js";
import { voicesRouter } from "./routes/voices.js";
import { aiProvidersRouter } from "./routes/aiProviders.js";
import { aiCallCustomersRouter } from "./routes/aiCallCustomers.js";
import { aiCallFollowupsRouter } from "./routes/aiCallFollowups.js";
import { historyFilterRouter } from "./routes/historyFilter.js";
import { sendQueueHistoryRouter } from "./routes/sendQueueHistory.js";
import { dataQualityRouter } from "./routes/dataQuality.js";
import { importFilterRouter } from "./routes/importFilter.js";
import { importPreviewRouter } from "./routes/importPreview.js";
import { genderRouter } from "./routes/gender.js";
import { uploadHistoryRouter } from "./routes/uploadHistory.js";
import { imageSizeControlsRouter } from "./routes/imageSizeControls.js";
import { templateDraftsRouter } from "./routes/templateDrafts.js";
import { hardStopRouter } from "./routes/hardStop.js";
import { sendScheduleRouter } from "./routes/sendSchedule.js";
import { automationRouter } from "./routes/automation.js";
import { instagramAdsRouter } from "./routes/instagramAds.js";
import { linkedinAdsRouter } from "./routes/linkedinAds.js";
import { metaAdsPageRouter } from "./routes/metaAdsPage.js";
import { googleAdsRouter } from "./routes/googleAds.js";
import { googleAdsInsightsRouter } from "./routes/googleAdsInsights.js";
import { metaInsightsRouter } from "./routes/metaInsights.js";
import { linkedinInboxRouter } from "./routes/linkedinInbox.js";
import { linkedinAssistantRouter } from "./routes/linkedinAssistant.js";
import { interestedLeadsRouter } from "./routes/interestedLeads.js";
import { callFollowupsRouter } from "./routes/callFollowups.js";
import { earlierMessagesRouter } from "./routes/earlierMessages.js";
import { emailFollowupsRouter } from "./routes/emailFollowups.js";
import { linkedinInboxTabRouter } from "./routes/linkedinInboxTab.js";
import { displayLanguagesRouter } from "./routes/displayLanguages.js";

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(securityHeaders);

  app.use((req, _res, next) => {
    req.id = (req.headers["x-request-id"] as string) || randomUUID();
    next();
  });
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request).id,
      autoLogging: { ignore: (req) => req.url === "/health" },
    }),
  );
  app.use(cors({ origin: env.WEB_ORIGIN.split(","), credentials: true }));
  app.use(cookieParser());
  // Meta WhatsApp webhook needs the raw body for its HMAC signature, so it is
  // mounted before the JSON parser (it parses the body itself once verified).
  app.use("/api/webhooks/whatsapp", whatsappWebhookRouter);
  // AI-call status callbacks are HMAC-signed over the raw body too.
  app.use("/api/webhooks/ai-calls", aiCallWebhookRouter);
  app.use(express.json({ limit: "2mb" }));
  app.use(express.urlencoded({ extended: false }));

  // Uploaded template images — immutable, content-addressed filenames.
  app.use(
    "/uploads",
    express.static(uploadsRoot(), { index: false, maxAge: "365d", immutable: true }),
  );

  app.use("/health", healthRouter);
  app.use("/api/auth", authRouter);
  app.use("/api/contacts", contactStatsRouter); // GET /stats?channel=… only; before contactsRouter so /:id never sees it
  app.use("/api/contacts", contactsRouter);
  app.use("/api/whatsapp", whatsappTemplateSyncRouter);
  app.use("/api/whatsapp", whatsappRouter);
  app.use("/api/whatsapp", whatsappMediaRouter);
  app.use("/api/lists", listsRouter);
  app.use("/api/templates", templatesRouter);
  app.use("/api/campaigns", campaignsRouter);
  app.use("/api/triggers", triggersRouter);
  app.use("/api/webhooks", webhooksRouter);
  app.use("/api/track", trackRouter);
  app.use("/api/unsubscribe", unsubscribeRouter);
  app.use("/api/api-keys", apiKeysRouter);
  app.use("/api/users", usersRouter); // admin-only user management
  app.use("/api/jobs", jobsRouter);
  // Public, read-only: just the display app name (Settings → Branding) so the
  // login page can show it. Same data as GET /api/settings/branding.
  app.get(
    "/api/branding",
    wrap(async (_req, res) => {
      const { labels, customized } = await getBranding();
      res.json({ labels: { appName: labels.appName }, customized });
    }),
  );
  app.use("/api/settings/sending-domains", sendingDomainsRouter); // Domain mode + Blocked list; 404 unless ENABLE_DOMAIN_BLOCKLIST
  app.use("/api/settings", settingsRouter);
  app.use("/api/ai-calls", aiCallRecordingsRouter); // recordings: ADMIN only, own paths
  app.use("/api/ai-calls", aiCallsRouter);
  app.use("/api/ai-agents", aiAgentsRouter);
  app.use("/api/call-flows", callFlowsRouter);
  app.use("/api/voices", voicesRouter); // "Listen" voice previews (text-to-speech only, never a call)
  app.use("/api/ai-providers", aiProvidersRouter); // admin only; per-language voice backend provider settings
  app.use("/api/ai-call-customers", aiCallCustomersRouter);
  app.use("/api/ai-call-followups", aiCallFollowupsRouter);
  app.use("/api/send-queue/filter", historyFilterRouter); // read-only "filter new data"
  app.use("/api/send-queue/history", sendQueueHistoryRouter); // read-only "download all history"
  app.use("/api/data-quality", dataQualityRouter); // admin only; staging tables + local Ollama only
  app.use("/api/gender", genderRouter); // contact genders: set by hand, and the import preview's guesses (migration 0062)
  app.use("/api/import-preview", importPreviewRouter); // read-only preview before every contact import
  app.use("/api/import-filter", importFilterRouter); // read-only checks before an import; 404 unless ENABLE_IMPORT_FILTER_STEP
  app.use("/api/upload-history", uploadHistoryRouter); // upload_history table only (migration 0037); 404 unless ENABLE_IMPORT_FILTER_STEP
  app.use("/api/image-size-controls", imageSizeControlsRouter); // GET /config only: { enabled } for ENABLE_IMAGE_SIZE_CONTROLS
  app.use("/api/template-drafts", templateDraftsRouter); // template_drafts table only (migration 0039); 404 unless ENABLE_TEMPLATE_DRAFTS
  app.use("/api/hard-stop", hardStopRouter); // Hard stop (migration 0038): GET /config always; the rest 404 unless ENABLE_HARD_STOP
  app.use("/api/send-schedule", sendScheduleRouter); // Scheduled sending (migration 0046): GET /config always; each channel 404 unless its own ENABLE_*_SCHEDULE
  app.use("/api/automation/instagram/ads", instagramAdsRouter); // Ad creation (migration 0043); every endpoint 404 unless ENABLE_AUTOMATION + ENABLE_AD_CREATION
  app.use("/api/automation/linkedin/ads", linkedinAdsRouter); // LinkedIn ad creation (migration 0044); every endpoint 404 unless ENABLE_AUTOMATION + ENABLE_LINKEDIN_AD_CREATION
  app.use("/api/automation/meta-ads", metaAdsPageRouter); // Meta Ads page (Facebook + Instagram; no new table); every endpoint 404 unless ENABLE_AUTOMATION + ENABLE_META_ADS_PAGE
  app.use("/api/automation/google-ads/insights", googleAdsInsightsRouter); // read-only; 404 unless ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS + ENABLE_GOOGLE_ADS_INSIGHTS
  app.use("/api/automation/google-ads", googleAdsRouter); // Google Ads page (migration 0045); every endpoint 404 unless ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS
  app.use("/api/automation/meta-insights", metaInsightsRouter); // read-only; 404 unless ENABLE_AUTOMATION + ENABLE_META_ADS_PAGE + ENABLE_META_INSIGHTS
  app.use("/api/automation/linkedin-inbox", linkedinInboxRouter); // LinkedIn Inbox (migration 0049); every endpoint 404 unless ENABLE_AUTOMATION + ENABLE_LINKEDIN_INBOX
  app.use("/api/automation/linkedin-assistant", linkedinAssistantRouter); // 404 unless ENABLE_AUTOMATION + LINKEDIN_OUTREACH_ASSISTANT_ENABLED
  app.use("/api/automation/linkedin-inbox-tab", linkedinInboxTabRouter); // UI-only: LINKEDIN_INBOX_TAB_VISIBLE (default true)
  app.use("/api/display-languages", displayLanguagesRouter); // UI-only: DISPLAY_LANGUAGES_RELEASED (default false)
  app.use("/api/interested-leads", interestedLeadsRouter); // Interested leads (migration 0053): Off by default (Settings); Full auto only with INTERESTED_LEADS_FULL_AUTO_ENABLED
  app.use("/api/email-followups", emailFollowupsRouter); // Email follow-ups (migration 0063): automatic sending OFF by default
  app.use("/api/earlier-messages", earlierMessagesRouter); // read-only "Already received" check before a follow-up is sent
  app.use("/api/call-followups", callFollowupsRouter); // Call follow-ups catalogue (migration 0055): industries, clients, listings, template copies
  app.use("/api/automation", automationRouter); // LinkedIn + Instagram Automation (migration 0041); every endpoint 404 unless ENABLE_AUTOMATION
  app.use("/api", callCostByFlowRouter);
  app.use("/api", statsRouter);

  app.use(errorHandler);
  return app;
}
