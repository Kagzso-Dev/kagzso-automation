// Settings → "Why it failed" help: the admin's on/off switch (display only), saved in the Setting table (no migration).
//
//   FAILURE_HELP_ENABLED (config/failureHelp.ts) is the gate: off (default) = no switch, no boxes, every page as before.
//   With it on, this switch decides at once (no restart): on (the default once the gate is open) = boxes shown,
//   off = hidden. Nothing here sends anything or changes a status or an outcome.

import { isFailureHelpEnabled } from "../config/failureHelp.js";
import { logger } from "../logger.js";
import { getSetting, setSetting } from "./settings.js";

export const FAILURE_HELP_KEY = "failureHelpShown";

/** The admin's saved choice (true until someone turns it off). A failed read hides the boxes: they are optional. */
export async function getFailureHelpShown(): Promise<boolean> {
  try {
    return (await getSetting<boolean>(FAILURE_HELP_KEY, true)) !== false;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "failure help setting unreadable — boxes hidden");
    return false;
  }
}

export async function setFailureHelpShown(on: boolean): Promise<boolean> {
  await setSetting(FAILURE_HELP_KEY, on);
  return on;
}

/** What the web needs: is the switch available, the saved choice, and whether the boxes show (both on). */
export async function getFailureHelpState(): Promise<{ available: boolean; on: boolean; shown: boolean }> {
  if (!isFailureHelpEnabled()) return { available: false, on: false, shown: false };
  const on = await getFailureHelpShown();
  return { available: true, on, shown: on };
}
