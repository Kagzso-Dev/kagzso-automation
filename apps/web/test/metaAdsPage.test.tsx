import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { api } from "../src/lib/api";
import { AUTOMATION_NAV_GROUP } from "../src/lib/automation";
import { META_ADS_NAV_ITEM, withMetaAdsItem } from "../src/lib/metaAdsPage";
import { InstagramAutomationPage } from "../src/pages/InstagramAutomation";
import { MetaAdsAutomationPage } from "../src/pages/MetaAdsAutomation";

// The "Meta Ads" page (ENABLE_META_ADS_PAGE, admins).
//   - off (404), automation off, or an editor: the address goes to the Dashboard; the menu item only when on
//   - the Instagram page never asks for the Meta Ads page's endpoints
//   - campaigns with spend; "Add ad" disabled on Leads with the reason; Resume asks first
//   - the wizard: new campaign, Facebook + Instagram placements, end date required, total possible spend, the
//     4,000 INR warning, upload, "Create paused" body; publishing needs the "will start spending" box
//   - without the Instagram account, Instagram placements are disabled (Facebook only)

const s = vi.hoisted(() => ({ flag: true, automation: true, role: "ADMIN", igAvailable: true }));

const CONFIG = {
  enabled: true,
  supportedObjectives: ["OUTCOME_TRAFFIC", "OUTCOME_AWARENESS", "OUTCOME_ENGAGEMENT"],
  goals: {
    OUTCOME_TRAFFIC: [{ value: "LINK_CLICKS", label: "Link clicks", billing: ["IMPRESSIONS", "LINK_CLICKS"], destinationType: "WEBSITE" }],
    OUTCOME_AWARENESS: [{ value: "REACH", label: "Reach", billing: ["IMPRESSIONS"] }],
    OUTCOME_ENGAGEMENT: [{ value: "POST_ENGAGEMENT", label: "Post engagement", billing: ["IMPRESSIONS"], destinationType: "ON_POST" }],
  },
  callToActions: ["LEARN_MORE", "SHOP_NOW"],
  placements: { facebook: ["feed", "stories", "reels", "video_feeds", "marketplace"], instagram: ["feed", "stories", "reels"] },
  warnDaily: { USD: 50, INR: 4000 },
  limits: { imageMaxBytes: 30 * 1024 * 1024, videoMaxBytes: 1024 * 1024 * 1024, chunkBytes: 8 * 1024 * 1024 },
};
const CAMPAIGNS = [
  { id: "601", name: "FB Traffic", status: "PAUSED", state: "paused", objective: "OUTCOME_TRAFFIC", dailyBudget: 500, currency: "INR", spend: 120, impressions: 900, clicks: 30, conversions: 1, placement: "other", canPause: false, canResume: true },
  { id: "602", name: "FB Leads", status: "ACTIVE", state: "active", objective: "OUTCOME_LEADS", dailyBudget: 300, currency: "INR", spend: 0, impressions: 0, clicks: 0, conversions: 0, placement: "other", canPause: true, canResume: false },
];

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
      if (path === "/api/automation/meta-ads/config") {
        if (!s.flag) throw new real.ApiError(404, "Meta Ads not found");
        return CONFIG;
      }
      if (path === "/api/automation/meta-ads/campaigns") return { metricsError: null, currency: "INR", campaigns: CAMPAIGNS, account: { id: "act_222", name: "kagzso", currency: "INR", status: "ACTIVE" } };
      if (path === "/api/automation/meta-ads/campaigns/601/resume") return { id: "601", status: "ACTIVE" };
      if (path === "/api/automation/meta-ads/campaigns/601")
        return { id: "601", name: "FB Traffic", objective: "OUTCOME_TRAFFIC", status: "PAUSED", hasBudget: true, supported: true, unsupportedReason: null };
      if (path === "/api/automation/meta-ads/readiness")
        return {
          ready: true,
          instagramAvailable: s.igAvailable,
          account: { name: "kagzso", currency: "INR" },
          checks: s.igAvailable
            ? [{ id: "ads", label: "Ad account", state: "ok", message: "kagzso" }]
            : [{ id: "instagram", label: "Instagram placements", state: "warn", message: "INSTAGRAM_ACCOUNT_ID isn't set, so only Facebook placements can be used." }],
        };
      if (path === "/api/automation/meta-ads/media/image" && method === "POST") return { uploadId: "u-1", chunkBytes: 8 * 1024 * 1024 };
      if (path.startsWith("/api/automation/meta-ads/media/u-1/chunk")) return { done: true, received: 4, kind: "image", hash: "hash-abc", url: null };
      if (path === "/api/automation/meta-ads/build")
        return { buildId: "b-1", campaignId: "8800", campaignCreatedHere: true, adsetId: "7001", creativeId: "7002", adId: "7003", status: "PAUSED", campaignStatus: "PAUSED" };
      if (path === "/api/automation/meta-ads/7003/publish") return { adId: "7003", adsetId: "7001", status: "ACTIVE", campaignStatus: "PAUSED", note: "The campaign is paused, so the ad won't deliver yet." };
      if (path.startsWith("/api/automation/meta-ads?page=")) return { total: 0, page: 1, pageSize: 20, liveError: null, items: [] };
      // the Instagram page (unchanged): its own endpoints only
      if (path === "/api/automation/instagram/status")
        return {
          platform: "instagram",
          ads: { configured: true, connected: true, account: { id: "act_222", name: "kagzso", currency: "INR", status: "ACTIVE" }, error: null },
          messaging: { configured: true, connected: true, account: { id: "444", username: "kagzso" }, error: null },
          dm: { available: true, reason: null, humanAgentEnabled: false },
        };
      if (path === "/api/automation/instagram/campaigns") return { metricsError: null, currency: "INR", campaigns: [] };
      if (path === "/api/automation/instagram/ads/config") throw new real.ApiError(404, "Ad creation not found");
      throw new Error(`unexpected API call: ${method} ${path}`);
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
              <Route path="/automation/instagram" element={<InstagramAutomationPage />} />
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
const future = (days: number) => {
  const d = new Date(Date.now() + days * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T10:00`;
};

beforeEach(() => {
  Object.assign(s, { flag: true, automation: true, role: "ADMIN", igAvailable: true });
  vi.mocked(api).mockClear();
});
afterEach(cleanup);

describe("access and menu", () => {
  it("flag off, automation off, or an editor: the Dashboard", async () => {
    s.flag = false;
    renderAt("/automation/meta-ads");
    expect(await screen.findByText("dashboard")).toBeTruthy();
    cleanup();
    s.flag = true;
    s.automation = false;
    renderAt("/automation/meta-ads");
    expect(await screen.findByText("dashboard")).toBeTruthy();
    cleanup();
    s.automation = true;
    s.role = "EDITOR";
    vi.mocked(api).mockClear();
    renderAt("/automation/meta-ads");
    expect(await screen.findByText("dashboard")).toBeTruthy();
    expect(calls().some((c) => c.includes("/meta-ads"))).toBe(false);
  });

  it("the menu item is added only when the switch is on; the Automation section is otherwise the same object", () => {
    expect(withMetaAdsItem(AUTOMATION_NAV_GROUP, false)).toBe(AUTOMATION_NAV_GROUP);
    const on = withMetaAdsItem(AUTOMATION_NAV_GROUP, true);
    expect(on.items.map((i) => i.to)).toEqual(["/automation/linkedin", "/automation/instagram", "/automation/meta-ads"]);
    expect(on.items.at(-1)).toEqual(META_ADS_NAV_ITEM);
    expect(AUTOMATION_NAV_GROUP.items).toHaveLength(2);
  });

  it("the Instagram page never asks for the Meta Ads endpoints", async () => {
    renderAt("/automation/instagram");
    await screen.findByText("@kagzso");
    await waitFor(() => expect(calls()).toContain("GET /api/automation/instagram/ads/config"));
    expect(calls().some((c) => c.includes("/meta-ads"))).toBe(false);
  });
});

describe("the page", () => {
  it("campaigns with spend; Add ad off for Leads with the reason; Resume asks first", async () => {
    renderAt("/automation/meta-ads");
    const add = await screen.findByRole("button", { name: "Add ad to FB Traffic" });
    expect((add as HTMLButtonElement).disabled).toBe(false);
    const leads = screen.getByRole("button", { name: "Add ad to FB Leads" });
    expect((leads as HTMLButtonElement).disabled).toBe(true);
    expect(document.getElementById(leads.getAttribute("aria-describedby")!)?.textContent).toMatch(/Instant Form/);
    expect(within(add.closest("tr")!).getByText("₹120.00")).toBeTruthy();
    fireEvent.click(within(add.closest("tr")!).getByRole("button", { name: "Resume" }));
    expect(await screen.findByText(/spending its budget/)).toBeTruthy();
    expect(calls().some((c) => c.includes("/resume"))).toBe(false);
    fireEvent.click(screen.getAllByRole("button", { name: "Resume" }).at(-1)!);
    await waitFor(() => expect(calls()).toContain("POST /api/automation/meta-ads/campaigns/601/resume"));
  });

  it("the wizard: new campaign, placements, end date, total spend, INR warning, paused body, publish only when ticked", async () => {
    renderAt("/automation/meta-ads");
    await screen.findByRole("button", { name: "Add ad to FB Traffic" });
    fireEvent.click(screen.getByRole("button", { name: "Create ad" }));

    fireEvent.change(await screen.findByLabelText("Campaign name"), { target: { value: "Kagzso traffic" } });
    next();

    fireEvent.change(screen.getByLabelText(/Daily budget/), { target: { value: "5000" } });
    expect(screen.getByText("Pick an end date.")).toBeTruthy();
    expect(screen.getByText(/more than 4,000 INR a day/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("End date (required)"), { target: { value: future(10) } });
    fireEvent.change(screen.getByLabelText(/Daily budget/), { target: { value: "1000" } });
    expect(screen.queryByText(/more than 4,000 INR a day/)).toBeNull();
    expect(screen.getByText(/Total possible spend: ₹1[01],000\.00/)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Facebook Reels" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Instagram Feed" })); // off
    fireEvent.click(screen.getByRole("checkbox", { name: "Instagram Stories" }));
    next();

    fireEvent.change(screen.getByTestId("meta-ad-media-input"), { target: { files: [new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], "ad.jpg", { type: "image/jpeg" })] } });
    await waitFor(() => expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(false));
    next();

    fireEvent.change(screen.getByLabelText(/^Primary text/), { target: { value: "Automate your outreach." } });
    fireEvent.change(screen.getByLabelText("Headline"), { target: { value: "Try Kagzso" } });
    fireEvent.change(screen.getByLabelText("Destination link"), { target: { value: "https://kagzso.com/" } });
    next();

    expect(screen.getByText("Facebook Feed, Reels · Instagram Stories")).toBeTruthy();
    expect(screen.getByText(/₹1[01],000\.00 \(₹1,000\.00 × 1[01] days\)/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Create and publish" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Create paused" }));
    await screen.findByText("Created — paused, nothing is spending");
    const body = callBody("/api/automation/meta-ads/build");
    expect(body).toMatchObject({
      adName: "Kagzso traffic · ad",
      campaign: { mode: "new", name: "Kagzso traffic", objective: "OUTCOME_TRAFFIC" },
      adset: { dailyBudget: 1000, countries: ["IN"], optimizationGoal: "LINK_CLICKS", facebookPositions: ["feed", "reels"], instagramPositions: ["stories"] },
      creative: { format: "image", media: [{ kind: "image", hash: "hash-abc" }], headline: "Try Kagzso", link: "https://kagzso.com/" },
    });
    expect(typeof body.adset.endTime).toBe("string");
    expect(calls().some((c) => c.includes("/publish"))).toBe(false);
    fireEvent.click(screen.getByRole("checkbox", { name: /I understand this will start spending/ }));
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await screen.findByText("Published");
    expect(callBody("/api/automation/meta-ads/7003/publish")).toEqual({ confirmSpend: true });
  });

  it("without the Instagram account: Instagram placements are disabled, Facebook only", async () => {
    s.igAvailable = false;
    renderAt("/automation/meta-ads");
    fireEvent.click(await screen.findByRole("button", { name: "Add ad to FB Traffic" }));
    expect(await screen.findByText(/only Facebook placements can be used/)).toBeTruthy();
    const igFeed = screen.getByRole("checkbox", { name: "Instagram Feed" }) as HTMLInputElement;
    expect(igFeed.disabled).toBe(true);
    await waitFor(() => expect(igFeed.checked).toBe(false));
    // existing campaign with its own budget: no budget field, the campaign's daily amount is shown instead
    await waitFor(() => expect(screen.queryByLabelText(/Daily budget/)).toBeNull());
    expect(screen.getByText(/Budget: set on the campaign \(₹500\.00 a day\)/)).toBeTruthy();
  });
});
