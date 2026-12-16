import { Link } from "react-router-dom";
import { useAuth } from "../../../lib/auth";
import { GOOGLE_INSIGHTS_PATH, useGoogleInsights } from "../../../lib/googleAdsInsights";

// The "Insights" card on the Google Ads page (ENABLE_GOOGLE_ADS_INSIGHTS, admins): the same card as on the Meta Ads page.
// Switch off, or not an admin: renders nothing.
export function GoogleInsightsLink() {
  const { user } = useAuth();
  const insights = useGoogleInsights(user?.role === "ADMIN");
  if (!insights.enabled) return null;
  return (
    <div className="card mb-4 flex flex-wrap items-center justify-between gap-3">
      <div>
        <div className="font-semibold text-ink">Insights</div>
        <div className="text-sm text-slate-550">Spend, impressions, clicks and conversions over time, by device, location and keyword, for every campaign and ad group. Read-only.</div>
      </div>
      <Link to={GOOGLE_INSIGHTS_PATH} className="btn-primary h-9 px-4 text-sm">
        Open Insights
      </Link>
    </div>
  );
}
