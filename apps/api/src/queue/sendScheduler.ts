// Scheduled sending: every 15 s, for each channel whose switch is on (email, WhatsApp, each call language): close
// finished runs and start one when its window opens. Started by worker.ts only when a switch is on. domain/sendSchedule.ts.

import { logger } from "../logger.js";
import { sendScheduleTick } from "../domain/sendSchedule.js";

const TICK_MS = 15_000;

export function startSendScheduler(): { stop: () => void } {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await sendScheduleTick();
    } catch (err) {
      logger.error({ err }, "send schedule tick failed");
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), TICK_MS);
  void tick();
  logger.info("send scheduler started (scheduled sending)");
  return { stop: () => clearInterval(timer) };
}
