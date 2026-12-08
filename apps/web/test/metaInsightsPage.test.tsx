import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { api } from "../src/lib/api";
import { customRangeProblem, rangeParams } from "../src/lib/metaInsights";
import { MetaAdsAutomationPage } from "../src/pages/MetaAdsAutomation";
import { MetaInsightsAutomationPage } from "../src/pages/MetaInsightsAutomation";

// Meta Ads → Insights (ENABLE_META_INSIGHTS, admins). READ-ONLY.
//   - switch off (404) or an editor: no "Insights" entry on the Meta Ads page, and the address goes to the Dashboard
//   - on: KPIs in INR, conversations + cost per conversation, funnel, breakdowns (one failing on its own), every ad with
//     review feedback and the WhatsApp count; no delivery → empty state; a rejected token → a clear message
//   - only GET requests, ever; custom ranges over 90 days can't be applied

const s = vi.hoisted(() => ({ insights: true, role: "ADMIN", token: true, delivery: true }));
const CONV = { spend: 86.35, impressions: 1432, reach: 1100, frequency: 1.3, clicks: 13, linkClicks: 9, cpc: 6.64, ctr: 0.91, cpm: 60.3, conversations: 4, costPerConversation: 21.59 };
const FRESH = { cachedAt: "2026-12-08T05:30:00.000Z", stale: false, staleReason: null };
const zero = { ...CONV, spend: 0, impressions: 0, clicks: 0, linkClicks: 0, conversations: 0, costPerConversation: null };

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: s.role, email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string) => {
      const p = path.split("?")[0];
      if (p === "/api/automation/config") return { enabled: true, linkedin: { adsConfigured: true, dmAvailable: false, dmReason: "x" }, instagram: { adsConfigured: true, messagingConfigured: true, humanAgentEnabled: false } };
      if (p === "/api/automation/meta-ads/config")
        return { enabled: true, supportedObjectives: ["OUTCOME_TRAFFIC"], goals: {}, callToActions: [], placements: { facebook: [], instagram: [] }, warnDaily: {}, limits: { imageMaxBytes: 1, videoMaxBytes: 1, chunkBytes: 1 } };
      if (p === "/api/automation/meta-ads/campaigns") return { metricsError: null, currency: "INR", campaigns: [], account: { id: "act_222", name: "kagzso", currency: "INR", status: "ACTIVE" } };
      if (p === "/api/automation/meta-ads") return { total: 0, page: 1, pageSize: 20, liveError: null, items: [] };
      if (p === "/api/automation/meta-insights/config") {
        if (!s.insights) throw new real.ApiError(404, "Meta Insights not found");
        if (s.role !== "ADMIN") throw new real.ApiError(403, "Forbidden");
        return { enabled: true, maxRangeDays: 90, cacheMinutes: 10, breakdowns: [], levels: [] };
      }
      if (!s.token && p !== "/api/automation/meta-insights/whatsapp-leads")
        throw new real.ApiError(502, "Meta rejected the access token (expired or revoked). Put a new token in META_ADS_ACCESS_TOKEN in .env and restart the API.");
      if (p === "/api/automation/meta-insights/overview")
        return {
          ...FRESH,
          account: { id: "act_222", name: "kagzso", currency: "INR", timezone: "Asia/Kolkata", status: 1 },
          range: { key: "7d", label: "Last 7 days (not today)", since: "2026-12-01", until: "2026-12-02" },
          scopeId: null,
          totals: s.delivery ? CONV : null,
          daily: s.delivery
            ? [
                { date: "2026-12-01", metrics: { ...CONV, spend: 40, impressions: 700, clicks: 6 } },
                { date: "2026-12-02", metrics: { ...CONV, spend: 46.35, impressions: 732, clicks: 7 } },
              ]
            : [],
        };
      if (p === "/api/automation/meta-insights/breakdowns") {
        const by = new URLSearchParams(path.split("?")[1]).get("by");
        if (by === "region") throw new real.ApiError(400, "Meta rejected the request: Region breakdown not available");
        const rows =
          by === "age_gender"
            ? [
                { label: "25-34", group: "Men", metrics: { ...zero, impressions: 600 } },
                { label: "25-34", group: "Women", metrics: { ...zero, impressions: 300 } },
              ]
            : by === "placement"
              ? [{ label: "Instagram · Reels", group: null, metrics: { ...zero, impressions: 900 } }]
              : [{ label: "Mobile app", group: null, metrics: { ...zero, impressions: 1400 } }];
        return { ...FRESH, by, rows, truncated: false };
      }
      if (p === "/api/automation/meta-insights/entities") {
        const level = new URLSearchParams(path.split("?")[1]).get("level");
        return {
          ...FRESH,
          level,
          truncated: false,
          metricsError: null,
          entities:
            level === "ad"
              ? [
                  {
                    id: "7003",
                    level: "ad",
                    name: "Made in Ads Manager",
                    status: "ACTIVE",
                    effectiveStatus: "DISAPPROVED",
                    reviewState: "rejected",
                    feedback: ["ADULT_CONTENT: Ads can't show adult content."],
                    issues: [],
                    createdTime: "2026-12-01T09:00:00+0530",
                    endTime: null,
                    campaignId: "601",
                    campaignName: "WhatsApp leads",
                    adsetId: "7001",
                    adsetName: "IN 18-35",
                    metrics: { ...CONV, spend: 60 },
                  },
                ]
              : [
                  { id: "601", level: "campaign", name: "WhatsApp leads", status: "ACTIVE", effectiveStatus: "ACTIVE", reviewState: "active", feedback: [], issues: [], createdTime: null, endTime: null, campaignId: null, campaignName: null, adsetId: null, adsetName: null, metrics: CONV },
                ],
        };
      }
      if (p === "/api/automation/meta-insights/whatsapp-leads")
        return { ...FRESH, available: true, note: null, ads: [{ adId: "7003", conversations: 2, firstAt: null, lastAt: null }], window: { from: "", to: "" } };
      throw new Error(`unexpected API call: ${path}`);
    }),
  };
});

