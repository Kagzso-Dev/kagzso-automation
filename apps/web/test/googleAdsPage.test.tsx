import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { GoogleAdsCredentialsSection } from "../src/components/GoogleAdsCredentialsSection";
import { ToastProvider } from "../src/components/toast";
import { api } from "../src/lib/api";
import { AUTOMATION_NAV_GROUP } from "../src/lib/automation";
import { GOOGLE_ADS_NAV_ITEM, totalPossibleSpend, withGoogleAdsItem } from "../src/lib/googleAds";
import { GoogleAdsAutomationPage } from "../src/pages/GoogleAdsAutomation";

// The "Google Ads" page (ENABLE_GOOGLE_ADS, admins).
//   - off (404), automation off, or an editor: the Dashboard; the menu item only when on
//   - laid out like Meta Ads: Insights card, account, Campaigns (status + end date, objective, network, …), Ads
//   - skeleton rows while loading; an error card with Retry; Resume asks first
//   - "Add ad group": off with the reason when the campaign can't take one; its own short wizard
//   - publishing: a paused campaign stays paused; a running one is warned about and needs its own confirm click
//   - the wizard: budget + end date required, total possible spend (both dates counted), 4,000 INR warning, location
//     search, keywords, responsive search ad limits; "Create paused" body; publishing asks first
//   - a failing readiness check blocks creating
//   - Settings → Google Ads credentials: shown only when Google says the setting is on; secrets never filled in

const s = vi.hoisted(() => ({ flag: true, automation: true, role: "ADMIN", ready: true, credentialSettings: false, insights: true, campaigns: [] as any[], ads: [] as any[], campaignsError: null as string | null, adsError: null as string | null, hang: false, runningOnServer: false }));

const CAMPAIGN = (over: Record<string, unknown> = {}) => ({
  id: "222", name: "Search · Kagzso", status: "PAUSED", state: "paused", objective: "Website traffic", network: "Google Search", dailyBudget: 1500, currency: "INR", endDate: "2027-01-31",
  spend: 125.5, impressions: 12900, clicks: 30, conversions: 2, canPause: false, canResume: true, addAdGroupBlocked: null, ...over,
});
const RUNNING = { status: "ENABLED", state: "active", canPause: true, canResume: false };
const AD = (campaignStatus: string) => ({
  buildId: "b-1", status: "created_paused", adName: "My ad", campaignName: "Search · Kagzso", campaignId: "222", adId: "444", keywordCount: 2, dailyBudget: 500, currency: "INR", startDate: "2027-01-01", endDate: "2027-01-31",
  errorMessage: null, createdAt: "2026-12-15T05:30:00.000Z", createdByEmail: "a@example.com", publishedAt: null, publishedByEmail: null,
  live: { adStatus: "PAUSED", approvalStatus: null, reviewStatus: null, campaignStatus, reviewState: "paused", feedback: [] },
});

