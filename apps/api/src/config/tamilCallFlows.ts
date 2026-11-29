// HIDE_TAMIL_CALL_FLOWS (2026-11-28) — deliberately separate from src/env.ts, like config/hardStop.ts: it reads only
// its own variable and NEVER throws.
//
//   HIDE_TAMIL_CALL_FLOWS=true   Tamil only: the Tamil Voice Call Flows page, Guided mode and the call-flow picker are
//                                hidden (the picker lists published Autonomous AI Agents instead), and every Tamil call
//                                (a run, an agent's call, a Voicecall Contacts call, a follow-up, a Call Flows test
//                                call) must use a published Autonomous AI Agent's flow, else it is refused with a
//                                reason. Nothing is deleted: flows, Guided agents and their history stay as they are.
//   unset, empty or other        off (default): exactly as before.
//
// Read on every use, so restarting the API and the worker applies a change.

import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";

loadEnv();
// src/config/tamilCallFlows.ts → repo root is four levels up.
loadEnv({ path: fileURLToPath(new URL("../../../../.env", import.meta.url)) });

const ON_VALUES = ["true", "1", "yes", "on"];

/** True only when HIDE_TAMIL_CALL_FLOWS says on. */
export function isTamilCallFlowsHidden(): boolean {
  return ON_VALUES.includes((process.env.HIDE_TAMIL_CALL_FLOWS ?? "").trim().toLowerCase());
}