function renderAt(path: string) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/" element={<p>dashboard</p>} />
              <Route path="/automation/meta-ads" element={<MetaAdsAutomationPage />} />
              <Route path="/automation/meta-ads/insights" element={<MetaInsightsAutomationPage />} />
            </Routes>
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const methods = () => vi.mocked(api).mock.calls.map(([, o]) => (o as { method?: string } | undefined)?.method ?? "GET");

// jsdom has no scrollTo ("Charts" scrolls back up to the charts).
window.scrollTo = vi.fn() as never;
// jsdom has no IntersectionObserver (the shared charts animate in when seen): everything counts as seen at once.
vi.stubGlobal(
  "IntersectionObserver",
  class {
    constructor(private cb: (e: { isIntersecting: boolean }[]) => void) {}
    observe() {
      this.cb([{ isIntersecting: true }]);
    }
    unobserve() {}
    disconnect() {}
  },
);

beforeEach(() => {
  Object.assign(s, { insights: true, role: "ADMIN", token: true, delivery: true });
  vi.mocked(api).mockClear();
});
afterEach(() => {
  // Read-only: the web app never sends anything but GET for this feature.
  expect(methods().every((m) => m === "GET")).toBe(true);
  cleanup();
});

describe("switch", () => {
  it("off: the Meta Ads page has no Insights entry, and the Insights address goes to the Dashboard", async () => {
    s.insights = false;
    renderAt("/automation/meta-ads");
    expect(await screen.findByText("Meta ad account")).toBeTruthy();
    await waitFor(() => expect(vi.mocked(api).mock.calls.some(([p]) => p === "/api/automation/meta-insights/config")).toBe(true));
    expect(screen.queryByRole("link", { name: "Open Insights" })).toBeNull();
    cleanup();
    renderAt("/automation/meta-ads/insights");
    expect(await screen.findByText("dashboard")).toBeTruthy();
    expect(vi.mocked(api).mock.calls.some(([p]) => String(p).startsWith("/api/automation/meta-insights/overview"))).toBe(false);
  });

  it("on: the Meta Ads page links to Insights", async () => {
    renderAt("/automation/meta-ads");
    const link = await screen.findByRole("link", { name: "Open Insights" });
    expect(link.getAttribute("href")).toBe("/automation/meta-ads/insights");
  });
});

