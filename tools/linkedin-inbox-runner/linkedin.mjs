// LinkedIn Inbox helper → the LinkedIn browser layer (Playwright, a VISIBLE Chrome window on this PC).
//
// Ordinary browser automation only: no stealth, no fingerprint changes, no proxies, no CAPTCHA solving, nothing that
// hides that a script is clicking. You sign in yourself in the window (2FA included); the helper never sees, asks for
// or stores your password. The browser profile is a temporary folder deleted when the browser closes (unless
// --keep-profile, which keeps it in ~/.kagzso-linkedin-runner on this PC only). Cookies never leave this PC.
//
// Every method answers { ok, error, selectorMissing } / { state } and may add { warning: { kind, text } } (CAPTCHA,
// identity check, restriction, limit, "unusual activity") or { loggedOut: true }; flow.mjs stops the run on those.
// LinkedIn changes its pages: a button that can't be found is reported as selectorMissing (3 in a row pause the run).

import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const SIGNED_IN = /linkedin\.com\/(feed|in\/|mynetwork|messaging|notifications|jobs|search)/;
const SIGN_IN_PAGES = /linkedin\.com\/(login|uas\/login|authwall|checkpoint\/lg|signup)/;

/** Text LinkedIn shows when it is warning the account. Any match → the run pauses. */
const WARNING_TEXT = [
  ["captcha", /let'?s do a quick security check|security verification|i'?m not a robot|complete the captcha/i],
  ["identity_check", /verify your identity|confirm your identity|identity verification/i],
  ["restriction", /account (has been |is |was )?(temporarily )?restricted|we'?ve restricted your account|your account is restricted/i],
  ["limit", /weekly invitation limit|you'?re out of invitations|reached the (weekly )?limit|commercial use limit/i],
  ["warning", /unusual activity|we'?ve detected (some )?(unusual|automated) activity|violat\w* (our )?user agreement/i],
];

const isTimeout = (err) => err?.name === "TimeoutError" || /Timeout \d+ms exceeded|waiting for/i.test(String(err?.message ?? ""));
const short = (err) => String(err?.message ?? err).split("\n")[0].slice(0, 200);

export function createLinkedInBrowser({ chromium, channel = "chrome", keepProfile = false, log = () => undefined }) {
  let context = null;
  let page = null;
  let closed = false;
  let profileDir = null;

  async function warningOn() {
    const url = page.url();
    if (/\/checkpoint\/challenge/.test(url)) return { kind: "captcha", text: url };
    if (/\/checkpoint\//.test(url)) return { kind: "identity_check", text: url };
    if ((await page.locator('iframe[src*="captcha" i], #captcha-internal, iframe[title*="captcha" i]').count()) > 0) return { kind: "captcha", text: "CAPTCHA frame on the page" };
    const text = (await page.locator("body").innerText({ timeout: 5000 }).catch(() => "")).slice(0, 30000);
    for (const [kind, re] of WARNING_TEXT) {
      const m = text.match(re);
      if (m) return { kind, text: m[0] };
    }
    return null;
  }

  /** After any navigation or click: a warning, or signed out? */
  async function pageCheck() {
    if (SIGN_IN_PAGES.test(page.url())) return { loggedOut: true };
    const w = await warningOn();
    return w ? { warning: w } : null;
  }

  const visible = async (l) => (await l.count()) > 0 && (await l.first().isVisible().catch(() => false));

  async function topCardButtons() {
    const main = page.locator("main").first();
    const btn = (re) => main.getByRole("button", { name: re }).first();
    const link = (re) => main.getByRole("link", { name: re }).first();
    const message = (await visible(btn(/^message\b/i))) ? btn(/^message\b/i) : (await visible(link(/^message\b/i))) ? link(/^message\b/i) : null;
    const connect = (await visible(btn(/^(invite .* to )?connect\b/i))) ? btn(/^(invite .* to )?connect\b/i) : null;
    const pending = await visible(btn(/^pending\b/i));
    const head = (await main.locator("section").first().innerText({ timeout: 3000 }).catch(() => "")).slice(0, 2000);
    const degree = head.match(/(?:^|\W)(1st|2nd|3rd\+?)(?:\W|$)/)?.[1] ?? null;
    return { main, message, connect, pending, degree, more: main.getByRole("button", { name: /^more( actions)?$/i }).first() };
  }

  /** Connect hidden under "More": returns the menu item (the menu is left open) or null (menu closed again). */
  async function connectInMore(b) {
    if ((await b.more.count()) === 0) return null;
    await b.more.click().catch(() => undefined);
    await sleep(800);
    const item = page.getByRole("button", { name: /^(invite .* to )?connect\b/i }).or(page.locator('div[role="button"]:has-text("Connect")')).first();
    if (await visible(item)) return item;
    await page.keyboard.press("Escape").catch(() => undefined);
    return null;
  }

  return {
    /** A visible Chrome window at linkedin.com. */
    async open() {
      profileDir = keepProfile ? join(homedir(), ".kagzso-linkedin-runner") : await mkdtemp(join(tmpdir(), "kagzso-li-runner-"));
      await mkdir(profileDir, { recursive: true });
      try {
        context = await chromium.launchPersistentContext(profileDir, { headless: false, channel, viewport: null });
      } catch (err) {
        return { ok: false, error: `Couldn't open ${channel}: ${short(err)}. Install Google Chrome, or use --browser msedge.` };
      }
      context.on("close", () => {
        closed = true;
      });
      page = context.pages()[0] ?? (await context.newPage());
      page.on("close", () => {
        if (context && context.pages().length === 0) closed = true;
      });
      await page.goto("https://www.linkedin.com/feed/", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => undefined);
      return { ok: true };
    },

    /** Signed in = a LinkedIn page that is not a sign-in / checkpoint page (the 2FA screens are checkpoint pages). */
    async isLoggedIn() {
      if (!page || closed) return false;
      const url = page.url();
      return SIGNED_IN.test(url) && !SIGN_IN_PAGES.test(url) && !/\/checkpoint\//.test(url);
    },

    async openMessaging() {
      try {
        await page.goto("https://www.linkedin.com/messaging/", { waitUntil: "domcontentloaded", timeout: 45000 });
        await page.waitForLoadState("load", { timeout: 20000 }).catch(() => undefined);
        const bad = await pageCheck();
        if (bad) return bad;
        await page.locator('main, [role="main"]').first().waitFor({ state: "visible", timeout: 20000 });
        if (!/linkedin\.com\/messaging/.test(page.url())) return { ok: false, error: `LinkedIn sent the browser to ${page.url()} instead of messaging` };
        return { ok: true };
      } catch (err) {
        return { ok: false, error: `Messaging didn't open: ${short(err)}`, selectorMissing: isTimeout(err) };
      }
    },

    /** Step 4: connected (1st degree / Message without Connect), not_connected (Connect), pending (Pending). */
    async openProfile(url) {
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
        await page.waitForLoadState("load", { timeout: 20000 }).catch(() => undefined);
        await sleep(2500); // the profile's buttons render after the page
        const bad = await pageCheck();
        if (bad) return bad;
        const b = await topCardButtons();
        if (b.pending) return { state: "pending" };
        if (b.degree === "1st") return { state: "connected" };
        if (b.connect) return { state: "not_connected" };
        const more = await connectInMore(b);
        if (more) {
          await page.keyboard.press("Escape").catch(() => undefined);
          return { state: "not_connected" };
        }
        if (b.message && !b.degree) return { state: "connected" };
        return { state: "unknown", error: "Neither Message, Connect nor Pending was found on the profile", selectorMissing: true };
      } catch (err) {
        return { state: "unknown", error: `The profile didn't open: ${short(err)}`, selectorMissing: isTimeout(err) };
      }
    },

    /** Step 5A: message box → text → files (wait for each upload) → Send → the message shows in the thread. */
    async sendDm({ message, files, beforeSend }) {
      try {
        const b = await topCardButtons();
        if (!b.message) return { ok: false, error: "Message button not found on the profile", selectorMissing: true };
        await b.message.click();
        const box = page.locator('div.msg-form__contenteditable[contenteditable="true"], div[role="textbox"][contenteditable="true"]').last();
        await box.waitFor({ state: "visible", timeout: 15000 });
        const bad = await pageCheck();
        if (bad) return bad;
        await box.click();
        const lines = message.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (lines[i]) await page.keyboard.insertText(lines[i]);
          if (i < lines.length - 1) await page.keyboard.press("Shift+Enter");
        }
        const form = page.locator("form.msg-form, .msg-form").last();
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
          if (!input) return { ok: false, error: "No attachment button in the message box", selectorMissing: true };
          await input.setInputFiles(f.path);
          // Wait for the upload: a preview appears and nothing in the form is still busy.
          const deadline = Date.now() + (f.kind === "video" ? 180_000 : 60_000);
          await sleep(1500);
          for (;;) {
            const busy = await form.locator('[role="progressbar"], [aria-busy="true"], .artdeco-loader, progress').count();
            if (busy === 0) break;
            if (Date.now() > deadline) return { ok: false, error: `The ${f.kind} upload didn't finish in time` };
            await sleep(1000);
          }
        }
        const send = form.locator('button.msg-form__send-button, button[type="submit"]').last();
        await send.waitFor({ state: "visible", timeout: 10000 });
        for (let i = 0; i < 20 && (await send.isDisabled()); i++) await sleep(500);
        if (await send.isDisabled()) return { ok: false, error: "The Send button stayed disabled (an upload may have failed)" };
        await beforeSend(); // throws when the run was stopped: nothing is sent
        await send.click();
        await sleep(3000);
        const after = await pageCheck();
        if (after) return after;
        const firstWords = message.split("\n")[0].slice(0, 40);
        const shown = await page.locator(".msg-s-event-listitem, .msg-s-message-list__event, [data-event-urn]").filter({ hasText: firstWords }).count();
        await page.keyboard.press("Escape").catch(() => undefined);
        return shown > 0 ? { ok: true } : { ok: false, error: "Pressed Send but the message isn't showing in the conversation; check LinkedIn before resending" };
      } catch (err) {
        if (err?.name === "StopRun" || err?.constructor?.name === "StopRun") throw err;
        return { ok: false, error: `Message not sent: ${short(err)}`, selectorMissing: isTimeout(err) };
      }
    },

    /** Step 5B: Connect (or More → Connect) → Add a note → the note → Send → the profile shows Pending. No media. */
    async sendRequest({ note, beforeSend }) {
      try {
        const b = await topCardButtons();
        let connect = b.connect ?? (await connectInMore(b));
        if (!connect) return { ok: false, error: "Connect button not found on the profile", selectorMissing: true };
        await connect.click();
        const dialog = page.getByRole("dialog").last();
        await dialog.waitFor({ state: "visible", timeout: 10000 });
        const bad = await pageCheck();
        if (bad) return bad;
        if ((await dialog.locator('input[type="email"], input[name="email"]').count()) > 0) {
          await page.keyboard.press("Escape").catch(() => undefined);
          return { ok: false, error: "LinkedIn asks for their email address to connect" };
        }
        let send;
        if (note) {
          const addNote = dialog.getByRole("button", { name: /add a note/i }).first();
          if (!(await visible(addNote))) return { ok: false, error: "“Add a note” not found in the invitation dialog", selectorMissing: true };
          await addNote.click();
          const area = dialog.locator('textarea[name="message"], textarea#custom-message, textarea').first();
          await area.waitFor({ state: "visible", timeout: 8000 });
          await area.fill(note);
          send = dialog.getByRole("button", { name: /^send( invitation| now)?$/i }).first();
          if (await send.isDisabled()) {
            await page.keyboard.press("Escape").catch(() => undefined);
            return { ok: false, error: "LinkedIn didn't accept the note (custom notes may be limited on this account)" };
          }
        } else {
          send = dialog.getByRole("button", { name: /send without a note|^send( now)?$/i }).first();
        }
        await beforeSend(); // throws when the run was stopped: nothing is sent
        await send.click();
        await sleep(3000);
        const after = await pageCheck();
        if (after) return after;
        const again = await topCardButtons();
        return again.pending ? { ok: true } : { ok: false, error: "Pressed Send but the profile doesn't show Pending; check LinkedIn before resending" };
      } catch (err) {
        if (err?.name === "StopRun" || err?.constructor?.name === "StopRun") throw err;
        return { ok: false, error: `Request not sent: ${short(err)}`, selectorMissing: isTimeout(err) };
      }
    },

    isClosed: () => closed || (context !== null && page !== null && page.isClosed() && context.pages().length === 0),

    /** Close the window; the temporary profile (and its cookies) is deleted unless --keep-profile. */
    async close() {
      await context?.close().catch(() => undefined);
      context = null;
      if (profileDir && !keepProfile) await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
      profileDir = null;
      log("Browser closed.");
    },
  };
}
