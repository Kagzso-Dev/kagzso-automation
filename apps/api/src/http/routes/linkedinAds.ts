// Ad creation on the LinkedIn Automation page (ENABLE_AUTOMATION + ENABLE_LINKEDIN_AD_CREATION, migration 0044). ADMIN only.
//
// Either flag off: EVERY endpoint here answers 404 — checked before sign-in, so it is 404 for everyone.
// Everything is created as DRAFT. Only POST /:creativeId/publish turns anything on (the creative, then its campaign, then
// the campaign group ONLY when this page created it in the same build), and only with { confirmSpend: true } and only
// for a creative made here. Nothing is ever deleted on LinkedIn.
// Tokens: reused from the Automation connection, never returned or logged (services/automation/linkedinAdCreation.ts).
//
//   GET  /api/automation/linkedin/ads/config                  what the wizard offers (objectives, CTAs, languages, limits)
//   GET  /api/automation/linkedin/ads/readiness               ad account, billing holds, your role, company page, post permission
//   GET  /api/automation/linkedin/ads/campaigns/:id           an existing campaign: objective, budget, targeting summary, group
//   GET  /api/automation/linkedin/ads/targeting?facet=&q=     locations / job titles / industries (LinkedIn typeahead)
//   GET  /api/automation/linkedin/ads/budget?locations=…      LinkedIn's minimum daily budget (best effort)
//   POST /api/automation/linkedin/ads/media/image             start an image upload (jpg/png, ≤ 5 MB) → uploadId
//   POST /api/automation/linkedin/ads/media/video             start a video upload (mp4, 75 KB – 200 MB) → uploadId, urn
//   PUT  /api/automation/linkedin/ads/media/:uploadId/chunk?offset=N   one piece (≤ 8 MB, application/octet-stream)
//   GET  /api/automation/linkedin/ads/media/status?urn=       processing | ready | error
//   POST /api/automation/linkedin/ads/campaign-groups         campaign group, DRAFT
//   POST /api/automation/linkedin/ads/campaigns               campaign with targeting, budget, end date, DRAFT
//   POST /api/automation/linkedin/ads/posts                   company-page post for ads only (needs w_organization_social)
//   POST /api/automation/linkedin/ads/creatives               creative (campaign + post), DRAFT
//   POST /api/automation/linkedin/ads/build                   the wizard's one step: [group] → [campaign] → [post] → creative
//   POST /api/automation/linkedin/ads/builds/:buildId/creative  finish a build whose post step failed (e.g. with an existing post)
//   POST /api/automation/linkedin/ads/:creativeId/publish     creative + campaign (+ group made here) ACTIVE ({ confirmSpend: true })
//   GET  /api/automation/linkedin/ads                         ads made here, with live status and review feedback
//
// Every object made is logged in automation_linkedin_ads_log. When a later step fails, what was already made stays
// DRAFT, is logged as orphaned_draft, and the error names it.

import { randomUUID } from "node:crypto";
import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { isAutomationEnabled } from "../../config/automation.js";
import {
  isLinkedInAdCreationEnabled,
  LI_DAILY_BUDGET_WARN_USD,
  LI_IMAGE_MAX_BYTES,
  LI_MIN_DAILY_BUDGET_USD,
  LI_UPLOAD_CHUNK_BYTES,
  LI_VIDEO_MAX_BYTES,
  LI_VIDEO_MIN_BYTES,
} from "../../config/linkedinAdCreation.js";
import {
  buildInput,
  crossCheck,
  existingPostInput,
  isLiSupportedObjective,
  LI_CTA_TYPES,
  LI_FACETS,
  LI_HEADLINE_MAX,
  LI_LOCALES,
  LI_SUPPORTED_OBJECTIVES,
  LI_TEXT_MAX,
  liReviewStateOf,
  liUnsupportedObjectiveReason,
  newCampaignInput,
  newPostInput,
  postInput,
  publishInput,
  reasonLines,
  type LiFacet,
  type NewCampaignInput,
  type PostInput,
} from "../../domain/automation/linkedinAdRules.js";
import {
  ensureLiAdsTable,
  findLiBuild,
  findLiByCreativeId,
  isMissingLiAdsTable,
  LI_ADS_NEEDS_MIGRATION,
  listLiBuilds,
  markLiPublished,
  markLiPublishFailed,
  startLiBuild,
  updateLiBuild,
  type LiAdStep,
  type LiStartRow,
} from "../../domain/automation/linkedinAdsLog.js";
import { refreshAutomationCredentials } from "../../domain/automationCredentials.js";
import * as li from "../../services/automation/linkedinAdCreation.js";
import { authRequired, requireRole } from "../middleware/auth.js";
import { AppError, badRequest, notFound, wrap } from "../errors.js";

