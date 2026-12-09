#!/usr/bin/env node
// LinkedIn Inbox — Full auto runner. Runs on the ADMIN'S OWN COMPUTER, never on the server.
//
//   LINKEDIN_RUNNER_KEY=lir_… node runner.mjs --api https://orchestrator.example.com
//
// What it does: opens an ordinary, visible Chrome window (the Chrome already installed on this computer) at the
// LinkedIn sign-in page and WAITS while you sign in yourself (two-step verification included). Then it asks the
// server for the next card — the server decides, with the same pause / working hours / random gap / daily caps as
// Assisted mode — does that one thing on LinkedIn (a message with its files, or a connection request with the note),
// reports the result, and asks again.
//
// What it never does: ask for, read, store or send your LinkedIn password; send cookies or the browser profile
// anywhere; hide that it is automated (no stealth, fingerprint changes, proxies or CAPTCHA solving); retry a failed
// action. At the first sign of a LinkedIn warning, CAPTCHA, identity check, restriction or limit it reports it (the
// server pauses the run) and stops. A paused run ends the runner too: an admin resumes it on the page, then you start
// the runner again.
//
// The browser profile is a temporary folder deleted when the runner exits (you sign in each time). With
// --keep-profile it is kept in ~/.kagzso-linkedin-runner on this computer only, like any Chrome profile.
//
// Options:
//   --api <url>          the orchestrator address (the web page's address works; /api is proxied)   [required]
//   --keep-profile       keep the browser profile between runs (stays on this computer)
//   --browser <channel>  chrome (default) or msedge
//   --once               do at most one action, then exit (for a first test)

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";

/* ------------------------------------------------------------------ options */

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? "") : undefined;
};
const flag = (name) => args.includes(`--${name}`);
const API = (opt("api") ?? process.env.LINKEDIN_RUNNER_API ?? "").replace(/\/+$/, "");
const KEY = process.env.LINKEDIN_RUNNER_KEY ?? "";
const CHANNEL = opt("browser") || "chrome";
const ONCE = flag("once");
const KEEP = flag("keep-profile");

