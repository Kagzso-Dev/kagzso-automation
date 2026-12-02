// automation_ads_log (migration 0043, ENABLE_AD_CREATION): one row per "Create ad" — the Meta ids of what it made
// (ad set, creative, ad: all PAUSED), the outcome and who did it. Only this table is read or written here.
//
//   status  in_progress      the build is running (or the API stopped mid-way: the ids so far are kept)
//           created_paused   ad set + creative + ad exist, all PAUSED: nothing spends
//           orphaned_paused  a later step failed; what was already made stays PAUSED on Meta (ids below), never deleted
//           failed           the first step failed: nothing was made
//           published        ad + ad set set to ACTIVE after the user confirmed spending
//           publish_failed   publishing failed (failedStep / error say where)
//
// No foreign key: the user is a snapshot (id + email), so deleting a user is unaffected.

import { prisma } from "../../prisma.js";
import { AppError } from "../../http/errors.js";

export const ADS_NEEDS_MIGRATION =
  "Ad creation needs a database update — run `npm run prisma:deploy` (migration 0043_automation_ads_log), then reload.";

export type AdLogStatus = "in_progress" | "created_paused" | "orphaned_paused" | "failed" | "published" | "publish_failed";
export type AdStep = "adset" | "creative" | "ad" | "publish";

export interface Actor {
  id: string;
  email: string;
}

const clip = (s: string | null | undefined, n: number) => (s ? (s.length > n ? s.slice(0, n) : s) : null);

export const isMissingAdsTable = (err: unknown) => {
  const raw = err as { code?: string; meta?: { code?: string } } | null;
  return raw?.code === "P2021" || raw?.meta?.code === "1146";
};

/** 503 (what to run) before anything is created on Meta, when migration 0043 isn't applied. */
export async function ensureAdsTable(): Promise<void> {
  try {
    await prisma.automationAdLog.findFirst({ select: { id: true } });
  } catch (err) {
    if (isMissingAdsTable(err)) throw new AppError(503, ADS_NEEDS_MIGRATION, "needs_migration");
    throw err;
  }
}

export interface StartRow {
  buildId: string;
  adName: string;
  campaignId: string | null;
  campaignName: string | null;
  format: string | null;
  mediaRefs: unknown;
}

export async function startBuild(row: StartRow, actor: Actor): Promise<void> {
  const refs = row.mediaRefs === null || row.mediaRefs === undefined ? null : JSON.stringify(row.mediaRefs);
  await prisma.automationAdLog.create({
    data: {
      buildId: row.buildId,
      platform: "instagram",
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

export interface BuildUpdate {
  adsetId?: string | null;
  creativeId?: string | null;
  adId?: string | null;
  status?: AdLogStatus;
  failedStep?: AdStep | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export async function updateBuild(buildId: string, patch: BuildUpdate): Promise<void> {
  await prisma.automationAdLog.update({
    where: { buildId },
    data: {
      ...patch,
      errorCode: patch.errorCode === undefined ? undefined : clip(patch.errorCode, 64),
      errorMessage: patch.errorMessage === undefined ? undefined : clip(patch.errorMessage, 1000),
    },
  });
}

export async function findBuild(buildId: string) {
  return prisma.automationAdLog.findUnique({ where: { buildId } });
}

/** Only ads made here can be published here (never an unrelated ad in the account). */
export async function findByAdId(adId: string) {
  return prisma.automationAdLog.findFirst({ where: { adId, platform: "instagram" }, orderBy: { createdAt: "desc" } });
}

export async function markPublished(id: string, actor: Actor): Promise<void> {
  await prisma.automationAdLog.update({
    where: { id },
    data: { status: "published", failedStep: null, errorCode: null, errorMessage: null, publishedById: actor.id, publishedByEmail: actor.email, publishedAt: new Date() },
  });
}

export async function markPublishFailed(id: string, step: AdStep, code: string, message: string): Promise<void> {
  await prisma.automationAdLog.update({
    where: { id },
    data: { status: "publish_failed", failedStep: step, errorCode: clip(code, 64), errorMessage: clip(message, 1000) },
  });
}

export async function listBuilds(page: number, pageSize: number) {
  const where = { platform: "instagram" };
  const [items, total] = await Promise.all([
    prisma.automationAdLog.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.automationAdLog.count({ where }),
  ]);
  return { items, total, page, pageSize };
}
