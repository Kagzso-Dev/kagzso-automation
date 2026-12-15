import { useState } from "react";
import { Navigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../../lib/api";
import { useAuth } from "../../../lib/auth";
import { useAutomationState } from "../../../lib/automation";
import { GOOGLE_ADS_API, money, useGoogleAds, type GoogleAdsConfig, type GoogleCampaign } from "../../../lib/googleAds";
import { fullNumber } from "../../../lib/numberFormat";
import { useConfirm } from "../../confirm";
import { PageHeader, ROW_ACTIONS_CELL, TABLE_ROW } from "../../PageHeader";
import { Badge, EmptyState, ErrorNote, SkeletonCards, Spinner, Table, type BadgeTone } from "../../ui";
import { BrandIcon } from "../BrandIcons";
import { GoogleAdsHistory } from "./GoogleAdsHistory";
import { GoogleAdsWizard } from "./GoogleAdsWizard";
import { GoogleInsightsSection } from "./GoogleInsightsSection";

// The "Google Ads" page (ENABLE_AUTOMATION + ENABLE_GOOGLE_ADS, admins): the account's campaigns with last-30-day spend
// and results, Pause / Resume, "Create ad" (one Search campaign, everything paused, required end date) and an Ads
// section. With ENABLE_GOOGLE_ADS_INSIGHTS also a read-only Insights section on top. Flag off, or not an admin: the
// address goes to the Dashboard.

/** The route element: waits for both switches, then the page — or the Dashboard. */
export function GoogleAdsGate() {
  const { user } = useAuth();
  const flag = useAutomationState();
  const admin = user?.role === "ADMIN";
  const g = useGoogleAds(!!flag.config && admin);
  if (flag.loading || g.loading) return <Spinner />;
  if (!flag.config || !admin || !g.config) return <Navigate to="/" replace />;
  return <GoogleAdsPage config={g.config} />;
}

const STATE_TONE: Record<GoogleCampaign["state"], BadgeTone> = { active: "ok", paused: "warn", ended: "neutral", other: "accent" };
const count = (v: number | null) => (v === null ? "—" : fullNumber.format(v));
const CHANNEL: Record<string, string> = { SEARCH: "Search", PERFORMANCE_MAX: "Performance Max", DISPLAY: "Display", VIDEO: "Video", SHOPPING: "Shopping", DEMAND_GEN: "Demand Gen" };

export function GoogleAdsPage({ config }: { config: GoogleAdsConfig }) {
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [wizard, setWizard] = useState(false);
  const [insightsRefresh, setInsightsRefresh] = useState(0);
  const list = useQuery({
    queryKey: ["automation", "google-ads", "campaigns"],
    queryFn: () => api<{ campaigns: GoogleCampaign[]; metricsError: string | null; currency: string | null }>(`${GOOGLE_ADS_API}/campaigns`),
    staleTime: 60_000,
  });
  const act = useMutation({
    mutationFn: ({ c, action }: { c: GoogleCampaign; action: "pause" | "resume" }) =>
      api(`${GOOGLE_ADS_API}/campaigns/${encodeURIComponent(c.id)}/${action}`, { method: "POST", json: { name: c.name }, notify: action === "pause" ? "Campaign paused" : "Campaign resumed" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["automation", "google-ads", "campaigns"] }),
  });
  const run = async (c: GoogleCampaign, action: "pause" | "resume") => {
    const ok = await confirm(
      action === "pause"
        ? { title: `Pause “${c.name}”?`, body: "Its ads stop showing until you resume it.", confirmText: "Pause" }
        : { title: `Resume “${c.name}”?`, body: "It can start showing ads and spending its budget right away.", confirmText: "Resume", tone: "danger" },
    );
    if (ok) act.mutate({ c, action });
  };
  const connected = !!list.data;
  const currency = list.data?.currency ?? null;
  const campaigns = list.data?.campaigns ?? [];

  return (
    <div>
      <PageHeader
        title="Google Ads"
        logo={<BrandIcon brand="google" size={26} />}
        subtitle="Google Search campaigns through the Google Ads API. Everything is created paused, with an end date; nothing spends until you publish."
        primaryAction={{ label: "Create ad", onClick: () => setWizard(true), disabled: !connected, title: connected ? "Create a Search campaign and ad (paused)" : "Connect Google Ads first" }}
        secondaryActions={[
          {
            label: "Refresh",
            onClick: () => {
              void qc.invalidateQueries({ queryKey: ["automation", "google-ads"] });
              setInsightsRefresh((n) => n + 1); // the Insights section, when it's on
            },
            title: "Load campaigns again",
          },
        ]}
      />

      <GoogleInsightsSection refreshSignal={insightsRefresh} />

      <section aria-labelledby="google-ads-campaigns">
        <h2 id="google-ads-campaigns" className="mb-3 text-base font-semibold text-ink">
          Campaigns <span className="text-sm font-normal text-slate-550">· spend and results for the last 30 days</span>
        </h2>
        {list.isLoading ? (
          <SkeletonCards count={4} />
        ) : list.error ? (
          <EmptyState icon="campaigns" title="Google Ads isn't reachable">
            {list.error instanceof Error ? list.error.message : "Check the connection."}
          </EmptyState>
        ) : campaigns.length === 0 ? (
          <EmptyState icon="campaigns" title="No campaigns yet">
            Use “Create ad” to start one. It is created paused, without spending anything.
          </EmptyState>
        ) : (
          <>
            {list.data?.metricsError ? (
              <div className="mb-3 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-sm text-ink">Spend and results unavailable: {list.data.metricsError}</div>
            ) : null}
            {act.error ? (
              <div className="mb-3">
                <ErrorNote error={act.error} />
              </div>
            ) : null}
            <Table head={["Campaign", "Status", "Type", "Daily budget", "Ends", "Spend", "Impressions", "Clicks", "Conversions", ""]}>
              {campaigns.map((c) => (
                <tr key={c.id} className={TABLE_ROW}>
                  <td className="px-4 py-2.5">
                    <div className="font-medium text-ink">{c.name}</div>
                    <div className="font-mono text-xs text-slate-500">{c.id}</div>
                  </td>
                  <td className="px-4 py-2.5">
                    <Badge tone={STATE_TONE[c.state]}>{c.status}</Badge>
                  </td>
                  <td className="px-4 py-2.5 text-xs">{CHANNEL[c.channel ?? ""] ?? c.channel ?? "—"}</td>
                  <td className="px-4 py-2.5 font-mono text-xs">{c.dailyBudget === null ? "—" : money(c.dailyBudget, c.currency ?? currency)}</td>
                  <td className="px-4 py-2.5 font-mono text-xs">{c.endDate ?? "no end date"}</td>
                  <td className="px-4 py-2.5 font-mono text-xs">{c.spend === null ? "—" : money(c.spend, c.currency ?? currency)}</td>
                  <td className="px-4 py-2.5 font-mono text-xs">{count(c.impressions)}</td>
                  <td className="px-4 py-2.5 font-mono text-xs">{count(c.clicks)}</td>
                  <td className="px-4 py-2.5 font-mono text-xs">{count(c.conversions)}</td>
                  <td className={ROW_ACTIONS_CELL}>
                    {c.canPause ? (
                      <button type="button" className="btn-ghost h-8 px-3 text-xs" disabled={act.isPending} onClick={() => void run(c, "pause")}>
                        Pause
                      </button>
                    ) : c.canResume ? (
                      <button type="button" className="btn-ghost h-8 px-3 text-xs" disabled={act.isPending} onClick={() => void run(c, "resume")}>
                        Resume
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </Table>
          </>
        )}
      </section>

      {connected && (
        <section className="mt-6" aria-labelledby="google-ads-ads">
          <h2 id="google-ads-ads" className="mb-3 text-base font-semibold text-ink">
            Ads <span className="text-sm font-normal text-slate-550">· created on this page, with Google's policy review</span>
          </h2>
          <GoogleAdsHistory />
        </section>
      )}

      {wizard && <GoogleAdsWizard config={config} currency={currency} onClose={() => setWizard(false)} />}
    </div>
  );
}
