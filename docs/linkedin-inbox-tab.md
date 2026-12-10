# LinkedIn Automation — hide or show the "Inbox" tab

`LINKEDIN_INBOX_TAB_VISIBLE` is a **UI-only** switch. Default `true`: nothing changes until you set it to `false`.

## What hiding does

With `LINKEDIN_INBOX_TAB_VISIBLE=false` (also `0`, `no`, `off`):

- LinkedIn Automation (`/automation/linkedin`) shows no tabs, only **Campaigns & Ads**, exactly as when the Inbox is off.
- `/automation/linkedin?tab=inbox` and the old `/automation/linkedin-inbox` go to `/automation/linkedin`.
- Because Run DM lives inside the Inbox tab, its **Start / Stop** buttons and **Settings → Run DM** are hidden too.

It does **not** change:

- any data, table, migration, template, contact, log or setting;
- any `/api/automation/linkedin-inbox` endpoint, Run DM logic, the local helper (`tools/linkedin-inbox-runner`) or its token;
- `ENABLE_LINKEDIN_INBOX`, `LINKEDIN_FULL_AUTO_ENABLED`, LinkedIn Outreach, LinkedIn Ads, Meta Ads, Instagram,
  WhatsApp, Voicecall or Email.

To switch the Inbox off completely (all its endpoints answer 404), use `ENABLE_LINKEDIN_INBOX=false` instead.

## Before hiding

Make sure no Run DM run is active: open LinkedIn Automation → Inbox → Queue, press **Stop** if a run is going, and
stop the local helper. Once the tab is hidden, the Stop button is not reachable from the web app.

## Turn it off / on (server)

```bash
cd /opt/kagzso-automation
nano .env          # set LINKEDIN_INBOX_TAB_VISIBLE=false   (or true / remove the line to show the tab again)
pm2 restart kagzso_orchestrator
```

No migration, no rebuild and no other restart is needed. Users see the change after reloading the page (the setting
is cached in the browser for up to 5 minutes).
