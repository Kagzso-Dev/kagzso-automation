import { Prisma } from "@prisma/client";
import { prisma } from "../prisma.js";
import { env } from "../env.js";
import {
  AI_AGENT_INSTRUCTIONS_LIMITS,
  AI_AGENT_INSTRUCTIONS_MAX,
  clampAiAgentInstructionsMax,
  normalizeHiddenNavItems,
  SIDEBAR_HIDDEN_ITEMS_KEY,
  type AiAgentInstructionsLimit,
  type HideableNavItem,
} from "@dispatch/shared";

/**
 * Tiny key-value store for operator-tunable settings that would otherwise be
 * hardcoded or env-only. Values are JSON so one key can hold a small object.
 */
export async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const row = await prisma.setting.findUnique({ where: { key } });
  return row ? (row.value as T) : fallback;
}

export async function setSetting(key: string, value: unknown): Promise<void> {
  const json = value as Prisma.InputJsonValue;
  await prisma.setting.upsert({
    where: { key },
    create: { key, value: json },
    update: { value: json },
  });
}

/* ------------------------------------------------------------- bulk send pacing */

export const BULK_SEND_KEY = "bulkSendJitter";

export interface BulkSendDelays {
  minDelaySec: number;
  maxDelaySec: number;
}

/** Force `1 <= min <= max <= 3600`. */
export function clampDelayRange(min: number, max: number): BulkSendDelays {
  const lo = Math.min(3600, Math.max(1, Math.round(min || 1)));
  const hi = Math.min(3600, Math.max(1, Math.round(max || 1)));
  return lo <= hi
    ? { minDelaySec: lo, maxDelaySec: hi }
    : { minDelaySec: hi, maxDelaySec: lo };
}

/** Stored delay range, or the env-seeded defaults when nothing is stored. */
export async function getBulkSendDelays(): Promise<BulkSendDelays> {
  const stored = await getSetting<Partial<BulkSendDelays> | null>(BULK_SEND_KEY, null);
  return clampDelayRange(
    stored?.minDelaySec ?? env.BULK_SEND_MIN_DELAY_SEC,
    stored?.maxDelaySec ?? env.BULK_SEND_MAX_DELAY_SEC,
  );
}

export async function setBulkSendDelays(range: BulkSendDelays): Promise<BulkSendDelays> {
  const clean = clampDelayRange(range.minDelaySec, range.maxDelaySec);
  await setSetting(BULK_SEND_KEY, clean);
  return clean;
}

/* ------------------------------------------------------------- AI agent instructions length */

export const AI_AGENT_INSTRUCTIONS_KEY = "aiAgentInstructionsMax";

/**
 * The most characters an AI agent's instructions may have when it is saved, in every language: the stored value
 * (clamped to AI_AGENT_INSTRUCTIONS_LIMITS), or AI_AGENT_INSTRUCTIONS_MAX when nothing is stored or it can't be read.
 * Read on each save, never cached, so a change applies to the next save on every API process.
 */
export async function getAiAgentInstructionsMax(): Promise<number> {
  try {
    const stored = await getSetting<{ maxChars?: unknown } | null>(AI_AGENT_INSTRUCTIONS_KEY, null);
    return clampAiAgentInstructionsMax(stored?.maxChars);
  } catch {
    return AI_AGENT_INSTRUCTIONS_MAX;
  }
}

export async function setAiAgentInstructionsMax(maxChars: number): Promise<number> {
  const clean = clampAiAgentInstructionsMax(maxChars);
  await setSetting(AI_AGENT_INSTRUCTIONS_KEY, { maxChars: clean });
  return clean;
}

/** The limit with its bounds, as GET /api/ai-calls/config sends it to the agent form and Settings. */
export async function getAiAgentInstructionsLimit(): Promise<AiAgentInstructionsLimit> {
  return {
    max: await getAiAgentInstructionsMax(),
    min: AI_AGENT_INSTRUCTIONS_LIMITS.min,
    ceiling: AI_AGENT_INSTRUCTIONS_LIMITS.max,
    default: AI_AGENT_INSTRUCTIONS_MAX,
  };
}

/* ------------------------------------------------------------- sidebar menu */

/** Hidden sidebar items for the whole workspace. Missing or unreadable → show everything. */
export async function getSidebarHiddenItems(): Promise<HideableNavItem[]> {
  try {
    return normalizeHiddenNavItems(await getSetting<unknown>(SIDEBAR_HIDDEN_ITEMS_KEY, []));
  } catch {
    return [];
  }
}

export async function setSidebarHiddenItems(items: HideableNavItem[]): Promise<HideableNavItem[]> {
  const clean = normalizeHiddenNavItems(items);
  await setSetting(SIDEBAR_HIDDEN_ITEMS_KEY, clean);
  return clean;
}
