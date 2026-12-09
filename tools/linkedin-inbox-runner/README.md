# LinkedIn Inbox — Full auto runner

> **LinkedIn's terms prohibit automated messaging. Your account can be restricted or banned. Use at your own risk.**

The runner is only used in **Full auto** mode. It runs on **your own computer**, never on the server, because you
sign in to LinkedIn yourself in a visible browser window. Assisted mode (the default) needs none of this.

## What it does

1. Opens an ordinary Chrome window (the Chrome already installed on this computer) at the LinkedIn sign-in page.
2. Waits while **you** sign in, including two-step verification. It never sees, asks for or stores your password.
3. Asks the server for the next card. The server decides, with the same rules as Assisted mode: pause, working
   hours, the random 60–180 s gap, and the daily / weekly caps.
4. Does that one thing: a message with its images / video for a connection, or a connection request with the
   short note. Then it reports the result and asks again.

It stops immediately and the server pauses the run when LinkedIn shows a warning, a CAPTCHA, an identity check, a
restriction notice or a limit, when you get signed out, or after 3 failures in a row. A failed action is never
retried. A paused run also ends the runner: an admin resumes it on the page, then you start the runner again.

It does **not** hide that it is automated: no stealth plugins, fingerprint changes, proxies or CAPTCHA solving.

## Your browser profile and cookies

By default the runner uses a temporary browser profile and deletes it when it exits, so you sign in each time.
With `--keep-profile` the profile stays in `~/.kagzso-linkedin-runner` on this computer only, like any Chrome
profile. Cookies are never read by the runner and never sent to the server or anywhere else. The only things sent
to the server are the runner key, "signed in yes/no", and each action's result.

## Run it

Requires Node.js 20+ and Google Chrome (or Microsoft Edge with `--browser msedge`).

1. On the LinkedIn Inbox page (admin): switch to **Full auto**, then on the Queue tab press **Create runner key**.
   The key is shown once and is valid for 12 hours.
2. On your computer:

   ```bash
   cd tools/linkedin-inbox-runner
   npm install
   LINKEDIN_RUNNER_KEY=lir_... node runner.mjs --api https://orchestrator.kagzso.com
   ```

   PowerShell:

   ```powershell
   cd tools\linkedin-inbox-runner
   npm install
   $env:LINKEDIN_RUNNER_KEY="lir_..."; node runner.mjs --api https://orchestrator.kagzso.com
   ```

3. Sign in to LinkedIn in the window that opens. Leave the window alone while it works. Press Ctrl+C to stop.

Options: `--once` (one action, then exit, for a first test), `--keep-profile`, `--browser msedge`.

## Limits of this tool

LinkedIn changes its pages often. When a button can't be found, the action is marked **failed** with the reason,
and after 3 in a row the run pauses. Nothing is retried. Check the Log tab and LinkedIn itself before resuming.