export const linkedinAdsRouter = Router();

const flagOn: RequestHandler = (_req, _res, next) => next(isAutomationEnabled() && isLinkedInAdCreationEnabled() ? undefined : notFound("LinkedIn ad creation"));
linkedinAdsRouter.use(flagOn, authRequired, requireRole("ADMIN"));
// Same as /api/automation: Settings → Automation credentials first (switch off = .env only). Never fails the request.
linkedinAdsRouter.use((_req, _res, next) => {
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
const searchLimiter = limiter(60);
const writeLimiter = limiter(20);
const uploadLimiter = limiter(100); // a 200 MB video is 25 pieces
const publishLimiter = limiter(10);

/** wrap(), plus: the ads table missing → 503 saying what to run, never a bare 500. */
const handle = (fn: Parameters<typeof wrap>[0]) =>
  wrap(async (req, res, next) => {
    try {
      await fn(req, res, next);
    } catch (err) {
      throw isMissingLiAdsTable(err) ? new AppError(503, LI_ADS_NEEDS_MIGRATION, "needs_migration") : err;
    }
  });

const actor = (req: Request) => ({ id: req.user!.id, email: req.user!.email });
const errorInfo = (err: unknown) =>
  err instanceof AppError ? { code: err.code, message: err.message } : { code: "error", message: "Something went wrong." };
const idParam = (name: string) => z.object({ [name]: z.string().regex(/^\d{1,30}$/, "Invalid id") });

/* ------------------------------------------------------------------ config + readiness + lookups */

linkedinAdsRouter.get(
  "/config",
  readLimiter,
  handle(async (_req, res) => {
    res.json({
      enabled: true,
      supportedObjectives: LI_SUPPORTED_OBJECTIVES,
      callToActions: LI_CTA_TYPES,
      languages: LI_LOCALES,
      text: { max: LI_TEXT_MAX, headlineMax: LI_HEADLINE_MAX },
      budget: { minDailyUsd: LI_MIN_DAILY_BUDGET_USD, warnDailyUsd: LI_DAILY_BUDGET_WARN_USD },
      limits: { imageMaxBytes: LI_IMAGE_MAX_BYTES, videoMinBytes: LI_VIDEO_MIN_BYTES, videoMaxBytes: LI_VIDEO_MAX_BYTES, chunkBytes: LI_UPLOAD_CHUNK_BYTES },
    });
  }),
);

linkedinAdsRouter.get(
  "/readiness",
  readLimiter,
  handle(async (req, res) => {
    res.json(await li.readiness(req.query.refresh === "1"));
  }),
);

linkedinAdsRouter.get(
  "/campaigns/:id",
  readLimiter,
  handle(async (req, res) => {
    const { id } = idParam("id").parse(req.params);
    const c = await li.getCampaign(id);
    let group: { id: string; name: string | null; status: string | null } | null = null;
    if (c.groupId) group = await li.getGroup(c.groupId).catch(() => null);
    res.json({ ...c, group, supported: isLiSupportedObjective(c.objective), unsupportedReason: liUnsupportedObjectiveReason(c.objective) });
  }),
);

const targetingQuery = z.object({
  facet: z.enum(Object.keys(LI_FACETS) as [LiFacet, ...LiFacet[]]),
  q: z.string().trim().min(2, "Type at least 2 letters").max(100),
});

linkedinAdsRouter.get(
  "/targeting",
  searchLimiter,
  handle(async (req, res) => {
    const { facet, q } = targetingQuery.parse(req.query);
    res.json({ facet, results: await li.searchTargeting(facet, q) });
  }),
);

const budgetQuery = z.object({ locations: z.string().max(2000).optional() });

linkedinAdsRouter.get(
  "/budget",
  readLimiter,
  handle(async (req, res) => {
    const { locations } = budgetQuery.parse(req.query);
    const list = (locations ?? "").split(",").filter((u) => LI_FACETS.locations.urn.test(u));
    res.json(await li.budgetHints(list));
  }),
);

/* ------------------------------------------------------------------ media uploads */

const startInput = z.object({
  fileName: z.string().trim().min(1).max(255),
  fileSize: z.number().int().positive(),
  mimeType: z.string().max(100),
});

linkedinAdsRouter.post(
  "/media/image",
  writeLimiter,
  handle(async (req, res) => {
    res.status(201).json(await li.startImageUpload(req.user!.id, startInput.parse(req.body)));
  }),
);

linkedinAdsRouter.post(
  "/media/video",
  writeLimiter,
  handle(async (req, res) => {
    res.status(201).json(await li.startVideoUpload(req.user!.id, startInput.parse(req.body)));
  }),
);

const rawChunk = express.raw({ type: "application/octet-stream", limit: LI_UPLOAD_CHUNK_BYTES + 1024 });
/** A too-large / unreadable piece is a 400, not a 500. */
const acceptChunk = (req: Request, res: Response, next: NextFunction) =>
  rawChunk(req, res, (err: unknown) => {
    if (!err) return next();
    const type = (err as { type?: string }).type;
    next(badRequest(type === "entity.too.large" ? "Each upload piece can be at most 8 MB." : "Could not read the upload piece."));
  });

const chunkParams = z.object({ uploadId: z.string().uuid("Invalid upload id") });
const chunkQuery = z.object({ offset: z.coerce.number().int().min(0) });

linkedinAdsRouter.put(
  "/media/:uploadId/chunk",
  uploadLimiter,
  acceptChunk,
  handle(async (req, res) => {
    const { uploadId } = chunkParams.parse(req.params);
    const { offset } = chunkQuery.parse(req.query);
    if (!Buffer.isBuffer(req.body)) throw badRequest("Send the piece as application/octet-stream.");
    res.json(await li.putChunk(req.user!.id, uploadId, offset, req.body));
  }),
);

const mediaQuery = z.object({ urn: z.string().regex(/^urn:li:(image|video):[A-Za-z0-9_-]{4,100}$/, "Invalid media") });

linkedinAdsRouter.get(
  "/media/status",
  readLimiter,
  handle(async (req, res) => {
    const { urn } = mediaQuery.parse(req.query);
    res.json({ urn, ...(await li.mediaStatus(urn)) });
  }),
);

/* ------------------------------------------------------------------ steps (shared by /build and the separate endpoints) */

interface Made {
  campaignGroupId?: string | null;
  groupCreatedHere?: boolean;
  campaignId?: string | null;
  campaignCreatedHere?: boolean;
  postUrn?: string | null;
  postCreatedHere?: boolean;
}

/** After a failed step: what was already made stays DRAFT and is named in the error (never deleted). */
async function failStep(buildId: string, step: LiAdStep, made: Made, err: unknown): Promise<never> {
  const e = errorInfo(err);
  const kept = [
    made.groupCreatedHere && made.campaignGroupId ? `campaign group ${made.campaignGroupId}` : null,
    made.campaignCreatedHere && made.campaignId ? `campaign ${made.campaignId}` : null,
    made.postCreatedHere && made.postUrn ? `post ${made.postUrn}` : null,
  ].filter(Boolean);
  await updateLiBuild(buildId, { status: kept.length ? "orphaned_draft" : "failed", failedStep: step, errorCode: e.code, errorMessage: e.message });
  // A refused post can be replaced by an existing one: the web app offers that, then calls /builds/:buildId/creative.
  const resumable = step === "post" && !!made.campaignId;
  const details = { buildId, created: made, reason: e.code, resumable };
  const status = err instanceof AppError ? err.status : 500;
  if (!kept.length) throw new AppError(status, e.message, e.code, details);
  throw new AppError(
    status,
    `${e.message} — Already created and left as DRAFT (nothing spends): ${kept.join(", ")}. They're listed under Ads; finish them here or in Campaign Manager.`,
    e.code,
    details,
  );
}

/** Before anything is created: the campaign exists in this account with a supported objective, and fits the post. */
async function checkCampaign(campaign: z.infer<typeof buildInput>["campaign"], post: PostInput | null) {
  if (campaign.mode === "existing") {
    const info = await li.getCampaign(campaign.id);
    const problem = post ? crossCheck(info.objective, post) : isLiSupportedObjective(info.objective) ? null : liUnsupportedObjectiveReason(info.objective);
    if (problem) throw new AppError(isLiSupportedObjective(info.objective) ? 400 : 409, problem, isLiSupportedObjective(info.objective) ? "bad_request" : "objective_not_supported");
    return { objective: info.objective, campaignId: info.id, campaignName: info.name, groupId: info.groupId, groupName: null as string | null, dailyBudget: info.dailyBudget, currency: info.currency, end: info.end };
  }
  const problem = post ? crossCheck(campaign.objective, post) : null;
  if (problem) throw badRequest(problem);
  let groupName: string | null = campaign.group.mode === "new" ? campaign.group.name : null;
  if (campaign.group.mode === "existing") groupName = (await li.getGroup(campaign.group.id)).name;
  return {
    objective: campaign.objective as string,
    campaignId: null as string | null,
    campaignName: campaign.name,
    groupId: campaign.group.mode === "existing" ? campaign.group.id : null,
    groupName,
    dailyBudget: campaign.dailyBudget,
    currency: null as string | null,
    end: Date.parse(campaign.endTime),
  };
}

/** New group (when asked for) + new campaign, both DRAFT. Logs each id as soon as it exists. */
async function makeCampaign(buildId: string, input: NewCampaignInput, currency: string, format: "image" | "video" | null, made: Made): Promise<string> {
  const start = li.startOf(input);
  const end = Date.parse(input.endTime);
  let groupId: string;
  if (input.group.mode === "new") {
    try {
      groupId = await li.createGroup(input.group.name, start, end);
    } catch (err) {
      return failStep(buildId, "group", made, err);
    }
    made.campaignGroupId = groupId;
    made.groupCreatedHere = true;
    await updateLiBuild(buildId, { campaignGroupId: groupId, groupCreatedHere: true });
  } else {
    groupId = input.group.id;
  }
  let campaignId: string;
  try {
    campaignId = await li.createCampaign(input, groupId, currency, format);
  } catch (err) {
    return failStep(buildId, "campaign", made, err);
  }
  made.campaignId = campaignId;
  made.campaignCreatedHere = true;
  await updateLiBuild(buildId, { campaignId, campaignCreatedHere: true });
  return campaignId;
}

/** The post: a new company-page post (DRAFT ad context), or an existing one as given. */
async function makePost(buildId: string, post: PostInput, adName: string, organizationUrn: string | null, made: Made): Promise<string> {
  if (post.mode === "existing") {
    made.postUrn = post.urn;
    await updateLiBuild(buildId, { postUrn: post.urn, postCreatedHere: false, format: "existing_post" });
    return post.urn;
  }
  let urn: string;
  try {
    if (!organizationUrn) throw new AppError(409, "The ad account isn't linked to a company page, so a new post can't be made here. Use an existing post instead.", "no_company_page");
    urn = await li.createPost(post, adName, organizationUrn);
  } catch (err) {
    return failStep(buildId, "post", made, err);
  }
  made.postUrn = urn;
  made.postCreatedHere = true;
  await updateLiBuild(buildId, { postUrn: urn, postCreatedHere: true, format: post.media.kind });
  return urn;
}

async function makeCreative(buildId: string, campaignId: string, postUrn: string, adName: string, made: Made): Promise<string> {
  let creativeId: string;
  try {
    creativeId = await li.createCreative(campaignId, postUrn, adName);
  } catch (err) {
    return failStep(buildId, "creative", made, err);
  }
  await updateLiBuild(buildId, { creativeId, status: "created_draft", failedStep: null, errorCode: null, errorMessage: null });
  return creativeId;
}

/** A log row for this build: the wizard's, or one per separate call (every object made here is logged). */
async function ensureRow(req: Request, buildId: string | undefined, adName: string, extra: Omit<LiStartRow, "buildId" | "adName">) {
  const id = buildId ?? randomUUID();
  if (!buildId || !(await findLiBuild(id))) await startLiBuild({ buildId: id, adName, ...extra }, actor(req));
  return id;
}

const optionalBuild = z.object({ buildId: z.string().uuid().optional() });

/* ------------------------------------------------------------------ separate endpoints */

const groupBody = z
  .object({ name: z.string().trim().min(1, "Name the campaign group").max(200), startTime: z.string().datetime({ offset: true }).optional().nullable(), endTime: z.string().datetime({ offset: true }) })
  .merge(optionalBuild);

linkedinAdsRouter.post(
  "/campaign-groups",
  writeLimiter,
  handle(async (req, res) => {
    const body = groupBody.parse(req.body);
    const start = body.startTime ? Date.parse(body.startTime) : li.startOf({ startTime: null });
    const end = Date.parse(body.endTime);
    if (end - start < 24 * 3_600_000) throw badRequest("End date must be at least 24 hours after the start.");
    await ensureLiAdsTable();
    const buildId = await ensureRow(req, body.buildId, body.name, { campaignGroupName: body.name });
    let id: string;
    try {
      id = await li.createGroup(body.name, start, end);
    } catch (err) {
      return failStep(buildId, "group", {}, err);
    }
    await updateLiBuild(buildId, { campaignGroupId: id, groupCreatedHere: true });
    res.status(201).json({ buildId, campaignGroupId: id, status: "DRAFT" });
  }),
);

const campaignBody = z.object({ campaign: newCampaignInput, format: z.enum(["image", "video"]).optional().nullable() }).merge(optionalBuild);

linkedinAdsRouter.post(
  "/campaigns",
  writeLimiter,
  handle(async (req, res) => {
    const body = campaignBody.parse(req.body);
    const checked = await checkCampaign(body.campaign, null);
    const acct = await li.accountInfo();
    await ensureLiAdsTable();
    const buildId = await ensureRow(req, body.buildId, body.campaign.name, {
      objective: checked.objective,
      campaignGroupId: checked.groupId,
      campaignGroupName: checked.groupName,
      campaignName: body.campaign.name,
      dailyBudget: body.campaign.dailyBudget,
      currency: acct.currency,
      endsAt: new Date(checked.end!),
    });
    const row = await findLiBuild(buildId);
    const made: Made = { campaignGroupId: row?.campaignGroupId, groupCreatedHere: row?.groupCreatedHere };
    const campaignId = await makeCampaign(buildId, body.campaign, acct.currency ?? "USD", body.format ?? null, made);
    res.status(201).json({ buildId, campaignGroupId: made.campaignGroupId ?? checked.groupId, campaignId, status: "DRAFT" });
  }),
);

const postBody = z.object({ adName: z.string().trim().min(1).max(200), post: newPostInput }).merge(optionalBuild);

linkedinAdsRouter.post(
  "/posts",
  writeLimiter,
  handle(async (req, res) => {
    const body = postBody.parse(req.body);
    const acct = await li.accountInfo();
    await ensureLiAdsTable();
    const buildId = await ensureRow(req, body.buildId, body.adName, { mediaUrn: body.post.media.urn, format: body.post.media.kind });
    const row = await findLiBuild(buildId);
    const made: Made = { ...pickMade(row) };
    const postUrn = await makePost(buildId, body.post, body.adName, acct.organizationUrn, made);
    res.status(201).json({ buildId, postUrn });
  }),
);

const creativeBody = z.object({ adName: z.string().trim().min(1).max(200), campaignId: z.string().regex(/^\d{1,30}$/), post: existingPostInput }).merge(optionalBuild);

linkedinAdsRouter.post(
  "/creatives",
  writeLimiter,
  handle(async (req, res) => {
    const body = creativeBody.parse(req.body);
    const checked = await checkCampaign({ mode: "existing", id: body.campaignId }, null);
    await ensureLiAdsTable();
    const buildId = await ensureRow(req, body.buildId, body.adName, {
      objective: checked.objective,
      campaignId: checked.campaignId,
      campaignName: checked.campaignName,
      campaignGroupId: checked.groupId,
    });
    const row = await findLiBuild(buildId);
    const made: Made = { ...pickMade(row), postUrn: body.post.urn };
    if (!row?.postUrn) await updateLiBuild(buildId, { postUrn: body.post.urn, format: row?.format ?? "existing_post" });
    if (!row?.campaignId) await updateLiBuild(buildId, { campaignId: body.campaignId });
    const creativeId = await makeCreative(buildId, body.campaignId, body.post.urn, body.adName, made);
    res.status(201).json({ buildId, creativeId, status: "DRAFT" });
  }),
);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const pickMade = (row: any): Made =>
  row
    ? {
        campaignGroupId: row.campaignGroupId,
        groupCreatedHere: row.groupCreatedHere,
        campaignId: row.campaignId,
        campaignCreatedHere: row.campaignCreatedHere,
        postUrn: row.postUrn,
        postCreatedHere: row.postCreatedHere,
      }
    : {};

/* ------------------------------------------------------------------ the wizard's build */

linkedinAdsRouter.post(
  "/build",
  writeLimiter,
  handle(async (req, res) => {
    const body = buildInput.parse(req.body);
    // Everything is checked before anything is created.
    const checked = await checkCampaign(body.campaign, body.post);
    const acct = await li.accountInfo();
    if (body.post.mode === "new" && !acct.organizationUrn)
      throw new AppError(409, "The ad account isn't linked to a company page, so a new post can't be made here. Use an existing post instead.", "no_company_page");
    await ensureLiAdsTable();
    const buildId = randomUUID();
    await startLiBuild(
      {
        buildId,
        adName: body.adName,
        objective: checked.objective,
        campaignGroupId: checked.groupId,
        campaignGroupName: checked.groupName,
        campaignId: checked.campaignId,
        campaignName: checked.campaignName,
        mediaUrn: body.post.mode === "new" ? body.post.media.urn : null,
        format: body.post.mode === "new" ? body.post.media.kind : "existing_post",
        dailyBudget: checked.dailyBudget,
        currency: checked.currency ?? acct.currency,
        endsAt: checked.end ? new Date(checked.end) : null,
      },
      actor(req),
    );

    const made: Made = { campaignGroupId: checked.groupId, campaignId: checked.campaignId };
    const campaignId =
      body.campaign.mode === "existing"
        ? body.campaign.id
        : await makeCampaign(buildId, body.campaign, acct.currency ?? "USD", body.post.mode === "new" ? body.post.media.kind : null, made);
    const postUrn = await makePost(buildId, body.post, body.adName, acct.organizationUrn, made);
    const creativeId = await makeCreative(buildId, campaignId, postUrn, body.adName, made);
    res.status(201).json({
      buildId,
      campaignGroupId: made.campaignGroupId ?? null,
      groupCreatedHere: !!made.groupCreatedHere,
      campaignId,
      postUrn,
      creativeId,
      status: "DRAFT",
    });
  }),
);

const resumeBody = z.object({ post: postInput });

linkedinAdsRouter.post(
  "/builds/:buildId/creative",
  writeLimiter,
  handle(async (req, res) => {
    const { buildId } = z.object({ buildId: z.string().uuid("Invalid build id") }).parse(req.params);
    const { post } = resumeBody.parse(req.body);
    await ensureLiAdsTable();
    const row = await findLiBuild(buildId);
    if (!row) throw new AppError(404, "Build not found.", "not_found");
    if (row.creativeId) throw new AppError(409, "This ad already has a creative.", "conflict");
    if (!row.campaignId) throw new AppError(409, "This build has no campaign to add the ad to. Start a new ad.", "conflict");
    await checkCampaign({ mode: "existing", id: row.campaignId }, post);
    const acct = post.mode === "new" ? await li.accountInfo() : null;
    await updateLiBuild(buildId, { status: "in_progress", failedStep: null, errorCode: null, errorMessage: null });
    const made = pickMade(row);
    const postUrn = await makePost(buildId, post, row.adName, acct?.organizationUrn ?? null, made);
    const creativeId = await makeCreative(buildId, row.campaignId, postUrn, row.adName, made);
    res.status(201).json({
      buildId,
      campaignGroupId: row.campaignGroupId,
      groupCreatedHere: row.groupCreatedHere,
      campaignId: row.campaignId,
      postUrn,
      creativeId,
      status: "DRAFT",
    });
  }),
);

/* ------------------------------------------------------------------ publish (starts spending) */

linkedinAdsRouter.post(
  "/:creativeId/publish",
  publishLimiter,
  handle(async (req, res) => {
    const { creativeId } = idParam("creativeId").parse(req.params);
    publishInput.parse(req.body ?? {});
    await ensureLiAdsTable();
    const row = await findLiByCreativeId(creativeId);
    if (!row) throw new AppError(404, "Only ads created on this page can be published here. Publish other ads in Campaign Manager.", "not_found");
    if (!row.campaignId) throw new AppError(409, "This ad has no campaign — it can't be published.", "conflict");

    const fail = async (err: unknown, msg?: string): Promise<never> => {
      const e = errorInfo(err);
      await markLiPublishFailed(row.id, e.code, msg ?? e.message);
      throw msg ? new AppError(err instanceof AppError ? err.status : 502, msg, e.code) : err;
    };

    try {
      await li.setCreativeStatus(creativeId, "ACTIVE");
    } catch (err) {
      return fail(err);
    }
    try {
      await li.setCampaignActive(row.campaignId);
    } catch (err) {
      return fail(err, `The ad is on, but its campaign ${row.campaignId} couldn't be turned on, so nothing is delivering yet: ${errorInfo(err).message}`);
    }
    let note: string | null = null;
    if (row.groupCreatedHere && row.campaignGroupId) {
      try {
        await li.setGroupStatus(row.campaignGroupId, "ACTIVE");
      } catch (err) {
        return fail(err, `The ad and campaign are on, but the campaign group ${row.campaignGroupId} couldn't be turned on, so nothing is delivering yet: ${errorInfo(err).message}`);
      }
    } else if (row.campaignGroupId) {
      // A group picked (not made here) is never changed: say so when it would stop delivery.
      const group = await li.getGroup(row.campaignGroupId).catch(() => null);
      if (group && group.status !== "ACTIVE")
        note = `The campaign group “${group.name ?? group.id}” is ${String(group.status ?? "not active").toLowerCase()}, so the ad won't deliver yet. Activate the group in Campaign Manager when you're ready.`;
      else if (!group) note = "The campaign group's status couldn't be checked. Make sure it's active in Campaign Manager.";
    }
    await markLiPublished(row.id, actor(req));
    res.json({ creativeId, campaignId: row.campaignId, campaignGroupId: row.campaignGroupId, groupActivated: !!row.groupCreatedHere, status: "ACTIVE", note });
  }),
);

/* ------------------------------------------------------------------ list */

const listQuery = z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1) });