describe("the Insights page", () => {
  it("KPIs in INR, conversations and cost per conversation, funnel and breakdowns (one failing alone)", async () => {
    renderAt("/automation/meta-ads/insights");
    expect((await screen.findAllByText("₹86.35")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("1,432").length).toBeGreaterThan(0);
    expect(screen.getAllByText("₹21.59").length).toBeGreaterThan(0);
    expect(screen.getByText("Conversations started")).toBeTruthy();
    expect(await screen.findByText("Instagram · Reels")).toBeTruthy();
    expect(await screen.findByText("Mobile app")).toBeTruthy();
    expect(screen.getByText("Men")).toBeTruthy();
    expect(await screen.findByText(/Region breakdown not available/)).toBeTruthy();
    // Range presets go to the server as range=…
    expect(vi.mocked(api).mock.calls.some(([p]) => p === "/api/automation/meta-insights/overview?range=7d")).toBe(true);
  });

  it("the Ads table: every ad, Meta's review feedback and the WhatsApp count; 'Charts' narrows to that ad", async () => {
    renderAt("/automation/meta-ads/insights");
    fireEvent.click(await screen.findByRole("button", { name: "Ads" }));
    const row = (await screen.findByText("Made in Ads Manager")).closest("tr")!;
    expect(within(row).getByText("DISAPPROVED")).toBeTruthy();
    expect(within(row).getByText("ADULT_CONTENT: Ads can't show adult content.")).toBeTruthy();
    await waitFor(() => expect(within(row).getByText("2")).toBeTruthy());
    fireEvent.click(within(row).getByRole("button", { name: "Show charts for ad Made in Ads Manager" }));
    await waitFor(() => expect(vi.mocked(api).mock.calls.some(([p]) => p === "/api/automation/meta-insights/overview?range=7d&id=7003")).toBe(true));
    expect(screen.getByText(/Charts show only/)).toBeTruthy();
  });

  it("no delivery: an empty state instead of zeros", async () => {
    s.delivery = false;
    renderAt("/automation/meta-ads/insights");
    expect(await screen.findByText("No delivery in this period")).toBeTruthy();
  });

  it("a rejected token: one clear message", async () => {
    s.token = false;
    renderAt("/automation/meta-ads/insights");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("META_ADS_ACCESS_TOKEN");
  });

  it("Refresh asks the server to skip its cache", async () => {
    renderAt("/automation/meta-ads/insights");
    await screen.findAllByText("₹86.35");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(vi.mocked(api).mock.calls.some(([p]) => p === "/api/automation/meta-insights/overview?range=7d&refresh=1")).toBe(true));
  });
});

describe("custom range", () => {
  it("over 90 days, or reversed, can't be applied", () => {
    expect(customRangeProblem("2026-09-01", "2026-11-30", 90)).toMatch(/at most 90 days/);
    expect(customRangeProblem("2026-09-02", "2026-11-30", 90)).toBeNull();
    expect(customRangeProblem("2026-11-02", "2026-11-01", 90)).toMatch(/before/);
    expect(customRangeProblem("", "2026-11-01", 90)).toMatch(/start and an end/);
    expect(rangeParams({ key: "custom", since: "2026-11-01", until: "2026-11-30" })).toBe("range=custom&since=2026-11-01&until=2026-11-30");
  });

  it("the Apply button stays disabled until the range is valid", async () => {
    renderAt("/automation/meta-ads/insights");
    await screen.findAllByText("₹86.35");
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-01-01" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-11-30" } });
    expect((screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Pick at most 90 days.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-11-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(vi.mocked(api).mock.calls.some(([p]) => p === "/api/automation/meta-insights/overview?range=custom&since=2026-11-01&until=2026-11-30")).toBe(true));
  });
});
