// The "Google Ads" page (ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS, migration 0045). ADMIN only. Search campaigns only.
//
// Either flag off: EVERY endpoint here answers 404 — checked before sign-in, so it is 404 for everyone.
// "Create campaign" makes a budget, a Search campaign, an ad group, a responsive search ad and keywords, ALL PAUSED, in
// one atomic Google request (checked with validateOnly first): either everything exists afterwards or nothing does, so
// there are no half-made campaigns. "Add ad group" does the same for one ad group in a Search campaign that still has
// days to run. POST /builds/:buildId/publish turns on the ad + ad group (atomically, only for a build made here) and
// NEVER the campaign: that is only ever turned on by Resume. When the campaign is already running, the ad can spend at
// once, so publishing then needs { confirmSpend: true }. Nothing is ever removed on Google.
// Secrets: from .env or Settings → Google Ads credentials; never returned or logged (services/automation/googleAds.ts).
//
//   GET  /api/automation/google-ads/config               what the wizard offers (languages, match types, limits)
//   GET  /api/automation/google-ads/readiness            sign-in, developer token, account, billing, access
//   GET  /api/automation/google-ads/campaigns            campaigns with last-30-day spend / results
//   POST /api/automation/google-ads/campaigns/:id/ad-groups     "Add ad group" (everything PAUSED)
//   POST /api/automation/google-ads/campaigns/:id/pause|resume
//   GET  /api/automation/google-ads/locations?q=         Google's location suggestions
//   POST /api/automation/google-ads/build                the wizard's one step (everything PAUSED)
//   POST /api/automation/google-ads/builds/:buildId/publish   ({ confirmSpend?: true })
//   GET  /api/automation/google-ads                      ads made here, with live status and policy review
//   GET|PUT|DELETE /api/automation/google-ads/credentials     Settings → Google Ads credentials (needs
//                                                             ENABLE_AUTOMATION_CREDENTIAL_SETTINGS too; else 404)

import { randomUUID } from "node:crypto";
import { Router, type Request, type RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { isAutomationEnabled } from "../../config/automation.js";
import { GOOGLE_ADS_WARN_DAILY, isGoogleAdsCredentialSettingsEnabled, isGoogleAdsEnabled } from "../../config/googleAds.js";
import { GOOGLE_LANGUAGES, googleAdGroupInput, googleBuildInput, googleReviewStateOf, KEYWORD, MATCH_TYPES, policyLines, publishInput, RSA } from "../../domain/automation/googleAdsRules.js";
import {
  ensureGoogleTables,
  findGoogleBuild,
  GOOGLE_ADS_NEEDS_MIGRATION,
  isMissingGoogleAdsTable,
  listGoogleBuilds,
  logGoogleCampaignAction,
  markGooglePublished,
  markGooglePublishFailed,
  startGoogleBuild,
  updateGoogleBuild,
  type GoogleAdStep,
} from "../../domain/automation/googleAdsLog.js";
import { isMissingTable } from "../../domain/automation/sendLog.js";
import {
  clearGoogleAdsCredentials,
  getGoogleAdsCredentialsView,
  googleAdsCredentialsInput,
  refreshGoogleAdsCredentials,
  setGoogleAdsCredentials,
} from "../../domain/googleAdsCredentials.js";
import * as google from "../../services/automation/googleAds.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { AppError, badRequest, notFound, wrap } from "../errors.js";

export const googleAdsRouter = Router();

const flagOn: RequestHandler = (_req, _res, next) => next(isAutomationEnabled() && isGoogleAdsEnabled() ? undefined : notFound("Google Ads"));
googleAdsRouter.use(flagOn, authRequired, requireRole("ADMIN"));
// Settings → Google Ads credentials first (switch off = .env only). Never fails the request.
googleAdsRouter.use((_req, _res, next) => {
  void refreshGoogleAdsCredentials().then(() => next(), () => next());
});

const limiter = (limit: number) =>
  rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: true,
    keyGenerator: (req) => req.user?.id ?? req.ip ?? "anon",
    message: { error: "Too many requests — wait a minute and try again.", code: "rate_limited" },
  });
