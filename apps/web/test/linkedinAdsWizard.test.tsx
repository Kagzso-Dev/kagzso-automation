import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { api } from "../src/lib/api";
import { InstagramAutomationPage } from "../src/pages/InstagramAutomation";
import { LinkedInAutomationPage } from "../src/pages/LinkedInAutomation";

// Ad creation on the LinkedIn Automation page (ENABLE_LINKEDIN_AD_CREATION, admins).
//   - off (404) or an editor: no "Create ad", no "Add ad", no Ads section — the page is as before
//   - the Instagram page never asks for LinkedIn ad creation (and its own page is unchanged)
//   - "Add ad" is disabled on Lead generation campaigns, with the reason
//   - the wizard: targeting search, minimum budget prefilled, end date required, > 50 USD warning, total possible spend,
//     upload, "Create as draft" sends the expected body; publishing needs the "will start spending" box
//   - a refused post can be finished with an existing post; an existing campaign is read-only, with a no-targeting warning
//   - a failing readiness check is shown and blocks creating; the post-permission check shows as untested
//   - the Ads section shows LinkedIn's rejection reason; Publish there asks first

const s = vi.hoisted(() => ({ flag: true, role: "ADMIN", ready: true, postRefused: false }));

const CONFIG = {
  enabled: true,
  supportedObjectives: ["BRAND_AWARENESS", "WEBSITE_VISIT", "ENGAGEMENT", "VIDEO_VIEW"],
  callToActions: ["LEARN_MORE", "SIGN_UP"],
  languages: [
    { value: "en_US", label: "English" },
    { value: "hi_IN", label: "Hindi" },
  ],
  text: { max: 600, headlineMax: 200 },
  budget: { minDailyUsd: 10, warnDailyUsd: 50 },
  limits: { imageMaxBytes: 5 * 1024 * 1024, videoMinBytes: 75 * 1024, videoMaxBytes: 200 * 1024 * 1024, chunkBytes: 8 * 1024 * 1024 },
};
const LI_CAMPAIGNS = [
  { id: "901", name: "LI Website", status: "DRAFT", state: "draft", objective: "WEBSITE_VISIT", dailyBudget: 20, currency: "USD", spend: 0, impressions: 0, clicks: 0, conversions: 0, canPause: false, canResume: true },
  { id: "902", name: "LI Leads", status: "DRAFT", state: "draft", objective: "LEAD_GENERATION", dailyBudget: 10, currency: "USD", spend: 0, impressions: 0, clicks: 0, conversions: 0, canPause: false, canResume: true },
];

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: s.role, email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string, opts?: { method?: string; json?: any }) => {
      const method = opts?.method ?? "GET";
      if (path === "/api/automation/config")
        return { enabled: true, linkedin: { adsConfigured: true, dmAvailable: false, dmReason: "x" }, instagram: { adsConfigured: true, messagingConfigured: true, humanAgentEnabled: false } };
      if (path === "/api/automation/linkedin/status")
        return { platform: "linkedin", ads: { configured: true, connected: true, account: { id: "555", name: "Kagzso LI", currency: "USD", status: "ACTIVE" }, error: null }, dm: { available: false, reason: "x" } };
      if (path === "/api/automation/linkedin/campaigns") return { metricsError: null, currency: "USD", campaigns: LI_CAMPAIGNS };
      if (path === "/api/automation/linkedin/campaign-groups") return { groups: [{ id: "801", name: "Always on", status: "ACTIVE" }] };
      if (path === "/api/automation/linkedin/ads/config") {
        if (!s.flag) throw new real.ApiError(404, "LinkedIn ad creation not found");
        return CONFIG;
      }
      if (path === "/api/automation/linkedin/ads/readiness")
        return s.ready
          ? {
              ready: true,
              canCreatePosts: true,
              account: { name: "Kagzso LI", currency: "USD", organizationUrn: "urn:li:organization:777" },
              checks: [
                { id: "ads", label: "Ad account", state: "ok", message: "Kagzso LI (USD)" },
                { id: "post_permission", label: "Company-page posts (w_organization_social)", state: "untested", message: "Untested: LinkedIn only says whether the token can create company-page posts when one is made." },
              ],
            }
          : { ready: false, canCreatePosts: false, account: null, checks: [{ id: "role", label: "Your role on the ad account", state: "fail", message: "VIEWER: this role can't create ads." }] };
      if (path === "/api/automation/linkedin/ads/campaigns/901")
        return {
          id: "901",
          name: "LI Website",
          objective: "WEBSITE_VISIT",
          status: "DRAFT",
          dailyBudget: 20,
          currency: "USD",
          groupId: "801",
          group: { id: "801", name: "Always on", status: "ACTIVE" },
          targeting: { hasTargeting: false, facets: {} },
          start: Date.now(),
          end: null,
          supported: true,
          unsupportedReason: null,
        };
      if (path.startsWith("/api/automation/linkedin/ads/targeting?facet=locations")) return { facet: "locations", results: [{ urn: "urn:li:geo:102713980", name: "India" }] };
      if (path.startsWith("/api/automation/linkedin/ads/budget")) return { currency: "USD", minDaily: 10, source: "linkedin" };
      if (path === "/api/automation/linkedin/ads/media/image" && method === "POST") return { uploadId: "u-1", chunkBytes: 8 * 1024 * 1024 };
      if (path.startsWith("/api/automation/linkedin/ads/media/u-1/chunk")) return { done: true, received: 4, kind: "image", urn: "urn:li:image:C4Eimg1" };
      if (path.startsWith("/api/automation/linkedin/ads/media/status")) return { urn: "urn:li:image:C4Eimg1", state: "ready", message: null };
      if (path === "/api/automation/linkedin/ads/build") {
        if (s.postRefused)
          throw new real.ApiError(502, "LinkedIn refused to create the company-page post: the token needs the w_organization_social permission.", {
            buildId: "b-9",
            reason: "post_permission",
            resumable: true,
            created: { campaignId: "9100" },
          });
        return { buildId: "b-1", campaignGroupId: "8100", groupCreatedHere: true, campaignId: "9100", postUrn: "urn:li:share:7001", creativeId: "6001", status: "DRAFT" };
      }
      if (path === "/api/automation/linkedin/ads/builds/b-9/creative")
        return { buildId: "b-9", campaignGroupId: "8100", groupCreatedHere: true, campaignId: "9100", postUrn: "urn:li:share:4242", creativeId: "6002", status: "DRAFT" };
      if (path === "/api/automation/linkedin/ads/6001/publish")
        return { creativeId: "6001", campaignId: "9100", campaignGroupId: "8100", groupActivated: true, status: "ACTIVE", note: null };
      if (path.startsWith("/api/automation/linkedin/ads?page="))
        return {
          total: 1,
          page: 1,
          pageSize: 20,
          liveError: null,
          items: [
            {
              buildId: "b-0",
              adName: "Old LI ad",
              objective: "WEBSITE_VISIT",
              campaignGroupId: "801",
              campaignGroupName: "Always on",
              groupCreatedHere: false,
              campaignId: "901",
              campaignName: "LI Website",
              campaignCreatedHere: false,
              postUrn: "urn:li:share:1",
              postCreatedHere: true,
              creativeId: "6100",
              format: "image",
              dailyBudget: 20,
              currency: "USD",
              endsAt: null,
              status: "created_draft",
              failedStep: null,
              errorMessage: null,
              createdByEmail: "a@example.com",
              createdAt: new Date().toISOString(),
              publishedAt: null,
              publishedByEmail: null,
              live: { intendedStatus: "DRAFT", reviewStatus: "REJECTED", reviewState: "rejected", feedback: ["Landing page not working"], issues: [] },
            },
          ],
        };
      if (path === "/api/automation/linkedin/ads/6100/publish") return { creativeId: "6100", campaignId: "901", campaignGroupId: "801", groupActivated: false, status: "ACTIVE", note: null };
      // Instagram page (unchanged): its own endpoints only
      if (path === "/api/automation/instagram/status")
        return {
          platform: "instagram",
          ads: { configured: true, connected: true, account: { id: "act_222", name: "kagzso", currency: "USD", status: "ACTIVE" }, error: null },
          messaging: { configured: true, connected: true, account: { id: "444", username: "kagzso" }, error: null },
          dm: { available: true, reason: null, humanAgentEnabled: false },
        };
      if (path === "/api/automation/instagram/campaigns") return { metricsError: null, currency: "USD", campaigns: [] };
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
              <Route path="/automation/linkedin" element={<LinkedInAutomationPage />} />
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
  Object.assign(s, { flag: true, role: "ADMIN", ready: true, postRefused: false });
  vi.mocked(api).mockClear();
});
afterEach(cleanup);

