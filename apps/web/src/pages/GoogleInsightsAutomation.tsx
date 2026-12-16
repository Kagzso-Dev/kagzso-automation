import { GoogleInsightsGate } from "../components/automation/googleAds/GoogleInsightsPage";

// Google Ads → Insights (ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS + ENABLE_GOOGLE_ADS_INSIGHTS): read-only charts.
// Any switch off / not an admin → Dashboard.
export function GoogleInsightsAutomationPage() {
  return <GoogleInsightsGate />;
}
