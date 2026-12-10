# LinkedIn Outreach (manual assistant)

**You send each message yourself on LinkedIn.** This feature prepares text and keeps a to-do list. It never sends
anything and never connects to LinkedIn: there is no browser automation, no scraping, no cookies or passwords and no
LinkedIn API. It is separate from LinkedIn Inbox / Run DM and does not read or change `LINKEDIN_FULL_AUTO_ENABLED`.

Where: **Automation → LinkedIn Outreach** (`/automation/linkedin-assistant`). **Admins only.**

## Turning it on

1. Apply migration `0052_linkedin_assistant`. It adds five new tables and changes no existing one:
   ```bash
   npm run prisma:deploy
   ```
2. In `.env` set both variables (each one alone is not enough):
   ```
   ENABLE_AUTOMATION=true
   LINKEDIN_OUTREACH_ASSISTANT_ENABLED=true
   ```
3. Restart the API. Admins now see **LinkedIn Outreach** at the end of the Automation section of the menu.

First checks once it is on:
- Signed in as an admin, the page opens and shows "You send each message yourself on LinkedIn."
- **Templates** shows the two sample templates. Edit them or add your own.
- **Contacts → Import CSV / XLSX** (or **Add from LinkedIn Inbox**), then pick a template.
- **Today** lists people up to the daily goal. A note with a missing name, company or role is flagged and can't be
  copied until you fill the value in (Contacts → Open → Edit).
- **Settings** has the daily goal (default 15), the time zone, and the WhatsApp number (default 919092490661) and
  prefilled text.

## Turning it off

Set `LINKEDIN_OUTREACH_ASSISTANT_ENABLED=false` (or remove it) and restart the API. The menu item disappears, the
address goes to the Dashboard, and every `/api/automation/linkedin-assistant` endpoint answers 404, signed in or not.
The data stays in its tables and is there again when you turn it back on. Turning `ENABLE_AUTOMATION` off also hides it.

## Removing it completely (rollback)

Only if you want to delete its data. Turn the flag off and restart first, then run
`prisma/migrations/0052_linkedin_assistant/down.sql` by hand on the database, and remove the migration from Prisma's
history:

```sql
DELETE FROM `_prisma_migrations` WHERE `migration_name` = '0052_linkedin_assistant';
```

This drops only the five `linkedin_assistant_*` tables. LinkedIn Inbox, Run DM and every other table are untouched.

## How it works

- **Contacts.** People are copied into the assistant's own list from a CSV, an XLSX or LinkedIn's Connections.csv,
  from LinkedIn Inbox (read only: the Inbox itself is not changed), or added by hand. Each has a name, company, role,
  profile link, notes and status.
- **Drafts.** `{{first_name}}`, `{{last_name}}`, `{{company}}` and `{{role}}` are filled in. A missing value shows as
  `[company missing]` and is flagged, never left blank. The connection note is refused above 300 characters (checked
  with long names when the template is saved) and warned about above 200.
- **Today.** New people, oldest first, up to the daily goal (counted from the "Sent" presses today). Buttons: Sent,
  Not interested and Skip (Skip moves them to tomorrow).
- **Follow-ups.** Once you mark someone Accepted and they haven't replied, a follow-up is suggested 5–7 days after
  "Sent" or the last follow-up, at most 2. Before they accept, the card says "Request still pending · N days".
- **WhatsApp handoff.** "Copy WhatsApp link" copies `https://wa.me/<number>?text=<prefilled text>` for you to paste into
  your LinkedIn message. No WhatsApp code is involved.
- **Do not contact.** "Not interested" adds the person to the do-not-contact list. They are never put in Today again
  and are skipped by every later import. Only an admin can take them off the list, and that is logged.
- **Dashboard and Log.** Counts of sent, accepted, replied and moved to WhatsApp, plus acceptance and reply rates per
  template. Every button, edit and settings change is logged with the user, the time and the contact.
