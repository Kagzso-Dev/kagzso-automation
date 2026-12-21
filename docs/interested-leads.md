# Interested leads (Interested customer → WhatsApp) — Phase 1 + 2a, Call follow-ups Phase A + C, Full auto (Phase D)

Customers who showed interest on an AI call, and agreed on the call to receive WhatsApp messages, get a WhatsApp
template after a person clicks **Send template**. **Shadow** mode also runs the Full auto rules on every lead and logs
what Full auto *would* have sent, so it can be compared with what people did. **Nothing is ever sent without a
person's click.** Phase 2a moves real interested leads to **WhatsApp Contacts** with an "Interested: <field>" tag,
adds this feature's **opt-out list**, the **Approve**, **Add to opt-out** and **Wrong lead** actions, and the measured
false-positive and opt-out rates. **Phase D** (migration 0061) builds **Full auto**: sending without a click when
every rule passes, its auto-pause and the **Auto-sent** review tab. **Migration 0063** adds the industry check, Manual
Check, Send / Schedule selected and Email: see [Follow-ups by industry and Email](#follow-ups-by-industry-and-email-migration-0063). It stays off until an admin turns it on, starts in
test mode and sends nothing until an industry's auto-send switch is on: see [Full auto](#full-auto-phase-d-migration-0061).

- **Settings → Interested leads** (admins only): Off (default) / Review first / Shadow / Full auto (only with the
  server flag), Stop all now, the Full auto panel, the limits and the change log.
- **WhatsApp → Interested leads** (`/interested-leads`, admins and editors): Leads, Needs review, Shadow decisions,
  All. The menu item appears once the mode is not Off. Admins send and approve; editors may also **Add to opt-out**
  and mark a **Wrong lead**. (Now **WhatsApp follow-ups** under each Calls section. Since migration 0059 admins also
  get **Delete**, a **Deleted** tab and an **Opt-outs** tab: see [Delete and the Opt-outs tab](#delete-and-the-opt-outs-tab-migration-0059).)

## How it works

1. **Read.** Every 15 s the worker reads finished AI calls: COMPLETED, ended after the mode left Off, and settled for
   2 minutes. A call whose outcome is `interested`, or whose call insights say interested or highly interested,
   becomes one lead. Declined calls (not interested, do not call, wrong person) are skipped. Calls are only read.
2. **Analyse.** The transcript goes to the Data Quality AI (`DATA_QUALITY_AI_PROVIDER`: Ollama on this machine, Groq
   or Gemini). It must answer with strict JSON: interested, whatsapp_consent, confidence 0–1, field (one of the
   allowed fields), evidence, and `consent_lines` (the transcript lines that show the consent, copied exactly). A
   missing key, a wrong type, an out-of-range value, an unreachable AI or a call with no transcript gives **"Analysis
   failed"**: the lead goes to Needs review. The confidence is only a rough filter.
3. **Consent evidence.** Each line the AI quoted is looked up word for word in the transcript. A line the AI made up
   or changed is dropped. Evidence counts only when at least one kept line is the customer's own. Saved with the lead:
   - the exact lines
   - the call ID (the Plivo / Twilio ID, else the voice backend's, else the call log's)
   - when the call ended and when the evidence was saved
   - its source: the AI, or a person (with their name)

   **No evidence → Needs review, never sent.** To send such a lead, an admin ticks the transcript lines where the
   customer agreed in the Send dialog; at least one must be a "Customer:" line. When the AI found the customer said
   no, nobody can send it. Ticked lines also need the box "I confirm this line shows the customer agreed to
   WhatsApp". Since migration 0058 the exact rules for a person's confirmation are in
   [Decision flow](#decision-flow-migration-0058) (figure 1, step 9).
4. **Review first.** An interested lead with consent evidence waits under **Leads** for an admin's **Send template**.
   The send still checks that:
   - the number is not on an opt-out list: a WhatsApp contact that is unsubscribed, blocked or paused, or the
     do-not-call lists (calls, email contacts, saved customers)
   - the template is approved in Meta and every variable is filled
   - the number has not already received this template, from any feature

   Messages go through the existing WhatsApp queue (`createWhatsAppSendBatch` → `whatsapp-bulk-send`), so its own
   checks still apply. A failed send is never retried by itself. A person may try once more, and that is the last
   attempt.
5. **Shadow.** The same as Review first, plus the Full auto rules run on each analysed interested lead (and each
   failed analysis), and their verdict is logged. Shadow never sends anything. The verdict is one of:
   - **would send**: every rule passed
   - **would send later**: outside the sending hours, or the daily cap was reached
   - **would hold for review**: the first rule that failed, with its reason

   The rules, in order: interested; consent; consent evidence; confidence ≥ threshold; a valid WhatsApp number; an
   allowed field; not opted out; a template for the field and the call's language ("no template" otherwise); approved
   in Meta; variables filled; not already received; inside the sending hours; under the daily cap.

   The cap counts today's "would send" decisions. The gap between sends is not simulated.

   The **Shadow decisions** tab shows each verdict with the contact, field, language, template, confidence and
   reason, next to what a person did (sent, dismissed, not yet). It counts how often the two agree.
6. **Follow.** A message a person sent is followed afterwards: sent, delivered, read, replied (a WhatsApp Inbox
   message), failed, or opted out (a STOP-type reply — English, Tamil, Hindi or Kannada phrases, see
   [STOP-type replies](#stop-type-replies); the "Stop / நிறுத்து" button counts; a bare "no" never does — a contact
   that became unsubscribed or blocked, or Meta 131050). An opt-out puts the number on the opt-out list automatically
   (Phase 2a).

## Phase 2a: WhatsApp Contacts, the tag, the opt-out list, the rates

- **Qualified lead.** The AI alone qualifies a lead when it is interested, said yes to WhatsApp, has consent evidence
  found in the transcript, and its confidence is at or above the threshold. Anything less waits for a person:
  **Approve** (admins; Needs review, or a new lead below the threshold) or **Send template**. Approving needs consent
  evidence exactly like sending (saved, or customer lines ticked), the AI's "no" can't be overridden, and approving
  sends nothing.
- **Move to WhatsApp Contacts.** A qualified lead's number is looked up in WhatsApp Contacts (the number is unique):
  - no contact → one is **created** with the first and last name from the call, nothing else
  - a contact exists → it is **never changed** (not its name, business, status, pause or archive), only tagged
  - **not added or tagged**: no valid WhatsApp number, on the opt-out list, on the do-not-contact / unsubscribe
    lists, or a contact that is unsubscribed or blocked. The lead shows why.
  - It happens once per lead, in Review first and Shadow (never while Off). Moving is not sending.
- **The tag.** `Interested: <field>` ("Interested: Other" when no allowed field fits), stored in the new
  `whatsapp_contact_tags` table with the call date, the call language and the source call ID. One tag per contact and
  label; a newer call refreshes it. **WhatsApp Contacts** shows it as a badge (hover for the call) and gets a **tag
  filter**, which appears only once tags exist. The `whatsapp_contacts` table itself has no new column, and the
  list, imports and sending behave as before.
- **The opt-out list** (`interested_leads_suppressions`): number, reason (`opted_out`, `wrong_lead`,
  `do_not_contact`), the lead, a note, who added it (empty = automatic, from an opt-out reply) and when. A number is
  listed once; the first reason stays. For a listed number, in every mode:
  - a new call never becomes a lead
  - no "Interested" tag (an existing one is removed)
  - every send path of this feature refuses it: Send template, Approve, and Shadow's would-send rules
  - its open leads are closed and a message still waiting in the queue is cancelled (one being sent finishes)
  - the WhatsApp contact is not changed or deleted. Other features (WhatsApp Contacts bulk send, schedules, Inbox, AI
    calls) do not read this list. Exception: with `INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES` on, an *Opted out* row sets an
    Active or Paused WhatsApp contact to Unsubscribed, which those features do see (see
    [Decision flow](#decision-flow-migration-0058), figure 3).
- **Add to opt-out** (admins and editors): reason "The customer opted out" or "Do not contact", with an optional note.
- **Wrong lead** (admins and editors): the false-positive flag on the lead (who, when), the number on the opt-out list
  as `wrong_lead`, and its tag removed. A lead is flagged once. There is no undo in the page yet.
- **Measured rates** (Settings, next to the threshold):
  - **False-positive rate** = leads the AI alone qualified that someone marked Wrong lead ÷ all leads the AI
    qualified. Leads a person approved are not counted in it.
  - **Opt-out rate** = leads a message went to whose number then opted out ÷ all leads a message went to.
  - The opt-out list size, by reason.

## Settings

| Setting | Default | Notes |
| --- | --- | --- |
| Confidence threshold | 0.85 | Minimum 0.7. A lead at or above it (with consent evidence) goes to WhatsApp Contacts without a person. Next to it: the measured false-positive and opt-out rates (Phase 2a). |
| Daily send cap | 50 | Maximum 200, and never above WhatsApp's current messaging limit. That limit is read live from Meta (`whatsapp_business_manager_messaging_limit`, read only, cached 10 min), shown next to the cap, and shared by every WhatsApp send of the business portfolio. When it can't be read, the page says so and the 200 maximum applies. |
| Random gap | 20–60 s | Between two Full auto sends. |
| Sending hours | 9:00 AM – 9:00 PM, India (IST) | Uses the same time picker as the other schedules. |
| Interest fields → template per language | none | |
| Auto-pause | 3 % opt-outs / blocks in 24 h, 3 failures in a row | Full auto pauses on these, judging the opt-out rate only from 30 auto messages in 24 h. It also pauses on a template no longer approved and on WhatsApp's quality rating Yellow or Red (read from Meta with the existing phone-number call). |
| Shadow before Full auto | 7 days or 50 decisions | Whichever comes first, counted over the latest Shadow run. Set on the server only (`FULL_AUTO_MIN_DAYS`, `FULL_AUTO_MIN_DECISIONS`) and shown read-only. Since 0063 an unfinished trial is a **warning** an admin can accept, no longer a block. |

- **Change log (audit):** every mode change and every changed setting is logged with who, when and old → new, as
  are Stop all now, sends, dismissals and consent lines ticked by a person. The last 10 setting and mode changes
  show on the Settings page.
- **Stop all now:** the mode goes back to Review first (Off stays Off), and every message from this feature still
  waiting in the WhatsApp queue is cancelled, the same way as Hard stop. Its lead goes to Needs review. A message
  already being sent finishes.
- **Full auto:** in order, it needs:
  1. `INTERESTED_LEADS_FULL_AUTO_ENABLED=true`
  2. the Shadow requirement (`FULL_AUTO_MIN_DAYS` days or `FULL_AUTO_MIN_DECISIONS` decisions). Until
     then Settings keeps the option disabled and says why; the **Auto WhatsApp** button (0063) shows a warning instead
     and an admin can **Turn ON anyway** (logged).
  3. the risks confirmed

  Then see [Full auto](#full-auto-phase-d-migration-0061): test mode, the allowlist and each industry's switch.

## The fixed consent question in agent prompts

`INTERESTED_LEADS_CONSENT_QUESTION` lists the call languages whose AI Agents must ask the fixed question once, word
for word, after the customer shows interest. In English it is "May I send the details on WhatsApp?", and each
language has its own fixed line in `apps/api/src/domain/interestedLeads/consentQuestion.ts`. It defaults to empty,
which means no agent changes at all: the same compiled flow and the same "unpublished changes" hash.

The question is also added only while the Interested leads **mode is not Off**. An unreadable mode (no settings
table or row, a database error) counts as Off. Changing the mode between Off and any other mode shows "unpublished
changes" on the listed languages' agents; the question is added or removed on their next publish.

- A listed language's agents show "unpublished changes" and get the question on their next publish.
- Guided Call Flows are never changed.
- Every line except English was written for this feature. Have a native speaker check it before listing the language.

## Turning it on

1. Apply migrations `0053_interested_leads` and `0054_interested_leads_contacts` with `npm run prisma:deploy`. 0053
   adds five new tables; 0054 adds two (`interested_leads_suppressions`, `whatsapp_contact_tags`) and nullable columns
   on `interested_leads`. Nothing else changes. To undo, stop the API and worker, then run
   `prisma/migrations/0054_interested_leads_contacts/down.sql` first and `0053_interested_leads/down.sql` second.
   Without 0054 the WhatsApp Contacts list still works (no badges, no filter).
2. Restart the API and the worker. In Settings, map the fields to templates, then choose **Review first** or
   **Shadow**.
3. Optional: set `INTERESTED_LEADS_CONSENT_QUESTION=en`, restart the API and republish the English agents.

## Verifying safely (test WhatsApp numbers only)

Use WhatsApp numbers you control, and a template that is approved in Meta. The duplicate rule means one number gets
a template only once, so use one test number per step.

1. In Settings → Interested leads:
   - add the field `Website` and map it in English to the approved template
   - keep the hours at 9 AM–9 PM IST
   - check that the WhatsApp limit shows next to the cap
   - choose **Shadow**
2. From the AI Agent's "Test call to my number", place three calls to test number 1. Have the agent ask "May I send
   the details on WhatsApp?" and answer:
   - **A (qualifies):** "Yes, I'm interested in a website. Yes, please send it on WhatsApp."
   - **B (no consent):** "I'm interested in a website, but don't message me, just call next week."
   - **C (unclear):** "Hmm, maybe, I'm not sure."
3. About 2–3 minutes after each call ends, check the results:
   - **Nothing arrives on WhatsApp.**
   - A is under Leads with **Consent evidence** (the two lines, the call ID, the time).
   - B and C are under Needs review with the reason.
   - **Shadow decisions** shows A "Would send", B "Would hold for review: No clear WhatsApp consent…", and C either
     "Would hold…" or not listed (not interested), each with its reason.
4. Click **Send template** on A. It arrives once, and the Shadow row shows "Sent by a person · Agrees".
5. Place call A to test number 2 and click Send template, then press **Stop all now** before the queue sends it.
   Check that:
   - the mode is back to Review first
   - the message is cancelled and never arrives
   - the change log shows who pressed it

### Phase 2a with 3 sample leads

Mode **Review first**, threshold 0.85, fields `Restaurant` and `Hospital`. Use three test numbers you control (X, Y,
Z); X must not be in WhatsApp Contacts yet, Y must already be there with a name you'll recognise.

1. **Lead 1 (qualifies, new contact):** call X and answer "I run a restaurant… yes, send the details on WhatsApp".
   After 2–3 minutes: the lead shows "Added to WhatsApp Contacts"; WhatsApp Contacts has **one** contact for X with
   the badge **Interested: Restaurant** (hover: call date, language, call ID) and the tag filter lists it. Call X
   again the same way: still one contact, the lead shows "Tagged in WhatsApp Contacts". Nothing arrives on WhatsApp.
2. **Lead 2 (existing contact, low confidence):** call Y and answer hesitantly ("maybe… ok, WhatsApp is fine"). If
   it lands below 0.85 it is not moved; click **Approve**. Y's name, business and status in WhatsApp Contacts are
   unchanged and it gets the badge. Settings shows it is not counted in the AI's false-positive rate.
3. **Lead 3 (opt-out and Wrong lead):** call Z and qualify as in step 1. As an **editor**, click **Wrong lead**:
   the tag disappears from Z, the lead is closed, and Settings shows the false-positive rate as 1 of N. Call Z again:
   no new lead appears. Then on lead 1 click **Add to opt-out**: X's tag disappears, a **Send template** on X is
   refused ("On the Interested leads opt-out list"), and nothing is sent.

Calls, agents (unless `INTERESTED_LEADS_CONSENT_QUESTION` is set), voices, WhatsApp Templates and Inbox, and LinkedIn
behave as before in every mode. WhatsApp Contacts changes only by new contacts for qualified leads' new numbers, the tag
badges and the tag filter; existing contacts, imports and sending are unchanged. This feature sends only through the
existing WhatsApp queue after a person's click.

## Call follow-ups Phase A: WhatsApp follow-ups, industries, clients, listings, template copies

Migration **0055_call_followups** (four new tables; `down.sql` drops them — run it before 0054's / 0053's down). No new
environment variables. Nothing in Phase A sends anything or touches a call.

**Menu.** "Interested leads" under WhatsApp is gone. Every Calls section (Calls · English, Calls · Tamil, …) ends with
**WhatsApp follow-ups** (`/whatsapp-followups`, `/ta/whatsapp-followups`, …: that language's leads only) and a disabled
**Email follow-ups — Coming soon**. They show while AI calls are on and the API has the feature. The old
`/interested-leads` address redirects to `/whatsapp-followups`. Admins and editors (editors view only).

**The page today (redesign, 2026-12-15).** One page for every language (`apps/web/src/pages/WhatsAppFollowUps.tsx`): the
Language menu goes to that language's address, or to `?lang=all` (every language together); the tab is in the address
(`?tab=needs_review`). Search and paging are the API's. The business, status and call date filters work in the browser over
the newest 500 leads, and today's numbers over the newest 100, because the API has no such filters or totals. The status
tooltip explains Meta's errors 131049, 131026 and 131042. No `.env` setting. The actions and rules below are unchanged.

**WhatsApp follow-ups page.** Tabs Leads / Needs review / **Templates** / Shadow decisions / All. Leads columns:
contact, business name (from the Voicecall contact), language, call date and time, interest (industry · topic — the
topic shows "-" until Phase C), template, status (**New / Sent manually / Sent automatically / Needs review**, else the
lead's own status), who or what sent it and when. Consent evidence, Approve, Send template, Add to opt-out and Wrong
lead work as in Phase 1 / 2a.

**Industries replace "Interest fields".** The Industry list is the only list: the AI picks one, the tag reads
"Interested: Restaurant", and Settings → Interested leads shows it read-only with a link to the Templates tab. 0055
copies the existing interest fields into industries (trimmed; duplicates in another case and blanks dropped); the old
`fields` column is kept untouched for rollback (and used if 0055 has not run). Renaming an industry moves its entry in
the template-per-industry map; deleting removes it. Existing leads and "Interested: …" tags keep the old name.
Each industry has its own keywords (one keyword belongs to one industry).

**Templates tab (admins edit).** An expandable tree **Industry → Clients → Listings** with counts and add / edit /
delete. A client has a name and its AI agent(s); a listing has title, area, location, price, details, photo links
(https only) and Active. Deleting an industry takes its clients and listings; anything a template copy uses can't be
deleted until that copy changes.

**Template copies.** "Copy a WhatsApp template" (only templates with a Meta name) makes a **company** or **industry**
copy that stores the source template id, Meta name and language, the body and placeholders, the header type and the
approval at copy time. It adds the industry / client / listing and the **placeholder mapping** (contact first / last /
full name, business, phone; listing title, area, location, price, details, photo link; client name; industry name),
checked against the template's placeholders. The message text can't be edited: new wording needs a new Meta-approved
template. Editing or deleting a copy never writes the WhatsApp template. **Re-check status** asks Meta again. A copy
lists why it can't be sent yet (not approved / not checked, a header that needs a parameter, the original changed or
deleted, a placeholder not mapped). A listing photo goes in as a link in a body placeholder, never an image header.

**Do-not-contact numbers** (the existing DNC lists) no longer even get a lead.

### Verifying Phase A

1. Run 0055 on a copy of the database first: `followup_industries` has one row per old interest field;
   `interested_leads`, `whatsapp_contact_tags` and `interested_leads_settings` are unchanged.
2. Sidebar: each Calls section ends with WhatsApp follow-ups and a greyed Email follow-ups (Coming soon); WhatsApp's
   section is as before; `/interested-leads` lands on `/whatsapp-followups`.
3. Templates tab as admin: add an industry with keywords, a client linked to an agent, a listing with one https photo.
   Copy an approved template as an industry copy for that listing and map `{{photo}}` to "Listing: photo link".
   WhatsApp Templates shows the original unchanged. Re-check status updates the approval. As an editor the tree
   and copies show without any buttons.

## Call follow-ups Phase C: topic, matching, the WhatsApp send modal

Migration **0056_call_followups_matching** adds nullable columns only, on this feature's own tables:
`interested_leads` (topic, place and budget heard; industry id, how it matched, the call's AI agent and its client,
the listing suggestions, the template copy and listing), `interested_leads_sends` (copy and listing),
`whatsapp_contact_tags` (industry id) and `interested_leads_settings` (when the old template map was converted).
`down.sql` drops exactly those; run it before 0055's down. There are no new environment variables.

**Analysis.** The call analysis also reads the **topic** the customer asked about (KOT, HMS, "2BHK flat", …), the
**place** and the **budget**, as said. They are optional, so an older answer without them still parses. The Leads
table's Interest column shows "industry · topic".

**Matching** (`apps/api/src/domain/callFollowups/matching.ts`, right after the analysis, before the contact is tagged;
it never throws):

1. Industry from the customer's **business name** (whole words against each industry's name and keywords). Else from
   the **topic** and the AI's pick from the industry list. Else **none**: a company template is pre-selected and the
   lead goes to **Needs review**. A tie between industries counts as no match. An industry outside the list is never
   created. Since migration 0058 the business named on the call is also used, and a conflict goes to Needs review:
   see [Decision flow](#decision-flow-migration-0058), figure 2.
2. **Client** = the client linked to the AI agent that made the call (in the matched industry).
3. Up to **3 listings** suggested from the place and budget (budget: within it, or at most 20 % above).
4. The **template copy**: one made for the suggested listing, then one for the client, then one for the whole
   industry, in the call's language. Copies are the **only** source. No usable copy for the industry and language →
   Needs review; there is no fallback to the old map.

**Settings' template map** is now read only. On the first worker tick (or the first time the Templates tab loads) it
is converted **once** into industry copies named "<template> (from Settings)". Entries whose industry or template no
longer exists are skipped and logged.

**The WhatsApp button** (admins; it replaces "Send template") opens the send modal:

- the match (industry and how, client, topic / place / budget);
- the template copy and **one** listing (the suggestions first, marked ★);
- the message exactly as it will be sent, with the listing's first photo as a link in the text.

Industry copies may now map listing and client values without a fixed listing or client. The listing picked here and
the matched client fill them.

**Block rules.** Each is checked again on Send, and Meta's approval is asked fresh, not from the 5-minute cache. A
blocked send answers 409 with `code`, a clear reason, and every block in `details.blocks`:

| Code | When |
| --- | --- |
| `no_consent_evidence` | no saved evidence and no customer line ticked, or the customer said no on the call |
| `suppressed` | this feature's opt-out list, the existing do-not-contact lists, an opted-out contact |
| `no_template` | no template copy |
| `duplicate_template` | the number already received (or is being sent) this template, from any feature |
| `template_not_approved` | Meta does not approve it now, or could not be asked (the answer is saved on the copy) |
| `template_changed` | the WhatsApp template changed or was deleted since it was copied, or has a header to fill |
| `placeholder_missing` | a placeholder has no value (for example no listing picked, or the listing has no photo) |
| `outside_window` | outside the sending hours |
| `cap_reached` | today's messages from this feature reached the daily cap (lowered to Meta's messaging limit) |
| `mode_off` / `not_sendable` | the mode is Off; the lead was already sent or tried twice |

**Sending** goes through a **separate sender** (`callFollowups/sender.ts`). It writes the same rows the existing
WhatsApp send path writes (one `whatsapp_send_batches` row, one QUEUED `whatsapp_sends` row in the send log) and hands
the batch to the **same queue**. The existing worker sends the stored values through the same Meta sender, with Hard
stop, the 131049 cooldown and delivery tracking. The existing send path and the low-level sender are unchanged.
`interested_leads_sends` records who sent it, when, the copy and the listing. The old
`POST /api/interested-leads/leads/:id/send` runs the same checks (a `templateId` sent to it is ignored).

**Tags** now carry the industry id. After a rename, the contact-tag filter lists the industry once, under its new name,
and finds the old tags too; old tags keep the name they were written with.

**Shadow** judges the matched copy with the same checks (no send).

### Verifying Phase C

1. Run 0056 on a copy of the database; then run `down.sql` and 0056 again. Only the columns above appear and go.
2. With Review first and a test number, make an AI call that names a business or topic of a configured industry, a
   place and a budget. The lead shows the topic, the industry and the client of the call's agent. "WhatsApp" opens
   the modal with the copy and the first suggestion pre-selected, and the preview shows the photo link.
3. Try each block: no ticked line, a number on the opt-out list, the same template sent before, a not-approved
   template, no listing, outside hours, cap 1. Each shows its reason and nothing is queued.
4. Send one: WhatsApp's send log shows the message with the filled text; the lead shows the copy and who sent it.

## Decision flow (migration 0058)

Commit 9aaf184, migration **0058_interested_leads_declined_industry** (four nullable columns on `interested_leads`:
`whatsappDeclined`, `stopRequested`, `stopLine`, `statedBusiness`). Since then, without a migration: a verified stop
request also sets **Do not call** (switch on), STOP-type replies in **Tamil, Hindi and Kannada**, and the **confirmation
tick** for ticked consent lines. Two switches, both **off** by default:

- `INTERESTED_LEADS_STOP_AUTO_OPTOUT`: off = a verified stop request on the call is only flagged for a person; on =
  it goes on the opt-out list automatically **and the call's AI Call Customer is set to Do not call, which blocks AI
  calls and "Call again" for that customer** (see step 5).
- `INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES`: on = an *Opted out* row also sets an Active or Paused WhatsApp contact to
  Unsubscribed.

Only a stop request or a person's click puts a number on the opt-out list. **A plain "no" to WhatsApp never does**:
that lead is only dismissed, and a later call where the customer agrees makes a new lead.

### Figure 1: from a finished call to a lead

The checks run top to bottom; the first one that answers decides.

1. **Mode.** Mode Off: no calls are read and nothing is analysed. Review first and Shadow: calls are read and analysed
   (Shadow also records what Full auto would do). Replies and opt-outs on messages already sent are still checked even
   when Off.
2. **Entry.** AI call finished (completed, settled), with outcome *interested* or the call's insights show interest
   (never Not interested / Do not call / Wrong person).
   A call the voice agent marked Do not call never becomes a lead; that number is already on the do-not-call list.
3. **On the opt-out or do-not-call list?** Yes → no lead is made.
4. **Lead made, the AI reads the transcript.** Analysis fails (no transcript, an invalid answer, AI unreachable) →
   Needs review: "Analysis failed: …". Nothing is sent.
5. **Customer asked on the call not to be contacted, and the line is found in the transcript?** Yes → the switch
   `INTERESTED_LEADS_STOP_AUTO_OPTOUT`:
   - **off (default)** → Needs review: "Asked not to be contacted on the call: “…”. Confirm it with “Add to
     opt-out”." A person uses Add to opt-out.
   - **on** → the opt-out list (Opted out, the line goes in the note), lead Dismissed: "On the Interested leads opt-out
     list (Opted out)". Only if the lead has a WhatsApp number; otherwise it is only flagged.
     **And** the call's AI Call Customer (the customer the call was made for, else the same number in the call
     language's list) is set to **Do not call**, with or without a WhatsApp number: the same as a person's "Mark Do not
     call" — stage Do not call, pending follow-ups cancelled, the number on the do-not-call list for every language
     list, AI calls and "Call again" refused. Logged in this feature's change log and on the customer's timeline
     ("Set automatically by Interested leads: …"). The lead shows "Do not call set on the AI Call Customer".
     No AI Call Customer record for the call → nothing is set; the lead shows why. Already Do not call → nothing
     changes.
   - **Undo (admins only):** the lead's **Undo Do not call** lifts it again, only when this feature set it and nobody
     changed that customer since (a person's edit or stage change, another Do not call, a call). The stage it had
     before comes back (Queued / Calling come back as Not called); follow-ups that were cancelled are not restored. It
     is logged with who and when, in the change log and on the customer's timeline. A Do not call set by a person can't
     be undone this way.
   - **Required step for a person:** When a lead shows "Asked not to be contacted" without "Do not call set", a person
     must also click "Mark Do not call" on the call detail screen: with `INTERESTED_LEADS_STOP_AUTO_OPTOUT` off, or when
     the call has no AI Call Customer record, a stop request alone does not stop AI calls. (Voicecall Contacts → open
     the customer's call detail → **Mark Do not call**. It asks for confirmation and can't be undone there.)
   - If a write fails (the opt-out row or the Do not call), the lead stays in Needs review, flagged, and the change log
     says which one failed, so a person can do it by hand.
6. **Customer interested?** No → Not interested: "The analysis did not find clear interest".
   - **Stop said, but the line isn't in the transcript** (checked here, after "interested?") → Needs review: "The AI
     heard a request not to be contacted, but its quoted line is not in the transcript: check the call". A
     not-interested call stays Not interested.
   - **Note:** a not-interested call with an unconfirmed stop request is only protected by the voice side's
     `do_not_call` outcome. If the voice agent did not record Do not call, nothing in this feature flags or blocks that
     number.
7. **Customer said no to WhatsApp?** Yes → Dismissed: "Declined WhatsApp on the call". Never the opt-out list; a later
   call with consent makes a new lead.
8. **WhatsApp consent?** No → Needs review: "No clear WhatsApp consent on the call".
9. **Consent lines found in the transcript?** No → Needs review: "No consent evidence: the AI's quoted consent lines
   were not found in the transcript".
   - **A person's confirmation:** If the AI found no consent: a person may confirm it only if WhatsApp was offered, the
     customer didn't refuse and didn't ask to stop, by ticking lines that include at least one customer line, each
     checked word for word. If consent was found but its lines weren't: tick at least one customer line. **In both
     cases** the person must also tick "I confirm this line shows the customer agreed to WhatsApp"; Approve and Send
     stay disabled until then. The lines are saved with the lead and the change log records who ticked it, when, and
     the lines; the lead shows "Confirmed by <person>". A screen opened before this rule gets "This page is out of
     date: reload it, …". Logged (who, when) on Approve or Send.
10. **Confidence at or above the threshold (default 0.85)?** Yes → moved to WhatsApp Contacts with its tag. No → stays
    New; a person clicks Approve.
11. **Industry match.** Every lead except Not interested and Dismissed → industry match (figure 2); matching can move a
    New lead to Needs review.

### Figure 2: industry match

The contact record is never changed. A call that names a different industry sends the lead to Needs review instead of
tagging it.

1. Inputs: **Business on the AI Call Customer record** (e.g. "Real estate business") and the business the customer
   named on the call (e.g. "Actually I run a restaurant").
2. **Both point to industries, and different ones?** Yes → use the call's industry; Needs review: "Industry differs
   from contact record: …" (both values shown); not auto-tagged; the record is never changed. A person's Approve still
   tags it.
3. **AI Call Customer record matches an industry?** Yes → the record's industry.
4. **Business named on the call matches?** Yes → the call's industry (before the topic).
5. **Topic asked (with the AI's interest-field pick) matches?** Yes → the topic's industry.
6. No industry → company template, Needs review: "Industry not found (…): a company template was picked".
7. Industry found, but no approved template copy for this language → Needs review: "No approved template copy for X
   in this call's language: …".

A tie between two industries counts as no match at that step, so a vague call never overrides the record.

### Figure 3: the opt-out list (`interested_leads_suppressions`)

Adds a number:

- Person (admin or editor): Add to opt-out (reason Opted out or Do not contact).
- Person: Wrong lead (same opt-out list, reason Wrong lead; removes the "Interested" tag; counts as a false positive;
  never unsubscribes the contact).
- After this feature's message: a STOP-type reply (English, Tamil, Hindi or Kannada phrases; the "Stop / நிறுத்து" button counts; a bare "no" never does), Meta's opt-out error 131050, or the WhatsApp contact already
  Unsubscribed or Blocked. The note says which phrase matched.
- Stop request on the call (switch on, and the lead has a WhatsApp number; the switch also sets Do not call).
- **Never:** a plain "no" to WhatsApp.

Removes a number (removing restores nothing: dismissed leads stay dismissed, contacts are not changed back):

- Admin: Remove from opt-out (logged), on the lead or on the **Opt-outs** tab (migration 0059; works with no lead for
  the number). Both log the same "unsuppressed" event with the number masked.
- The one-time clean-up script `apps/api/scripts/il-remove-plain-no-optouts.ts`: a dry run by default, which lists
  the stop-type words found in each call; `--apply --as <admin email> --ids …` removes only the listed rows, re-checked,
  through the same logged Remove action.

What a listed number means:

- **Later calls:** no new lead is made for that number.
- **This feature's sends:** blocked (409), Approve refused; nothing reaches the sender.
- **AI calls:** The opt-out row itself does not affect AI calls or "Call again". But if
  `INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES` is on and the number has an Active or Paused WhatsApp contact, an *Opted out*
  row sets that contact to Unsubscribed, which puts the number on the do-not-call list and blocks AI calls and "Call
  again". Separately, a verified stop request with `INTERESTED_LEADS_STOP_AUTO_OPTOUT` on sets the AI Call Customer to
  Do not call (step 5), which blocks AI calls and "Call again" too.
- **WhatsApp Contacts:** bulk and scheduled sends are not blocked, unless the contact was set to Unsubscribed (the
  switch above).
- A call the voice agent marked Do not call never becomes a lead; that number is already on the do-not-call list.

### Plain-text copy

```text
INTERESTED LEADS DECISION FLOW (migration 0058, commit 9aaf184, + stop -> Do not call, multilingual
STOP replies, the confirmation tick)

FIGURE 1 - FROM A FINISHED CALL TO A LEAD (top to bottom; the first check that answers decides)

[Mode]
  Off            -> no calls are read, nothing is analysed
                    (replies and opt-outs on messages already sent are still checked)
  Review first / Shadow -> calls are read and analysed (Shadow also records what Full auto would do)
   |
[AI call finished (completed, settled), outcome "interested" or the call's insights show interest
 (never Not interested / Do not call / Wrong person)]
   |   (a call the voice agent marked Do not call never becomes a lead; that number is already
   |    on the do-not-call list)
   |
<On the opt-out or do-not-call list?> --yes--> No lead is made
   | no
[Lead made - the AI reads the transcript]
   |-- analysis fails (no transcript, invalid answer, AI unreachable)
   |      --> NEEDS REVIEW "Analysis failed: ..." (nothing is sent)
   |
<Customer asked on the call not to be contacted, line found in the transcript?>
   | yes --> switch INTERESTED_LEADS_STOP_AUTO_OPTOUT
   |           off (default) --> NEEDS REVIEW "Asked not to be contacted on the call: "...".
   |                             Confirm it with "Add to opt-out"." (a person uses Add to opt-out)
   |           on            --> OPT-OUT LIST (Opted out, line in the note), lead DISMISSED
   |                             "On the Interested leads opt-out list (Opted out)"
   |                             (only if the lead has a WhatsApp number; otherwise only flagged)
   |                         AND Do not call on the call's AI Call Customer (blocks AI calls and
   |                             "Call again"); no record -> nothing set, logged
   |                             UNDO (admins): only if this feature set it and nobody changed the
   |                             customer since; the earlier stage comes back; logged
   |         REQUIRED: when a lead shows "Asked not to be contacted" without "Do not call set", a
   |         person must also click "Mark Do not call" on the call detail screen: with the switch
   |         off, or no AI Call Customer record, a stop request alone does not stop AI calls.
   | no
<Customer interested?> --no--> NOT INTERESTED "The analysis did not find clear interest"
   | yes
<Stop said, but the line isn't in the transcript?>
   | yes --> NEEDS REVIEW "The AI heard a request not to be contacted, but its quoted line is
   |         not in the transcript: check the call"
   |         (a not-interested call stays Not interested; it is only protected by the voice
   |          side's do_not_call outcome)
   | no
<Customer said no to WhatsApp?> --yes--> DISMISSED "Declined WhatsApp on the call"
   |                                     never the opt-out list; a later call with consent
   |                                     makes a new lead
   | no
<WhatsApp consent?> --no--> NEEDS REVIEW "No clear WhatsApp consent on the call"
   | yes
<Consent lines found in the transcript?> --no--> NEEDS REVIEW "No consent evidence: the AI's quoted
   |                                             consent lines were not found in the transcript"
   |   A person's confirmation: if the AI found no consent, only if WhatsApp was offered, the
   |   customer didn't refuse and didn't ask to stop, by ticking lines that include at least one
   |   customer line, each checked word for word. If consent was found but its lines weren't: tick
   |   at least one customer line. In both cases also tick "I confirm this line shows the customer
   |   agreed to WhatsApp". Logged (who, when, the lines) on Approve or Send.
   | yes
<Confidence at or above the threshold (default 0.85)?>
   | yes --> moved to WhatsApp Contacts with its tag
   | no  --> stays NEW; a person clicks Approve
   |
[Every lead except Not interested and Dismissed --> industry match (figure 2);
 matching can move a New lead to Needs review]


FIGURE 2 - INDUSTRY MATCH (the contact record is never changed)

Inputs: Business on the AI Call Customer record  +  business the customer named on the call
   |
<Both point to industries, and different ones?>
   | yes --> use the call's industry; NEEDS REVIEW "Industry differs from contact record: ..."
   |         both values shown; not auto-tagged; record never changed
   | no
<AI Call Customer record matches an industry?> --yes--> the record's industry
   | no
<Business named on the call matches?> --yes--> the call's industry (before the topic)
   | no
<Topic asked (with the AI's interest-field pick) matches?> --yes--> the topic's industry
   | no
NEEDS REVIEW "Industry not found (...): a company template was picked"

Industry found, but no approved template copy for this language
   --> NEEDS REVIEW "No approved template copy for X in this call's language: ..."
A tie between two industries = no match at that step.


FIGURE 3 - THE OPT-OUT LIST (interested_leads_suppressions)

ADDS:
  - Person (admin or editor): Add to opt-out (reason Opted out or Do not contact)
  - Person: Wrong lead (same opt-out list, reason Wrong lead; removes the "Interested" tag;
    counts as a false positive; never unsubscribes the contact)
  - After this feature's message: a STOP-type reply (English, Tamil, Hindi or Kannada phrases;
    the "Stop / நிறுத்து" button counts; a bare "no" never does), Meta's opt-out error 131050, or
    the WhatsApp contact already Unsubscribed or Blocked
  - Stop request on the call (switch on, and the lead has a WhatsApp number)
  - NEVER: a plain "no" to WhatsApp
REMOVES (restores nothing):
  - Admin: Remove from opt-out (logged), on the lead or on the Opt-outs tab (0059; no lead needed)
  - One-time clean-up script (dry run first; listed rows only; re-checked; logged)
EFFECTS:
  - Later calls: no new lead for that number
  - This feature's sends: blocked (409), Approve refused
  - AI calls: the opt-out row itself does not affect AI calls or "Call again". But if
    INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES is on and the number has an Active or Paused WhatsApp
    contact, an Opted out row sets that contact to Unsubscribed, which puts the number on the
    do-not-call list and blocks AI calls and "Call again". Separately, a verified stop request
    with INTERESTED_LEADS_STOP_AUTO_OPTOUT on sets the AI Call Customer to Do not call.
  - WhatsApp Contacts: bulk and scheduled sends not blocked unless the contact became Unsubscribed
  - A call the voice agent marked Do not call never becomes a lead; that number is already on
    the do-not-call list.

SWITCHES (both off by default):
  INTERESTED_LEADS_STOP_AUTO_OPTOUT     off: a verified stop request is only flagged; on: opt-out list
                                        + Do not call on the AI Call Customer (AI calls and
                                        "Call again" blocked; admin undo)
  INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES  on: an Opted out row sets an Active/Paused WhatsApp contact
                                        to Unsubscribed
```

### STOP-type replies

A reply after this feature's message counts as a STOP only when it is short and contains one of the phrases in
`apps/api/src/domain/interestedLeads/optOutPhrases.ts`, as whole words (case and punctuation ignored):

- **English:** the pattern that was live before, unchanged (stop, unsubscribe, opt out, stop promotions, remove me,
  don't message / contact, no more messages). Replies up to 60 characters.
- **Tamil, Hindi, Kannada:** one list per language in its own script (`OPT_OUT_PHRASES_TA`, `OPT_OUT_PHRASES_HI`,
  `OPT_OUT_PHRASES_KN`), and the romanised spellings apart in `OPT_OUT_PHRASES_ROMANISED`, so any of them can be removed
  on its own. Replies up to 80 characters.
- **Never:** a bare "no" in any language (`PLAIN_NO_WORDS`: no, வேண்டாம், இல்லை, नहीं, नहीं चाहिए, ಬೇಡ, ಇಲ್ಲ and their
  romanised forms). A reply that is only that is just a reply.

The lists are waiting for a native speaker's review. The opt-out note records the phrase that matched and its language.

### Checking it end to end

`node apps/api/scripts/il-e2e-throwaway-db.mjs` (repo root, a local MySQL from `.env`) creates a throwaway database
`il_e2e_<random>` from the schema, runs `apps/api/test/interestedLeadsStopE2E.db.test.ts` against it (a verified stop
request with the switch on: flagged, opt-out row, Do not call, "Call again" refused, on the do-not-call list, the admin
undo restores the stage; and with the switch off: nothing written), then drops the database. In the normal test run
that file is skipped.

## Delete and the Opt-outs tab (migration 0059)

Migration **0059_interested_leads_soft_delete** adds two nullable columns to `interested_leads`: `deletedAt` and
`deletedByEmail`. Existing rows stay as they are (both empty). No index, no new environment variable. `down.sql` drops
the two columns: stop the API and worker first; deleted leads become visible again. Then remove the
`_prisma_migrations` row as its last comment says.

The changes are on the shared WhatsApp follow-ups page, so they work the same on every language view:
`/whatsapp-followups`, `/ta/whatsapp-followups`, `/hi/whatsapp-followups`, `/kn/whatsapp-followups`.

### Row actions

- **WhatsApp** and **Approve** stay on the row.
- The other actions are in the row's **…** menu: Add to opt-out, Remove from opt-out (when the number is listed),
  Wrong lead, Dismiss and Delete. Each shows only to the people and for the leads it did before. A row with no such
  action has no menu.
- Admins get a checkbox on each row (and one for the page) and a **Delete selected** bar. At most 50 leads at a time;
  once 50 are ticked the other boxes are disabled.

### Delete (admins only; editors don't see it and the API answers 403)

- **Soft delete only.** The row is never removed: it gets `deletedAt` and `deletedByEmail`. There is no hard delete
  and no purge.
- The dialog shows the contact name, the masked number and the status, and says: "Hides the lead from every list. The
  opt-out list, the WhatsApp contact and any AI call settings are not changed".
- **Refused** when the lead has any row in this feature's send log (`interested_leads_sends`: queued, sent, delivered,
  read, replied or failed). The reason names the latest send status, so the message history stays visible.
- **Hidden** from Leads, Needs review, All, Shadow decisions (the list and its counters), the Needs review / New
  counts, the false-positive counts and the page header's "has leads". Every other action on a deleted lead (send,
  preview, approve, dismiss, opt-out, wrong lead, undo Do not call, transcript) is refused with "This lead was deleted.
  An admin can restore it from the Deleted tab."
- **Not changed:** the opt-out row, the WhatsApp contact and its tags, the AI Call Customer, Do not call and its
  follow-ups. Nothing is cancelled.
- **Still counted:** the Shadow readiness count (days and decisions toward Full auto) and the Shadow daily cap. Those
  decisions were made. The Shadow screen and Settings say the count includes deleted leads. The opt-out rate is
  unchanged (a lead with a message can't be deleted).
- **The engine:** the row stays, so the same call never makes a new lead (the scan skips any call that has a lead,
  deleted or not). The analysis step skips deleted leads. A lead deleted while "Analysing" stays so until it is
  restored, and is analysed on the next pass after that.
- **An opt-out still applies** to a deleted lead: if its number is added to the opt-out list, the lead is closed
  (Dismissed) like any other.
- **Logged** in the event log: `lead_deleted` and `lead_restored`, with who, when, the status at the time and the
  number masked (`+91******0001`).

### Deleted tab and Restore (admins)

- The **Deleted** tab lists deleted leads for that language view, with who deleted them and when.
- **Restore** brings a lead back exactly as it was (its status is not changed).
- When the number is on the opt-out list, the page shows a warning: the lead stays Dismissed and nothing can be sent
  to it until the number is removed from the Opt-outs tab. Removing the number does not reopen the lead by itself.
  The restore is logged as usual.

### Opt-outs tab (admins)

- Lists `interested_leads_suppressions`, newest first. Shows the number **masked**, the reason (Opted out / Wrong
  lead / Do not contact), who added it ("Automatic" when added by an opt-out reply) and when. The reason can be
  filtered.
- **Details** shows the full number, the note and how many leads have that number (deleted ones included).
- **Remove from opt-out** is the same removal as on a lead, with the same "unsuppressed" log entry and the number
  masked. It works when no lead has the number. It restores nothing.
- The tab is the same on every language view; the list is not split by language.

### API (all admin only)

| Call | What it does |
| --- | --- |
| `POST /api/interested-leads/leads/:id/delete` | soft delete; 409 `has_sends` with the reason, 409 `already_deleted` |
| `POST /api/interested-leads/leads/:id/restore` | `{ restored, warning, onOptOutList, lead }` |
| `POST /api/interested-leads/leads/bulk-delete` | `{ ids }`, 1–50; one result per id |
| `GET /api/interested-leads/leads?tab=deleted` | the Deleted tab (403 for editors) |
| `GET /api/interested-leads/opt-outs` | masked list; `?reason=` |
| `GET /api/interested-leads/opt-outs/:id` | one row with the full number |
| `POST /api/interested-leads/opt-outs/:id/remove` | remove, logged as `unsuppressed` |

### Checking the migration

`node apps/api/scripts/il-0059-migration-check.mjs` (repo root, a local MySQL from `.env`) creates a throwaway database
`il_mig_<random>` as it is before 0059, then runs 0059 up, down and up again. After each step it checks with
`prisma migrate diff` that the database matches the schema exactly, and that a lead saved before 0059 survives every
step. Then it drops the database. The connection URL is never printed.

## Full auto (Phase D, migration 0061)

Full auto sends a qualified lead's WhatsApp follow-up **without a person's click**, only when every rule passes. It
runs in the worker's 15-second tick, only while the effective mode is Full auto and it is not paused. Code:
`apps/api/src/domain/interestedLeads/autoSend.ts`, with the decision in `autoRules.ts` and the review tab in
`autoReview.ts`.

### Safe by default

- **Mode:** still Off, as saved. Full auto can be chosen only with `INTERESTED_LEADS_FULL_AUTO_ENABLED=true`, after a
  long enough Shadow run (or an admin's **Turn ON anyway**, 0063), with the risks confirmed.
- **Test mode:** ON. Only the numbers on the test allowlist (at most 20) are sent. Any other lead that passes every
  rule is logged **Test mode: not sent** and stays New for a person to send.
- **Every industry's auto-send:** OFF. Full auto picks nothing until an admin switches an industry on, under
  WhatsApp follow-ups → Templates → the industry → **Auto-send**.
- **Auto daily cap:** 20.

### Which leads it picks

Leads in status New that are not deleted, have never been sent, belong to an industry with auto-send on, and were
analysed after Full auto was chosen (and within the last 24 hours). Leads already waiting for a person are never
picked. A lead with no industry stays in Needs review.

**One claim per lead.** The table `interested_leads_auto` is unique per lead and per call, so Full auto never sends a
lead twice, even with two workers or after a restart. A claim older than 10 minutes (the worker stopped mid-way) is
never sent again: its lead goes to Needs review, "Auto-send interrupted: check before sending".

### The rules (Shadow runs the same function)

Full auto and Shadow decide with the same function, `autoRules.decideForAuto`, so Shadow's "would send" is what Full
auto sends with test mode off. Checked in order; the first rule that fails decides.

1. **The lead:** the analysis worked, interested, WhatsApp consent, **consent evidence** (never sent without it),
   and confidence ≥ **0.85**. The saved threshold applies when it is higher; manual sends keep the saved threshold
   (minimum 0.7). Then a valid number and an allowed field.
2. **Extended rules:** a stop request on the call, a wrong lead, no industry, an industry conflict, the industry's
   auto-send switch, more than one listing that could fit, the mapping guard, and **any header that needs a
   parameter**. That last rule covers LOCATION, IMAGE, VIDEO and DOCUMENT, or a TEXT header with a variable, whether
   it comes from the copy, from Meta or from the WhatsApp template (0060). Such a template is **never** auto-sent; a
   static text header is fine.
3. **Every check a person's send has:** the opt-out and do-not-contact lists, an approved template copy, the same
   template already sent to the number by any feature, and every placeholder filled.
4. **Timing (it waits, it is not rejected):** the sending hours, the auto daily cap, the total daily cap (manual and
   auto together, never above WhatsApp's limit) and the random gap.

A failure in steps 1–3 moves the lead to **Needs review** with the reason "Full auto: …". It is never sent by Full
auto, but a person can still send it. Two exceptions keep the lead in **New** instead, for a person to decide: its industry's
auto-send switch was turned off while it waited, or the wait ran too long (the lead was analysed more than 36 hours
ago, or before Full auto was last chosen). The Auto-sent tab shows each with its reason; the CSV's `code` column
reads `industry_auto_off` or `expired`. A lead a person sent, dismissed or deleted while it waited is left alone. A lead that would be sent is checked once more with **Meta asked right
then**. Full auto sends at most one message per tick, through the same separate sender as a person's send
(`callFollowups/sender.ts`, into the existing WhatsApp queue). It is logged with `via = auto`, `sentVia = auto` and
an `auto_sent` event, with the number masked.

**Retries:**
- When the queue refuses the message, Full auto retries **once**, a minute later.
- When Meta fails a message that reached it, Full auto never retries.

### Auto-pause

Checked every tick before anything is sent:

| Trigger | Pauses when |
| --- | --- |
| Opt-outs | At least **30** auto messages in 24 h (since the last resume), and the share that opted out is above the setting (default 3 %). Opt-outs include an "Add to opt-out" from the Auto-sent tab. |
| Failures | The last N auto messages (default 3) all failed. |
| Template | A copy of an auto industry is no longer approved in Meta. All of them are re-checked every 15 minutes, and each send is checked right before it goes. |
| Quality | WhatsApp's quality rating is **YELLOW or RED**. It is read with the existing `services/whatsapp.ts` `getPhoneNumberInfo` call (unchanged) and cached 5 minutes. If it can't be read (an error, no rating, UNKNOWN), Full auto sends nothing and **does not pause**. |

A pause:
- cancels only Full auto's messages still waiting in the queue; those leads go to Needs review;
- leaves untouched a person's sends, bulk sends and AI call follow-ups, and a message already being sent;
- shows a red banner and is logged (`auto_paused`).

Only an admin resumes it (logged `auto_resumed`). The pause counts restart from the resume. An admin can also pause
by hand. **Stop all now** is unchanged: it sets the mode back to Review first and cancels every waiting message of
the feature. Full auto also reads the mode and the pause again right before it queues a message, and once more right
after: a stop or pause pressed in between means the message is not queued, or is cancelled while it still waits. Its
lead goes to Needs review, "Not sent: Full auto was stopped".

**The manual button's verdict.** Full auto uses the same check as a person's WhatsApp button (`evaluate`). Anything
that button would refuse, other than the sending hours and today's cap (Full auto waits for those), sends the lead to
Needs review with the button's own reason (`send_blocked`).

### Auto-sent tab (admins and editors)

The Auto-sent tab shows every lead Full auto picked:

- **When it was picked, and the contact.** The number is masked unless you are an admin, in the list and in the CSV.
- **What Full auto did, and why:**
  - **Sent**
  - **Test mode: not sent**
  - **Held for review**, with the rule
  - **Waiting**, and until when
  - **Failed**
  - **Interrupted**
- **The industry, template and listing, and the confidence against the threshold.**
- **The message result.**

On a sent row, mark the outcome:
- **Good**;
- **Wrong lead**: the existing false-positive flag, and the number goes on the opt-out list;
- **Add to opt-out**.

Above the list:
- today's counters;
- warnings when Full auto is paused;
- a warning when 5 % or more of the auto-sent leads were marked Wrong lead (once 10 were sent);
- a warning when the opt-outs in 24 h reach half the pause threshold.

Use **Export CSV** to download the list.

### API (Phase D)

| Route | Who | |
| --- | --- | --- |
| `PUT /api/interested-leads/auto/settings` | admin | `{ autoDailyCap?, testMode?, confirmTestModeOff?, testAllowlist? }`. Turning test mode off needs `confirmTestModeOff: true`. The allowlist must be valid WhatsApp numbers, at most 20, and is logged masked. |
| `POST /api/interested-leads/auto/pause`, `/auto/resume` | admin | Pause by hand (`{ reason? }`) / resume. |
| `GET /api/interested-leads/auto`, `/auto.csv` | admin, editor | `?state=&from=&to=`, newest first. |
| `POST /api/interested-leads/auto/:id/feedback` | admin, editor | `{ feedback: good \| wrong_lead \| opted_out }`, sent rows only. |
| `PATCH /api/call-followups/industries/:id` | admin | Now also takes `{ autoSend }` (logged). |

### Migration 0061

`0061_interested_leads_full_auto` is additive only:
- **`interested_leads_settings`:** eight columns (pause, test mode, allowlist, auto cap, `autoFromAt`,
  `nextAutoSendAt`), with test mode **on** and the cap **20** by default;
- **`followup_industries.autoSend`:** default **false**;
- **a new table, `interested_leads_auto`:** no foreign keys.

To check it on a throwaway database, run `node apps/api/scripts/il-0061-migration-check.mjs`. It runs up, down and up
again, compares the result with the schema each time, checks the safe defaults, and then drops the database. To undo
it: stop the API and worker, deploy the code from before 0061, then run
`prisma/migrations/0061_interested_leads_full_auto/down.sql`.

### Turning it on safely (checklist)

1. **Deploy and apply migration 0061** (`npm run prisma:deploy`). Nothing changes yet: the mode is as it was, test
   mode is on and every industry is off.
2. **Set the server flag.** Set `INTERESTED_LEADS_FULL_AUTO_ENABLED=true` in the server's `.env`, then restart the
   API and the worker.
3. **Choose Full auto.** Once Shadow has run `FULL_AUTO_MIN_DAYS` days or made `FULL_AUTO_MIN_DECISIONS` decisions,
   click **Full auto** in Settings → Interested leads, then confirm the risks. The change log shows the mode change.
4. **Set up test mode.** Keep test mode **on**. Put only your own test numbers on the allowlist, then save.
5. **Switch on one industry.** On WhatsApp follow-ups → Templates, open **one** industry and tick **Auto-send**.
   Set the auto daily cap to **20** or lower.
6. **Watch the Auto-sent tab.** Allowlisted leads show **Sent**; others show **Test mode: not sent** and stay New
   for a person. Rows **Held for review** give the rule. Mark each sent one Good, Wrong lead or Add to opt-out.
7. **Pause, resume and stop.**
   - **Pause Full auto** (Settings) stops it and cancels only its waiting messages; **Resume** restarts it.
   - **Stop all now** sets the mode back to Review first and cancels every waiting message.
   - An automatic pause shows its reason in the red banner.
8. **Turn test mode off only after a clean run.** Wait until every allowlisted send looked right, with no Wrong lead
   and no unexpected Held for review. Then untick test mode and confirm. Watch the Auto-sent tab and the pause banner
   closely for the first days. Add more industries one at a time.

## Follow-ups by industry and Email (migration 0063)

One set of rules for both channels; each channel has its own template, status, schedule and Auto button. The code:
`callFollowups/industry.ts` (is the industry clear, the AI comment), `manualCheck.ts` (a person's choice),
`schedule.ts` (WhatsApp, several leads) and `emailFollowups/` (Email).

### Is the industry clear?

The call analysis also gives how sure it is of the industry (`industry_confidence`) and a short summary of the call.
The industry is **clear** only when the customer named the business or their words match the industry, nothing
disagrees (the saved contact, the business named, the AI's pick), and the confidence is at least **0.85**. Anything else
is **Manual Check**. Two comments are saved on the lead: **AI** (the industry and why, or what is unclear and "Please
check the audio.") and **Call** (the summary).

**Manual Check** is never sent by anything: not by Auto, Send selected or Schedule selected. A person opens the lead,
listens to the recording, chooses the industry or **Generic**, saves, then sends. The choice is saved once and counts
for WhatsApp and Email; the AI never changes it again, and Auto never sends that lead. The one exception is the
[default message](#the-default-message-migration-0065) for unclear industries, OFF until an admin turns it on.

### Templates

- The industry's own approved template, else **Generic** (a WhatsApp copy of kind "company"; the email template with no
  industry). The dropdown marks an industry without its own as "(uses Generic)".
- The last approved Generic WhatsApp copy of a language can't be deleted, and the Generic email template can't be
  removed.
- A new industry: add it under WhatsApp follow-ups → Templates, then add its template copy. While Meta has not approved
  it, your own sends use the default message; the worker looks again and the new one is used as soon as it is approved.
- Email: Email follow-ups → Templates. An admin picks a template from Email Templates and approves it. A later change to
  that template needs a new approval; until then it is not used.

### Sending

| | WhatsApp | Email |
| --- | --- | --- |
| Manual, Send selected (≤ 200) | One at a time with the random gap; only inside the sending hours | The existing email queue, at any hour |
| Schedule (≤ 60 days ahead) | The time must be inside the sending hours | Any time |
| Auto ON | Mode Full auto | `emailAutoEnabled` |
| Auto OFF | Mode Review first | New follow-ups wait for a person |
| Auto needs | The industry's auto switch, a clear industry, every Full auto rule | The industry's email switch, a clear industry, the customer's "yes" on the call, the **saved** address, not unsubscribed, allowed domain, the sending hours, its daily cap |
| Starts | OFF, test mode ON | OFF, test mode ON |

Every rule is checked again right before each message. A scheduled one that a rule refuses, or that is more than 36 hours
late, goes back to a person with the reason. A cancelled one is never sent by Auto. Automatic email turns itself OFF
after 3 failures in a row. Not-interested calls get no follow-up on either channel.

With WhatsApp Off, calls are still read while automatic email is ON. Sending an email adds the customer to Email Contacts
when the address is not there yet, so a schedule to "all contacts" includes them later.

### The default message (migration 0065)

Templates tab of each page → **Default message**, per call language. WhatsApp: one of the Generic copies Meta has approved
(Meta is asked when it is picked). Email: the Generic email template, approved by an admin. Two options per channel, for
every language, both **OFF** at first. The code: `callFollowups/defaults.ts`.

| Auto is ON and | Option ON, default set | Option OFF | No default, or its approval lost |
| --- | --- | --- | --- |
| The industry has its own approved template | Its own template | Its own template | Its own template |
| The industry's template is missing or not approved (its auto switch is on) | The default message | Manual Check: "Default message is OFF" | Manual Check: "No default message set" |
| The industry is unclear (no industry switch counts) | The default message | Manual Check | Manual Check |

- An option counts for calls read after it was turned ON, never for older ones. ON asks first; every change is logged.
- Never for: a failed analysis, not interested, "don't contact me", an opt-out, no "yes" on the call, no saved email,
  outside the sending hours, over the daily limit. Test mode and its list still apply. Each is checked again before sending.
- An unclear lead stays in Manual Check until the default goes out, so a person can choose the industry first; then it is
  theirs and Auto leaves it alone.
- When Meta withdraws an industry template, Full auto pauses as before, unless the first option is ON and a default is
  ready: then the default is sent and Full auto goes on.
- The row and the Timeline say "Default message, industry template missing" or "…, industry unclear", also when it failed.
- Your own sends: the default is pre-selected when the industry has no template, and you can pick another one.

Apply migration 0065 **before** restarting the API and the worker (`down.sql` beside it removes it again).

### The same switches on the Voicecall Contact page

Voicecall Contact (every call language's page) → **Auto WhatsApp** (light green when ON) and **Auto Email** (light red
when ON), on the right of the "Stopped: …" banner, or alone in that place when there is no banner. They are the channel's
own settings from the follow-ups pages, for every customer and all call languages (the tooltip says so). Each shows ON or
OFF and the test mode. Turning one ON asks first and warns about the test mode; OFF needs no question. Admins change them,
editors only see them. They are no longer in the Call detail.

Auto WhatsApp OFF always means Review first. When it is turned ON from Off or Shadow, the question says that turning it
OFF later does not go back to that mode.

- **Automatic email also needs the customer's "yes" on the call.** Today that is the WhatsApp "yes" (the agent asks to
  send the details on WhatsApp). Without it the email is in Manual Check; a person can still send it.
- **Timeline.** Each automatic message is shown as queued, sent (with the template) or not sent (with the reason).
- **One WhatsApp per call.** When Auto sends, the customer's WhatsApp drafts in Send Queue → AI Call follow-ups are
  cancelled and can't be approved; a draft the same call makes later is cancelled on the next tick (15 s). If a person
  approved the draft first, Auto does not send and the lead goes to Needs review. "Call again" drafts are not touched, and
  a WhatsApp follow-up an admin adds by hand after the automatic message stays.

### Applying it

Apply migration 0063 **before** restarting the API and the worker. `down.sql` beside it removes it again (the new columns'
and tables' data is lost; leads, settings and industries stay).
