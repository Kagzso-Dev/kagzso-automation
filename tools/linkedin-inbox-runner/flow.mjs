// LinkedIn Inbox → Run DM: the flow, one named function per box of the flow chart, in this order:
//
//   Step 1  Write in inbox          (text, image, video)            step1WriteInInbox
//   Step 2  Click Open LinkedIn     (you log in, incl. 2FA)         step2OpenLinkedIn
//   Step 3  Messaging page          (pick business contacts)        step3MessagingPage
//   Step 4  Already connected?      yes → 5A, no → 5B, pending → 7  step4AlreadyConnected
//   Step 5A Send DM                 (text + image or video)         step5aSendDm
//   Step 5B Send connect request    (short note, no media)          step5bSendRequest
//   Step 6  Limit check             before every action / random gap after it
//                                                                   step6LimitCheck / step6Gap
//   Step 7  Log result              (sent, pending, replied)        step7LogResult
//   Step 8  Next contact, or stop                                   step8NextContact
//
// Nothing here talks to LinkedIn or the network directly: `ctx.browser` is the LinkedIn browser layer (linkedin.mjs,
// or a mock in tests) and `ctx.api` the orchestrator (api.mjs). The SERVER decides caps, working hours, the gap and
// whether a send may be recorded; every server answer can say "stop", and then the flow stops at once. A LinkedIn
// warning, CAPTCHA, identity check or restriction stops the run (the server pauses it); nothing is ever retried.

import { join } from "node:path";
import { writeFile } from "node:fs/promises";

export const STEP_ORDER = ["write", "open_linkedin", "messaging", "connected", "send_dm", "send_request", "limits", "log", "next"];

/** The run is over (Stop, a pause, a cap, the queue empty…). Never retried. */
export class StopRun extends Error {
  constructor(message, reason = null) {
    super(message || "Run stopped");
    this.name = "StopRun";
    this.reason = reason;
  }
}

const LOGIN_WAIT_MS = 15 * 60_000;
const POLL_MS = 3000;
const WAIT_SLICE_MS = 5000;

/** Throw StopRun when a server answer says the run is over. */
function stopIf(answer) {
  if (answer && answer.stop) throw new StopRun(answer.message || `Run ended (${answer.reason ?? "stopped"})`, answer.reason ?? null);
  return answer;
}

/** A LinkedIn warning: tell the server (it pauses the inbox and the run), then stop. */
async function stopForWarning(ctx, warning, actionId = null) {
  ctx.log(`LinkedIn warning (${warning.kind}): ${warning.text ?? ""}`);
  await ctx.api.warning(ctx.run.id, warning.kind, warning.text ?? null, actionId).catch(() => undefined);
  throw new StopRun(`Paused: LinkedIn showed a warning (${warning.kind}).`, "warning");
}

/** The session is gone (LinkedIn signed out): the server pauses; stop. */
async function stopForLogout(ctx) {
  await ctx.api.end(ctx.run.id, "login_lost", null).catch(() => undefined);
  throw new StopRun("Paused: LinkedIn signed you out.", "login_lost");
}

/** The browser window was closed by hand. */
async function stopIfClosed(ctx) {
  if (ctx.browser.isClosed()) {
    await ctx.api.end(ctx.run.id, "browser_closed", null).catch(() => undefined);
    throw new StopRun("Paused: the browser window was closed.", "browser_closed");
  }
}

/** Every browser answer passes here: a warning or a sign-out stops the run. */
async function checkPage(ctx, r, actionId = null) {
  await stopIfClosed(ctx);
  if (r?.warning) await stopForWarning(ctx, r.warning, actionId);
  if (r?.loggedOut) await stopForLogout(ctx);
  return r;
}

/** Wait until `until`, asking the server every few seconds (so Stop on the page takes effect within seconds). */
async function waitUntil(ctx, until) {
  const end = new Date(until).getTime();
  for (;;) {
    const left = end - ctx.now();
    if (left <= 0) return;
    await ctx.sleep(Math.min(WAIT_SLICE_MS, left));
    await stopIfClosed(ctx);
    stopIf(await ctx.api.state(ctx.run.id));
  }
}

/* ------------------------------------------------------------------ the steps */

/**
 * Step 1 - Write in inbox. The server already checked the template when Run DM was pressed (no leftover {{ }}, the
 * note ≤ 200 characters once filled in, every file on the server, one greeting line) and skipped contacts whose text
 * can't be filled. Here the helper makes sure the run is still on and prepares its private work folder.
 */
export async function step1WriteInInbox(ctx) {
  stopIf(await ctx.api.state(ctx.run.id));
  ctx.log(`Step 1 - Write in inbox: “${ctx.run.templateName}”, up to ${ctx.run.maxCount} contact(s).`);
}

