import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { api } from "../src/lib/api";
import { App } from "../src/App";
import { LinkedInAutomationPage } from "../src/pages/LinkedInAutomation";

// LINKEDIN_INBOX_TAB_VISIBLE (UI only, default true) on LinkedIn Automation:
//   - visible (or the endpoint missing / failing) → "Campaigns & Ads" + "Inbox" tabs, exactly as before
//   - hidden → no tab bar, the campaigns page unchanged; ?tab=inbox and the old /automation/linkedin-inbox go to
//     /automation/linkedin; no Inbox data is requested
//   - ENABLE_LINKEDIN_INBOX off → as today (no tabs, no redirect), the tab switch is not even asked

const s = vi.hoisted(() => ({
  inbox: true,
  automation: true,
  tab: "visible" as "visible" | "hidden" | "error",
}));

const LIMIT = (d: number, max: number, min = 1) => ({ default: d, min, max });
const CONFIG = () => ({
  enabled: true,
  fullAutoAvailable: false,
  fullAutoWarning: "x",
  limits: { dailyDmCap: LIMIT(20, 50), dailyRequestCap: LIMIT(10, 25), weeklyRequestCap: LIMIT(60, 100), gapMinSeconds: LIMIT(60, 600, 60), gapMaxSeconds: LIMIT(180, 900, 60) },
  noteMax: 200,
  maxMediaPerTemplate: 5,
  maxConsecutiveFailures: 3,
  queueMaxContacts: 1000,
  media: { image: { maxBytes: 5242880, types: ["image/png"] }, video: { maxBytes: 20971520, types: ["video/mp4"] } },
  variables: ["first_name", "last_name", "company", "position"],
});
const SETTINGS = () => ({
  mode: "assisted",
  savedMode: "assisted",
  dailyDmCap: 20,
  dailyRequestCap: 10,
  weeklyRequestCap: 60,
  gapMinSeconds: 60,
  gapMaxSeconds: 180,
  startTime: "10:00",
  endTime: "18:00",
  timezone: "Asia/Kolkata",
  startDate: null,
  endDate: null,
  paused: false,
  pauseReason: null,
  pausedAt: null,
  consecutiveFailures: 0,
  nextActionAt: null,
  fullAutoConsent: null,
});

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: "ADMIN", email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    apiResponse: vi.fn(async () => new Response(new Blob([]), { status: 200 })),
    api: vi.fn(async (path: string, opts?: { method?: string }) => {
      const method = opts?.method ?? "GET";
      if (path === "/api/settings/sidebar") return { hiddenItems: [] };
      if (path === "/api/branding") return { labels: { appName: "Kagzso" }, customized: [] };
      if (path === "/api/ai-calls/config") return { enabled: false, configured: false, canStart: false, flowEditor: false, languages: [] };
      if (path === "/api/whatsapp/inbox/unread-count") return { messages: 0, conversations: 0 };
      if (path === "/api/import-filter/config") return { enabled: false };
      if (path === "/api/automation/config") {
        if (!s.automation) throw new real.ApiError(404, "Automation not found");
        return { enabled: true, linkedin: { adsConfigured: true, dmAvailable: false, dmReason: "x" }, instagram: { adsConfigured: true, messagingConfigured: true, humanAgentEnabled: false } };
      }
      if (path === "/api/automation/linkedin-inbox/config") {
        if (!s.inbox) throw new real.ApiError(404, "LinkedIn Inbox not found");
        return CONFIG();
      }
      if (path === "/api/automation/linkedin-inbox-tab") {
        if (s.tab === "error") throw new real.ApiError(404, "Not found");
        return { visible: s.tab === "visible" };
      }
      if (path === "/api/automation/linkedin-inbox/overview")
        return {
          settings: SETTINGS(),
          stats: { sentToday: 0, dmToday: 0, requestsToday: 0, requestsThisWeek: 0, remainingToday: { dm: 20, request: 10 }, caps: { dailyDm: 20, dailyRequest: 10, weeklyRequest: 60 }, queued: 0, waiting: 0, failed: 0, replied: 0, requestsPending: 0, contacts: 0 },
          gate: { ok: true, kinds: ["dm", "request"] },
          runner: null,
        };
      if (path === "/api/automation/linkedin-inbox/queue/next") return { card: null, gate: { ok: true, kinds: ["dm", "request"] } };
      if (path.startsWith("/api/automation/linkedin-inbox/actions")) return { items: [], total: 0, page: 1, pageSize: 100 };
      if (path === "/api/automation/linkedin-inbox/templates") return { items: [] };
      if (path === "/api/automation/linkedin-inbox/events") return { items: [] };
      if (path === "/api/automation/linkedin/status")
        return { platform: "linkedin", ads: { configured: true, connected: true, account: { id: "1", name: "LI", currency: "INR", status: "ACTIVE" }, error: null }, dm: { available: false, reason: "x" } };
      if (path === "/api/automation/linkedin/campaigns") return { campaigns: [], metricsError: null, currency: "INR" };
      if (path.startsWith("/api/automation/linkedin/ads")) throw new real.ApiError(404, "not found");
      throw new Error(`unexpected API call: ${method} ${path}`);
    }),
  };
});