const readLimiter = limiter(120);
const searchLimiter = limiter(60);
const writeLimiter = limiter(20);
const publishLimiter = limiter(10);

const handle = (fn: Parameters<typeof wrap>[0]) =>
  wrap(async (req, res, next) => {
    try {
      await fn(req, res, next);
    } catch (err) {
      throw isMissingGoogleAdsTable(err) || isMissingTable(err) ? new AppError(503, GOOGLE_ADS_NEEDS_MIGRATION, "needs_migration") : err;
    }
  });

const actor = (req: Request) => ({ id: req.user!.id, email: req.user!.email });
const errorInfo = (err: unknown) =>
  err instanceof AppError ? { code: err.code, message: err.message } : { code: "error", message: "Something went wrong." };

/** Today in the account's time zone (Google's campaign dates are in it). */
const todayIn = (timeZone: string | null) => {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
};

/* ------------------------------------------------------------------ config + readiness */

googleAdsRouter.get(
  "/config",
  readLimiter,
  handle(async (_req, res) => {
    res.json({
      enabled: true,
      languages: GOOGLE_LANGUAGES,
      matchTypes: MATCH_TYPES,
      rsa: RSA,
      keywords: KEYWORD,
      warnDaily: GOOGLE_ADS_WARN_DAILY,
      credentialSettings: isGoogleAdsCredentialSettingsEnabled(),
    });
  }),
);

googleAdsRouter.get(
  "/readiness",
  readLimiter,
  handle(async (req, res) => {
    res.json(await google.readiness(req.query.refresh === "1"));
  }),
);

/* ------------------------------------------------------------------ campaigns */

googleAdsRouter.get(
  "/campaigns",
  readLimiter,
  handle(async (_req, res) => {
    res.json(await google.listCampaigns());
  }),
);

const campaignParams = z.object({ id: z.string().regex(/^\d{1,30}$/, "Invalid campaign id") });

// Before "/campaigns/:id/:action", which would take "ad-groups" for an action.
googleAdsRouter.post(
  "/campaigns/:id/ad-groups",
  writeLimiter,
  handle(async (req, res) => {
    const { id } = campaignParams.parse(req.params);
    const body = googleAdGroupInput.parse(req.body);
    const account = await advertisingAccount();
    // Read from Google now, not from what the page showed: it may have ended or changed since.
    const campaign = await google.getCampaign(id, account);
    if (!campaign) throw new AppError(404, "That campaign isn't in the connected Google Ads account.", "not_found");
    if (campaign.addAdGroupBlocked) throw new AppError(409, campaign.addAdGroupBlocked, "conflict");
    const startDate = todayIn(account.timeZone);
    const endDate = campaign.endDate!; // adGroupBlock() refuses a campaign without one
    await ensureGoogleTables();
    const made = await runBuild(
      req,
      { customerId: account.id, adName: body.adName, campaignName: campaign.name, keywordCount: body.keywords.length, dailyBudget: campaign.dailyBudget ?? 0, currency: account.currency, startDate, endDate },
      (step) => google.createAdGroup(body, id, step),
    );
    res.status(201).json({ ...made, status: "PAUSED", startDate, endDate });
  }),
);

const actionParams = z.object({ id: z.string().regex(/^\d{1,30}$/, "Invalid campaign id"), action: z.enum(["pause", "resume"]) });

googleAdsRouter.post(
  "/campaigns/:id/:action",
  writeLimiter,
  handle(async (req, res) => {
    const { id, action } = actionParams.parse(req.params);
    const name = z.object({ name: z.string().max(255).optional() }).passthrough().parse(req.body ?? {}).name ?? null;
    await ensureGoogleTables();
    try {
      await google.setCampaignStatus(id, action === "pause" ? "PAUSED" : "ENABLED");
      await logGoogleCampaignAction({ campaignId: id, campaignName: name, action, status: "ok" }, actor(req));
      res.json({ id, status: action === "pause" ? "PAUSED" : "ENABLED" });
    } catch (err) {
      const e = errorInfo(err);
      await logGoogleCampaignAction({ campaignId: id, campaignName: name, action, status: "failed", errorCode: e.code, errorMessage: e.message }, actor(req));
      throw err;
    }
  }),
);

