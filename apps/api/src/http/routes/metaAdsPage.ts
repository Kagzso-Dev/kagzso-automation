// The "Meta Ads" page (Facebook + Instagram placements; ENABLE_AUTOMATION + ENABLE_META_ADS_PAGE). ADMIN only.
//
// Either flag off: EVERY endpoint here answers 404 — checked before sign-in, so it is 404 for everyone.
// Everything is created PAUSED. Only POST /:adId/publish turns anything on (the ad, then its ad set — never the
// campaign; Resume it in the Campaigns table), and only with { confirmSpend: true } and only for an ad made on this page.
// Nothing is ever deleted on Meta. Tokens: reused from the Automation connection, never returned or logged.
// No new table: builds are rows in automation_ads_log (platform "meta"), Pause / Resume rows in
// automation_campaign_actions (platform "meta").
//
//   GET  /api/automation/meta-ads/config                 what the wizard offers (objectives, goals, placements, limits)
//   GET  /api/automation/meta-ads/readiness              ad account, payment, ads_management, Page, Instagram (warning)
//   GET  /api/automation/meta-ads/campaigns              every campaign in the ad account, with spend / results
//   POST /api/automation/meta-ads/campaigns/:id/pause|resume
//   GET  /api/automation/meta-ads/campaigns/:id          objective, budget, whether ads can be added
//   POST /api/automation/meta-ads/media/image|video      start an upload (reuses the Instagram ad upload sessions)
//   PUT  /api/automation/meta-ads/media/:uploadId/chunk?offset=N
//   GET  /api/automation/meta-ads/media/video/:id/status
//   POST /api/automation/meta-ads/build                  [campaign] → ad set → creative → ad, all PAUSED
//   POST /api/automation/meta-ads/:adId/publish          ad + ad set ACTIVE ({ confirmSpend: true })
//   GET  /api/automation/meta-ads                        ads made here, with live status and review feedback

import { randomUUID } from "node:crypto";
import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { AD_IMAGE_MAX_BYTES, AD_UPLOAD_CHUNK_BYTES, AD_VIDEO_MAX_BYTES } from "../../config/adCreation.js";
import { isAutomationEnabled } from "../../config/automation.js";
import { isMetaAdsPageEnabled, META_ADS_WARN_DAILY } from "../../config/metaAdsPage.js";
import { CTA_TYPES, publishInput, reviewFeedbackLines, reviewStateOf } from "../../domain/automation/adCreationRules.js";
import { isMissingAdsTable } from "../../domain/automation/adsLog.js";
import {
  FB_POSITIONS,
  GOALS,
  IG_POSITIONS,
  isSupportedObjective,
  metaBuildInput,
  metaCrossCheck,
  needsInstagram,
  SUPPORTED_OBJECTIVES,
  unsupportedObjectiveReason,
} from "../../domain/automation/metaAdsPageRules.js";
import {
  ensureMetaTables,
  findMetaByAdId,
  listMetaBuilds,
  logMetaCampaignAction,
  markMetaPublished,
  markMetaPublishFailed,
  startMetaBuild,
  updateMetaBuild,
  type MetaAdStep,
} from "../../domain/automation/metaAdsPageLog.js";
import { isMissingTable } from "../../domain/automation/sendLog.js";
import { refreshAutomationCredentials } from "../../domain/automationCredentials.js";
import * as creation from "../../services/automation/metaAdCreation.js";
import * as metaAds from "../../services/automation/metaAds.js";
import * as page from "../../services/automation/metaAdsPage.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { AppError, badRequest, notFound, wrap } from "../errors.js";

export const metaAdsPageRouter = Router();

