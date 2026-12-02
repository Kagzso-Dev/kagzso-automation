import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { api } from "../src/lib/api";
import { InstagramAutomationPage } from "../src/pages/InstagramAutomation";

// Ad creation on the Instagram Automation page (ENABLE_AD_CREATION, admins).
//   - off (404) or an editor: no "Create ad", no "Add ad", no Ads section — the page is as before
//   - "Add ad" is disabled on Leads campaigns, with the reason
//   - the wizard: campaign pre-selected, budget hidden when the campaign has one, media uploaded in pieces, every
//     field checked; "Create paused" sends the expected body; publishing needs the "will start spending" box
//   - a failing readiness check is shown and blocks creating
//   - the Ads section shows Meta's rejection reason; Publish there asks first

const s = vi.hoisted(() => ({ adsFlag: true, role: "ADMIN", ready: true }));

const ADS_CONFIG = {
  enabled: true,
  supportedObjectives: ["OUTCOME_TRAFFIC", "OUTCOME_AWARENESS", "OUTCOME_ENGAGEMENT"],
  goals: {
    OUTCOME_TRAFFIC: [
      { value: "LINK_CLICKS", label: "Link clicks", billing: ["IMPRESSIONS", "LINK_CLICKS"], destinationType: "WEBSITE" },
      { value: "REACH", label: "Daily unique reach", billing: ["IMPRESSIONS"], destinationType: "WEBSITE" },
    ],
    OUTCOME_AWARENESS: [{ value: "REACH", label: "Reach", billing: ["IMPRESSIONS"] }],
    OUTCOME_ENGAGEMENT: [{ value: "POST_ENGAGEMENT", label: "Post engagement", billing: ["IMPRESSIONS"], destinationType: "ON_POST" }],
  },
  callToActions: ["LEARN_MORE", "SHOP_NOW"],
  limits: { imageMaxBytes: 30 * 1024 * 1024, videoMaxBytes: 1024 * 1024 * 1024, chunkBytes: 8 * 1024 * 1024 },
};

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: s.role, email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string, opts?: { method?: string; json?: any }) => {
      const method = opts?.method ?? "GET";
      if (path === "/api/automation/config")
        return { enabled: true, linkedin: { adsConfigured: false, dmAvailable: false, dmReason: "x" }, instagram: { adsConfigured: true, messagingConfigured: true, humanAgentEnabled: false } };
      if (path === "/api/automation/instagram/status")
        return {
          platform: "instagram",
          ads: { configured: true, connected: true, account: { id: "act_222", name: "kagzso", currency: "USD", status: "ACTIVE" }, error: null },
          messaging: { configured: true, connected: true, account: { id: "444", username: "kagzso" }, error: null },
          dm: { available: true, reason: null, humanAgentEnabled: false },
        };
      if (path === "/api/automation/instagram/campaigns")
        return {
          metricsError: null,
          currency: "USD",
          campaigns: [
            { id: "601", name: "IG Traffic", status: "PAUSED", state: "paused", objective: "OUTCOME_TRAFFIC", dailyBudget: 25, currency: "USD", spend: 0, impressions: 0, clicks: 0, conversions: 0, placement: "none", canPause: false, canResume: true },
            { id: "602", name: "IG Leads", status: "PAUSED", state: "paused", objective: "OUTCOME_LEADS", dailyBudget: 10, currency: "USD", spend: 0, impressions: 0, clicks: 0, conversions: 0, placement: "instagram", canPause: false, canResume: true },
          ],
        };
      if (path === "/api/automation/instagram/ads/config") {
        if (!s.adsFlag) throw new real.ApiError(404, "Ad creation not found");
        return ADS_CONFIG;
      }
      if (path === "/api/automation/instagram/ads/readiness")
        return s.ready
          ? { ready: true, account: { name: "kagzso", currency: "USD" }, checks: [{ id: "ads", label: "Ad account", state: "ok", message: "kagzso" }] }
          : {
              ready: false,
              account: null,
              checks: [{ id: "permission", label: "ads_management permission", state: "fail", message: "The ads token doesn't have ads_management." }],
            };
      if (path === "/api/automation/instagram/ads/campaigns/601")
        return { id: "601", name: "IG Traffic", objective: "OUTCOME_TRAFFIC", status: "PAUSED", hasBudget: true, supported: true, unsupportedReason: null };
      if (path === "/api/automation/instagram/ads/media/image" && method === "POST") return { uploadId: "u-1", chunkBytes: 8 * 1024 * 1024 };
      if (path.startsWith("/api/automation/instagram/ads/media/u-1/chunk")) return { done: true, received: 4, kind: "image", hash: "hash-abc", url: null };
      if (path === "/api/automation/instagram/ads/build") return { buildId: "b-1", adsetId: "7001", creativeId: "7002", adId: "7003", status: "PAUSED", campaignStatus: "PAUSED" };
      if (path === "/api/automation/instagram/ads/7003/publish")
        return { adId: "7003", adsetId: "7001", status: "ACTIVE", campaignStatus: "PAUSED", note: "The campaign is paused, so the ad won't deliver yet. Resume the campaign in the Campaigns table when you're ready." };
      if (path.startsWith("/api/automation/instagram/ads?page="))
        return {
          total: 1,
          page: 1,
          pageSize: 20,
          liveError: null,
          items: [
            {
              buildId: "b-0",
              adName: "Old reel ad",
              campaignId: "601",
              campaignName: "IG Traffic",
              adsetId: "7101",
              creativeId: "7102",
              adId: "7103",
              format: "image",
              status: "created_paused",
              failedStep: null,
              errorMessage: null,
              createdByEmail: "a@example.com",
              createdAt: new Date().toISOString(),
              publishedAt: null,
              publishedByEmail: null,
              live: { status: "PAUSED", effectiveStatus: "DISAPPROVED", reviewState: "rejected", feedback: ["Unacceptable business practices: Ads can't promote deceptive practices."], issues: [] },
            },
          ],
        };
      if (path === "/api/automation/instagram/ads/7103/publish") return { adId: "7103", adsetId: "7101", status: "ACTIVE", campaignStatus: "ACTIVE", note: null };
      if (path === "/api/automation/instagram/conversations") return { now: new Date().toISOString(), humanAgentEnabled: false, recipients: [] };
      throw new Error(`unexpected API call: ${method} ${path}`);
    }),
  };
});

