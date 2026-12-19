// Guessing a contact's gender from the name (domain/genderGuess.ts). Like config/dataQuality.ts: reads only its own
// variables and never throws. The AI service is Data Quality's (DATA_QUALITY_AI_PROVIDER); only names are sent to it.
//
// GENDER_GUESS_ENABLED         default true; false = nothing is asked: a contact without a gender gets no Sir / Mam
// GENDER_GUESS_MIN_CONFIDENCE  below it (0-1, default 0.8) the answer counts as not known
// GENDER_GUESS_TIMEOUT_SEC     one request of up to 50 names (default 60)
// GENDER_GUESS_RETRIES         more tries after a failed request (default 2)

import { dataQualityConfig } from "./dataQuality.js";

function num(v: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number.parseFloat((v ?? "").trim());
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function readGenderGuessConfig(source: Record<string, string | undefined>) {
  return {
    enabled: !["false", "0", "no", "off"].includes((source.GENDER_GUESS_ENABLED ?? "").trim().toLowerCase()),
    minConfidence: num(source.GENDER_GUESS_MIN_CONFIDENCE, 0.8, 0.5, 1),
    timeoutMs: Math.round(num(source.GENDER_GUESS_TIMEOUT_SEC, 60, 5, 240) * 1000),
    retries: Math.round(num(source.GENDER_GUESS_RETRIES, 2, 0, 5)),
  };
}

/** dataQuality.ts has loaded .env (imported above). */
export const genderGuessConfig = { ...readGenderGuessConfig(process.env), ai: dataQualityConfig.ai };
