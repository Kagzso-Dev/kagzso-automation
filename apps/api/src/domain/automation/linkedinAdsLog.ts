// automation_linkedin_ads_log (migration 0044, ENABLE_LINKEDIN_AD_CREATION): one row per LinkedIn "Create ad" — the
// LinkedIn ids of what it made or used (campaign group, campaign, post, creative: all created DRAFT), which of them were
// made here, the outcome and who did it. Only this table is read or written here (Instagram's automation_ads_log is
// separate and untouched).
//
//   status  in_progress      the build is running (or the API stopped mid-way: the ids so far are kept)
//           created_draft    creative (and whatever was made before it) exists, all DRAFT: nothing spends
//           orphaned_draft   a later step failed; what was already made stays DRAFT on LinkedIn (ids below), never deleted
//           failed           the first step failed: nothing was made
//           published        creative + campaign (+ the group, when it was made here) set ACTIVE after the user confirmed
//           publish_failed   publishing failed (failedStep / error say where)
//
// No foreign key: the user is a snapshot (id + email), so deleting a user is unaffected.

import { prisma } from "../../prisma.js";
import { AppError } from "../../http/errors.js";

export const LI_ADS_NEEDS_MIGRATION =
  "LinkedIn ad creation needs a database update — run `npm run prisma:deploy` (migration 0044_automation_linkedin_ads_log), then reload.";

export type LiAdLogStatus = "in_progress" | "created_draft" | "orphaned_draft" | "failed" | "published" | "publish_failed";
export type LiAdStep = "group" | "campaign" | "post" | "creative" | "publish";

export interface Actor {
  id: string;
  email: string;
}

const clip = (s: string | null | undefined, n: number) => (s ? (s.length > n ? s.slice(0, n) : s) : null);

export const isMissingLiAdsTable = (err: unknown) => {
  const raw = err as { code?: string; meta?: { code?: string } } | null;
  return raw?.code === "P2021" || raw?.meta?.code === "1146";
};

/** 503 (what to run) before anything is created on LinkedIn, when migration 0044 isn't applied. */
export async function ensureLiAdsTable(): Promise<void> {
  try {
    await prisma.automationLinkedInAdLog.findFirst({ select: { id: true } });
  } catch (err) {
    if (isMissingLiAdsTable(err)) throw new AppError(503, LI_ADS_NEEDS_MIGRATION, "needs_migration");
    throw err;
  }
}

export interface LiStartRow {
  buildId: string;
  adName: string;
  objective?: string | null;
  campaignGroupId?: string | null;
  campaignGroupName?: string | null;
  campaignId?: string | null;
  campaignName?: string | null;
  postUrn?: string | null;
  mediaUrn?: string | null;
  format?: string | null;
  dailyBudget?: number | null;
  currency?: string | null;
  endsAt?: Date | null;
}

export async function startLiBuild(row: LiStartRow, actor: Actor): Promise<void> {
  await prisma.automationLinkedInAdLog.create({
    data: {
      buildId: row.buildId,
      adName: clip(row.adName, 255)!,
      objective: row.objective ?? null,
      campaignGroupId: row.campaignGroupId ?? null,
      campaignGroupName: clip(row.campaignGroupName, 255),
      campaignId: row.campaignId ?? null,
      campaignName: clip(row.campaignName, 255),
      postUrn: row.postUrn ?? null,
      mediaUrn: row.mediaUrn ?? null,
      format: row.format ?? null,
      dailyBudget: row.dailyBudget ?? null,
      currency: row.currency ?? null,
      endsAt: row.endsAt ?? null,
      status: "in_progress",
      createdById: actor.id,
      createdByEmail: actor.email,
    },
  });
}

export interface LiBuildUpdate {
  campaignGroupId?: string | null;
  groupCreatedHere?: boolean;
  campaignId?: string | null;
  campaignCreatedHere?: boolean;
  postUrn?: string | null;
  postCreatedHere?: boolean;
  format?: string | null;
  creativeId?: string | null;
  status?: LiAdLogStatus;
  failedStep?: LiAdStep | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export async function updateLiBuild(buildId: string, patch: LiBuildUpdate): Promise<void> {
  await prisma.automationLinkedInAdLog.update({
    where: { buildId },
    data: {
      ...patch,
      errorCode: patch.errorCode === undefined ? undefined : clip(patch.errorCode, 64),
      errorMessage: patch.errorMessage === undefined ? undefined : clip(patch.errorMessage, 1000),
    },
  });
}

export async function findLiBuild(buildId: string) {
  return prisma.automationLinkedInAdLog.findUnique({ where: { buildId } });
}

/** Only creatives made here can be published here (never an unrelated creative in the account). */
export async function findLiByCreativeId(creativeId: string) {
  return prisma.automationLinkedInAdLog.findFirst({ where: { creativeId }, orderBy: { createdAt: "desc" } });
}

export async function markLiPublished(id: string, actor: Actor): Promise<void> {
  await prisma.automationLinkedInAdLog.update({
    where: { id },
    data: { status: "published", failedStep: null, errorCode: null, errorMessage: null, publishedById: actor.id, publishedByEmail: actor.email, publishedAt: new Date() },
  });
}

export async function markLiPublishFailed(id: string, code: string, message: string): Promise<void> {
  await prisma.automationLinkedInAdLog.update({
    where: { id },
    data: { status: "publish_failed", failedStep: "publish", errorCode: clip(code, 64), errorMessage: clip(message, 1000) },
  });
}

export async function listLiBuilds(page: number, pageSize: number) {
  const [items, total] = await Promise.all([
    prisma.automationLinkedInAdLog.findMany({ orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.automationLinkedInAdLog.count(),
  ]);
  return { items, total, page, pageSize };
}