/** Step 2 - Click Open LinkedIn: a VISIBLE browser at linkedin.com; you sign in yourself (2FA included). */
export async function step2OpenLinkedIn(ctx) {
  const opened = await ctx.browser.open();
  if (opened && opened.ok === false) {
    stopIf(await ctx.api.step(ctx.run.id, { step: "open_linkedin", result: "browser_failed", error: opened.error ?? "The browser couldn't be opened." }));
    throw new StopRun(opened.error ?? "The browser couldn't be opened.", "error");
  }
  stopIf(await ctx.api.step(ctx.run.id, { step: "open_linkedin", result: "opened", detail: "Visible browser opened at linkedin.com" }));
  if (!(await ctx.browser.isLoggedIn())) {
    ctx.log("Sign in to LinkedIn in the browser window (2FA included). The helper waits up to 15 minutes and never sees your password.");
    const deadline = ctx.now() + LOGIN_WAIT_MS;
    for (;;) {
      await ctx.sleep(POLL_MS);
      await stopIfClosed(ctx);
      stopIf(await ctx.api.state(ctx.run.id));
      if (await ctx.browser.isLoggedIn()) break;
      if (ctx.now() > deadline) {
        stopIf(await ctx.api.step(ctx.run.id, { step: "open_linkedin", result: "login_timeout" }));
        throw new StopRun("Not signed in after 15 minutes.", "login_timeout");
      }
    }
  }
  stopIf(await ctx.api.step(ctx.run.id, { step: "open_linkedin", result: "logged_in", detail: "Signed in: the LinkedIn feed is showing" }));
}

/** Step 3 - Messaging page: linkedin.com/messaging must open (the session works); then the first contact from the queue. */
export async function step3MessagingPage(ctx) {
  const r = await checkPage(ctx, await ctx.browser.openMessaging());
  if (!r?.ok) {
    stopIf(await ctx.api.step(ctx.run.id, { step: "messaging", result: "failed", error: r?.error ?? "LinkedIn messaging didn't open" }));
    throw new StopRun(r?.error ?? "LinkedIn messaging didn't open.", "login_lost");
  }
  stopIf(await ctx.api.step(ctx.run.id, { step: "messaging", result: "ok", detail: "linkedin.com/messaging opened: the session works. Contacts come from the queue (no LinkedIn search)." }));
  return nextCard(ctx, "messaging");
}

/** Step 4 - Already connected? Reads the contact's profile: "connected", "not_connected" or "pending". */
export async function step4AlreadyConnected(ctx, card) {
  const r = await checkPage(ctx, await ctx.browser.openProfile(card.openUrl), card.actionId);
  if (!r || !["connected", "not_connected", "pending"].includes(r.state)) {
    // Neither Message, Connect nor Pending found: count it as a failed action (3 in a row pause the run).
    stopIf(await ctx.api.step(ctx.run.id, { step: "connected", result: "unknown", actionId: card.actionId, detail: r?.error ?? "Couldn't tell from the profile" }));
    const res = await ctx.api.result(ctx.run.id, { actionId: card.actionId, outcome: "failed", error: r?.error ?? "Couldn't tell from the profile whether you're connected", selectorMissing: r?.selectorMissing !== false });
    return { state: "unknown", result: res };
  }
  stopIf(await ctx.api.step(ctx.run.id, { step: "connected", result: r.state, actionId: card.actionId, detail: { connected: "Yes: Message button → Step 5A", not_connected: "No: Connect button → Step 5B", pending: "Invitation already pending → skip, Step 7" }[r.state] }));
  return { state: r.state };
}

/**
 * Step 6 - Limit check, BEFORE the action: the server checks THIS action against the daily message cap / daily and
 * weekly request caps and the working hours (end time = hard stop). Reached → the run ends ("cap reached" / "outside
 * window"), the contact goes back to the queue untouched.
 */
export async function step6LimitCheck(ctx, card, kind) {
  for (;;) {
    const r = stopIf(await ctx.api.check(ctx.run.id, card.actionId, kind));
    if (r.ok) return true;
    if (r.wait) await waitUntil(ctx, r.wait);
    else return false;
  }
}

async function downloadFiles(ctx, card) {
  const files = [];
  for (const m of card.media ?? []) {
    const bytes = await ctx.api.media(m.id);
    const path = join(ctx.workDir, `${files.length + 1}-${String(m.filename).replace(/[^\w.\- ]+/g, "_")}`);
    await writeFile(path, bytes);
    files.push({ ...m, path });
  }
  return files;
}

/** Right before Send is clicked: a last word with the server, so Stop never lets one more message out. */
const beforeSend = (ctx) => async () => {
  await stopIfClosed(ctx);
  stopIf(await ctx.api.state(ctx.run.id));
};

