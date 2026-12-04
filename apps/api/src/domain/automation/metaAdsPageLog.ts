// The "Meta Ads" page's logs (ENABLE_META_ADS_PAGE) — no new table:
//   - automation_ads_log (migration 0043): one row per "Create ad", platform = "meta". The Instagram page reads only
//     platform = "instagram" rows (domain/automation/adsLog.ts), so the two never mix.
//   - automation_campaign_actions (migration 0041): Pause / Resume on this page, platform = "meta".
// Statuses are the same words as Instagram's (created_paused, orphaned_paused, failed, published, publish_failed).

import { prisma } from "../../prisma.js";
import { AppError } from "../../http/errors.js";
import { ADS_NEEDS_MIGRATION, isMissingAdsTable, type AdLogStatus } from "./adsLog.js";
import { isMissingTable, NEEDS_MIGRATION } from "./sendLog.js";

export const META_PLATFORM = "meta";
export type MetaAdStep = "campaign" | "adset" | "creative" | "ad" | "publish";

export interface Actor {
  id: string;
  email: string;
}

const clip = (s: string | null | undefined, n: number) => (s ? (s.length > n ? s.slice(0, n) : s) : null);

/** 503 (what to run) before anything is created on Meta, when migration 0043 (or 0041) isn't applied. */
export async function ensureMetaTables(): Promise<void> {
  try {
    await prisma.automationAdLog.findFirst({ select: { id: true } });
  } catch (err) {
    if (isMissingAdsTable(err)) throw new AppError(503, ADS_NEEDS_MIGRATION, "needs_migration");
    throw err;
  }
  try {
    await prisma.automationCampaignAction.findFirst({ select: { id: true } });
  } catch (err) {
    if (isMissingTable(err)) throw new AppError(503, NEEDS_MIGRATION, "needs_migration");
    throw err;
  }
}

export async function startMetaBuild(
  row: { buildId: string; adName: string; campaignId: string | null; campaignName: string | null; format: string | null; mediaRefs: unknown },
  actor: Actor,
): Promise<void> {
  const refs = row.mediaRefs === null || row.mediaRefs === undefined ? null : JSON.stringify(row.mediaRefs);
  await prisma.automationAdLog.create({
    data: {
      buildId: row.buildId,
      platform: META_PLATFORM,
      adName: clip(row.adName, 255)!,
      campaignId: row.campaignId,
      campaignName: clip(row.campaignName, 255),
      format: row.format,
      mediaRefs: clip(refs, 2000),
      status: "in_progress",
      createdById: actor.id,
      createdByEmail: actor.email,
    },
  });
}

export async function updateMetaBuild(
  buildId: string,
  patch: { campaignId?: string | null; adsetId?: string | null; creativeId?: string | null; adId?: string | null; status?: AdLogStatus; failedStep?: MetaAdStep | null; errorCode?: string | null; errorMessage?: string | null },
): Promise<void> {
  await prisma.automationAdLog.update({
    where: { buildId },
    data: {
      ...patch,
      errorCode: patch.errorCode === undefined ? undefined : clip(patch.errorCode, 64),
      errorMessage: patch.errorMessage === undefined ? undefined : clip(patch.errorMessage, 1000),
    },
  });
}

/** Only ads made on this page can be published here. */
export async function findMetaByAdId(adId: string) {
  return prisma.automationAdLog.findFirst({ where: { adId, platform: META_PLATFORM }, orderBy: { createdAt: "desc" } });
}

export async function markMetaPublished(id: string, actor: Actor): Promise<void> {
  await prisma.automationAdLog.update({
    where: { id },
    data: { status: "published", failedStep: null, errorCode: null, errorMessage: null, publishedById: actor.id, publishedByEmail: actor.email, publishedAt: new Date() },
  });
}

export async function markMetaPublishFailed(id: string, code: string, message: string): Promise<void> {
  await prisma.automationAdLog.update({
    where: { id },
    data: { status: "publish_failed", failedStep: "publish", errorCode: clip(code, 64), errorMessage: clip(message, 1000) },
  });
}

export async function listMetaBuilds(page: number, pageSize: number) {
  const where = { platform: META_PLATFORM };
  const [items, total] = await Promise.all([
    prisma.automationAdLog.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.automationAdLog.count({ where }),
  ]);
  return { items, total, page, pageSize };
}

export async function logMetaCampaignAction(
  row: { campaignId: string | null; campaignName: string | null; action: "pause" | "resume"; status: "ok" | "failed"; errorCode?: string | null; errorMessage?: string | null },
  actor: Actor,
): Promise<void> {
  await prisma.automationCampaignAction.create({
    data: {
      platform: META_PLATFORM,
      campaignId: row.campaignId,
      campaignName: clip(row.campaignName, 255),
      action: row.action,
      status: row.status,
      errorCode: clip(row.errorCode ?? null, 64),
      errorMessage: clip(row.errorMessage ?? null, 1000),
      actorId: actor.id,
      actorEmail: actor.email,
    },
  });
}
