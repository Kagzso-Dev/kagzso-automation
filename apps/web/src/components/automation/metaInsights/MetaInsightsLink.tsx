import { Link } from "react-router-dom";
import { useAuth } from "../../../lib/auth";
import { META_INSIGHTS_PATH, useMetaInsights } from "../../../lib/metaInsights";

// The "Insights" entry on the Meta Ads page (ENABLE_META_INSIGHTS, admins). Switch off, or not an admin: renders
// nothing — the Meta Ads page looks exactly as before.
export function MetaInsightsLink() {
  const { user } = useAuth();
  const insights = useMetaInsights(user?.role === "ADMIN");
  if (!insights.enabled) return null;
  return (
    <div className="card mb-4 flex flex-wrap items-center justify-between gap-3">
      <div>
        <div className="font-semibold text-ink">Insights</div>
        <div className="text-sm text-slate-550">Spend, reach, clicks and conversations over time, by age, gender, region, placement and device, for every campaign, ad set and ad. Read-only.</div>
      </div>
      <Link to={META_INSIGHTS_PATH} className="btn-primary h-9 px-4 text-sm">
        Open Insights
      </Link>
    </div>
  );
}