linkedinAdsRouter.get(
  "/",
  readLimiter,
  handle(async (req, res) => {
    const { page } = listQuery.parse(req.query);
    const out = await listLiBuilds(page, 20);
    let live = new Map<string, li.LiLiveCreative>();
    let liveError: string | null = null;
    try {
      live = await li.liveCreatives(out.items.map((r) => r.creativeId).filter((x): x is string => !!x));
    } catch (err) {
      liveError = errorInfo(err).message;
    }
    res.json({
      total: out.total,
      page: out.page,
      pageSize: out.pageSize,
      liveError,
      items: out.items.map((r) => {
        const l = r.creativeId ? live.get(r.creativeId) : undefined;
        return {
          buildId: r.buildId,
          adName: r.adName,
          objective: r.objective,
          campaignGroupId: r.campaignGroupId,
          campaignGroupName: r.campaignGroupName,
          groupCreatedHere: r.groupCreatedHere,
          campaignId: r.campaignId,
          campaignName: r.campaignName,
          campaignCreatedHere: r.campaignCreatedHere,
          postUrn: r.postUrn,
          postCreatedHere: r.postCreatedHere,
          creativeId: r.creativeId,
          format: r.format,
          dailyBudget: r.dailyBudget === null || r.dailyBudget === undefined ? null : Number(r.dailyBudget),
          currency: r.currency,
          endsAt: r.endsAt,
          status: r.status,
          failedStep: r.failedStep,
          errorMessage: r.errorMessage,
          createdByEmail: r.createdByEmail,
          createdAt: r.createdAt,
          publishedAt: r.publishedAt,
          publishedByEmail: r.publishedByEmail,
          live: l
            ? {
                intendedStatus: l.intendedStatus,
                reviewStatus: l.reviewStatus,
                reviewState: liReviewStateOf(l),
                feedback: reasonLines(l.rejectionReasons),
                issues: reasonLines(l.holdReasons),
              }
            : null,
        };
      }),
    });
  }),
);