function renderPage() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={["/automation/instagram"]}>
            <Routes>
              <Route path="/" element={<p>dashboard</p>} />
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

beforeEach(() => {
  Object.assign(s, { adsFlag: true, role: "ADMIN", ready: true });
  vi.mocked(api).mockClear();
});
afterEach(cleanup);

describe("switched off", () => {
  it("flag off: no Create ad, no Add ad, no Ads section", async () => {
    s.adsFlag = false;
    renderPage();
    await screen.findByText("IG Traffic");
    await waitFor(() => expect(calls()).toContain("GET /api/automation/instagram/ads/config"));
    expect(screen.queryByRole("button", { name: "Create ad" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Add ad to/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: /^Ads/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Create campaign" })).toBeTruthy();
  });

  it("editor: the ads switch is never even asked for", async () => {
    s.role = "EDITOR";
    renderPage();
    await screen.findByText("IG Traffic");
    expect(screen.queryByRole("button", { name: "Create ad" })).toBeNull();
    expect(calls().some((c) => c.includes("/ads"))).toBe(false);
  });
});

describe("switched on (admin)", () => {
  it("Add ad: on for Traffic, off for Leads with the reason", async () => {
    renderPage();
    const traffic = await screen.findByRole("button", { name: "Add ad to IG Traffic" });
    expect((traffic as HTMLButtonElement).disabled).toBe(false);
    const leads = screen.getByRole("button", { name: "Add ad to IG Leads" });
    expect((leads as HTMLButtonElement).disabled).toBe(true);
    expect(document.getElementById(leads.getAttribute("aria-describedby")!)?.textContent).toMatch(/Instant Form or a website Pixel/);
    // existing buttons are still there
    expect(within(traffic.closest("tr")!).getByRole("button", { name: "Resume" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create campaign" })).toBeTruthy();
  });

  it("the wizard: campaign pre-selected, budget hidden, upload, details, create paused, then publish only with the box ticked", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Add ad to IG Traffic" }));

    // step 2 (campaign pre-selected): budget comes from the campaign
    expect(await screen.findByText(/Budget: set on the campaign/)).toBeTruthy();
    expect(screen.queryByLabelText(/Daily budget/)).toBeNull();
    fireEvent.change(screen.getByLabelText(/Countries/), { target: { value: "in, us" } });
    fireEvent.click(screen.getByLabelText("Stories"));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));

    // step 3: media
    const next = () => screen.getByRole("button", { name: "Next" }) as HTMLButtonElement;
    expect(next().disabled).toBe(true);
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0x00])], "photo.jpg", { type: "image/jpeg" });
    fireEvent.change(screen.getByTestId("ad-media-input"), { target: { files: [file] } });
    expect(await screen.findByText("Ready")).toBeTruthy();
    expect(calls()).toContain("PUT /api/automation/instagram/ads/media/u-1/chunk?offset=0");
    await waitFor(() => expect(next().disabled).toBe(false));
    fireEvent.click(next());

    // step 4: details
    expect(next().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Primary text/), { target: { value: "Automate your outreach." } });
    fireEvent.change(screen.getByLabelText("Headline"), { target: { value: "Try Kagzso" } });
    fireEvent.change(screen.getByLabelText("Destination link"), { target: { value: "http://kagzso.com" } });
    expect(screen.getByText(/full https:\/\/ address/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Destination link"), { target: { value: "https://kagzso.com/" } });
    fireEvent.click(next());

    // step 5: review
    expect(screen.getByText("Instagram Feed, Reels")).toBeTruthy();
    const publishBtn = screen.getByRole("button", { name: "Create and publish" }) as HTMLButtonElement;
    expect(publishBtn.disabled).toBe(true); // box not ticked
    fireEvent.click(screen.getByRole("button", { name: "Create paused" }));
    expect(await screen.findByText(/Created — paused, nothing is spending/)).toBeTruthy();
    expect(callBody("/api/automation/instagram/ads/build")).toEqual({
      adName: "IG Traffic · ad",
      adset: {
        campaignId: "601",
        name: "IG Traffic · Instagram",
        startTime: null,
        endTime: null,
        countries: ["IN", "US"],
        ageMin: 18,
        ageMax: 65,
        optimizationGoal: "LINK_CLICKS",
        billingEvent: "IMPRESSIONS",
        positions: ["feed", "reels"],
      },
      creative: {
        name: "IG Traffic · ad · creative",
        format: "image",
        media: [{ kind: "image", hash: "hash-abc" }],
        primaryText: "Automate your outreach.",
        headline: "Try Kagzso",
        callToAction: "LEARN_MORE",
        link: "https://kagzso.com/",
      },
    });
    expect(calls().some((c) => c.includes("/publish"))).toBe(false);

    const pub = screen.getByRole("button", { name: "Publish" }) as HTMLButtonElement;
    expect(pub.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/I understand this will start spending/));
    fireEvent.click(pub);
    expect(await screen.findByText(/Resume the campaign in the Campaigns table when you're ready/)).toBeTruthy();
    expect(callBody("/api/automation/instagram/ads/7003/publish")).toEqual({ confirmSpend: true });
    expect(calls().filter((c) => c.endsWith("/build"))).toHaveLength(1); // publish didn't create a second ad
  });

  it("a failing readiness check is shown and blocks creating", async () => {
    s.ready = false;
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Create ad" }));
    const alert = await screen.findByRole("alert", { name: "Connection checks" });
    expect(alert.textContent).toMatch(/Ads can't be created until this is fixed/);
    expect(alert.textContent).toMatch(/doesn't have ads_management/);
  });

  it("the Ads section shows Meta's rejection reason; Publish asks first", async () => {
    renderPage();
    const row = (await screen.findByText("Old reel ad")).closest("tr")!;
    expect(within(row).getByText("Rejected")).toBeTruthy();
    expect(within(row).getByText(/Ads can't promote deceptive practices/)).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Publish Old reel ad" }));
    expect(await screen.findByText(/I understand this will start spending/)).toBeTruthy();
    expect(calls().some((c) => c.includes("/7103/publish"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(calls()).toContain("POST /api/automation/instagram/ads/7103/publish"));
  });
});
