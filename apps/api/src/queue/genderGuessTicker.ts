// Contact genders (domain/genderGuess.ts): every 15 s, guess the gender of contacts that have none yet, from every list.
// This is how a new contact gets one whatever brought it in (import, form, webhook, lead), and how the existing database
// is filled. Started by worker.ts. Waits while AI calls are running on a local AI (as Data Quality does), and for longer
// and longer after a failure. Without migration 0062 it logs one warning and does nothing.

import { genderGuessConfig } from "../config/genderGuess.js";
import { liveCallsRunning } from "../domain/dataQuality.js";
import { genderGuessTick, isGenderGuessOn } from "../domain/genderGuess.js";
import { logger } from "../logger.js";

const TICK_MS = 15_000;
const BATCHES_PER_TICK = 10;
const MAX_PAUSE_MS = 30 * 60_000;

export function startGenderGuessTicker(): { stop: () => void } {
  if (!isGenderGuessOn()) {
    logger.info({ reason: genderGuessConfig.enabled ? genderGuessConfig.ai.problem : "GENDER_GUESS_ENABLED=false" }, "gender guess is off: contacts without a gender get a neutral greeting");
    return { stop: () => undefined };
  }
  let busy = false;
  let stopped = false;
  let warnedMissing = false;
  let failures = 0;
  let notBefore = 0;
  const tick = async () => {
    if (busy || Date.now() < notBefore) return;
    busy = true;
    try {
      for (let i = 0; i < BATCHES_PER_TICK && !stopped; i++) {
        if (genderGuessConfig.ai.provider === "ollama" && (await liveCallsRunning())) return;
        const r = await genderGuessTick();
        if (r.saved) logger.info(r, "contact genders guessed");
        failures = r.failed ? failures + 1 : 0;
        if (r.failed) notBefore = Date.now() + Math.min(MAX_PAUSE_MS, 60_000 * 2 ** (failures - 1));
        if (r.failed || !r.more) return;
        if (genderGuessConfig.ai.minGapMs) await new Promise((res) => setTimeout(res, genderGuessConfig.ai.minGapMs));
      }
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "P2021" || code === "P2022") {
        if (!warnedMissing) logger.warn("gender guess: columns missing — run migration 0062_contact_gender");
        warnedMissing = true;
      } else logger.error({ err }, "gender guess tick failed");
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), TICK_MS);
  void tick();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