const CONFIG = () => ({
  enabled: true,
  languages: [
    { value: "languageConstants/1000", label: "English" },
    { value: "languageConstants/1130", label: "Tamil" },
  ],
  matchTypes: ["BROAD", "PHRASE", "EXACT"],
  rsa: { headlinesMin: 3, headlinesMax: 15, headlineChars: 30, descriptionsMin: 2, descriptionsMax: 4, descriptionChars: 90, pathChars: 15 },
  keywords: { max: 50, chars: 80, words: 10 },
  warnDaily: { USD: 50, INR: 4000 },
  credentialSettings: s.credentialSettings,
});

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: s.role, email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string, opts?: { method?: string; json?: any }) => {
      const method = opts?.method ?? "GET";
      if (path === "/api/automation/config") {
        if (!s.automation) throw new real.ApiError(404, "Automation not found");
        return { enabled: true, linkedin: { adsConfigured: true, dmAvailable: false, dmReason: "x" }, instagram: { adsConfigured: true, messagingConfigured: true, humanAgentEnabled: false } };
      }
      if (path === "/api/automation/google-ads/config") {
        if (!s.flag) throw new real.ApiError(404, "Google Ads not found");
        return CONFIG();
      }
      if (path === "/api/automation/google-ads/insights/config") {
        if (!s.insights) throw new real.ApiError(404, "Google Ads Insights not found");
        return { enabled: true, maxRangeDays: 90, cacheMinutes: 10 };
      }
      if (path === "/api/automation/google-ads/campaigns") {
        if (s.hang) return new Promise(() => undefined);
        if (s.campaignsError) throw new real.ApiError(502, s.campaignsError);
        return { metricsError: null, currency: "INR", account: { name: "Kagzso", currency: "INR", status: "ENABLED" }, campaigns: s.campaigns };
      }
      if (path === "/api/automation/google-ads/campaigns/222/ad-groups")
        return { buildId: "b-1", budgetId: null, campaignId: "222", adGroupId: "333", adId: "444", status: "PAUSED", startDate: "2026-12-15", endDate: "2027-01-31" };
      if (path === "/api/automation/google-ads/campaigns/222/resume") return { id: "222", status: "ENABLED" };
      if (path === "/api/automation/google-ads/readiness")
        return s.ready
          ? {
              ready: true,
              account: { name: "Kagzso", currency: "INR", timeZone: "Asia/Calcutta", testAccount: false },
              checks: [
                { id: "oauth", label: "Google sign-in (refresh token)", state: "ok", message: "Valid" },
                { id: "policy", label: "Policy review", state: "untested", message: "Google reviews ads after they're published." },
              ],
            }
          : { ready: false, account: null, checks: [{ id: "account", label: "Developer token", state: "fail", message: "The developer token is test-only: it works with Google Ads test accounts only." }] };
      if (path.startsWith("/api/automation/google-ads/locations")) return { results: [{ resourceName: "geoTargetConstants/2356", name: "India", type: "Country" }] };
      if (path === "/api/automation/google-ads/build")
        return { buildId: "b-1", budgetId: "111", campaignId: "222", adGroupId: "333", adId: "444", status: "PAUSED", startDate: "2027-01-01", endDate: "2027-01-10" };
      if (path === "/api/automation/google-ads/builds/b-1/publish") {
        if (s.runningOnServer && opts?.json?.confirmSpend !== true) throw new real.ApiError(409, "This campaign is already running, so the new ad group can start spending immediately. Confirm that to publish it.", { campaignRunning: true });
        return { buildId: "b-1", status: "ENABLED", campaignRunning: s.runningOnServer };
      }
      if (path.startsWith("/api/automation/google-ads?page=")) {
        if (s.adsError) throw new real.ApiError(502, s.adsError);
        return { total: s.ads.length, page: 1, pageSize: 20, liveError: null, items: s.ads };
      }
      if (path === "/api/automation/google-ads/credentials")
        return {
          source: "environment",
          updatedBy: null,
          updatedAt: null,
          fields: [
            { name: "GOOGLE_ADS_DEVELOPER_TOKEN", secret: true, source: "environment", value: null, unreadable: false },
            { name: "GOOGLE_ADS_CLIENT_ID", secret: false, source: "environment", value: "123.apps.googleusercontent.com", unreadable: false },
            { name: "GOOGLE_ADS_CLIENT_SECRET", secret: true, source: null, value: null, unreadable: false },
            { name: "GOOGLE_ADS_REFRESH_TOKEN", secret: true, source: null, value: null, unreadable: false },
            { name: "GOOGLE_ADS_CUSTOMER_ID", secret: false, source: "environment", value: "123-456-7890", unreadable: false },
            { name: "GOOGLE_ADS_LOGIN_CUSTOMER_ID", secret: false, source: null, value: null, unreadable: false },
          ],
        };
      throw new Error(`unexpected API call: ${method} ${path}`);
    }),
  };
});

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
function renderAt(path: string) {
  render(
    <QueryClientProvider client={client()}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/" element={<p>dashboard</p>} />
              <Route path="/automation/google-ads" element={<GoogleAdsAutomationPage />} />
            </Routes>
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const calls = () => vi.mocked(api).mock.calls.map(([p, o]) => `${(o as { method?: string } | undefined)?.method ?? "GET"} ${p}`);
const callBody = (path: string) => (vi.mocked(api).mock.calls.find(([p]) => p === path)?.[1] as { json?: any } | undefined)?.json;
const publishBodies = () => vi.mocked(api).mock.calls.filter(([p]) => p.endsWith("/publish")).map(([, o]) => (o as { json?: unknown }).json);
const NOTHING_SPENDS = /The campaign stays paused, so nothing spends until you press Resume/;
const SPENDS_NOW = /already running, so the new ad group can start spending immediately/;
const next = () => fireEvent.click(screen.getByRole("button", { name: "Next" }));
const nextDisabled = () => (screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled;
const dateIn = (days: number) => {
  const d = new Date(Date.now() + days * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

beforeEach(() => {
  Object.assign(s, { flag: true, automation: true, role: "ADMIN", ready: true, credentialSettings: false, insights: true, campaigns: [CAMPAIGN()], ads: [], campaignsError: null, adsError: null, hang: false, runningOnServer: false });
  vi.mocked(api).mockClear();
});
afterEach(cleanup);

describe("access and menu", () => {
  it("flag off, automation off, or an editor: the Dashboard (an editor never asks)", async () => {
    s.flag = false;
    renderAt("/automation/google-ads");
    expect(await screen.findByText("dashboard")).toBeTruthy();
    cleanup();
    Object.assign(s, { flag: true, automation: false });
    renderAt("/automation/google-ads");
    expect(await screen.findByText("dashboard")).toBeTruthy();
    cleanup();
    Object.assign(s, { automation: true, role: "EDITOR" });
    vi.mocked(api).mockClear();
    renderAt("/automation/google-ads");
    expect(await screen.findByText("dashboard")).toBeTruthy();
    expect(calls().some((c) => c.includes("/google-ads"))).toBe(false);
  });

  it("the menu item is added only when on", () => {
    expect(withGoogleAdsItem(AUTOMATION_NAV_GROUP, false)).toBe(AUTOMATION_NAV_GROUP);
    expect(withGoogleAdsItem(AUTOMATION_NAV_GROUP, true).items.at(-1)).toEqual(GOOGLE_ADS_NAV_ITEM);
  });

  it("total possible spend counts the start and end days", () => {
    expect(totalPossibleSpend(100, "2027-01-01", "2027-01-10")).toEqual({ days: 10, total: 1000 });
    expect(totalPossibleSpend(100, "2027-01-05", "2027-01-01")).toBeNull();
  });
});

describe("the page", () => {
  it("is laid out like Meta Ads: header, Insights card, account, Campaigns, Ads", async () => {
    s.campaigns = [CAMPAIGN(), CAMPAIGN({ id: "223", name: "Old one", status: "ENABLED", state: "ended", endDate: "2026-11-30", objective: "Other", network: null, canResume: false, addAdGroupBlocked: "This campaign has ended." }), CAMPAIGN({ id: "224", name: "Forever", ...RUNNING, endDate: null, addAdGroupBlocked: "This campaign has no end date. Set one in Google Ads first." })];
    renderAt("/automation/google-ads");
    const row = (await screen.findByText("Search · Kagzso")).closest("tr")!;
    expect(screen.getByRole("heading", { level: 1, name: "Google Ads" })).toBeTruthy();
    expect(screen.getByText("Google Search ads through the Google Ads API. Everything is created paused, with an end date; nothing spends until you publish and resume.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect((await screen.findByRole("link", { name: "Open Insights" })).getAttribute("href")).toBe("/automation/google-ads/insights");
    expect(screen.getByText("Kagzso · INR · ENABLED")).toBeTruthy();
    expect(screen.getAllByRole("columnheader").slice(0, 10).map((h) => h.textContent)).toEqual(["Campaign", "Status", "Objective", "Network", "Daily budget", "Spend", "Impressions", "Clicks", "Conversions", ""]);
    for (const text of ["222", "PAUSED", "ends 2027-01-31", "Website traffic", "Google Search", "₹1,500.00", "₹125.50", "12,900", "30", "2"]) expect(within(row).getByText(text), text).toBeTruthy();
    const ended = screen.getByText("Old one").closest("tr")!;
    for (const text of ["ENDED", "ended 2026-11-30", "Other"]) expect(within(ended).getByText(text), text).toBeTruthy();
    expect(within(ended).queryByRole("button", { name: /Pause|Resume/ })).toBeNull();
    const forever = screen.getByText("Forever").closest("tr")!;
    expect(within(forever).getByText("no end date")).toBeTruthy();
    expect(within(forever).getByRole("button", { name: "Pause" })).toBeTruthy();
    // Why an ad group can't be added: the button is off and says so.
    const add = within(ended).getByRole("button", { name: "Add ad group to Old one" }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect((within(row).getByRole("button", { name: "Add ad group to Search · Kagzso" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.mouseEnter(add.parentElement!);
    expect(await screen.findAllByText("This campaign has ended.")).toHaveLength(2); // the visible one and the one for screen readers
    expect(document.getElementById(add.getAttribute("aria-describedby")!)?.textContent).toBe("This campaign has ended.");
    expect(await screen.findByText("No ads created here yet")).toBeTruthy();
    expect(screen.getByText(/Use “Create campaign” or “Add ad group”. Everything is created paused./)).toBeTruthy();
  });

  it("the Insights card only with its switch on", async () => {
    s.insights = false;
    renderAt("/automation/google-ads");
    await screen.findByText("Search · Kagzso");
    expect(screen.queryByRole("link", { name: "Open Insights" })).toBeNull();
  });

  it("loading: skeleton rows under the table's header, and nothing to create with yet", async () => {
    s.hang = true;
    renderAt("/automation/google-ads");
    const loading = await screen.findByRole("status", { name: "Loading" });
    expect(within(loading).getAllByRole("row").length).toBeGreaterThan(3);
    expect(within(loading).getByText("Objective")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Create campaign" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("error: the message and Retry, which loads again", async () => {
    s.campaignsError = "The Google Ads rate limit was reached. Wait a few minutes and try again.";
    renderAt("/automation/google-ads");
    const box = await screen.findByRole("alert");
    expect(within(box).getByText("Google Ads isn't reachable")).toBeTruthy();
    expect(within(box).getByText(s.campaignsError)).toBeTruthy();
    s.campaignsError = null;
    fireEvent.click(within(box).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Search · Kagzso")).toBeTruthy();
    expect(screen.queryByText("Google Ads isn't reachable")).toBeNull();
  });

  it("no campaigns yet; the Ads section fails and recovers on its own", async () => {
    s.campaigns = [];
    s.adsError = "Google Ads is busy.";
    renderAt("/automation/google-ads");
    expect(await screen.findByText("No campaigns yet")).toBeTruthy();
    const box = await screen.findByRole("alert");
    expect(within(box).getByText("The ads couldn't be loaded")).toBeTruthy();
    s.adsError = null;
    fireEvent.click(within(box).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No ads created here yet")).toBeTruthy();
  });

  it("campaigns with spend; Resume asks first", async () => {
    renderAt("/automation/google-ads");
    const row = (await screen.findByText("Search · Kagzso")).closest("tr")!;
    expect(within(row).getByText("₹125.50")).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Resume" }));
    expect(await screen.findByText(/spending its budget/)).toBeTruthy();
    expect(calls().some((c) => c.includes("/resume"))).toBe(false);
    fireEvent.click(screen.getAllByRole("button", { name: "Resume" }).at(-1)!);
    await waitFor(() => expect(calls()).toContain("POST /api/automation/google-ads/campaigns/222/resume"));
  });

  it("the wizard: budget, end date, total spend, warning, locations, keywords, RSA limits, paused body, publish asks first", async () => {
    renderAt("/automation/google-ads");
    await screen.findByText("Search · Kagzso");
    fireEvent.click(screen.getByRole("button", { name: "Create campaign" }));
    expect(await screen.findByText(/Google reviews ads after they're published/)).toBeTruthy();

    // 1 campaign & budget
    fireEvent.change(screen.getByLabelText("Campaign name"), { target: { value: "Kagzso search" } });
    fireEvent.change(screen.getByLabelText(/Daily budget/), { target: { value: "5000" } });
    expect(screen.getByText("Pick an end date.")).toBeTruthy();
    expect(screen.getByText(/more than 4,000 INR a day/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Daily budget/), { target: { value: "1000" } });
    fireEvent.change(screen.getByLabelText("Start date (optional — default: today)"), { target: { value: dateIn(1) } });
    fireEvent.change(screen.getByLabelText("End date (required)"), { target: { value: dateIn(10) } });
    expect(screen.getByText(/Total possible spend: ₹10,000\.00 \(₹1,000\.00 × 10 days\)/)).toBeTruthy();
    expect(screen.queryByText(/more than 4,000 INR a day/)).toBeNull();
    next();

    // 2 locations & languages
    expect(nextDisabled()).toBe(true);
    fireEvent.change(screen.getByLabelText("Locations (required)"), { target: { value: "ind" } });
    fireEvent.click(await screen.findByRole("button", { name: "Add India" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Tamil" }));
    next();

    // 3 keywords
    fireEvent.change(screen.getByLabelText(/^Keywords/), { target: { value: "best tool!" } });
    expect(screen.getByText(/keywords are up to 80 characters/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/^Keywords/), { target: { value: "email automation\nwhatsapp marketing tool\nEmail Automation" } });
    fireEvent.change(screen.getByLabelText(/^Negative keywords/), { target: { value: "free" } });
    next();

    // 4 ad
    fireEvent.change(screen.getByLabelText(/^Headlines/), { target: { value: "Automate Your Outreach\nTry Kagzso" } });
    expect(screen.getByText("Write 3 to 15 headlines (one per line).")).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/^Headlines/), { target: { value: "Automate Your Outreach\nTry Kagzso Today\nA headline far too long for Google" } });
    expect(screen.getByText(/is longer than 30 characters/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/^Headlines/), { target: { value: "Automate Your Outreach\nTry Kagzso Today\nEmail + WhatsApp + Calls" } });
    fireEvent.change(screen.getByLabelText(/^Descriptions/), { target: { value: "One place for email, WhatsApp and AI calls.\nStart in minutes." } });
    fireEvent.change(screen.getByLabelText("Final URL"), { target: { value: "https://kagzso.com/" } });
    fireEvent.change(screen.getByLabelText("Display path 1 (optional)"), { target: { value: "outreach" } });
    next();

    // 5 review
    expect(screen.getByText(/₹10,000\.00 \(₹1,000\.00 × 10 days\)/)).toBeTruthy();
    expect(screen.getByText(/The campaign stays paused: nothing spends until you press Resume on it/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create paused" }));
    await screen.findByText("Created — paused, nothing is spending");
    expect(callBody("/api/automation/google-ads/build")).toEqual({
      adName: "Kagzso search · ad",
      campaign: { name: "Kagzso search", dailyBudget: 1000, maxCpc: null, startDate: dateIn(1), endDate: dateIn(10), locations: ["geoTargetConstants/2356"], languages: ["languageConstants/1000", "languageConstants/1130"] },
      adGroupName: "Kagzso search · ad group",
      keywords: [
        { text: "email automation", matchType: "PHRASE" },
        { text: "whatsapp marketing tool", matchType: "PHRASE" },
      ],
      negativeKeywords: [{ text: "free", matchType: "BROAD" }],
      ad: {
        headlines: ["Automate Your Outreach", "Try Kagzso Today", "Email + WhatsApp + Calls"],
        descriptions: ["One place for email, WhatsApp and AI calls.", "Start in minutes."],
        finalUrl: "https://kagzso.com/",
        path1: "outreach",
        path2: null,
      },
    });
    expect(calls().some((c) => c.includes("/publish"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText(NOTHING_SPENDS)).toBeTruthy();
    expect(publishBodies()).toEqual([]);
    fireEvent.click(screen.getAllByRole("button", { name: "Publish" }).at(-1)!);
    await screen.findByText("Published — the campaign is still paused");
    expect(publishBodies()).toEqual([{ confirmSpend: false }]);
    expect(calls().some((c) => c.includes("/resume"))).toBe(false);
  });

  it("a failing readiness check is shown and blocks creating", async () => {
    s.ready = false;
    renderAt("/automation/google-ads");
    await screen.findByText("Search · Kagzso");
    fireEvent.click(screen.getByRole("button", { name: "Create campaign" }));
    expect(await screen.findByText(/Ads can't be created until this is fixed/)).toBeTruthy();
    expect(screen.getByText(/test-only/)).toBeTruthy();
  });
});

describe("publishing from the Ads section", () => {
  const publishRow = async () => fireEvent.click(await screen.findByRole("button", { name: "Publish My ad" }));

  it("paused campaign: says that nothing spends until Resume; cancelling sends nothing", async () => {
    s.ads = [AD("PAUSED")];
    renderAt("/automation/google-ads");
    await publishRow();
    expect(await screen.findByText(NOTHING_SPENDS)).toBeTruthy();
    expect(screen.queryByText(SPENDS_NOW)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText(NOTHING_SPENDS)).toBeNull());
    expect(publishBodies()).toEqual([]);
    await publishRow();
    await screen.findByText(NOTHING_SPENDS);
    fireEvent.click(screen.getAllByRole("button", { name: "Publish" }).at(-1)!);
    await waitFor(() => expect(publishBodies()).toEqual([{ confirmSpend: false }]));
    expect(calls().some((c) => c.includes("/resume"))).toBe(false);
  });

  it("running campaign: the warning that it can start spending immediately, with its own confirm button", async () => {
    Object.assign(s, { ads: [AD("ENABLED")], runningOnServer: true });
    renderAt("/automation/google-ads");
    await publishRow();
    expect(await screen.findByText(SPENDS_NOW)).toBeTruthy();
    expect(publishBodies()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Publish and start spending" }));
    await waitFor(() => expect(publishBodies()).toEqual([{ confirmSpend: true }]));
  });

  it("resumed since the page loaded: the server refuses, then the warning is asked before anything is turned on", async () => {
    Object.assign(s, { ads: [AD("PAUSED")], runningOnServer: true });
    renderAt("/automation/google-ads");
    await publishRow();
    await screen.findByText(NOTHING_SPENDS);
    fireEvent.click(screen.getAllByRole("button", { name: "Publish" }).at(-1)!);
    expect(await screen.findByText(SPENDS_NOW)).toBeTruthy();
    expect(publishBodies()).toEqual([{ confirmSpend: false }]);
    fireEvent.click(screen.getByRole("button", { name: "Publish and start spending" }));
    await waitFor(() => expect(publishBodies()).toEqual([{ confirmSpend: false }, { confirmSpend: true }]));
  });
});

describe("Add ad group", () => {
  async function toReview() {
    renderAt("/automation/google-ads");
    fireEvent.click(await screen.findByRole("button", { name: "Add ad group to Search · Kagzso" }));
    expect(await screen.findByText("Add ad group to “Search · Kagzso”")).toBeTruthy();
    expect(screen.queryByLabelText(/Daily budget/)).toBeNull(); // the campaign's own
    fireEvent.change(screen.getByLabelText(/^Keywords/), { target: { value: "email automation" } });
    fireEvent.change(screen.getByLabelText(/^Negative keywords/), { target: { value: "free" } });
    next();
    fireEvent.change(screen.getByLabelText("Ad name (on this page)"), { target: { value: "Second ad" } });
    fireEvent.change(screen.getByLabelText("Ad group name"), { target: { value: "Second group" } });
    fireEvent.change(screen.getByLabelText(/^Headlines/), { target: { value: "One\nTwo\nThree" } });
    fireEvent.change(screen.getByLabelText(/^Descriptions/), { target: { value: "First text.\nSecond text." } });
    fireEvent.change(screen.getByLabelText("Final URL"), { target: { value: "https://kagzso.com/" } });
    next();
  }

  it("keywords, ad, review: only the ad group is sent; created paused", async () => {
    await toReview();
    expect(screen.getByText(/Search · Kagzso \(paused, ends 2027-01-31\)/)).toBeTruthy();
    expect(screen.queryByText(/This campaign is already running/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Create paused" }));
    await screen.findByText("Created — paused, nothing is spending");
    expect(callBody("/api/automation/google-ads/campaigns/222/ad-groups")).toEqual({
      adName: "Second ad",
      adGroupName: "Second group",
      keywords: [{ text: "email automation", matchType: "PHRASE" }],
      negativeKeywords: [{ text: "free", matchType: "BROAD" }],
      ad: { headlines: ["One", "Two", "Three"], descriptions: ["First text.", "Second text."], finalUrl: "https://kagzso.com/", path1: null, path2: null },
    });
    expect(calls().some((c) => c.endsWith("/build") || c.includes("/publish"))).toBe(false);
  });

  it("running campaign: the warning is on the review step, and publishing needs the explicit confirm", async () => {
    Object.assign(s, { campaigns: [CAMPAIGN(RUNNING)], runningOnServer: true });
    await toReview();
    expect(screen.getByText(/can start spending immediately/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create and publish" }));
    expect(await screen.findByText(SPENDS_NOW)).toBeTruthy();
    expect(publishBodies()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Publish and start spending" }));
    await screen.findByText("Published — the campaign is running");
    expect(publishBodies()).toEqual([{ confirmSpend: true }]);
  });
});

describe("Settings → Google Ads credentials", () => {
  const renderSection = (isAdmin = true) =>
    render(
      <QueryClientProvider client={client()}>
        <ToastProvider>
          <ConfirmProvider>
            <GoogleAdsCredentialsSection isAdmin={isAdmin} />
          </ConfirmProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );

  it("nothing (and no credentials request) unless Google says the setting is on; secrets are never filled in", async () => {
    renderSection();
    await waitFor(() => expect(calls()).toContain("GET /api/automation/google-ads/config"));
    expect(screen.queryByText("Google Ads credentials")).toBeNull();
    expect(calls().some((c) => c.endsWith("/credentials"))).toBe(false);
    cleanup();

    s.credentialSettings = true;
    renderSection();
    expect(await screen.findByText("Google Ads credentials")).toBeTruthy();
    expect(((await screen.findByLabelText(/^Developer token/)) as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText(/^Customer ID/) as HTMLInputElement).value).toBe("123-456-7890");
    cleanup();

    vi.mocked(api).mockClear();
    renderSection(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls().some((c) => c.includes("/google-ads"))).toBe(false);
  });
});