describe("switched off", () => {
  it("flag off: no Create ad, no Add ad, no Ads section; Create campaign and Resume stay", async () => {
    s.flag = false;
    renderAt("/automation/linkedin");
    await screen.findByText("LI Website");
    await waitFor(() => expect(calls()).toContain("GET /api/automation/linkedin/ads/config"));
    expect(screen.queryByRole("button", { name: "Create ad" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Add ad to/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: /^Ads/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Create campaign" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Resume" }).length).toBe(2);
  });

  it("editor: the switch is never even asked for", async () => {
    s.role = "EDITOR";
    renderAt("/automation/linkedin");
    await screen.findByText("LI Website");
    expect(screen.queryByRole("button", { name: "Create ad" })).toBeNull();
    expect(calls().some((c) => c.includes("/ads"))).toBe(false);
  });

  it("the Instagram page never asks for LinkedIn ad creation", async () => {
    renderAt("/automation/instagram");
    await screen.findByText("@kagzso");
    await waitFor(() => expect(calls()).toContain("GET /api/automation/instagram/ads/config"));
    expect(calls().some((c) => c.includes("/linkedin"))).toBe(false);
    expect(screen.getByRole("button", { name: "DM (Instagram direct message)" })).toBeTruthy();
  });
});

describe("switched on (admin)", () => {
  it("Add ad: on for Website visits, off for Lead generation with the reason; Create ad in the header", async () => {
    renderAt("/automation/linkedin");
    const web = await screen.findByRole("button", { name: "Add ad to LI Website" });
    expect((web as HTMLButtonElement).disabled).toBe(false);
    const leads = screen.getByRole("button", { name: "Add ad to LI Leads" });
    expect((leads as HTMLButtonElement).disabled).toBe(true);
    expect(document.getElementById(leads.getAttribute("aria-describedby")!)?.textContent).toMatch(/Lead Gen Form/);
    expect(screen.getByRole("button", { name: "Create ad" })).toBeTruthy();
    expect(within(web.closest("tr")!).getByRole("button", { name: "Resume" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: /^Ads/ })).toBeTruthy();
  });

  it("new campaign: targeting search, minimum budget, end date required, > 50 USD warning, total spend, draft body, publish only when ticked", async () => {
    renderAt("/automation/linkedin");
    await screen.findByRole("button", { name: "Add ad to LI Website" });
    fireEvent.click(screen.getByRole("button", { name: "Create ad" }));
    expect(await screen.findByText(/Untested: LinkedIn only says/)).toBeTruthy();

    // 1 campaign
    fireEvent.change(screen.getByLabelText("Group name"), { target: { value: "Kagzso Q1" } });
    fireEvent.change(screen.getByLabelText("Campaign name"), { target: { value: "Kagzso visits" } });
    next();

    // 2 audience & budget
    expect((screen.getByLabelText(/Daily budget/) as HTMLInputElement).value).toBe("10");
    fireEvent.change(screen.getByLabelText("Locations (required)"), { target: { value: "ind" } });
    fireEvent.click(await screen.findByRole("button", { name: "Add India" }));
    expect(screen.getByText("Pick an end date.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("End date (required)"), { target: { value: future(10) } });
    fireEvent.change(screen.getByLabelText(/Daily budget/), { target: { value: "60" } });
    expect(screen.getByText(/more than 50 USD a day/)).toBeTruthy();
    expect(screen.getByText(/Total possible spend: \$6[06]0\.00/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Daily budget/), { target: { value: "12" } });
    expect(screen.queryByText(/more than 50 USD a day/)).toBeNull();
    next();

    // 3 media
    fireEvent.change(screen.getByTestId("li-ad-media-input"), { target: { files: [new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], "ad.jpg", { type: "image/jpeg" })] } });
    await waitFor(() => expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(false));
    next();

    // 4 text & link
    fireEvent.change(screen.getByLabelText(/^Ad text/), { target: { value: "Automate your outreach." } });
    fireEvent.change(screen.getByLabelText(/^Headline/), { target: { value: "Try Kagzso" } });
    fireEvent.change(screen.getByLabelText("Destination link"), { target: { value: "https://kagzso.com/" } });
    next();

    // 5 review
    expect(screen.getByText(/\$1[12]0\.00 \(\$12\.00 × 1[01] days\)/)).toBeTruthy();
    const publishBtn = screen.getByRole("button", { name: "Create and publish" }) as HTMLButtonElement;
    expect(publishBtn.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Create as draft" }));
    await screen.findByText("Created as a draft — nothing is spending");
    const body = callBody("/api/automation/linkedin/ads/build");
    expect(body).toMatchObject({
      adName: "Kagzso visits · ad",
      campaign: {
        mode: "new",
        group: { mode: "new", name: "Kagzso Q1" },
        name: "Kagzso visits",
        objective: "WEBSITE_VISIT",
        dailyBudget: 12,
        bidAmount: null,
        targeting: { locations: ["urn:li:geo:102713980"], language: "en_US", titles: [], industries: [] },
      },
      post: { mode: "new", commentary: "Automate your outreach.", headline: "Try Kagzso", link: "https://kagzso.com/", callToAction: "LEARN_MORE", media: { kind: "image", urn: "urn:li:image:C4Eimg1" } },
    });
    expect(typeof body.campaign.endTime).toBe("string");
    expect(calls().some((c) => c.includes("/publish"))).toBe(false);

    expect(screen.getByText(/and the new campaign group/)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: /I understand this will start spending/ }));
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await screen.findByText("Published");
    expect(callBody("/api/automation/linkedin/ads/6001/publish")).toEqual({ confirmSpend: true });
  });

  it("a refused post (no w_organization_social): finish the same build with an existing post", async () => {
    s.postRefused = true;
    renderAt("/automation/linkedin");
    fireEvent.click(await screen.findByRole("button", { name: "Add ad to LI Website" }));
    // existing campaign: opens on the read-only audience step, with the no-targeting warning
    expect(await screen.findByText(/This campaign has no targeting yet/)).toBeTruthy();
    expect(screen.getByText(/targeting and budget are kept exactly as they are/)).toBeTruthy();
    next();
    fireEvent.change(screen.getByTestId("li-ad-media-input"), { target: { files: [new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], "ad.jpg", { type: "image/jpeg" })] } });
    await waitFor(() => expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(false));
    next();
    fireEvent.change(screen.getByLabelText(/^Ad text/), { target: { value: "Hello" } });
    fireEvent.change(screen.getByLabelText(/^Headline/), { target: { value: "Hi" } });
    fireEvent.change(screen.getByLabelText("Destination link"), { target: { value: "https://kagzso.com/" } });
    next();
    expect(screen.getByText(/No end date: up to \$20\.00 a day/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create as draft" }));
    expect(await screen.findByText(/w_organization_social/)).toBeTruthy();
    const rescue = screen.getByRole("button", { name: "Finish with this post" }) as HTMLButtonElement;
    expect(rescue.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Existing post URN or link"), { target: { value: "https://www.linkedin.com/feed/update/urn:li:activity:1/" } });
    expect(rescue.disabled).toBe(true); // activity links aren't usable
    fireEvent.change(screen.getByLabelText("Existing post URN or link"), { target: { value: "https://www.linkedin.com/feed/update/urn:li:share:4242/" } });
    fireEvent.click(rescue);
    await screen.findByText("Created as a draft — nothing is spending");
    expect(callBody("/api/automation/linkedin/ads/builds/b-9/creative")).toEqual({ post: { mode: "existing", urn: "urn:li:share:4242" } });
  });

  it("a failing readiness check is shown and blocks creating", async () => {
    s.ready = false;
    renderAt("/automation/linkedin");
    fireEvent.click(await screen.findByRole("button", { name: "Add ad to LI Website" }));
    expect(await screen.findByText(/Ads can't be created until this is fixed/)).toBeTruthy();
    expect(screen.getByText(/VIEWER: this role can't create ads/)).toBeTruthy();
    // no company page / refused posts: only an existing post can be used
    next();
    expect((screen.getByRole("radio", { name: /Upload an image or video/ }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Post URN or link"), { target: { value: "urn:li:share:1" } });
    next();
    next();
    expect((screen.getByRole("button", { name: "Create as draft" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("the Ads section shows LinkedIn's rejection reason; Publish asks first", async () => {
    renderAt("/automation/linkedin");
    const row = (await screen.findByText("Old LI ad")).closest("tr")!;
    expect(within(row).getByText("Rejected")).toBeTruthy();
    expect(within(row).getByText("Landing page not working")).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Publish Old LI ad" }));
    expect(await screen.findByText(/I understand this will start spending: the ad and its campaign are turned on/)).toBeTruthy();
    expect(calls().some((c) => c.includes("6100/publish"))).toBe(false);
    fireEvent.click(screen.getAllByRole("button", { name: "Publish" }).at(-1)!);
    await waitFor(() => expect(callBody("/api/automation/linkedin/ads/6100/publish")).toEqual({ confirmSpend: true }));
  });
});
