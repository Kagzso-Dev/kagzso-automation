# Meta Ads → Insights

Read-only charts for the Meta ad account, opened from the **Meta Ads** page (**Open Insights**) at
`/automation/meta-ads/insights`. Admins only.

## What it shows

- **KPI tiles:** spend, impressions, reach, clicks, CTR, conversations, cost per conversation, and WhatsApp chats from ads. Amounts are in the ad account's currency.
- **Daily line charts:** spend, impressions and clicks.
- **Funnel:** impressions → link clicks → conversations started.
- **Bar charts:** by age and gender, region, placement and device. Each chart loads on its own, so one failing chart doesn't affect the others.
- **Table:** every campaign, ad set and ad in the account, including ones made in Ads Manager. It shows status, Meta's review feedback, created and end dates, and the numbers for the chosen range. At the Ads level there is also a **WhatsApp** column.
- **Date ranges:** Today, 7 days, 30 days (Meta's presets in the account's time zone; 7 and 30 days don't include today), or Custom (up to 90 days).
- **Charts** on any row narrows all charts to that campaign, ad set or ad.

"Conversations" are Meta's *messaging conversations started* (7-day attribution). Cost per conversation is spend ÷ conversations.

The **WhatsApp** column counts people who messaged us by tapping a Click-to-WhatsApp ad. Meta tags their first message with the ad, and the existing webhook already stores that message. The count is read from `whatsapp_inbound_messages.raw`. It shows counts only; names and numbers stay in the WhatsApp Inbox. **0 is expected until someone messages through an ad.**

## Turning it on

1. Make sure these are already working: `ENABLE_AUTOMATION=true`, `ENABLE_META_ADS_PAGE=true`, `META_ADS_ACCESS_TOKEN` and `META_AD_ACCOUNT_ID`. The token only needs `ads_read`.
2. Add this to `.env`:
   ```
   ENABLE_META_INSIGHTS=true
   ```
3. Restart the API (on the server, `pm2 restart kagzso_orchestrator`).
4. Open **Meta Ads** and check that the **Insights** box appears. Click **Open Insights**.

No migration and no new keys are needed.

## Turning it off

Set `ENABLE_META_INSIGHTS=false` (or remove the line) and restart the API. The Insights box disappears from the Meta Ads page, the address goes to the Dashboard, and every `/api/automation/meta-insights` endpoint answers 404. Nothing else changes, and nothing needs cleaning up because nothing is stored.

## Safety

- **GET only.** Only GET requests go to Meta. Nothing is created, changed, paused, resumed or deleted. Pause, Resume and Create ad stay on the Meta Ads page, unchanged.
- **Token.**
  - It is sent in the request header only. It is never put in a URL, sent to the browser, or written to logs.
  - Meta's `paging.next` link can contain a token, so it is never followed; the `after` cursor is used instead.
- **Cache and rate limits.**
  - Answers are kept on the server for **10 minutes**.
  - **Refresh** reads Meta again, at most once a minute per view.
  - If Meta is busy or rate-limited, the last answer is shown with "Meta is busy, so this shows data read at …".
  - No more than 2 requests go to Meta at a time.
- **Expired token.** The page says "Meta rejected the access token…" and where to put a new one.

## Checking the numbers

Pick the same range in Ads Manager and here, and compare spend, impressions and clicks. Small differences can
appear for today's figures because Meta updates them during the day.

## Files

- **API:** `config/metaInsights.ts`, `domain/automation/metaInsightsRules.ts`, `domain/automation/metaInsightsWhatsApp.ts`, `services/automation/metaInsights.ts`, `http/routes/metaInsights.ts`
- **Web:** `lib/metaInsights.ts`, `components/automation/metaInsights/*`, `pages/MetaInsightsAutomation.tsx`
- **Tests:** `apps/api/test/metaInsightsHttp.test.ts`, `apps/api/test/metaInsightsRules.test.ts`, `apps/web/test/metaInsightsPage.test.tsx`
