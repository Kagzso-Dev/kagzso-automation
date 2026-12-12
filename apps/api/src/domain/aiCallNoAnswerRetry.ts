// Settings → No answer retry (every call language): attempts before Not interested (0 = off) and hours between
// attempts. Saved in the Setting table (no migration); nothing saved = AI_CALL_NO_ANSWER_MAX_ATTEMPTS /
// AI_CALL_NO_ANSWER_RETRY_GAP_HOURS from .env. Read on each use (no cache), so a change applies at once on the API and
// the worker, without a restart.
//
// Lowering the limit closes the No answer customers already at or past it (Not interested, "No answer after N
// attempts"): otherwise they would stay No answer for good, never retried and never closed. Setting 0 (off) moves nobody.

import { AI_CALL_NO_ANSWER_LIMITS, type AiCallNoAnswerRetryInput, type AiCallNoAnswerRetryView } from "@dispatch/shared";
import { noAnswerRetryFromEnv } from "../config/aiCalls.js";
import { logger } from "../logger.js";
import { prisma } from "../prisma.js";
import { addCustomerEvent, cancelPendingFollowups } from "./aiCallFollowups.js";
import { getSetting, setSetting } from "./settings.js";

export const NO_ANSWER_RETRY_KEY = "aiCallNoAnswerRetry";

export interface NoAnswerRetry {
  enabled: boolean;
  maxAttempts: number;
  gapHours: number;
  gapMs: number;
  source: "settings" | "env";
}

const clamp = (v: unknown, b: { min: number; max: number }): number | null =>
  typeof v === "number" && Number.isInteger(v) ? Math.min(b.max, Math.max(b.min, v)) : null;

function build(maxAttempts: number, gapHours: number, source: NoAnswerRetry["source"]): NoAnswerRetry {
  return { enabled: maxAttempts > 0, maxAttempts, gapHours, gapMs: gapHours * 3_600_000, source };
}

/** The values in use: Settings when saved, else .env. A failed read falls back to .env (never throws). */
export async function getNoAnswerRetry(): Promise<NoAnswerRetry> {
  const env = noAnswerRetryFromEnv();
  try {
    const stored = await getSetting<{ maxAttempts?: unknown; gapHours?: unknown } | null>(NO_ANSWER_RETRY_KEY, null);
    const max = clamp(stored?.maxAttempts, AI_CALL_NO_ANSWER_LIMITS.maxAttempts);
    const gap = clamp(stored?.gapHours, AI_CALL_NO_ANSWER_LIMITS.gapHours);
    if (max !== null && gap !== null) return build(max, gap, "settings");
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "no answer retry setting unreadable — using .env");
  }
  return build(env.maxAttempts, env.gapHours, "env");
}

/** No answer customers that the schedule could call (live, not archived, not do-not-call), by counted attempts. */
async function noAnswerByCount(): Promise<Record<string, number>> {
  const rows = await prisma.aiCallCustomer.findMany({
    where: { stage: "NO_ANSWER", deletedAt: null, archivedAt: null, doNotCall: false },
    select: { noAnswerCount: true },
  });
  const out: Record<string, number> = {};
  for (const r of rows) out[String(r.noAnswerCount)] = (out[String(r.noAnswerCount)] ?? 0) + 1;
  return out;
}

export async function getNoAnswerRetryView(): Promise<AiCallNoAnswerRetryView> {
  const [current, byCount] = await Promise.all([getNoAnswerRetry(), noAnswerByCount()]);
  return {
    maxAttempts: current.maxAttempts,
    gapHours: current.gapHours,
    source: current.source,
    env: noAnswerRetryFromEnv(),
    noAnswerByCount: byCount,
  };
}

/**
 * Close the No answer customers already at or past `maxAttempts`: one conditional update each (still No answer, still
 * at or past the limit), so a call result arriving meanwhile is never overwritten. Returns how many moved.
 */
async function closeAtLimit(maxAttempts: number, actorEmail: string): Promise<number> {
  if (maxAttempts <= 0) return 0;
  const hits = await prisma.aiCallCustomer.findMany({
    where: { stage: "NO_ANSWER", deletedAt: null, doNotCall: false, noAnswerCount: { gte: maxAttempts } },
    select: { id: true },
  });
  const reason = `No answer after ${maxAttempts} attempts`;
  let moved = 0;
  for (const h of hits) {
    const { count } = await prisma.aiCallCustomer.updateMany({
      where: { id: h.id, stage: "NO_ANSWER", doNotCall: false, noAnswerCount: { gte: maxAttempts } },
      data: { stage: "NOT_INTERESTED", needsReview: false },
    });
    if (count !== 1) continue;
    moved++;
    await addCustomerEvent({ customerId: h.id, type: "no_answer_limit", stage: "NOT_INTERESTED", detail: `${reason} (limit changed in Settings)`, actorEmail });
    await cancelPendingFollowups(h.id, reason.toLowerCase());
  }
  return moved;
}

export async function setNoAnswerRetry(input: AiCallNoAnswerRetryInput, actorEmail: string): Promise<AiCallNoAnswerRetryView & { moved: number }> {
  const before = await getNoAnswerRetry();
  await setSetting(NO_ANSWER_RETRY_KEY, { maxAttempts: input.maxAttempts, gapHours: input.gapHours });
  const moved = input.maxAttempts > 0 && (!before.enabled || input.maxAttempts < before.maxAttempts) ? await closeAtLimit(input.maxAttempts, actorEmail) : 0;
  logger.info({ from: { maxAttempts: before.maxAttempts, gapHours: before.gapHours, source: before.source }, to: input, moved, by: actorEmail }, "no answer retry setting changed");
  return { ...(await getNoAnswerRetryView()), moved };
}

/** Back to the .env values (the saved values are removed). The same closing rule applies when that lowers the limit. */
export async function resetNoAnswerRetry(actorEmail: string): Promise<AiCallNoAnswerRetryView & { moved: number }> {
  const before = await getNoAnswerRetry();
  await setSetting(NO_ANSWER_RETRY_KEY, null);
  const env = noAnswerRetryFromEnv();
  const moved = env.maxAttempts > 0 && (!before.enabled || env.maxAttempts < before.maxAttempts) ? await closeAtLimit(env.maxAttempts, actorEmail) : 0;
  logger.info({ from: { maxAttempts: before.maxAttempts, gapHours: before.gapHours, source: before.source }, to: "env", moved, by: actorEmail }, "no answer retry setting reset to .env");
  return { ...(await getNoAnswerRetryView()), moved };
}
