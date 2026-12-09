#!/usr/bin/env node
// LinkedIn Inbox → Run DM helper. Runs on the ADMIN'S OWN PC, never on the server. See README.md.
//
//   LINKEDIN_RUNNER_KEY=lir_… node runner.mjs --api https://orchestrator.example.com
//
// It waits until an admin presses "Run DM" on LinkedIn Automation → Inbox (Queue tab). Then it opens a VISIBLE Chrome
// window at linkedin.com, waits while you sign in yourself (2FA included), and walks the flow one contact at a time
// (flow.mjs: Step 1 … Step 8). When the run ends it closes the window (the temporary profile and its cookies are
// deleted) and waits for the next run.
//
// Stop it any time: Stop on the page, Ctrl+C here, or close the browser window. Each pauses the run on the server.
//
// Options:
//   --api <url>          the orchestrator address (the web page's address)                       [required]
//   --keep-profile       keep the browser profile between runs (stays on this PC, ~/.kagzso-linkedin-runner)
//   --browser <channel>  chrome (default) or msedge
//   --once               handle one run, then exit

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";
import { createApi, KeyRefused } from "./api.mjs";
import { runFlow } from "./flow.mjs";
import { createLinkedInBrowser } from "./linkedin.mjs";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? "") : undefined;
};
const flag = (name) => args.includes(`--${name}`);
const API = (opt("api") ?? process.env.LINKEDIN_RUNNER_API ?? "").replace(/\/+$/, "");
const KEY = process.env.LINKEDIN_RUNNER_KEY ?? "";
const CHANNEL = opt("browser") || "chrome";
const KEEP = flag("keep-profile");
const ONCE = flag("once");
const IDLE_POLL_MS = 5000;

const log = (...m) => console.log(new Date().toLocaleTimeString(), "-", ...m);
function fail(msg) {
  console.error(`\n${msg}\n`);
  process.exit(1);
}
if (!API || !/^https?:\/\//.test(API)) fail("Give the orchestrator address: --api https://your-orchestrator");
if (!/^lir_[A-Za-z0-9_-]{20,}$/.test(KEY)) fail("Set LINKEDIN_RUNNER_KEY to the runner key from LinkedIn Automation → Inbox (Queue tab → Run DM → Helper).");

const api = createApi(API, KEY);
let current = null; // { runId, browser, workDir }

async function finishRun() {
  if (!current) return;
  const { browser, workDir } = current;
  current = null;
  await browser.close();
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
}

// Ctrl+C: the run on the server is paused ("stopped on your PC"), the window closes, the helper exits.
let quitting = false;
process.on("SIGINT", () => {
  if (quitting) process.exit(1);
  quitting = true;
  log("Ctrl+C: stopping the run.");
  const runId = current?.runId;
  void (runId ? api.end(runId, "stopped", "Ctrl+C in the helper").catch(() => undefined) : Promise.resolve())
    .then(finishRun)
    .finally(() => process.exit(0));
});

async function main() {
  log(`Helper ready. Waiting for “Run DM” on LinkedIn Automation → Inbox (${API}). Ctrl+C to quit.`);
  for (;;) {
    let poll;
    try {
      poll = await api.poll(false);
    } catch (err) {
      if (err instanceof KeyRefused) fail(err.message);
      log(`Can't reach the server (${String(err.message).slice(0, 120)}). Trying again.`);
      await sleep(15000);
      continue;
    }
    if (!poll.run) {
      await sleep(IDLE_POLL_MS);
      continue;
    }

    const run = poll.run;
    log(`Run DM started: “${run.templateName}”, up to ${run.maxCount} contact(s).`);
    const browser = createLinkedInBrowser({ chromium, channel: CHANNEL, keepProfile: KEEP, log });
    current = { runId: run.id, browser, workDir: await mkdtemp(join(tmpdir(), "kagzso-li-files-")) };
    const outcome = await runFlow({ api, browser, run, workDir: current.workDir, sleep: (ms) => sleep(ms), now: () => Date.now(), log });
    log(`Run ended${outcome.message ? `: ${outcome.message}` : "."}`);
    await finishRun();
    if (ONCE || quitting) break;
    log("Waiting for the next Run DM.");
  }
}

await main();
process.exit(0);
