// automation_google_ads_log (migration 0045, ENABLE_GOOGLE_ADS): one row per Google "Create ad" — the ids of what it
// made (budget, Search campaign, ad group, ad: all PAUSED), the outcome and who did it. Pause / Resume of campaigns on
// the Google Ads page is logged in automation_campaign_actions (migration 0041) with platform "google".
//
//   status  in_progress     the build is running
//           created_paused  everything exists, all PAUSED: nothing spends
//           failed          Google refused the request: NOTHING was made (the create is one atomic request)
//           published       campaign + ad group + ad set to ENABLED after the user confirmed spending
//           publish_failed  publishing failed (nothing changed: publishing is one atomic request too)

import { prisma } from "../../prisma.js";
import { AppError } from "../../http/errors.js";
import { isMissingTable, NEEDS_MIGRATION } from "./sendLog.js";

export const GOOGLE_PLATFORM = "google";
export const GOOGLE_ADS_NEEDS_MIGRATION =
  "Google Ads needs a database update — run `npm run prisma:deploy` (migration 0045_automation_google_ads_log), then reload.";

export type GoogleAdLogStatus = "in_progress" | "created_paused" | "failed" | "published" | "publish_failed";
export type GoogleAdStep = "check" | "create" | "publish";

export interface Actor {
  id: string;
  email: string;
}

const clip = (s: string | null | undefined, n: number) => (s ? (s.length > n ? s.slice(0, n) : s) : null);

export const isMissingGoogleAdsTable = (err: unknown) => {
  const raw = err as { code?: string; meta?: { code?: string } } | null;
  return raw?.code === "P2021" || raw?.meta?.code === "1146";
};

/** 503 (what to run) before anything is sent to Google, when migration 0045 (or 0041) isn't applied. */
export async function ensureGoogleTables(): Promise<void> {
  try {
    await prisma.automationGoogleAdLog.findFirst({ select: { id: true } });
  } catch (err) {
    if (isMissingGoogleAdsTable(err)) throw new AppError(503, GOOGLE_ADS_NEEDS_MIGRATION, "needs_migration");
    throw err;
  }
  try {
    await prisma.automationCampaignAction.findFirst({ select: { id: true } });
  } catch (err) {
    if (isMissingTable(err)) throw new AppError(503, NEEDS_MIGRATION, "needs_migration");
    throw err;
  }
}

export async function startGoogleBuild(
  row: { buildId: string; customerId: string; adName: string; campaignName: string; keywordCount: number; dailyBudget: number; currency: string | null; startDate: string; endDate: string },
  actor: Actor,
): Promise<void> {
  await prisma.automationGoogleAdLog.create({
    data: {
      buildId: row.buildId,
      customerId: row.customerId,
      adName: clip(row.adName, 255)!,
      campaignName: clip(row.campaignName, 255),
      keywordCount: row.keywordCount,
      dailyBudget: row.dailyBudget,
      currency: row.currency,
      startDate: row.startDate,
      endDate: row.endDate,
      status: "in_progress",
      createdById: actor.id,
      createdByEmail: actor.email,
    },
  });
}

export async function updateGoogleBuild(
  buildId: string,
  patch: { campaignId?: string | null; budgetId?: string | null; adGroupId?: string | null; adId?: string | null; status?: GoogleAdLogStatus; failedStep?: GoogleAdStep | null; errorCode?: string | null; errorMessage?: string | null },
): Promise<void> {
  await prisma.automationGoogleAdLog.update({
    where: { buildId },
    data: {
      ...patch,
      errorCode: patch.errorCode === undefined ? undefined : clip(patch.errorCode, 64),
      errorMessage: patch.errorMessage === undefined ? undefined : clip(patch.errorMessage, 1000),
    },
  });
}

export async function findGoogleBuild(buildId: string) {
  return prisma.automationGoogleAdLog.findUnique({ where: { buildId } });
}

export async function markGooglePublished(buildId: string, actor: Actor): Promise<void> {
  await prisma.automationGoogleAdLog.update({
    where: { buildId },
    data: { status: "published", failedStep: null, errorCode: null, errorMessage: null, publishedById: actor.id, publishedByEmail: actor.email, publishedAt: new Date() },
  });
}

export async function markGooglePublishFailed(buildId: string, code: string, message: string): Promise<void> {
  await prisma.automationGoogleAdLog.update({
    where: { buildId },
    data: { status: "publish_failed", failedStep: "publish", errorCode: clip(code, 64), errorMessage: clip(message, 1000) },
  });
}

export async function listGoogleBuilds(page: number, pageSize: number) {
  const [items, total] = await Promise.all([
    prisma.automationGoogleAdLog.findMany({ orderBy: { createdAt: "desc" }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.automationGoogleAdLog.count(),
  ]);
  return { items, total, page, pageSize };
}

export async function logGoogleCampaignAction(
  row: { campaignId: string; campaignName: string | null; action: "pause" | "resume"; status: "ok" | "failed"; errorCode?: string | null; errorMessage?: string | null },
  actor: Actor,
): Promise<void> {
  await prisma.automationCampaignAction.create({
    data: {
      platform: GOOGLE_PLATFORM,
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
