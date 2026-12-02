// Ad creation on the Instagram Automation page (ENABLE_AUTOMATION + ENABLE_AD_CREATION, migration 0043). ADMIN only.
//
// Either flag off: EVERY endpoint here answers 404 — checked before sign-in, so it is 404 for everyone.
// Everything is created PAUSED. Only POST /:adId/publish turns anything on (the ad, then its ad set — never the
// campaign), and only with { confirmSpend: true } and only for an ad made here. Nothing is ever deleted on Meta.
// Tokens: reused from the Automation connection, never returned or logged (services/automation/metaAdCreation.ts).
//
//   GET  /api/automation/instagram/ads/config               what the wizard offers (objectives, goals, CTAs, limits)
//   GET  /api/automation/instagram/ads/readiness            token permission, Page ↔ Instagram ↔ ad account, payment method
//   GET  /api/automation/instagram/ads/campaigns/:id        the campaign's objective, budget, and whether ads can be added
//   POST /api/automation/instagram/ads/media/image          start an image upload (jpg/png, ≤ 30 MB) → uploadId
//   POST /api/automation/instagram/ads/media/video          start a video upload (mp4/mov, ≤ 1 GB) → uploadId, videoId
//   PUT  /api/automation/instagram/ads/media/:uploadId/chunk?offset=N   one piece (≤ 8 MB, application/octet-stream)
//   GET  /api/automation/instagram/ads/media/video/:id/status          processing | ready | error
//   POST /api/automation/instagram/ads/adsets               ad set, PAUSED, Instagram placements only
//   POST /api/automation/instagram/ads/creatives            creative (single image / single video / carousel)
//   POST /api/automation/instagram/ads                      ad (ad set + creative), PAUSED
//   POST /api/automation/instagram/ads/build                the wizard's one step: ad set → creative → ad, all PAUSED
//   POST /api/automation/instagram/ads/:adId/publish        ad + ad set ACTIVE (body { confirmSpend: true })
//   GET  /api/automation/instagram/ads                      ads made here, with live status and review feedback
//
// Every object made is logged in automation_ads_log. When a later step fails, what was already made stays PAUSED, is
// logged as orphaned_paused, and the error names it.

import { randomUUID } from "node:crypto";
import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { AD_IMAGE_MAX_BYTES, AD_UPLOAD_CHUNK_BYTES, AD_VIDEO_MAX_BYTES, isAdCreationEnabled } from "../../config/adCreation.js";
import { isAutomationEnabled } from "../../config/automation.js";
import {
  adInput,
  adsetInput,
  buildInput,
  creativeInput,
  crossCheck,
  CTA_TYPES,
  GOALS,
  isSupportedObjective,
  publishInput,
  reviewFeedbackLines,
  reviewStateOf,
  SUPPORTED_OBJECTIVES,
  unsupportedObjectiveReason,
  type AdsetInput,
} from "../../domain/automation/adCreationRules.js";
import {
  ADS_NEEDS_MIGRATION,
  ensureAdsTable,
  findBuild,
  findByAdId,
  isMissingAdsTable,
  listBuilds,
  markPublished,
  markPublishFailed,
  startBuild,
  updateBuild,
  type AdStep,
} from "../../domain/automation/adsLog.js";
import { refreshAutomationCredentials } from "../../domain/automationCredentials.js";
import * as ads from "../../services/automation/metaAdCreation.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { AppError, badRequest, notFound, wrap } from "../errors.js";

export const instagramAdsRouter = Router();