googleAdsRouter.get(
  "/locations",
  searchLimiter,
  handle(async (req, res) => {
    const { q } = z.object({ q: z.string().trim().min(2, "Type at least 2 letters").max(100) }).parse(req.query);
    res.json({ results: await google.suggestLocations(q) });
  }),
);

/* ------------------------------------------------------------------ build (one atomic request) */

async function advertisingAccount(): Promise<google.GoogleAccount> {
  const account = await google.getAccount();
  if (account.manager) throw new AppError(409, "GOOGLE_ADS_CUSTOMER_ID is a manager account, which can't hold campaigns. Use the advertising account's ID.", "manager_account");
  return account;
}

/** Logs the build, runs the create, logs how it went. A refusal means Google made nothing (one atomic request). */
async function runBuild(req: Request, row: Omit<Parameters<typeof startGoogleBuild>[0], "buildId">, create: (step: (s: "check" | "create") => void) => Promise<google.CreatedIds>) {
  const buildId = randomUUID();
  await startGoogleBuild({ buildId, ...row }, actor(req));
  let step: GoogleAdStep = "check";
  let ids: google.CreatedIds;
  try {
    ids = await create((s) => {
      step = s;
    });
  } catch (err) {
    const e = errorInfo(err);
    await updateGoogleBuild(buildId, { status: "failed", failedStep: step, errorCode: e.code, errorMessage: e.message });
    throw new AppError(err instanceof AppError ? err.status : 500, `${e.message} — Nothing was created in Google Ads.`, e.code, { buildId });
  }
  await updateGoogleBuild(buildId, { ...ids, status: "created_paused" });
  return { buildId, ...ids };
}

googleAdsRouter.post(
  "/build",
  writeLimiter,
  handle(async (req, res) => {
    const body = googleBuildInput.parse(req.body);
    const account = await advertisingAccount();
    const today = todayIn(account.timeZone);
    const startDate = body.campaign.startDate ?? today;
    if (startDate < today) throw badRequest(`The start date is in the past for the account's time zone (${account.timeZone ?? "UTC"}).`);
    if (body.campaign.endDate < startDate) throw badRequest("The end date is before the start date.");
    await ensureGoogleTables();

    const made = await runBuild(
      req,
      {
        customerId: account.id,
        adName: body.adName,
        campaignName: body.campaign.name,
        keywordCount: body.keywords.length,
        dailyBudget: body.campaign.dailyBudget,
        currency: account.currency,
        startDate,
        endDate: body.campaign.endDate,
      },
      (step) => google.createSearchCampaign(body, startDate, step),
    );
    res.status(201).json({ ...made, status: "PAUSED", startDate, endDate: body.campaign.endDate });
  }),
);

/* ------------------------------------------------------------------ publish (ad + ad group; never the campaign) */

