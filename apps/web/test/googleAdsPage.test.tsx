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
//   - campaigns with spend; Resume asks first
//   - the wizard: budget + end date required, total possible spend (both dates counted), 4,000 INR warning, location
//     search, keywords, responsive search ad limits; "Create paused" body; publishing needs the box ticked
//   - a failing readiness check blocks creating
//   - Settings → Google Ads credentials: shown only when Google says the setting is on; secrets never filled in

const s = vi.hoisted(() => ({ flag: true, automation: true, role: "ADMIN", ready: true, credentialSettings: false }));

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
    api: vi.fn(async (path: string, opts?: { method?: string }) => {
      const method = opts?.method ?? "GET";
      if (path === "/api/automation/config") {
        if (!s.automation) throw new real.ApiError(404, "Automation not found");
        return { enabled: true, linkedin: { adsConfigured: true, dmAvailable: false, dmReason: "x" }, instagram: { adsConfigured: true, messagingConfigured: true, humanAgentEnabled: false } };
      }
      if (path === "/api/automation/google-ads/config") {
        if (!s.flag) throw new real.ApiError(404, "Google Ads not found");
        return CONFIG();
      }
      if (path === "/api/automation/google-ads/campaigns")
        return {
          metricsError: null,
          currency: "INR",
          campaigns: [
            { id: "222", name: "Search · Kagzso", status: "PAUSED", state: "paused", channel: "SEARCH", bidding: "TARGET_SPEND", dailyBudget: 500, currency: "INR", endDate: "2027-01-31", spend: 125.5, impressions: 900, clicks: 30, conversions: 2, canPause: false, canResume: true },
          ],
        };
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
      if (path === "/api/automation/google-ads/builds/b-1/publish") return { buildId: "b-1", status: "ENABLED" };
      if (path.startsWith("/api/automation/google-ads?page=")) return { total: 0, page: 1, pageSize: 20, liveError: null, items: [] };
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
const next = () => fireEvent.click(screen.getByRole("button", { name: "Next" }));
const nextDisabled = () => (screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled;
const dateIn = (days: number) => {
  const d = new Date(Date.now() + days * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

beforeEach(() => {
  Object.assign(s, { flag: true, automation: true, role: "ADMIN", ready: true, credentialSettings: false });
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
  it("campaigns with spend; Resume asks first", async () => {
    renderAt("/automation/google-ads");
    const row = (await screen.findByText("Search · Kagzso")).closest("tr")!;
    expect(within(row).getByText("₹125.50")).toBeTruthy();
    expect(within(row).getByText("2027-01-31")).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Resume" }));
    expect(await screen.findByText(/spending its budget/)).toBeTruthy();
    expect(calls().some((c) => c.includes("/resume"))).toBe(false);
    fireEvent.click(screen.getAllByRole("button", { name: "Resume" }).at(-1)!);
    await waitFor(() => expect(calls()).toContain("POST /api/automation/google-ads/campaigns/222/resume"));
  });

  it("the wizard: budget, end date, total spend, warning, locations, keywords, RSA limits, paused body, publish only when ticked", async () => {
    renderAt("/automation/google-ads");
    await screen.findByText("Search · Kagzso");
    fireEvent.click(screen.getByRole("button", { name: "Create ad" }));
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
    expect((screen.getByRole("button", { name: "Create and publish" }) as HTMLButtonElement).disabled).toBe(true);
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
    fireEvent.click(screen.getByRole("checkbox", { name: /I understand this will start spending/ }));
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await screen.findByText("Published");
    expect(callBody("/api/automation/google-ads/builds/b-1/publish")).toEqual({ confirmSpend: true });
  });

  it("a failing readiness check is shown and blocks creating", async () => {
    s.ready = false;
    renderAt("/automation/google-ads");
    await screen.findByText("Search · Kagzso");
    fireEvent.click(screen.getByRole("button", { name: "Create ad" }));
    expect(await screen.findByText(/Ads can't be created until this is fixed/)).toBeTruthy();
    expect(screen.getByText(/test-only/)).toBeTruthy();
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
