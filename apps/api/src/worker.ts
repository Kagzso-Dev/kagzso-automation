import "./http/types.js";
import { logger } from "./logger.js";
import { prisma } from "./prisma.js";
import { startAllWorkers } from "./queue/workers.js";
import { startScheduler } from "./queue/scheduler.js";
import { startHardStopFinalizer } from "./queue/hardStopFinalizer.js";
import { isHardStopEnabled } from "./config/hardStop.js";
import { sendScheduleFlags } from "./config/sendSchedule.js";
import { startSendScheduler } from "./queue/sendScheduler.js";
import { initSentry } from "./observability/sentry.js";
import { productionConfigWarnings } from "./config/productionChecks.js";
import { startInterestedLeadsTicker } from "./queue/interestedLeadsTicker.js";
import { startGenderGuessTicker } from "./queue/genderGuessTicker.js";

initSentry("worker");
for (const warning of productionConfigWarnings()) logger.warn({ check: "production-config" }, warning);

const workers = startAllWorkers();
const scheduler = startScheduler();
// Hard stop (ENABLE_HARD_STOP): only started with the flag on; with it off the worker runs exactly as before.
const hardStopFinalizer = isHardStopEnabled() ? startHardStopFinalizer() : null;
// Scheduled sending (ENABLE_SEND_SCHEDULE / ENABLE_WHATSAPP_SCHEDULE / ENABLE_CALL_SCHEDULE): only started when at
// least one is on, and each tick only touches the channels that are on.
const scheduleFlags = sendScheduleFlags();
const sendScheduler = scheduleFlags.email || scheduleFlags.whatsapp || scheduleFlags.calls ? startSendScheduler() : null;
// Interested leads (migration 0053): one settings read per tick while its mode is Off (the default) — nothing is read or sent.
const interestedLeads = startInterestedLeadsTicker();
// Contact genders (migration 0062): contacts without one are guessed from the name, in the background.
const genderGuess = startGenderGuessTicker();
logger.info({ workers: workers.length }, "queue workers + scheduler started (MySQL-backed)");

async function shutdown(signal: string) {
  logger.info({ signal }, "shutting down workers");
  hardStopFinalizer?.stop();
  sendScheduler?.stop();
  interestedLeads.stop();
  genderGuess.stop();
  await scheduler.stop();
  await Promise.allSettled(workers.map((w) => w.stop()));
  await prisma.$disconnect();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