googleAdsRouter.post(
  "/builds/:buildId/publish",
  publishLimiter,
  handle(async (req, res) => {
    const { buildId } = z.object({ buildId: z.string().uuid("Invalid build id") }).parse(req.params);
    const { confirmSpend } = publishInput.parse(req.body ?? {});
    await ensureGoogleTables();
    const row = await findGoogleBuild(buildId);
    if (!row) throw new AppError(404, "Only ads created on this page can be published here. Publish other ads in Google Ads.", "not_found");
    if (row.status !== "created_paused" && row.status !== "publish_failed") throw new AppError(409, "This ad was already published, or wasn't created.", "conflict");
    if (!row.campaignId || !row.adGroupId || !row.adId) throw new AppError(409, "This build has no campaign, ad group or ad — it can't be published.", "conflict");
    const account = await google.getAccount();
    if (account.id !== row.customerId) throw new AppError(409, "This ad belongs to another Google Ads account, not the connected one.", "conflict");
    // Read from Google now: someone may have resumed the campaign since the page loaded.
    const campaign = await google.getCampaign(row.campaignId, account);
    if (!campaign || campaign.status === "REMOVED") throw new AppError(409, "This ad's campaign no longer exists in Google Ads.", "conflict");
    const running = campaign.state === "active";
    if (running && !confirmSpend)
      throw new AppError(409, "This campaign is already running, so the new ad group can start spending immediately. Confirm that to publish it.", "campaign_running", { campaignRunning: true });
    try {
      await google.publish({ adGroupId: row.adGroupId, adId: row.adId });
    } catch (err) {
      const e = errorInfo(err);
      await markGooglePublishFailed(buildId, e.code, e.message);
      throw new AppError(err instanceof AppError ? err.status : 500, `${e.message} — Nothing was turned on.`, e.code);
    }
    await markGooglePublished(buildId, actor(req));
    res.json({ buildId, campaignId: row.campaignId, adGroupId: row.adGroupId, adId: row.adId, status: "ENABLED", campaignRunning: running });
  }),
);

/* ------------------------------------------------------------------ list */

googleAdsRouter.get(
  "/",
  readLimiter,
  handle(async (req, res) => {
    const { page } = z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1) }).parse(req.query);
    const out = await listGoogleBuilds(page, 20);
    let live = new Map<string, google.GoogleLiveAd>();
    let liveError: string | null = null;
    try {
      live = await google.liveAds(out.items.map((r) => r.adId).filter((x): x is string => !!x));
    } catch (err) {
      liveError = errorInfo(err).message;
    }
    res.json({
      total: out.total,
      page: out.page,
      pageSize: out.pageSize,
      liveError,
      items: out.items.map((r) => {
        const l = r.adId ? live.get(r.adId) : undefined;
        return {
          buildId: r.buildId,
          adName: r.adName,
          customerId: r.customerId,
          campaignId: r.campaignId,
          campaignName: r.campaignName,
          adGroupId: r.adGroupId,
          adId: r.adId,
          keywordCount: r.keywordCount,
          dailyBudget: r.dailyBudget === null || r.dailyBudget === undefined ? null : Number(r.dailyBudget),
          currency: r.currency,
          startDate: r.startDate,
          endDate: r.endDate,
          status: r.status,
          failedStep: r.failedStep,
          errorMessage: r.errorMessage,
          createdByEmail: r.createdByEmail,
          createdAt: r.createdAt,
          publishedAt: r.publishedAt,
          publishedByEmail: r.publishedByEmail,
          live: l ? { adStatus: l.adStatus, approvalStatus: l.approvalStatus, reviewStatus: l.reviewStatus, campaignStatus: l.campaignStatus, reviewState: googleReviewStateOf(l), feedback: policyLines(l.policyTopics) } : null,
        };
      }),
    });
  }),
);

/* ------------------------------------------------------------------ Settings → Google Ads credentials */

const credentialsOn: RequestHandler = (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next(isGoogleAdsCredentialSettingsEnabled() ? undefined : notFound("Google Ads credentials"));
};

googleAdsRouter.get(
  "/credentials",
  credentialsOn,
  handle(async (_req, res) => {
    res.json(await getGoogleAdsCredentialsView());
  }),
);

googleAdsRouter.put(
  "/credentials",
  writeLimiter,
  credentialsOn,
  handle(async (req, res) => {
    res.json(await setGoogleAdsCredentials(googleAdsCredentialsInput.parse(req.body), req.user!.email));
    google.resetGoogleAdsState(); // new credentials: forget the cached access token + readiness
  }),
);

googleAdsRouter.delete(
  "/credentials",
  writeLimiter,
  credentialsOn,
  handle(async (req, res) => {
    res.json(await clearGoogleAdsCredentials(req.user!.email));
    google.resetGoogleAdsState();
  }),
);
