import { MetaInsightsGate } from "../components/automation/metaInsights/MetaInsightsPage";

// Meta Ads → Insights (ENABLE_AUTOMATION + ENABLE_META_ADS_PAGE + ENABLE_META_INSIGHTS): read-only charts.
// Any switch off / not an admin → Dashboard.
export function MetaInsightsAutomationPage() {
  return <MetaInsightsGate />;
}