/** Step 5A - Send DM: type the personalised message, attach the image or video, wait for the upload, Send, confirm. */
export async function step5aSendDm(ctx, card) {
  let files;
  try {
    files = await downloadFiles(ctx, card);
  } catch (err) {
    return ctx.api.result(ctx.run.id, { actionId: card.actionId, outcome: "failed", error: `The attachment couldn't be downloaded: ${String(err?.message ?? err).slice(0, 200)}` });
  }
  const r = await checkPage(ctx, await ctx.browser.sendDm({ message: card.message, files, beforeSend: beforeSend(ctx) }), card.actionId);
  if (r.ok) return ctx.api.result(ctx.run.id, { actionId: card.actionId, outcome: "sent_dm" });
  return ctx.api.result(ctx.run.id, { actionId: card.actionId, outcome: "failed", error: r.error ?? "The message wasn't sent", selectorMissing: !!r.selectorMissing });
}

/** Step 5B - Send connect request: Connect → Add a note → the personalised note → Send. Never any media. */
export async function step5bSendRequest(ctx, card) {
  const r = await checkPage(ctx, await ctx.browser.sendRequest({ note: card.note ?? "", beforeSend: beforeSend(ctx) }), card.actionId);
  if (r.ok) return ctx.api.result(ctx.run.id, { actionId: card.actionId, outcome: "sent_request" });
  return ctx.api.result(ctx.run.id, { actionId: card.actionId, outcome: "failed", error: r.error ?? "The connection request wasn't sent", selectorMissing: !!r.selectorMissing });
}

/** Step 6 - Limit check, AFTER the action: wait the random gap the server set (the page shows the countdown). */
export async function step6Gap(ctx, result) {
  if (!result?.nextActionAt) return;
  const seconds = Math.max(0, Math.round((new Date(result.nextActionAt).getTime() - ctx.now()) / 1000));
  stopIf(await ctx.api.step(ctx.run.id, { step: "limits", result: "gap", detail: `Random gap: waiting ${seconds} s before the next action` }));
  ctx.log(`Step 6 - waiting the random gap: ${seconds} s`);
  await waitUntil(ctx, result.nextActionAt);
}

/** Step 7 - Log result: the server writes the contact's result (sent / request_sent / request_pending / failed …). */
export async function step7LogResult(ctx) {
  stopIf(await ctx.api.step(ctx.run.id, { step: "log" }));
}

async function nextCard(ctx, from) {
  for (;;) {
    const r = stopIf(await ctx.api.next(ctx.run.id, from));
    if (r.card) return r.card;
    if (r.wait) await waitUntil(ctx, r.wait);
    else throw new StopRun("Run ended.", null);
  }
}

/** Step 8 - Next contact, or stop: the server ends the run when the queue is empty, a cap or the window is reached, Stop was pressed. */
export async function step8NextContact(ctx) {
  return nextCard(ctx, "next");
}

/* ------------------------------------------------------------------ one contact, and the whole run */

/** Steps 4 → 6 → 5A/5B → 6 → 7 for one contact. */
export async function oneContact(ctx, card) {
  ctx.log(`Contact: ${card.contact?.name ?? card.actionId}`);
  const four = await step4AlreadyConnected(ctx, card);
  if (four.state === "unknown") {
    stopIf(four.result);
    await step7LogResult(ctx);
    return;
  }
  if (four.state === "pending") {
    stopIf(await ctx.api.result(ctx.run.id, { actionId: card.actionId, outcome: "request_pending" }));
    await step7LogResult(ctx);
    return;
  }
  const kind = four.state === "connected" ? "dm" : "request";
  if (!(await step6LimitCheck(ctx, card, kind))) throw new StopRun("Limit reached.", "cap_reached");
  const result = stopIf(kind === "dm" ? await step5aSendDm(ctx, card) : await step5bSendRequest(ctx, card));
  ctx.log(`  ${result.result}`);
  await step6Gap(ctx, result);
  await step7LogResult(ctx);
}

/**
 * The whole run, Step 1 to Step 8, one contact at a time. Returns how it ended; never throws for a normal end.
 * An unexpected error is reported to the server (the run is paused with it) and returned.
 */
export async function runFlow(ctx) {
  ctx.now ??= () => Date.now();
  ctx.log ??= () => undefined;
  try {
    await step1WriteInInbox(ctx);
    await step2OpenLinkedIn(ctx);
    let card = await step3MessagingPage(ctx);
    for (;;) {
      await oneContact(ctx, card);
      card = await step8NextContact(ctx);
    }
  } catch (err) {
    if (err instanceof StopRun) {
      ctx.log(err.message);
      return { ended: true, reason: err.reason, message: err.message };
    }
    const message = String(err?.message ?? err).split("\n")[0].slice(0, 250);
    ctx.log(`Unexpected error: ${message}`);
    if (ctx.browser.isClosed()) await ctx.api.end(ctx.run.id, "browser_closed", null).catch(() => undefined);
    else await ctx.api.end(ctx.run.id, "error", message).catch(() => undefined);
    return { ended: true, reason: ctx.browser.isClosed() ? "browser_closed" : "error", message };
  }
}
