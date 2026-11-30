// HIDE_ENGLISH_CALL_FLOWS (2026-11-30) — the English copy of config/tamilCallFlows.ts, deliberately separate from
// src/env.ts: it reads only its own variable and NEVER throws.
//
//   HIDE_ENGLISH_CALL_FLOWS=true   English only: the English Voice Call Flows page, Guided mode and the call-flow picker
//                                  are hidden (the picker lists published Autonomous AI Agents instead), and every
//                                  English call (a run, an agent's call, a Voicecall Contacts call, a follow-up, a Call
//                                  Flows test call) must use a published Autonomous AI Agent's flow, else it is refused
//                                  with a reason. Nothing is deleted: flows, Guided agents and their history stay.
//   unset, empty or other          off (default): exactly as before. Tamil and every other language never read it.
//
// Read on every use, so restarting the API and the worker applies a change. Pair it with ENGLISH_AGENT_ONLY=true in
// the English voice backend's .env.

import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";

loadEnv();
// src/config/englishCallFlows.ts → repo root is four levels up.
loadEnv({ path: fileURLToPath(new URL("../../../../.env", import.meta.url)) });

const ON_VALUES = ["true", "1", "yes", "on"];

/** True only when HIDE_ENGLISH_CALL_FLOWS says on. */
export function isEnglishCallFlowsHidden(): boolean {
  return ON_VALUES.includes((process.env.HIDE_ENGLISH_CALL_FLOWS ?? "").trim().toLowerCase());
}
