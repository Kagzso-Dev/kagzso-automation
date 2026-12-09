import pino from "pino";
import { env, isProd } from "./env.js";

// pino-http logs every request's headers; never write session credentials to disk.
// x-runner-key: the LinkedIn Inbox helper's token / 12 h runner key (Run DM).
export const LOG_REDACT = {
  paths: ["req.headers.authorization", "req.headers.cookie", 'req.headers["x-runner-key"]', 'res.headers["set-cookie"]'],
  censor: "[redacted]",
};

export const logger = pino({
  level: env.LOG_LEVEL,
  redact: LOG_REDACT,
  transport: isProd
    ? undefined
    : { target: "pino-pretty", options: { colorize: true, translateTime: "SYS:HH:MM:ss" } },
});

export type Logger = typeof logger;
