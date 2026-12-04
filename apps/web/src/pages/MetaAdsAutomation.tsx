import { MetaAdsGate } from "../components/automation/metaAds/MetaAdsPage";

// Meta Ads (ENABLE_AUTOMATION + ENABLE_META_ADS_PAGE): Facebook + Instagram ads. Flag off / not an admin → Dashboard.
export function MetaAdsAutomationPage() {
  return <MetaAdsGate />;
}
