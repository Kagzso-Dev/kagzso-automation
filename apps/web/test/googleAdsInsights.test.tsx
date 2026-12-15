import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { api } from "../src/lib/api";
import { sortEntities, type Entity } from "../src/lib/googleAdsInsights";
import { GoogleAdsAutomationPage } from "../src/pages/GoogleAdsAutomation";

// Google Ads → Insights, the section on the Google Ads page (ENABLE_GOOGLE_ADS_INSIGHTS, admins). READ-ONLY.
//   - switch off (404): no section; Campaigns and Ads as before
//   - on: KPIs, daily charts, a table that sorts on every column; a campaign narrows the numbers
//   - no data → the "create and publish an ad" message; a Google problem → its message, once
//   - the page's Refresh reloads campaigns and insights; only GET requests

const s = vi.hoisted(() => ({ insights: true, delivery: true, error: null as string | null }));
const T = { spend: 125.5, impressions: 900, clicks: 30, ctr: 3.33, cpc: 4.18, conversions: 2, costPerConversion: 62.75, conversionRate: 6.67 };
const FRESH = { cachedAt: "2026-12-15T05:30:00.000Z", stale: false, staleReason: null };
const I = "/api/automation/google-ads/insights";
const row = (id: string, name: string, metrics: typeof T | null, level = "campaign") => ({
  id, level, name, status: "PAUSED", effectiveStatus: "PAUSED", reviewState: "paused", feedback: [], issues: [], createdTime: null, endTime: null,
  campaignId: null, campaignName: null, adsetId: null, adsetName: null, metrics,
});

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: "ADMIN", email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string) => {
      const [p, qs] = path.split("?");
      const q = new URLSearchParams(qs);
      if (p === "/api/automation/config") return { enabled: true, linkedin: {}, instagram: {} };
      if (p === "/api/automation/google-ads/config")
        return { enabled: true, languages: [], matchTypes: [], rsa: {}, keywords: {}, warnDaily: {}, credentialSettings: false };
      if (p === "/api/automation/google-ads/campaigns") return { metricsError: null, currency: "INR", campaigns: [] };
      if (p === "/api/automation/google-ads") return { total: 0, page: 1, pageSize: 20, liveError: null, items: [] };
      if (p === `${I}/config`) {
        if (!s.insights) throw new real.ApiError(404, "Google Ads Insights not found");
        return { enabled: true, maxRangeDays: 90, cacheMinutes: 10 };
      }
      if (p === I) {
        if (s.error) throw new real.ApiError(409, s.error);
        if (q.get("level") === "account")
          return {
            ...FRESH,
            account: { id: "1234567890", name: "Kagzso", currency: "INR", timezone: "Asia/Calcutta", status: "ENABLED", testAccount: false },
            range: { key: q.get("range"), label: "Last 30 days (not today)", since: "2026-12-01", until: "2026-12-02" },
            scopeId: q.get("campaignId"),
            totals: s.delivery ? T : null,
            daily: s.delivery ? [{ date: "2026-12-01", metrics: T }, { date: "2026-12-02", metrics: T }] : [],
          };
        return {
          ...FRESH,
          level: q.get("level"),
          truncated: false,
          metricsError: null,
          entities: q.get("level") === "ad" ? [row("444", "AI calls ad", T, "ad")] : [row("1", "Alpha", { ...T, spend: 10, clicks: 99 }), row("2", "Beta", { ...T, spend: 115.5, clicks: 5 }), row("3", "Gamma", null)],
        };
      }
      throw new Error(`unexpected API call: ${path}`);
    }),
  };
});

async function open() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={["/automation/google-ads"]}>
            <Routes>
              <Route path="/automation/google-ads" element={<GoogleAdsAutomationPage />} />
            </Routes>
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  await screen.findByText("No campaigns yet");
}
const section = () => screen.findByRole("region", { name: /^Insights/ });
const insightCalls = () => vi.mocked(api).mock.calls.map(([p]) => p).filter((p) => p.startsWith(`${I}?`));
const names = (el: HTMLElement) => within(el).getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell")[0]!.firstElementChild!.textContent);

beforeEach(() => {
  Object.assign(s, { insights: true, delivery: true, error: null });
  vi.mocked(api).mockClear();
});
afterEach(cleanup);

it("switch off: no section, the page as before, no insights request", async () => {
  s.insights = false;
  await open();
  expect(screen.queryByRole("heading", { name: /Insights/ })).toBeNull();
  expect(screen.getByRole("heading", { name: /^Campaigns/ })).toBeTruthy();
  expect(insightCalls()).toEqual([]);
});