if (!API || !/^https?:\/\//.test(API)) fail("Give the orchestrator address: --api https://your-orchestrator");
if (!/^lir_[A-Za-z0-9_-]{20,}$/.test(KEY)) fail("Set LINKEDIN_RUNNER_KEY to the runner key from the LinkedIn Inbox page (Queue tab, Full auto).");

const BASE = `${API}/api/automation/linkedin-inbox/runner`;
const log = (...m) => console.log(new Date().toLocaleTimeString(), "-", ...m);
function fail(msg) {
  console.error(`\n${msg}\n`);
  process.exit(1);
}

/* ------------------------------------------------------------------ server */

async function server(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "x-runner-key": KEY, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) throw new Stop("The server refused the runner key (wrong, expired, cancelled, or the page is back in Assisted mode). Create a new key on the page.");
  if (res.status === 404) throw new Stop("Full auto is off on the server (LINKEDIN_FULL_AUTO_ENABLED / ENABLE_LINKEDIN_INBOX).");
  if (!res.ok) throw new Error(`Server answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const type = res.headers.get("content-type") ?? "";
  return type.includes("json") ? res.json() : Buffer.from(await res.arrayBuffer());
}

class Stop extends Error {}

/* ------------------------------------------------------------------ LinkedIn pages */

const SIGNED_IN = /linkedin\.com\/(feed|in\/|mynetwork|messaging|notifications|jobs|search)/;
const SIGN_IN_PAGES = /linkedin\.com\/(login|uas\/login|authwall|checkpoint\/lg|signup)/;

/** Text LinkedIn shows when it is warning the account. Any match → pause and stop. */
const WARNING_TEXT = [
  ["captcha", /let'?s do a quick security check|security verification|i'?m not a robot|complete the captcha/i],
  ["identity_check", /verify your identity|confirm your identity|identity verification/i],
  ["restriction", /account (has been |is |was )?(temporarily )?restricted|we'?ve restricted your account|your account is restricted/i],
  ["limit", /weekly invitation limit|you'?re out of invitations|reached the (weekly )?limit|commercial use limit/i],
  ["warning", /unusual activity|we'?ve detected (some )?(unusual|automated) activity|violat\w* (our )?user agreement/i],
];

async function warningOn(page) {
  const url = page.url();
  if (/\/checkpoint\/challenge/.test(url)) return { kind: "captcha", text: url };
  if (/\/checkpoint\//.test(url)) return { kind: "identity_check", text: url };
  if (SIGN_IN_PAGES.test(url)) return { kind: "logged_out", text: url };
  if ((await page.locator('iframe[src*="captcha" i], #captcha-internal, iframe[title*="captcha" i]').count()) > 0) return { kind: "captcha", text: "CAPTCHA frame on the page" };
  const text = (await page.locator("body").innerText({ timeout: 5000 }).catch(() => "")).slice(0, 30000);
  for (const [kind, re] of WARNING_TEXT) {
    const m = text.match(re);
    if (m) return { kind, text: m[0] };
  }
  return null;
}

/** Stop everything: tell the server (it pauses the run), then exit. Never retried. */
async function stopForWarning(w, actionId) {
  log(`LinkedIn warning (${w.kind}): ${w.text}`);
  await server("POST", "/warning", { kind: w.kind, text: w.text, actionId }).catch(() => undefined);
  throw new Stop("Stopped because LinkedIn showed a warning. The run is paused on the server; check the account, then an admin resumes it.");
}

const topCard = (page) => page.locator("main").first();

async function profileButtons(page) {
  const main = topCard(page);
  const btn = (re) => main.getByRole("button", { name: re }).first();
  const link = (re) => main.getByRole("link", { name: re }).first();
  const visible = async (l) => (await l.count()) > 0 && (await l.isVisible().catch(() => false));
  const message = (await visible(btn(/^message\b/i))) ? btn(/^message\b/i) : (await visible(link(/^message\b/i))) ? link(/^message\b/i) : null;
  const connect = (await visible(btn(/^(invite .* to )?connect\b/i))) ? btn(/^(invite .* to )?connect\b/i) : null;
  const pending = await visible(btn(/^pending\b/i));
  return { message, connect, pending, more: main.getByRole("button", { name: /^more( actions)?$/i }).first() };
}

async function openProfile(page, job) {
  await page.goto(job.openUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForLoadState("load", { timeout: 20000 }).catch(() => undefined);
  await sleep(2500); // let the profile's buttons render
  const w = await warningOn(page);
  if (w) await stopForWarning(w, job.actionId);
}

async function downloadMedia(job, dir) {
  const files = [];
  for (const m of job.media) {
    const bytes = await server("GET", `/media/${m.id}`);
    const path = join(dir, m.filename.replace(/[^\w.\- ]+/g, "_"));
    await writeFile(path, bytes);
    files.push({ ...m, path });
  }
  return files;
}

async function sendMessage(page, job, workDir) {
  const b = await profileButtons(page);
  if (!b.message) {
    if (b.pending) return { outcome: "already_pending" };
    return { outcome: "failed", error: b.connect ? "Not a connection: LinkedIn shows Connect, not Message" : "Message button not found on the profile" };
  }
  await b.message.click();
  const box = page.locator('div.msg-form__contenteditable[contenteditable="true"], div[role="textbox"][contenteditable="true"]').last();
  await box.waitFor({ state: "visible", timeout: 15000 });
  const w = await warningOn(page);
  if (w) await stopForWarning(w, job.actionId);
  await box.click();
  const lines = job.message.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]) await page.keyboard.insertText(lines[i]);
    if (i < lines.length - 1) await page.keyboard.press("Shift+Enter");
  }
  const form = page.locator("form.msg-form, .msg-form").last();
  if (job.media.length) {
    const files = await downloadMedia(job, workDir);
    for (const f of files) {
      const inputs = form.locator('input[type="file"]');
      const n = await inputs.count();
      let input = null;
      for (let i = 0; i < n; i++) {
        const accept = ((await inputs.nth(i).getAttribute("accept")) ?? "").toLowerCase();
        if (f.kind === "image" ? accept.includes("image") : !accept || accept.includes("video") || accept.includes("*")) {
          input = inputs.nth(i);
          if (f.kind === "image" || !accept.includes("image")) break;
        }
      }
      if (!input && n > 0) input = inputs.nth(n - 1);
      if (!input) return { outcome: "failed", error: "No attachment button in the message box" };
      await input.setInputFiles(f.path);
      await sleep(f.kind === "video" ? 8000 : 3000); // the upload finishes before Send is pressed
    }
  }
  const send = form.locator('button.msg-form__send-button, button[type="submit"]').last();
  await send.waitFor({ state: "visible", timeout: 10000 });
  if (await send.isDisabled()) return { outcome: "failed", error: "The Send button stayed disabled (an upload may have failed)" };
  await send.click();
  await sleep(3000);
  const w2 = await warningOn(page);
  if (w2) await stopForWarning(w2, job.actionId);
  const firstWords = job.message.split("\n")[0].slice(0, 40);
  const shown = await page.getByText(firstWords, { exact: false }).count();
  await page.keyboard.press("Escape").catch(() => undefined);
  return shown > 0 ? { outcome: "sent", as: "dm" } : { outcome: "failed", error: "Pressed Send but couldn't see the message in the conversation; check LinkedIn before resending" };
}

async function sendRequest(page, job) {
  const b = await profileButtons(page);
  if (b.pending) return { outcome: "already_pending" };
  let connect = b.connect;
  if (!connect && (await b.more.count()) > 0) {
    await b.more.click().catch(() => undefined);
    await sleep(800);
    const item = page.getByRole("button", { name: /^(invite .* to )?connect\b/i }).or(page.locator('div[role="button"]:has-text("Connect")')).first();
    if ((await item.count()) > 0 && (await item.isVisible().catch(() => false))) connect = item;
  }
  if (!connect) {
    if (b.message) return { outcome: "already_connected" };
    return { outcome: "failed", error: "Connect button not found on the profile" };
  }
  await connect.click();
  const dialog = page.getByRole("dialog").last();
  await dialog.waitFor({ state: "visible", timeout: 10000 });
  const w = await warningOn(page);
  if (w) await stopForWarning(w, job.actionId);
  if ((await dialog.locator('input[type="email"], input[name="email"]').count()) > 0) {
    await page.keyboard.press("Escape").catch(() => undefined);
    return { outcome: "failed", error: "LinkedIn asks for their email address to connect" };
  }
  if (job.note) {
    const addNote = dialog.getByRole("button", { name: /add a note/i }).first();
    if ((await addNote.count()) > 0) await addNote.click();
    const area = dialog.locator('textarea[name="message"], textarea#custom-message, textarea').first();
    await area.waitFor({ state: "visible", timeout: 8000 });
    await area.fill(job.note);
    const send = dialog.getByRole("button", { name: /^send( invitation| now)?$/i }).first();
    if (await send.isDisabled()) {
      await page.keyboard.press("Escape").catch(() => undefined);
      return { outcome: "failed", error: "LinkedIn didn't accept the note (custom notes may be limited on this account)" };
    }
    await send.click();
  } else {
    const send = dialog.getByRole("button", { name: /send without a note|^send( now)?$/i }).first();
    await send.click();
  }
  await sleep(3000);
  const w2 = await warningOn(page);
  if (w2) await stopForWarning(w2, job.actionId);
  const after = await profileButtons(page);
  return after.pending ? { outcome: "sent", as: "request" } : { outcome: "failed", error: "Pressed Send but the profile doesn't show Pending; check LinkedIn before resending" };
}

/* ------------------------------------------------------------------ main */

async function main() {
  const profileDir = KEEP ? join(homedir(), ".kagzso-linkedin-runner") : await mkdtemp(join(tmpdir(), "kagzso-li-runner-"));
  const workDir = await mkdtemp(join(tmpdir(), "kagzso-li-files-"));
  await mkdir(profileDir, { recursive: true });
  let context;
  const cleanup = async () => {
    await context?.close().catch(() => undefined);
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    if (!KEEP) await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  };
  process.on("SIGINT", () => void cleanup().then(() => process.exit(0)));

  try {
    // The server must accept the key before a browser is opened.
    await server("POST", "/heartbeat", { loggedIn: false });
    try {
      context = await chromium.launchPersistentContext(profileDir, { headless: false, channel: CHANNEL, viewport: null });
    } catch (err) {
      throw new Stop(`Couldn't open ${CHANNEL}: ${err.message.split("\n")[0]}. Install Google Chrome, or use --browser msedge.`);
    }
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto("https://www.linkedin.com/login", { waitUntil: "domcontentloaded" });
    log("Sign in to LinkedIn in the browser window (the runner waits up to 15 minutes; it never sees your password).");
    const deadline = Date.now() + 15 * 60_000;
    while (!(SIGNED_IN.test(page.url()) && !SIGN_IN_PAGES.test(page.url()))) {
      if (Date.now() > deadline) throw new Stop("Not signed in after 15 minutes.");
      await server("POST", "/heartbeat", { loggedIn: false });
      await sleep(3000);
    }
    log("Signed in. Asking the server for work.");

    let done = 0;
    for (;;) {
      await server("POST", "/heartbeat", { loggedIn: true });
      const { job, gate } = await server("GET", "/next");
      if (!job) {
        if (gate.reason === "paused") throw new Stop(`The run is paused: ${gate.message}`);
        if (gate.reason === "after_end_date") throw new Stop("The end date has passed.");
        if (gate.ok) {
          log("The queue is empty. Checking again in 5 minutes (Ctrl+C to stop).");
          await sleep(5 * 60_000);
          continue;
        }
        const wait = gate.until ? Math.min(Math.max(new Date(gate.until).getTime() - Date.now() + 1000, 5000), 10 * 60_000) : 5 * 60_000;
        log(`${gate.message} Waiting ${Math.round(wait / 1000)} s.`);
        await sleep(wait);
        continue;
      }
      log(`${job.kind === "dm" ? "Message" : "Connection request"} → ${job.contact.name}`);
      let result;
      try {
        await openProfile(page, job);
        result = job.kind === "dm" ? await sendMessage(page, job, workDir) : await sendRequest(page, job);
      } catch (err) {
        if (err instanceof Stop) throw err;
        result = { outcome: "failed", error: String(err?.message ?? err).split("\n")[0].slice(0, 400) };
      }
      const answer = await server("POST", `/${job.actionId}/result`, result);
      log(`  ${result.outcome}${result.error ? `: ${result.error}` : ""}`);
      if (answer?.paused) throw new Stop("Too many failures in a row: the server paused the run.");
      if (ONCE && ++done >= 1) throw new Stop("Done (--once).");
    }
  } catch (err) {
    if (err instanceof Stop) log(err.message);
    else console.error(err);
    await server("POST", "/heartbeat", { loggedIn: false }).catch(() => undefined);
    await cleanup();
    process.exit(err instanceof Stop ? 0 : 1);
  }
}

await main();
