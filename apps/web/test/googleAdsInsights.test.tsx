import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { api } from "../src/lib/api";
import { sortEntities, type Entity } from "../src/lib/googleAdsInsights";
import { GoogleInsightsAutomationPage } from "../src/pages/GoogleInsightsAutomation";

// Google Ads → Insights, its own page (/automation/google-ads/insights, ENABLE_GOOGLE_ADS_INSIGHTS, admins). READ-ONLY.
//   - any switch off, or an editor: the Dashboard, without asking for numbers
//   - on: KPIs, daily charts, device / location / keyword bars, a table that sorts on every column; a campaign narrows it all
//   - no data → the "create and publish an ad" message; a Google problem → its message, once, with Retry
//   - one chart that fails doesn't take the others with it; Refresh skips the server's cache; only GET requests

const s = vi.hoisted(() => ({ role: "ADMIN", page: true, insights: true, delivery: true, error: null as string | null, broken: null as string | null, hang: false }));
const T = { spend: 125.5, impressions: 900, clicks: 30, ctr: 3.33, cpc: 4.18, conversions: 2, costPerConversion: 62.75, conversionRate: 6.67 };
const FRESH = { cachedAt: "2026-12-15T05:30:00.000Z", stale: false, staleReason: null };
const I = "/api/automation/google-ads/insights";
const row = (id: string, name: string, metrics: typeof T | null, level = "campaign") => ({
  id, level, name, status: "PAUSED", effectiveStatus: "PAUSED", reviewState: "paused", feedback: [], issues: [], createdTime: null, endTime: null,
  campaignId: null, campaignName: null, adsetId: null, adsetName: null, metrics,
});

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: s.role, email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string) => {
      const [p, qs] = path.split("?");
      const q = new URLSearchParams(qs);
      if (p === "/api/automation/config") return { enabled: true, linkedin: {}, instagram: {} };
      if (p === "/api/automation/google-ads/config" && !s.page) throw new real.ApiError(404, "Google Ads not found");
      if (p === "/api/automation/google-ads/config")
        return { enabled: true, languages: [], matchTypes: [], rsa: {}, keywords: {}, warnDaily: {}, credentialSettings: false };
      if (p === `${I}/config`) {
        if (!s.insights) throw new real.ApiError(404, "Google Ads Insights not found");
        return { enabled: true, maxRangeDays: 90, cacheMinutes: 10 };
      }
      if (p === `${I}/breakdowns`) {
        const by = q.get("by")!;
        if (s.broken === by) throw new real.ApiError(400, "Google Ads couldn't answer this request.");
        const label = { device: "Mobile", location: "Tamil Nadu", keyword: "email automation (phrase)" }[by];
        return { ...FRESH, by, truncated: false, rows: [{ label, group: null, metrics: { spend: 100, impressions: 800, clicks: 25, conversions: 1 } }] };
      }
      if (p === I) {
        if (s.hang) return new Promise(() => undefined);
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

function open() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={["/automation/google-ads/insights"]}>
            <Routes>
              <Route path="/" element={<p>dashboard</p>} />
              <Route path="/automation/google-ads/insights" element={<GoogleInsightsAutomationPage />} />
            </Routes>
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const section = async () => {
  await screen.findByRole("heading", { level: 1, name: "Google Insights" });
  return document.body;
};
const askedFor = () => vi.mocked(api).mock.calls.map(([p]) => p).filter((p) => /insights(\/breakdowns)?\?/.test(p));
const insightCalls = () => vi.mocked(api).mock.calls.map(([p]) => p).filter((p) => p.startsWith(`${I}?`));
const names = (el: HTMLElement) => within(el).getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell")[0]!.firstElementChild!.textContent);

beforeEach(() => {
  Object.assign(s, { role: "ADMIN", page: true, insights: true, delivery: true, error: null, broken: null, hang: false });
  vi.mocked(api).mockClear();
});
afterEach(cleanup);

it.each([
  ["the Insights switch is off", { insights: false }],
  ["the Google Ads switch is off", { page: false }],
  ["an editor", { role: "EDITOR" }],
])("%s: the Dashboard, and no numbers are asked for", async (_name, over) => {
  Object.assign(s, over);
  open();
  expect(await screen.findByText("dashboard")).toBeTruthy();
  expect(askedFor()).toEqual([]);
});

describe("switch on", () => {
  it("KPIs, charts and the table, with the way back", async () => {
    open();
    const el = await section();
    await within(el).findByText("Cost / conv.", { selector: ".label" });
    for (const label of ["Spend", "Impressions", "Clicks", "CTR", "CPC", "Conversions", "Cost / conv.", "Conv. rate"]) expect(within(el).getByText(label, { selector: ".label" })).toBeTruthy();
    for (const value of ["₹125.50", "900", "3.33%", "₹4.18", "₹62.75", "6.67%"]) expect(within(el).getByText(value, { selector: ".metric-value" })).toBeTruthy();
    expect(within(el).getByText("Daily spend")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Back to Google Ads/ }).getAttribute("href")).toBe("/automation/google-ads");
  });

  it("device, location and keyword bars; the picker changes the number; a campaign narrows them", async () => {
    open();
    const el = await section();
    for (const label of ["Mobile", "Tamil Nadu", "email automation (phrase)"]) expect((await within(el).findAllByText(label)).length).toBeGreaterThan(0);
    for (const title of ["By device", "By location (state or region)", "By keyword"]) expect(within(el).getByText(title)).toBeTruthy();
    expect(within(el).getAllByText("800").length).toBeGreaterThan(0);
    const picker = within(el).getByRole("region", { name: "Where the results come from" });
    fireEvent.click(within(picker).getByRole("button", { name: "Spend" }));
    expect(within(picker).getAllByText("₹100.00").length).toBeGreaterThan(0);
    fireEvent.click(await within(el).findByRole("button", { name: "Show insights for campaign Alpha" }));
    await waitFor(() => expect(askedFor()).toContain(`${I}/breakdowns?range=30d&by=location&campaignId=1`));
  });

  it("one chart fails: its own message and Retry; the rest stays", async () => {
    s.broken = "location";
    open();
    const el = await section();
    const box = await within(el).findByRole("alert");
    expect(within(box).getByText("This chart couldn't be loaded")).toBeTruthy();
    expect((await within(el).findAllByText("Mobile")).length).toBeGreaterThan(0);
    await within(el).findByText("Alpha");
    s.broken = null;
    fireEvent.click(within(box).getByRole("button", { name: "Retry" }));
    expect((await within(el).findAllByText("Tamil Nadu")).length).toBeGreaterThan(0);
  });

  it("loading: skeletons, no message", async () => {
    s.hang = true;
    open();
    const el = await section();
    expect(within(el).queryByRole("alert")).toBeNull();
    expect(within(el).queryByText(/No data yet/)).toBeNull();
    expect(el.querySelectorAll(".animate-pulse, .skeleton, [class*=skeleton]").length).toBeGreaterThan(0);
  });

  it("the table sorts on any column; rows without numbers stay last", async () => {
    open();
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
    open();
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
    open();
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
    open();
    const el = await section();
    await within(el).findByText("No data yet — create and publish an ad to see insights");
    expect(within(el).queryByRole("table")).toBeNull();
  });

  it("a Google problem: its message, once; Retry loads the page", async () => {
    s.error = "The Google Ads account isn't enabled (not set up, or cancelled). Fix it in Google Ads first.";
    open();
    const el = await section();
    await waitFor(() => expect(within(el).getAllByText(s.error!)).toHaveLength(1));
    s.error = null;
    fireEvent.click(within(el).getByRole("button", { name: "Retry" }));
    expect(await within(el).findByText("Alpha")).toBeTruthy();
  });

  it("Refresh reads everything again from Google; later loads use the cache again; only GET", async () => {
    open();
    const el = await section();
    await within(el).findByText("Alpha");
    await within(el).findAllByText("Tamil Nadu");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(insightCalls()).toContain(`${I}?range=30d&level=account&refresh=1`);
      expect(insightCalls()).toContain(`${I}?range=30d&level=campaign&refresh=1`);
      for (const by of ["device", "location", "keyword"]) expect(askedFor()).toContain(`${I}/breakdowns?range=30d&by=${by}&refresh=1`);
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