const flagOn: RequestHandler = (_req, _res, next) => next(isAutomationEnabled() && isMetaAdsPageEnabled() ? undefined : notFound("Meta Ads"));
metaAdsPageRouter.use(flagOn, authRequired, requireRole("ADMIN"));
// Same as /api/automation: Settings → Automation credentials first (switch off = .env only). Never fails the request.
metaAdsPageRouter.use((_req, _res, next) => {
  void refreshAutomationCredentials().then(() => next(), () => next());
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
const writeLimiter = limiter(20);
const uploadLimiter = limiter(400); // a 1 GB video is 128 pieces
const publishLimiter = limiter(10);

/** wrap(), plus: a missing log table → 503 saying what to run, never a bare 500. */
const handle = (fn: Parameters<typeof wrap>[0]) =>
  wrap(async (req, res, next) => {
    try {
      await fn(req, res, next);
    } catch (err) {
      throw isMissingAdsTable(err) || isMissingTable(err) ? new AppError(503, "The Meta Ads page needs a database update — run `npm run prisma:deploy`, then reload.", "needs_migration") : err;
    }
  });

const actor = (req: Request) => ({ id: req.user!.id, email: req.user!.email });
const errorInfo = (err: unknown) =>
  err instanceof AppError ? { code: err.code, message: err.message } : { code: "error", message: "Something went wrong." };
const idParam = (name: string) => z.object({ [name]: z.string().regex(/^\d{1,30}$/, "Invalid id") });

/* ------------------------------------------------------------------ config + readiness */

metaAdsPageRouter.get(
  "/config",
  readLimiter,
  handle(async (_req, res) => {
    res.json({
      enabled: true,
      supportedObjectives: SUPPORTED_OBJECTIVES,
      goals: GOALS,
      callToActions: CTA_TYPES,
      placements: { facebook: Object.keys(FB_POSITIONS), instagram: Object.keys(IG_POSITIONS) },
      warnDaily: META_ADS_WARN_DAILY,
      limits: { imageMaxBytes: AD_IMAGE_MAX_BYTES, videoMaxBytes: AD_VIDEO_MAX_BYTES, chunkBytes: AD_UPLOAD_CHUNK_BYTES },
    });
  }),
);

metaAdsPageRouter.get(
  "/readiness",
  readLimiter,
  handle(async (req, res) => {
    res.json(await page.readiness(req.query.refresh === "1"));
  }),
);

/* ------------------------------------------------------------------ campaigns (list, pause / resume, one) */

metaAdsPageRouter.get(
  "/campaigns",
  readLimiter,
  handle(async (_req, res) => {
    const [list, account] = await Promise.all([metaAds.listCampaigns(), metaAds.getAccount().catch(() => null)]);
    res.json({ ...list, account });
  }),
);

const actionParams = z.object({ id: z.string().regex(/^\d{1,30}$/, "Invalid campaign id"), action: z.enum(["pause", "resume"]) });
const actionBody = z.object({ name: z.string().max(255).optional() }).passthrough();

metaAdsPageRouter.post(
  "/campaigns/:id/:action",
  writeLimiter,
  handle(async (req, res) => {
    const { id, action } = actionParams.parse(req.params);
    const name = actionBody.parse(req.body ?? {}).name ?? null;
    await ensureMetaTables();
    const status = action === "pause" ? "PAUSED" : "ACTIVE";
    try {
      await metaAds.setCampaignStatus(id, status);
      await logMetaCampaignAction({ campaignId: id, campaignName: name, action, status: "ok" }, actor(req));
      res.json({ id, status });
    } catch (err) {
      const e = errorInfo(err);
      await logMetaCampaignAction({ campaignId: id, campaignName: name, action, status: "failed", errorCode: e.code, errorMessage: e.message }, actor(req));
      throw err;
    }
  }),
);

metaAdsPageRouter.get(
  "/campaigns/:id",
  readLimiter,
  handle(async (req, res) => {
    const { id } = idParam("id").parse(req.params);
    const c = await creation.getCampaign(id);
    res.json({ ...c, supported: isSupportedObjective(c.objective), unsupportedReason: unsupportedObjectiveReason(c.objective) });
  }),
);

/* ------------------------------------------------------------------ media uploads (the Instagram ad upload sessions, reused) */

const startInput = z.object({ fileName: z.string().trim().min(1).max(255), fileSize: z.number().int().positive(), mimeType: z.string().max(100) });

metaAdsPageRouter.post(
  "/media/image",
  writeLimiter,
  handle(async (req, res) => {
    res.status(201).json(await creation.startImageUpload(req.user!.id, startInput.parse(req.body)));
  }),
);

metaAdsPageRouter.post(
  "/media/video",
  writeLimiter,
  handle(async (req, res) => {
    res.status(201).json(await creation.startVideoUpload(req.user!.id, startInput.parse(req.body)));
  }),
);

const rawChunk = express.raw({ type: "application/octet-stream", limit: AD_UPLOAD_CHUNK_BYTES + 1024 });
const acceptChunk = (req: Request, res: Response, next: NextFunction) =>
  rawChunk(req, res, (err: unknown) => {
    if (!err) return next();
    const type = (err as { type?: string }).type;
    next(badRequest(type === "entity.too.large" ? "Each upload piece can be at most 8 MB." : "Could not read the upload piece."));
  });

metaAdsPageRouter.put(
  "/media/:uploadId/chunk",
  uploadLimiter,
  acceptChunk,
  handle(async (req, res) => {
    const { uploadId } = z.object({ uploadId: z.string().uuid("Invalid upload id") }).parse(req.params);
    const { offset } = z.object({ offset: z.coerce.number().int().min(0) }).parse(req.query);
    if (!Buffer.isBuffer(req.body)) throw badRequest("Send the piece as application/octet-stream.");
    res.json(await creation.putChunk(req.user!.id, uploadId, offset, req.body));
  }),
);

metaAdsPageRouter.get(
  "/media/video/:id/status",
  readLimiter,
  handle(async (req, res) => {
    const { id } = idParam("id").parse(req.params);
    res.json({ videoId: id, ...(await creation.videoStatus(id)) });
  }),
);

/* ------------------------------------------------------------------ build */

interface Made {
  campaignId?: string | null;
  campaignCreatedHere?: boolean;
  adsetId?: string | null;
  creativeId?: string | null;
}

/** After a failed step: what was already made stays PAUSED and is named in the error (never deleted). */
async function failStep(buildId: string, step: MetaAdStep, made: Made, err: unknown): Promise<never> {
  const e = errorInfo(err);
  const kept = [
    made.campaignCreatedHere && made.campaignId ? `campaign ${made.campaignId}` : null,
    made.adsetId ? `ad set ${made.adsetId}` : null,
    made.creativeId ? `creative ${made.creativeId}` : null,
  ].filter(Boolean);
  await updateMetaBuild(buildId, { status: kept.length ? "orphaned_paused" : "failed", failedStep: step, errorCode: e.code, errorMessage: e.message });
  if (!kept.length) throw err;
  throw new AppError(
    err instanceof AppError ? err.status : 500,
    `${e.message} — Already created and left PAUSED (nothing spends): ${kept.join(", ")}. They're listed under Ads; finish or remove them in Ads Manager.`,
    e.code,
    { buildId, created: made },
  );
}

metaAdsPageRouter.post(
  "/build",
  writeLimiter,
  handle(async (req, res) => {
    const body = metaBuildInput.parse(req.body);
    // Everything is checked before anything is created.
    let campaign: { id: string | null; name: string; objective: string | null; hasBudget: boolean; status: string | null };
    if (body.campaign.mode === "existing") {
      const c = await creation.getCampaign(body.campaign.id);
      campaign = { id: c.id, name: c.name, objective: c.objective, hasBudget: c.hasBudget, status: c.status };
    } else {
      campaign = { id: null, name: body.campaign.name, objective: body.campaign.objective, hasBudget: false, status: "PAUSED" };
    }
    const problem = metaCrossCheck(campaign.objective, body.adset, body.creative);
    if (problem) throw new AppError(isSupportedObjective(campaign.objective) ? 400 : 409, problem, isSupportedObjective(campaign.objective) ? "bad_request" : "objective_not_supported");
    if (campaign.hasBudget && body.adset.dailyBudget) throw badRequest("This campaign has its own budget, so its ad sets can't have one. Leave the daily budget empty.");
    if (!campaign.hasBudget && !body.adset.dailyBudget) throw badRequest("Set the ad set's daily budget (the campaign has no budget of its own).");
    page.identity(needsInstagram(body.adset)); // Page (and Instagram account for Instagram placements) set
    const currency = await page.accountCurrency();
    await ensureMetaTables();

    const buildId = randomUUID();
    await startMetaBuild({ buildId, adName: body.adName, campaignId: campaign.id, campaignName: campaign.name, format: body.creative.format, mediaRefs: body.creative.media }, actor(req));
    const made: Made = { campaignId: campaign.id };
    const objective = campaign.objective as (typeof SUPPORTED_OBJECTIVES)[number];

    if (!campaign.id) {
      try {
        campaign.id = await page.createCampaign(campaign.name, objective);
      } catch (err) {
        return failStep(buildId, "campaign", made, err);
      }
      made.campaignId = campaign.id;
      made.campaignCreatedHere = true;
      await updateMetaBuild(buildId, { campaignId: campaign.id });
    }
    try {
      made.adsetId = await page.createAdset(body.adset, { id: campaign.id, objective, hasBudget: campaign.hasBudget }, currency);
    } catch (err) {
      return failStep(buildId, "adset", made, err);
    }
    await updateMetaBuild(buildId, { adsetId: made.adsetId });
    try {
      made.creativeId = await page.createCreative(body.creative, body.adset);
    } catch (err) {
      return failStep(buildId, "creative", made, err);
    }
    await updateMetaBuild(buildId, { creativeId: made.creativeId });
    let adId: string;
    try {
      adId = await creation.createAd(body.adName, made.adsetId, made.creativeId);
    } catch (err) {
      return failStep(buildId, "ad", made, err);
    }
    await updateMetaBuild(buildId, { adId, status: "created_paused" });
    res.status(201).json({
      buildId,
      campaignId: campaign.id,
      campaignCreatedHere: !!made.campaignCreatedHere,
      adsetId: made.adsetId,
      creativeId: made.creativeId,
      adId,
      status: "PAUSED",
      campaignStatus: campaign.status,
    });
  }),
);

/* ------------------------------------------------------------------ publish (starts spending) */

metaAdsPageRouter.post(
  "/:adId/publish",
  publishLimiter,
  handle(async (req, res) => {
    const { adId } = idParam("adId").parse(req.params);
    publishInput.parse(req.body ?? {});
    await ensureMetaTables();
    const row = await findMetaByAdId(adId);
    if (!row) throw new AppError(404, "Only ads created on this page can be published here. Publish other ads in Ads Manager.", "not_found");
    const ad = await creation.getAd(adId);
    const adsetId = ad.adsetId ?? row.adsetId;
    if (!adsetId) throw new AppError(409, "This ad has no ad set — it can't be published.", "conflict");
    try {
      await creation.setStatus(adId, "ACTIVE");
    } catch (err) {
      const e = errorInfo(err);
      await markMetaPublishFailed(row.id, e.code, e.message);
      throw err;
    }
    try {
      await creation.setStatus(adsetId, "ACTIVE");
    } catch (err) {
      const e = errorInfo(err);
      const msg = `The ad is on, but its ad set ${adsetId} couldn't be turned on, so nothing is delivering yet: ${e.message}`;
      await markMetaPublishFailed(row.id, e.code, msg);
      throw new AppError(err instanceof AppError ? err.status : 502, msg, e.code);
    }
    await markMetaPublished(row.id, actor(req));
    res.json({
      adId,
      adsetId,
      status: "ACTIVE",
      campaignStatus: ad.campaignStatus,
      note: ad.campaignStatus === "ACTIVE" ? null : "The campaign is paused, so the ad won't deliver yet. Resume the campaign in the Campaigns table when you're ready.",
    });
  }),
);

/* ------------------------------------------------------------------ list */

metaAdsPageRouter.get(
  "/",
  readLimiter,
  handle(async (req, res) => {
    const { page: pageNo } = z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1) }).parse(req.query);
    const out = await listMetaBuilds(pageNo, 20);
    let live = new Map<string, creation.LiveAd>();
    let liveError: string | null = null;
    try {
      live = await creation.liveAds(out.items.map((r) => r.adId).filter((x): x is string => !!x));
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
          campaignId: r.campaignId,
          campaignName: r.campaignName,
          adsetId: r.adsetId,
          creativeId: r.creativeId,
          adId: r.adId,
          format: r.format,
          status: r.status,
          failedStep: r.failedStep,
          errorMessage: r.errorMessage,
          createdByEmail: r.createdByEmail,
          createdAt: r.createdAt,
          publishedAt: r.publishedAt,
          publishedByEmail: r.publishedByEmail,
          live: l ? { status: l.status, effectiveStatus: l.effectiveStatus, reviewState: reviewStateOf(l.effectiveStatus), feedback: reviewFeedbackLines(l.reviewFeedback), issues: l.issues } : null,
        };
      }),
    });
  }),
);