describe("switch on", () => {
  it("KPIs, charts and the table, above Campaigns", async () => {
    await open();
    const el = await section();
    await within(el).findByText("Cost / conv.", { selector: ".label" });
    for (const label of ["Spend", "Impressions", "Clicks", "CTR", "CPC", "Conversions", "Cost / conv.", "Conv. rate"]) expect(within(el).getByText(label, { selector: ".label" })).toBeTruthy();
    for (const value of ["₹125.50", "900", "3.33%", "₹4.18", "₹62.75", "6.67%"]) expect(within(el).getByText(value, { selector: ".metric-value" })).toBeTruthy();
    expect(within(el).getByText("Daily spend")).toBeTruthy();
    const campaigns = screen.getByRole("heading", { name: /^Campaigns/ });
    expect(el.compareDocumentPosition(campaigns) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("the table sorts on any column; rows without numbers stay last", async () => {
    await open();
    const el = await section();
    await within(el).findByText("Alpha");
    expect(names(el)).toEqual(["Beta", "Alpha", "Gamma"]); // spend, biggest first
    fireEvent.click(within(el).getByRole("button", { name: /Sort by Clicks/ }));
    expect(names(el)).toEqual(["Alpha", "Beta", "Gamma"]);
    fireEvent.click(within(el).getByRole("button", { name: /Sort by Clicks \(now descending\)/ }));
    expect(names(el)).toEqual(["Beta", "Alpha", "Gamma"]);
    fireEvent.click(within(el).getByRole("button", { name: /Sort by Name/ }));
    expect(names(el)).toEqual(["Alpha", "Beta", "Gamma"]);
  });

  it("range, level and one campaign end up in the request", async () => {
    await open();
    const el = await section();
    await within(el).findByText("Alpha");
    fireEvent.click(within(el).getByRole("button", { name: "90 days" }));
    await waitFor(() => expect(insightCalls()).toContain(`${I}?range=90d&level=account`));
    fireEvent.click(await within(el).findByRole("button", { name: "Show insights for campaign Alpha" }));
    await waitFor(() => expect(insightCalls()).toContain(`${I}?range=90d&level=account&campaignId=1`));
    fireEvent.click(await within(el).findByRole("button", { name: "Ads" }));
    await within(el).findByText("AI calls ad");
    expect(insightCalls()).toContain(`${I}?range=90d&level=ad&campaignId=1`);
  });

  it("custom: nothing is asked until a usable range is applied", async () => {
    await open();
    const el = await section();
    await within(el).findByText("Alpha");
    const before = insightCalls().length;
    fireEvent.click(within(el).getByRole("button", { name: "Custom" }));
    const apply = within(el).getByRole("button", { name: "Apply" }) as HTMLButtonElement;
    fireEvent.change(within(el).getByLabelText("From"), { target: { value: "2026-01-01" } });
    fireEvent.change(within(el).getByLabelText("To"), { target: { value: "2026-06-01" } });
    expect(apply.disabled).toBe(true);
    expect(insightCalls()).toHaveLength(before);
    fireEvent.change(within(el).getByLabelText("To"), { target: { value: "2026-01-31" } });
    fireEvent.click(apply);
    await waitFor(() => expect(insightCalls()).toContain(`${I}?range=custom&since=2026-01-01&until=2026-01-31&level=account`));
  });

  it("no data: the message, and no table of zeros", async () => {
    s.delivery = false;
    await open();
    const el = await section();
    await within(el).findByText("No data yet — create and publish an ad to see insights");
    expect(within(el).queryByRole("table")).toBeNull();
  });

  it("a Google problem: its message, once; Campaigns still shows", async () => {
    s.error = "The Google Ads account isn't enabled (not set up, or cancelled). Fix it in Google Ads first.";
    await open();
    const el = await section();
    await waitFor(() => expect(within(el).getAllByText(s.error!)).toHaveLength(1));
    expect(screen.getByText("No campaigns yet")).toBeTruthy();
  });

  it("the page's Refresh reloads campaigns and insights; later loads use the cache again; only GET", async () => {
    await open();
    const el = await section();
    await within(el).findByText("Alpha");
    const campaignLoads = () => vi.mocked(api).mock.calls.filter(([p]) => p === "/api/automation/google-ads/campaigns").length;
    const before = campaignLoads();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(insightCalls()).toContain(`${I}?range=30d&level=account&refresh=1`);
      expect(insightCalls()).toContain(`${I}?range=30d&level=campaign&refresh=1`);
      expect(campaignLoads()).toBe(before + 1);
    });
    await waitFor(() => expect(within(el).queryByText("Reading from Google…")).toBeNull());
    fireEvent.click(within(el).getByRole("button", { name: "7 days" }));
    await waitFor(() => expect(insightCalls()).toContain(`${I}?range=7d&level=account`));
    expect(vi.mocked(api).mock.calls.every(([, o]) => ((o as { method?: string } | undefined)?.method ?? "GET") === "GET")).toBe(true);
  });
});

it("sortEntities doesn't change the list it gets", () => {
  const list = [row("1", "b", null), row("2", "a", T)] as unknown as Entity[];
  expect(sortEntities(list, { key: "name", desc: false }).map((e) => e.id)).toEqual(["2", "1"]);
  expect(list.map((e) => e.id)).toEqual(["1", "2"]);
});