function Where() {
  const l = useLocation();
  return <output data-testid="location">{l.pathname + l.search}</output>;
}

function renderAt(path: string, app = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={[path]}>
            {app ? (
              <App />
            ) : (
              <Routes>
                <Route path="/" element={<div>Dashboard page</div>} />
                <Route path="/automation/linkedin" element={<LinkedInAutomationPage />} />
              </Routes>
            )}
            <Where />
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const where = () => screen.getByTestId("location").textContent;
const tabBar = () => screen.queryByRole("tablist", { name: "LinkedIn Automation" });
const paths = () => vi.mocked(api).mock.calls.map(([p]) => String(p));
const inboxDataCalls = () => paths().filter((p) => p.startsWith("/api/automation/linkedin-inbox/") && !p.endsWith("/config"));

/** The campaigns page, unchanged: heading, Refresh, account box, Campaigns, Create campaign. */
async function expectCampaignsPage() {
  expect(await screen.findByRole("button", { name: "Create campaign" })).toBeTruthy();
  expect(screen.getByRole("heading", { level: 1, name: /LinkedIn Automation/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
  expect(screen.getByText("LinkedIn account")).toBeTruthy();
  expect(await screen.findByRole("heading", { name: /Campaigns/ })).toBeTruthy();
}

beforeEach(() => {
  Object.assign(s, { inbox: true, automation: true, tab: "visible" });
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.mocked(api).mockClear();
});

describe("LINKEDIN_INBOX_TAB_VISIBLE", () => {
  it("on (default): both tabs, Campaigns & Ads selected and unchanged", async () => {
    renderAt("/automation/linkedin");
    await expectCampaignsPage();
    const bar = tabBar()!;
    expect(within(bar).getAllByRole("tab").map((t) => t.textContent)).toEqual(["Campaigns & Ads", "Inbox"]);
    expect(within(bar).getByRole("tab", { name: "Campaigns & Ads" }).getAttribute("aria-selected")).toBe("true");
    expect(paths()).toContain("/api/automation/linkedin-inbox-tab");
    expect(where()).toBe("/automation/linkedin");
  });

  it("on: ?tab=inbox still opens the Inbox tab", async () => {
    renderAt("/automation/linkedin?tab=inbox");
    expect(await screen.findByText("Sent today")).toBeTruthy();
    expect(within(tabBar()!).getByRole("tab", { name: "Inbox" }).getAttribute("aria-selected")).toBe("true");
    expect(where()).toBe("/automation/linkedin?tab=inbox");
  });

  it("the switch endpoint failing or missing counts as visible (nothing changes)", async () => {
    s.tab = "error";
    renderAt("/automation/linkedin");
    await expectCampaignsPage();
    expect(within(tabBar()!).getByRole("tab", { name: "Inbox" })).toBeTruthy();
  });

  it("off: no Inbox tab and no tab bar; the campaigns page is unchanged; no Inbox data requested", async () => {
    s.tab = "hidden";
    renderAt("/automation/linkedin");
    await expectCampaignsPage();
    expect(tabBar()).toBeNull();
    expect(screen.queryByRole("tab", { name: "Inbox" })).toBeNull();
    expect(screen.queryByText("Sent today")).toBeNull();
    expect(inboxDataCalls()).toEqual([]);
    expect(where()).toBe("/automation/linkedin");
  });

  it("off: ?tab=inbox redirects to /automation/linkedin (campaigns page, no Inbox)", async () => {
    s.tab = "hidden";
    renderAt("/automation/linkedin?tab=inbox");
    await expectCampaignsPage();
    expect(where()).toBe("/automation/linkedin");
    expect(tabBar()).toBeNull();
    expect(screen.queryByText("Sent today")).toBeNull();
    expect(inboxDataCalls()).toEqual([]);
  });

  it("off: the old /automation/linkedin-inbox address also ends on /automation/linkedin", async () => {
    s.tab = "hidden";
    renderAt("/automation/linkedin-inbox", true);
    await expectCampaignsPage();
    expect(where()).toBe("/automation/linkedin");
    expect(tabBar()).toBeNull();
  });

  it("ENABLE_LINKEDIN_INBOX off: as today — no tabs, no redirect, the tab switch is not asked", async () => {
    s.inbox = false;
    s.tab = "hidden";
    renderAt("/automation/linkedin?tab=inbox");
    await expectCampaignsPage();
    expect(tabBar()).toBeNull();
    expect(where()).toBe("/automation/linkedin?tab=inbox");
    expect(paths()).not.toContain("/api/automation/linkedin-inbox-tab");
  });

  it("automation off: Dashboard, as before", async () => {
    s.automation = false;
    renderAt("/automation/linkedin");
    expect(await screen.findByText("Dashboard page")).toBeTruthy();
    expect(paths()).not.toContain("/api/automation/linkedin-inbox-tab");
  });
});