const flagOn: RequestHandler = (_req, _res, next) => next(isAutomationEnabled() && isAdCreationEnabled() ? undefined : notFound("Ad creation"));
instagramAdsRouter.use(flagOn, authRequired, requireRole("ADMIN"));
// Same as /api/automation: Settings → Automation credentials first (switch off = .env only). Never fails the request.
instagramAdsRouter.use((_req, _res, next) => {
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

/** wrap(), plus: the ads table missing → 503 saying what to run, never a bare 500. */
const handle = (fn: Parameters<typeof wrap>[0]) =>
  wrap(async (req, res, next) => {
    try {
      await fn(req, res, next);
    } catch (err) {
      throw isMissingAdsTable(err) ? new AppError(503, ADS_NEEDS_MIGRATION, "needs_migration") : err;
    }
  });

const actor = (req: Request) => ({ id: req.user!.id, email: req.user!.email });
const errorInfo = (err: unknown) =>
  err instanceof AppError ? { code: err.code, message: err.message } : { code: "error", message: "Something went wrong." };
const metaIdParam = (name: string) => z.object({ [name]: z.string().regex(/^\d{1,30}$/, "Invalid id") });

/* ------------------------------------------------------------------ config + readiness + campaign */

instagramAdsRouter.get(
  "/config",
  readLimiter,
  handle(async (_req, res) => {
    res.json({
      enabled: true,
      supportedObjectives: SUPPORTED_OBJECTIVES,
      goals: GOALS,
      callToActions: CTA_TYPES,
      limits: { imageMaxBytes: AD_IMAGE_MAX_BYTES, videoMaxBytes: AD_VIDEO_MAX_BYTES, chunkBytes: AD_UPLOAD_CHUNK_BYTES },
    });
  }),
);

instagramAdsRouter.get(
  "/readiness",
  readLimiter,
  handle(async (req, res) => {
    res.json(await ads.readiness(req.query.refresh === "1"));
  }),
);

instagramAdsRouter.get(
  "/campaigns/:id",
  readLimiter,
  handle(async (req, res) => {
    const { id } = metaIdParam("id").parse(req.params);
    const c = await ads.getCampaign(id);
    res.json({ ...c, supported: isSupportedObjective(c.objective), unsupportedReason: unsupportedObjectiveReason(c.objective) });
  }),
);

/* ------------------------------------------------------------------ media uploads */

const startInput = z.object({
  fileName: z.string().trim().min(1).max(255),
  fileSize: z.number().int().positive(),
  mimeType: z.string().max(100),
});

instagramAdsRouter.post(
  "/media/image",
  writeLimiter,
  handle(async (req, res) => {
    res.status(201).json(await ads.startImageUpload(req.user!.id, startInput.parse(req.body)));
  }),
);

instagramAdsRouter.post(
  "/media/video",
  writeLimiter,
  handle(async (req, res) => {
    res.status(201).json(await ads.startVideoUpload(req.user!.id, startInput.parse(req.body)));
  }),
);

const rawChunk = express.raw({ type: "application/octet-stream", limit: AD_UPLOAD_CHUNK_BYTES + 1024 });
/** A too-large / unreadable piece is a 400, not a 500. */
const acceptChunk = (req: Request, res: Response, next: NextFunction) =>
  rawChunk(req, res, (err: unknown) => {
    if (!err) return next();
    const type = (err as { type?: string }).type;
    next(badRequest(type === "entity.too.large" ? "Each upload piece can be at most 8 MB." : "Could not read the upload piece."));
  });

const chunkParams = z.object({ uploadId: z.string().uuid("Invalid upload id") });
const chunkQuery = z.object({ offset: z.coerce.number().int().min(0) });

instagramAdsRouter.put(
  "/media/:uploadId/chunk",
  uploadLimiter,
  acceptChunk,
  handle(async (req, res) => {
    const { uploadId } = chunkParams.parse(req.params);
    const { offset } = chunkQuery.parse(req.query);
    if (!Buffer.isBuffer(req.body)) throw badRequest("Send the piece as application/octet-stream.");
    res.json(await ads.putChunk(req.user!.id, uploadId, offset, req.body));
  }),
);

instagramAdsRouter.get(
  "/media/video/:id/status",
  readLimiter,
  handle(async (req, res) => {
    const { id } = metaIdParam("id").parse(req.params);
    res.json({ videoId: id, ...(await ads.videoStatus(id)) });
  }),
);

/* ------------------------------------------------------------------ ad set / creative / ad */

/** The campaign, checked: in this ad account, a supported objective, goal / billing fit, budget rule. */
async function checkedCampaign(adset: AdsetInput, creative: z.infer<typeof creativeInput> | null) {
  const campaign = await ads.getCampaign(adset.campaignId);
  const problem = crossCheck(campaign.objective, adset, creative);
  if (problem) throw new AppError(isSupportedObjective(campaign.objective) ? 400 : 409, problem, isSupportedObjective(campaign.objective) ? "bad_request" : "objective_not_supported");
  if (campaign.hasBudget && adset.dailyBudget)
    throw badRequest("This campaign has its own budget, so its ad sets can't have one. Leave the daily budget empty.");
  if (!campaign.hasBudget && !adset.dailyBudget) throw badRequest("This campaign has no budget of its own: set the ad set's daily budget.");
  return campaign as typeof campaign & { objective: (typeof SUPPORTED_OBJECTIVES)[number] };
}

/** A log row for this build: the wizard's, or one per separate call (every object made here is logged). */
async function ensureRow(req: Request, buildId: string | undefined, defaults: { adName: string; campaignId?: string | null; campaignName?: string | null; format?: string | null; mediaRefs?: unknown }) {
  const id = buildId ?? randomUUID();
  if (!buildId || !(await findBuild(id))) {
    await startBuild({ buildId: id, adName: defaults.adName, campaignId: defaults.campaignId ?? null, campaignName: defaults.campaignName ?? null, format: defaults.format ?? null, mediaRefs: defaults.mediaRefs ?? null }, actor(req));
  }
  return id;
}

/** After a failed step: what was already made stays PAUSED and is named in the error (never deleted). */
async function failStep(buildId: string, step: AdStep, made: { adsetId?: string | null; creativeId?: string | null }, err: unknown): Promise<never> {
  const e = errorInfo(err);
  const kept = [made.adsetId ? `ad set ${made.adsetId}` : null, made.creativeId ? `creative ${made.creativeId}` : null].filter(Boolean);
  await updateBuild(buildId, { status: kept.length ? "orphaned_paused" : "failed", failedStep: step, errorCode: e.code, errorMessage: e.message });
  if (!kept.length) throw err;
  const status = err instanceof AppError ? err.status : 500;
  throw new AppError(
    status,
    `${e.message} — Already created and left PAUSED (nothing spends): ${kept.join(", ")}. They're listed under Ads; finish or remove them in Ads Manager.`,
    e.code,
    { buildId, created: made },
  );
}

const withBuild = <T extends z.ZodTypeAny>(schema: T) => z.intersection(schema, z.object({ buildId: z.string().uuid().optional() }));

instagramAdsRouter.post(
  "/adsets",
  writeLimiter,
  handle(async (req, res) => {
    const body = withBuild(adsetInput).parse(req.body);
    const campaign = await checkedCampaign(body, null);
    await ensureAdsTable();
    const buildId = await ensureRow(req, body.buildId, { adName: body.name, campaignId: campaign.id, campaignName: campaign.name });
    let adsetId: string;
    try {
      adsetId = await ads.createAdset(body, campaign);
    } catch (err) {
      return failStep(buildId, "adset", {}, err);
    }
    await updateBuild(buildId, { adsetId });
    res.status(201).json({ buildId, adsetId, status: "PAUSED" });
  }),
);

instagramAdsRouter.post(
  "/creatives",
  writeLimiter,
  handle(async (req, res) => {
    const body = withBuild(creativeInput).parse(req.body);
    await ensureAdsTable();
    const buildId = await ensureRow(req, body.buildId, { adName: body.name, format: body.format, mediaRefs: body.media });
    const row = await findBuild(buildId);
    let creativeId: string;
    try {
      creativeId = await ads.createCreative(body);
    } catch (err) {
      return failStep(buildId, "creative", { adsetId: row?.adsetId ?? null }, err);
    }
    await updateBuild(buildId, { creativeId });
    res.status(201).json({ buildId, creativeId });
  }),
);

instagramAdsRouter.post(
  "/",
  writeLimiter,
  handle(async (req, res) => {
    const body = adInput.parse(req.body);
    await ensureAdsTable();
    const buildId = await ensureRow(req, body.buildId, { adName: body.name });
    let adId: string;
    try {
      adId = await ads.createAd(body.name, body.adsetId, body.creativeId);
    } catch (err) {
      return failStep(buildId, "ad", { adsetId: body.adsetId, creativeId: body.creativeId }, err);
    }
    await updateBuild(buildId, { adsetId: body.adsetId, creativeId: body.creativeId, adId, status: "created_paused", failedStep: null, errorCode: null, errorMessage: null });
    res.status(201).json({ buildId, adId, status: "PAUSED" });
  }),
);

instagramAdsRouter.post(
  "/build",
  writeLimiter,
  handle(async (req, res) => {
    const body = buildInput.parse(req.body);
    // Everything is checked before anything is created.
    const campaign = await checkedCampaign(body.adset, body.creative);
    await ensureAdsTable();
    const buildId = randomUUID();
    await startBuild({ buildId, adName: body.adName, campaignId: campaign.id, campaignName: campaign.name, format: body.creative.format, mediaRefs: body.creative.media }, actor(req));

    let adsetId: string;
    try {
      adsetId = await ads.createAdset(body.adset, campaign);
    } catch (err) {
      return failStep(buildId, "adset", {}, err);
    }
    await updateBuild(buildId, { adsetId });

    let creativeId: string;
    try {
      creativeId = await ads.createCreative(body.creative);
    } catch (err) {
      return failStep(buildId, "creative", { adsetId }, err);
    }
    await updateBuild(buildId, { creativeId });

    let adId: string;
    try {
      adId = await ads.createAd(body.adName, adsetId, creativeId);
    } catch (err) {
      return failStep(buildId, "ad", { adsetId, creativeId }, err);
    }
    await updateBuild(buildId, { adId, status: "created_paused" });
    res.status(201).json({ buildId, adsetId, creativeId, adId, status: "PAUSED", campaignStatus: campaign.status });
  }),
);

/* ------------------------------------------------------------------ publish (starts spending) */

instagramAdsRouter.post(
  "/:adId/publish",
  publishLimiter,
  handle(async (req, res) => {
    const { adId } = metaIdParam("adId").parse(req.params);
    publishInput.parse(req.body ?? {});
    await ensureAdsTable();
    const row = await findByAdId(adId);
    if (!row) throw new AppError(404, "Only ads created on this page can be published here. Publish other ads in Ads Manager.", "not_found");
    const ad = await ads.getAd(adId);
    const adsetId = ad.adsetId ?? row.adsetId;
    if (!adsetId) throw new AppError(409, "This ad has no ad set — it can't be published.", "conflict");

    try {
      await ads.setStatus(adId, "ACTIVE");
    } catch (err) {
      const e = errorInfo(err);
      await markPublishFailed(row.id, "publish", e.code, e.message);
      throw err;
    }
    try {
      await ads.setStatus(adsetId, "ACTIVE");
    } catch (err) {
      const e = errorInfo(err);
      const msg = `The ad is on, but its ad set ${adsetId} couldn't be turned on, so nothing is delivering yet: ${e.message}`;
      await markPublishFailed(row.id, "publish", e.code, msg);
      throw new AppError(err instanceof AppError ? err.status : 502, msg, e.code);
    }
    await markPublished(row.id, actor(req));
    const campaignActive = ad.campaignStatus === "ACTIVE";
    res.json({
      adId,
      adsetId,
      status: "ACTIVE",
      campaignStatus: ad.campaignStatus,
      note: campaignActive ? null : "The campaign is paused, so the ad won't deliver yet. Resume the campaign in the Campaigns table when you're ready.",
    });
  }),
);

/* ------------------------------------------------------------------ list */

const listQuery = z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1) });

instagramAdsRouter.get(
  "/",
  readLimiter,
  handle(async (req, res) => {
    const { page } = listQuery.parse(req.query);
    const out = await listBuilds(page, 20);
    let live = new Map<string, ads.LiveAd>();
    let liveError: string | null = null;
    try {
      live = await ads.liveAds(out.items.map((r) => r.adId).filter((x): x is string => !!x));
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
          live: l
            ? { status: l.status, effectiveStatus: l.effectiveStatus, reviewState: reviewStateOf(l.effectiveStatus), feedback: reviewFeedbackLines(l.reviewFeedback), issues: l.issues }
            : null,
        };
      }),
    });
  }),
);
