// Google Ads → Insights (ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS + ENABLE_GOOGLE_ADS_INSIGHTS). ADMIN only. READ-ONLY.
//
// Any of the three switches off: EVERY endpoint here answers 404 — checked before sign-in, so it is 404 for everyone,
// and nothing reaches Google. Only GET routes exist, and they only run GAQL SELECTs (services/automation/
// googleAdsInsights.ts). Nothing is created, changed, paused, resumed or deleted — on Google or here.
// Secrets: reused from the Google Ads connection, never returned or logged.
//
//   GET /api/automation/google-ads/insights/config   the page is on (+ limits for the date picker)
//   GET /api/automation/google-ads/insights          ?level=account|campaign|adgroup|ad
//                                                    &range=7d|30d|90d|custom[&since&until][&campaignId][&refresh=1]
//       level=account (default)                      account, KPI totals, daily points   (shape of Meta's /overview)
//       level=campaign|adgroup|ad                    one row each with its numbers       (shape of Meta's /entities)
//   GET /api/automation/google-ads/insights/breakdowns   ?by=device|location|keyword + range [&campaignId][&refresh=1]

import { Router, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { ZodError } from "zod";
import { isAutomationEnabled } from "../../config/automation.js";
import { isGoogleAdsEnabled } from "../../config/googleAds.js";
import { GOOGLE_INSIGHTS_CACHE_MS, GOOGLE_INSIGHTS_MAX_RANGE_DAYS, isGoogleAdsInsightsEnabled } from "../../config/googleAdsInsights.js";
import { breakdownQuery, BREAKDOWNS, insightsQuery, LEVELS, RANGES } from "../../domain/automation/googleAdsInsightsRules.js";
import { refreshGoogleAdsCredentials } from "../../domain/googleAdsCredentials.js";
import { logger } from "../../logger.js";
import * as insights from "../../services/automation/googleAdsInsights.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { AppError, notFound, wrap } from "../errors.js";

export const googleAdsInsightsRouter = Router();

const flagOn: RequestHandler = (_req, _res, next) =>
  next(isAutomationEnabled() && isGoogleAdsEnabled() && isGoogleAdsInsightsEnabled() ? undefined : notFound("Google Ads Insights"));
googleAdsInsightsRouter.use(flagOn, authRequired, requireRole("ADMIN"));
// GET only. Anything else is 404 like an unknown address (there is nothing to write).
googleAdsInsightsRouter.use((req, _res, next) => next(req.method === "GET" || req.method === "HEAD" ? undefined : notFound("Google Ads Insights")));
// Same as the Google Ads page: Settings → Google Ads credentials first (switch off = .env only). Never fails the request.
googleAdsInsightsRouter.use((_req, _res, next) => {
  void refreshGoogleAdsCredentials().then(() => next(), () => next());
});
googleAdsInsightsRouter.use(
  rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: true,
    keyGenerator: (req) => req.user?.id ?? req.ip ?? "anon",
    message: { error: "Too many requests — wait a minute and try again.", code: "rate_limited" },
  }),
);

googleAdsInsightsRouter.get(
  "/config",
  wrap(async (_req, res) => {
    res.json({
      enabled: true,
      maxRangeDays: GOOGLE_INSIGHTS_MAX_RANGE_DAYS,
      cacheMinutes: Math.round(GOOGLE_INSIGHTS_CACHE_MS / 60_000),
      ranges: RANGES,
      levels: LEVELS,
      breakdowns: BREAKDOWNS,
    });
  }),
);

/** Never a bare 500: an answer from Google that couldn't be read still gets a message the page can show. */
const answer = (load: (query: unknown) => Promise<unknown>) =>
  wrap(async (req, res) => {
    try {
      res.json(await load(req.query));
    } catch (err) {
      if (err instanceof AppError || err instanceof ZodError) throw err;
      logger.error({ err }, "google ads insights failed");
      throw new AppError(502, "The numbers from Google Ads couldn't be read — try again shortly.", "upstream_error");
    }
  });

googleAdsInsightsRouter.get(
  "/",
  answer(async (query) => {
    const q = insightsQuery.parse(query);
    const { level } = q;
    return level === "account" ? insights.overview(q) : insights.entities({ ...q, level });
  }),
);

googleAdsInsightsRouter.get("/breakdowns", answer(async (query) => insights.breakdown(breakdownQuery.parse(query))));
