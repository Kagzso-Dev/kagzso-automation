import { GoogleAdsGate } from "../components/automation/googleAds/GoogleAdsPage";

// Google Ads (ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS): Search campaigns. Flag off / not an admin → Dashboard.
export function GoogleAdsAutomationPage() {
  return <GoogleAdsGate />;
}
