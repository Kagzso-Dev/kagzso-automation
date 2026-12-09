# LinkedIn Inbox: Run DM helper

The helper runs on **your own computer**, never on the server. When an admin presses **Run DM** on LinkedIn Automation → Inbox (Queue tab), the helper opens a normal, **visible** Chrome window at linkedin.com. You sign in there yourself, and the helper then works through the queue one contact at a time.

> **LinkedIn's terms prohibit automated messaging. Your account can be restricted or banned. Use at your own risk.**
> Try it on a secondary account first. Assisted mode, where you send each message yourself, carries no such risk.

## What it does and never does

- **Does:**
  - Uses ordinary browser automation (Playwright) in a window you can watch.
  - Keeps the server's daily caps, the weekly request cap, the random 60–180 s gap and the working hours.
  - Stops at the first warning.
- **Never:**
  - Asks for, reads, stores or sends your LinkedIn password.
  - Sends cookies or the browser profile anywhere.
  - Hides that it is automated: no stealth plugins, fingerprint changes, proxies or CAPTCHA solving.
  - Retries a failed action.
- **Browser profile:** a temporary folder, deleted when each run ends, so you sign in on every run. With `--keep-profile` it stays in `~/.kagzso-linkedin-runner` on this computer only.
- **Communication:** the helper talks only to your orchestrator, using a 12-hour **helper key**. The server stores only a hash of that key.

## The flow (one contact at a time)

| Step | Box | What happens |
|---|---|---|
| 1 | Write in inbox | When you press Run DM, the server checks the template: no stray `{{ }}`, one greeting line, a connection note, and every image or video file present. It also checks each contact: no empty variable, and the note no longer than 200 characters once filled in. A template problem stops the run before it starts. A contact problem skips that contact, and the log says why. |
| 2 | Click Open LinkedIn | A visible browser opens at linkedin.com. If you are not signed in, the helper waits up to 15 minutes while you sign in, including two-step verification. |
| 3 | Messaging page | linkedin.com/messaging must open, which shows the session works. The first contact then comes from the **orchestrator queue** (the contacts you queued); LinkedIn search is never scraped. |
| 4 | Already connected? | The helper reads the contact's profile. **Yes** goes to 5A. **No** goes to 5B. **Pending** (an invitation is already out) means the contact is skipped, marked request pending, and the helper moves to Step 7. |
| 6 | Limit check (before) | Right before the action, the server checks this action against the daily message cap, the daily and weekly request caps, and the working hours, whose end time is a hard stop. If a limit is reached, the run ends with "cap reached" or "outside window". |
| 5A | Send DM | The helper opens the message box, types the personalised message, attaches the image or video, waits for the upload, clicks Send, and checks the message appears in the conversation. |
| 5B | Send connect request | The helper clicks Connect, then "Add a note", pastes the personalised note (never any media), and clicks Send. When the person accepts later, their DM (5A) is queued. |
| 6 | Limit check (after) | The helper waits the random gap. The page shows the countdown. |
| 7 | Log result | The server logs the result it recorded: sent, request_sent, skipped, request_pending, failed or replied. The page counters update. |
| 8 | Next contact, or stop | The helper goes back to Step 4. The run stops when the queue is empty, the count is reached, a cap is reached, the window is closed, you press Stop, or a safety pause happens. |

**Safety pauses** stop the whole run at once and mark it *paused* with a red banner on the page. Nothing is retried. They are:
- A CAPTCHA, security check, identity verification, "unusual activity", or any restriction or limit page.
- 3 failed actions in a row.
- LinkedIn buttons not found 3 times in a row.
- LinkedIn signing you out.
- Stop on the page, Ctrl+C in the helper, or closing the browser window.
- The helper going quiet for 3 minutes.

LinkedIn warnings, failures, missing buttons and sign-outs also pause the whole inbox until an admin resumes it.

## Setup (once)

You need Node.js 20 or newer and Google Chrome (or Microsoft Edge with `--browser msedge`). From the project folder:

```
cd tools/linkedin-inbox-runner
npm install
```

