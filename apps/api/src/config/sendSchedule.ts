// Scheduled sending configuration — deliberately separate from src/env.ts. One switch per channel, each independent:
//
//   ENABLE_SEND_SCHEDULE=true       email: Contacts shows the "Scheduled sending" card; the email drip worker stops
//                                   scheduled runs at the window's end.
//   ENABLE_WHATSAPP_SCHEDULE=true   WhatsApp: WhatsApp Contacts shows the card; same rules for the WhatsApp drip.
//   ENABLE_CALL_SCHEDULE=true       AI calls: each language's Voicecall Contact page shows its own card (one schedule
//                                   per language); a call in progress at the end always finishes.
//   unset, empty or other           off (default) for that channel: no card, no scheduled run, its worker runs exactly
//                                   its earlier code, and its /api/send-schedule endpoints answer 404.
//
// Like config/hardStop.ts this reads only its own variables and NEVER throws. Read on every use, so restarting the API
// and the worker applies a change.

import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import type { SendScheduleChannel, SendScheduleFlags } from "@dispatch/shared";

loadEnv();
// src/config/sendSchedule.ts → repo root is four levels up.
loadEnv({ path: fileURLToPath(new URL("../../../../.env", import.meta.url)) });

const ON_VALUES = ["true", "1", "yes", "on"];
const on = (name: string) => ON_VALUES.includes((process.env[name] ?? "").trim().toLowerCase());

/** Email schedule (ENABLE_SEND_SCHEDULE). */
export function isSendScheduleEnabled(): boolean {
  return on("ENABLE_SEND_SCHEDULE");
}

/** WhatsApp schedule (ENABLE_WHATSAPP_SCHEDULE). */
export function isWhatsAppScheduleEnabled(): boolean {
  return on("ENABLE_WHATSAPP_SCHEDULE");
}

/** AI call schedules, every language (ENABLE_CALL_SCHEDULE). */
export function isCallScheduleEnabled(): boolean {
  return on("ENABLE_CALL_SCHEDULE");
}

export function sendScheduleFlags(): SendScheduleFlags {
  return { email: isSendScheduleEnabled(), whatsapp: isWhatsAppScheduleEnabled(), calls: isCallScheduleEnabled() };
}

export function isChannelScheduleEnabled(channel: SendScheduleChannel): boolean {
  if (channel === "email") return isSendScheduleEnabled();
  if (channel === "whatsapp") return isWhatsAppScheduleEnabled();
  return isCallScheduleEnabled();
}
