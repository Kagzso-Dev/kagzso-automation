// Meta Ads → Insights (ENABLE_AUTOMATION + ENABLE_META_ADS_PAGE + ENABLE_META_INSIGHTS). ADMIN only. READ-ONLY.
//
// Any of the three switches off: EVERY endpoint here answers 404 — checked before sign-in, so it is 404 for everyone,
// and nothing reaches Meta or the database. Only GET routes exist; every request to Meta is a GET (services/
// automation/metaInsights.ts). Nothing is created, changed, paused, resumed or deleted — on Meta or here.
// Tokens: reused from the Automation connection, sent in a header only, never returned or logged.
//
//   GET /api/automation/meta-insights/config           the page is on (+ limits for the date picker)
//   GET /api/automation/meta-insights/overview         ?range=today|7d|30d|custom[&since&until][&id][&refresh=1]
//                                                      account, KPI totals, daily points
//   GET /api/automation/meta-insights/breakdowns       ?by=age_gender|region|placement|device + range [&id]
//   GET /api/automation/meta-insights/entities         ?level=campaign|adset|ad + range — every one in the account
//   GET /api/automation/meta-insights/whatsapp-leads   + range — WhatsApp conversations per ad (counts only)

import { Router, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { isAutomationEnabled } from "../../config/automation.js";
import { isMetaAdsPageEnabled } from "../../config/metaAdsPage.js";
import { isMetaInsightsEnabled, META_INSIGHTS_CACHE_MS, META_INSIGHTS_MAX_RANGE_DAYS } from "../../config/metaInsights.js";
import { BREAKDOWNS, breakdownQuery, ENTITY_LEVELS, entitiesQuery, leadsQuery, overviewQuery } from "../../domain/automation/metaInsightsRules.js";
import { refreshAutomationCredentials } from "../../domain/automationCredentials.js";
import * as insights from "../../services/automation/metaInsights.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { notFound, wrap } from "../errors.js";

export const metaInsightsRouter = Router();

const flagOn: RequestHandler = (_req, _res, next) =>
  next(isAutomationEnabled() && isMetaAdsPageEnabled() && isMetaInsightsEnabled() ? undefined : notFound("Meta Insights"));
metaInsightsRouter.use(flagOn, authRequired, requireRole("ADMIN"));
// Same as the Meta Ads page: Settings → Automation credentials first (switch off = .env only). Never fails the request.
metaInsightsRouter.use((_req, _res, next) => {
  void refreshAutomationCredentials().then(() => next(), () => next());
});
// GET only. Anything else is 404 like an unknown address (there is nothing to write).
metaInsightsRouter.use((req, _res, next) => next(req.method === "GET" || req.method === "HEAD" ? undefined : notFound("Meta Insights")));

const readLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: true,
  keyGenerator: (req) => req.user?.id ?? req.ip ?? "anon",
  message: { error: "Too many requests — wait a minute and try again.", code: "rate_limited" },
});
metaInsightsRouter.use(readLimiter);

metaInsightsRouter.get(
  "/config",
  wrap(async (_req, res) => {
    res.json({
      enabled: true,
      maxRangeDays: META_INSIGHTS_MAX_RANGE_DAYS,
      cacheMinutes: Math.round(META_INSIGHTS_CACHE_MS / 60_000),
      breakdowns: BREAKDOWNS,
      levels: ENTITY_LEVELS,
    });
  }),
);

metaInsightsRouter.get(
  "/overview",
  wrap(async (req, res) => {
    res.json(await insights.overview(overviewQuery.parse(req.query)));
  }),
);

metaInsightsRouter.get(
  "/breakdowns",
  wrap(async (req, res) => {
    res.json(await insights.breakdown(breakdownQuery.parse(req.query)));
  }),
);

metaInsightsRouter.get(
  "/entities",
  wrap(async (req, res) => {
    res.json(await insights.entities(entitiesQuery.parse(req.query)));
  }),
);

metaInsightsRouter.get(
  "/whatsapp-leads",
  wrap(async (req, res) => {
    res.json(await insights.whatsappLeads(leadsQuery.parse(req.query)));
  }),
);
