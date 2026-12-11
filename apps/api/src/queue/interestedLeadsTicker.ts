// Interested leads: every 15 s, run one tick (domain/interestedLeads/engine.ts). Started by worker.ts. While the mode
// is Off a tick is one settings read plus the result follow-up of messages already sent (none, normally). Phase 1:
// it never sends anything by itself.
// Without migration 0053 it logs one warning and does nothing.

import { logger } from "../logger.js";
import { interestedLeadsTick } from "../domain/interestedLeads/engine.js";

const TICK_MS = 15_000;

export function startInterestedLeadsTicker(): { stop: () => void } {
  let busy = false;
  let warnedMissing = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await interestedLeadsTick();
      warnedMissing = false;
      if (r.created || r.shadowDecisions) logger.info(r, "interested leads tick");
    } catch (err) {
      if ((err as { code?: string })?.code === "P2021") {
        if (!warnedMissing) logger.warn("interested leads: tables missing — run migration 0053_interested_leads (nothing is read or sent until then)");
        warnedMissing = true;
      } else logger.error({ err }, "interested leads tick failed");
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), TICK_MS);
  void tick();
  return { stop: () => clearInterval(timer) };
}