On the server, `LINKEDIN_FULL_AUTO_ENABLED=true` must be set (with `ENABLE_LINKEDIN_INBOX=true` and `ENABLE_AUTOMATION=true`), and migrations 0049, 0050 and 0051 must be applied.

Then an admin opens LinkedIn Automation → Inbox → **Settings → Run DM**:
- Tick **Run DM is on**. It starts off.
- Check Run DM's own limits, gap and working hours. Run DM uses only these; the settings above them are for Assisted.
- Optionally set a fallback company and position for contacts that have none.
- Optionally press **Create token** for a helper token that doesn't expire. It is shown once; copy it. Afterwards only its last 4 characters are shown.

## Each time

1. On the page, an admin switches **Mode** to **Full auto** and accepts the red warning. In Assisted mode, the Queue tab's **Run DM…** button opens the same warning.
2. Use the helper token from Settings → Run DM, or open Queue tab → Run DM → **Helper on your PC** → **Create helper key** for a key valid 12 hours. Either is shown only once.
3. Start the helper and leave it running:
   - Windows PowerShell:
     ```
     $env:LINKEDIN_RUNNER_KEY="lir_..."; node runner.mjs --api https://your-orchestrator
     ```
   - macOS / Linux:
     ```
     LINKEDIN_RUNNER_KEY=lir_... node runner.mjs --api https://your-orchestrator
     ```
4. On the page:
   1. Pick the template.
   2. Enter how many contacts. The number is capped by what Run DM's limits leave today.
   3. Tick the risk box.
   4. Press **Run DM**.
5. The helper opens the browser. Sign in to LinkedIn there.
6. Watch the live panel. It shows the current step highlighted, the contact, the countdown and the counts. **Flow** shows the same steps as a chart. **Stop** stops before the next Send.

Options:
- `--keep-profile`: keep the sign-in between runs, on this PC only.
- `--browser msedge`: use Microsoft Edge instead of Chrome.
- `--once`: handle one run, then exit.

## Verifying on a secondary LinkedIn account (2 contacts)

1. Import a Connections.csv that includes **A**, someone you are connected to. Import a CSV with **B**, someone you are not connected to, with "not connected" in the status column.
2. Create a template:
   - Message: `Hi {{first_name}}, …`
   - Connection note: `Hi {{first_name}}, …`
   - Attach a small PNG.
3. On Contacts, select A and B and choose **Add to queue** with that template.
4. In Settings → Run DM, tick **Run DM is on** and set its working hours to include now. Its default limits are fine.
5. Switch to Full auto, create a helper key, start the helper, set the count to 2, tick the box and press **Run DM**.
6. Sign in to LinkedIn in the window that opens.
7. Expect the following:
   - **A:** Step 4 is Yes, then 5A sends the message with the PNG. The message appears in your LinkedIn conversation with A.
   - The page counts down a gap of 60–180 s.
   - **B:** Step 4 is No, then 5B sends the invitation with the note and no file. B's profile shows *Pending*.
   - The run log shows Steps 1 to 8 for both contacts.
   - The run ends with "Done: 2 of 2". Sent today shows 2 and Requests pending shows 1.
   - Log tab and CSV: A shows *sent* and B's request shows *sent*. B's message shows *waiting* until B accepts.
8. Test Stop: queue a third contact, run again, and press **Stop** during the countdown. The run shows "paused: Stopped by …" and that contact stays queued.

The browser part (`linkedin.mjs`) depends on LinkedIn's current page layout, and it has **not been run against real LinkedIn**. The first real run may stop with "buttons weren't found". That is the safe outcome: nothing is retried, and the selectors in `linkedin.mjs` need updating.

## Files

| File | What it is |
|---|---|
| `runner.mjs` | The command: waits for a run, opens the browser, runs the flow, closes the browser. |
| `flow.mjs` | The flow, with one named function per step (Step 1 … Step 8). Tested with a mocked browser in `apps/api/test/linkedinRunDm.test.ts`. |
| `linkedin.mjs` | The LinkedIn browser layer (Playwright). |
| `api.mjs` | The orchestrator client, which uses only the helper key. |
