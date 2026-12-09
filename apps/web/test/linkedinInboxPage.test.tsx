import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { Layout } from "../src/components/Layout";
import { api } from "../src/lib/api";
import { AUTOMATION_NAV_GROUP } from "../src/lib/automation";
import { withLinkedInInboxItem } from "../src/lib/linkedinInbox";
import { LinkedInInboxPage } from "../src/pages/LinkedInInbox";
import { LinkedInAutomationPage } from "../src/pages/LinkedInAutomation";

// LinkedIn Inbox page (ENABLE_AUTOMATION + ENABLE_LINKEDIN_INBOX):
//   - flag off → Dashboard; no menu item; no button on LinkedIn Automation
//   - flag on → "LinkedIn Inbox" right below "LinkedIn Automation" in the menu, and a header button on that page
//   - Assisted (default): one card with the personalised message, Open LinkedIn / Copy / Mark sent / Mark request sent / Skip
//   - the daily cap stops the queue with a clear message; paused shows the banner
//   - Full auto: hidden unless the API offers it; turning it on needs the red warning's checkbox
//   - template editor: live preview with variables, the 200-character note counter blocks Save

const s = vi.hoisted(() => ({
  inbox: true,
  automation: true,
  role: "ADMIN",
  fullAuto: false,
  mode: "assisted" as "assisted" | "full_auto",
  paused: false,
  gate: { ok: true, kinds: ["dm", "request"] } as any,
  card: null as any,
  posts: [] as Array<{ path: string; json: any }>,
}));

const SETTINGS = () => ({
  mode: s.mode,
  savedMode: s.mode,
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
  paused: s.paused,
  pauseReason: s.paused ? "LinkedIn showed a CAPTCHA. The run was paused; nothing will be sent until an admin resumes it." : null,
  pausedAt: null,
  consecutiveFailures: 0,
  nextActionAt: null,
  fullAutoConsent: s.mode === "full_auto" ? { email: "a@example.com", at: new Date().toISOString() } : null,
});
const LIMIT = (d: number, max: number, min = 1) => ({ default: d, min, max });
const CONFIG = () => ({
  enabled: true,
  fullAutoAvailable: s.fullAuto,
  fullAutoWarning: "LinkedIn's terms prohibit automated messaging. Your account can be restricted or banned. Use at your own risk.",
  limits: { dailyDmCap: LIMIT(20, 50), dailyRequestCap: LIMIT(10, 25), weeklyRequestCap: LIMIT(60, 100), gapMinSeconds: LIMIT(60, 600, 60), gapMaxSeconds: LIMIT(180, 900, 60) },
  noteMax: 200,
  maxMediaPerTemplate: 5,
  maxConsecutiveFailures: 3,
  queueMaxContacts: 1000,
  media: { image: { maxBytes: 5242880, types: ["image/jpeg", "image/png", "image/webp"] }, video: { maxBytes: 20971520, types: ["video/mp4"] } },
  variables: ["first_name", "last_name", "company", "position"],
});
const CARD = {
  actionId: "a1",
  kind: "dm",
  contact: { id: "c1", name: "Priya Raman", firstName: "Priya", lastName: "Raman", company: "Acme", position: "CTO", profileUrl: "https://www.linkedin.com/in/priya-raman", connectionStatus: "connected" },
  template: { id: "t1", name: "Intro" },
  message: "Hi Priya, I saw your work at Acme as CTO.",
  note: "Hi Priya, would love to connect.",
  missing: [],
  media: [],
  openUrl: "https://www.linkedin.com/in/priya-raman",
};

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: s.role, email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    apiResponse: vi.fn(async () => new Response(new Blob([]), { status: 200 })),
    api: vi.fn(async (path: string, opts?: { method?: string; json?: any }) => {
      const method = opts?.method ?? "GET";
      if (method !== "GET") s.posts.push({ path, json: opts?.json });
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
      if (path === "/api/automation/linkedin-inbox/overview")
        return {
          settings: SETTINGS(),
          stats: { sentToday: 3, dmToday: 2, requestsToday: 1, requestsThisWeek: 4, remainingToday: { dm: 18, request: 9 }, caps: { dailyDm: 20, dailyRequest: 10, weeklyRequest: 60 }, queued: 5, waiting: 1, failed: 0, replied: 2, requestsPending: 3, contacts: 40 },
          gate: s.gate,
          runner: s.mode === "full_auto" ? { keyActive: false, keyExpiresAt: null, seenAt: null, loggedIn: false } : null,
        };
      if (path === "/api/automation/linkedin-inbox/queue/next") return { card: s.card, gate: s.gate };
      if (path.startsWith("/api/automation/linkedin-inbox/actions")) return { items: [], total: 0, page: 1, pageSize: 100 };
      if (path === "/api/automation/linkedin-inbox/templates") return { items: [] };
      if (path === "/api/automation/linkedin-inbox/queue/a1/complete") return { status: "sent", kind: "dm", gapSeconds: 90 };
      if (path === "/api/automation/linkedin-inbox/mode") return { settings: SETTINGS() };
      if (path === "/api/automation/linkedin/status")
        return { platform: "linkedin", ads: { configured: true, connected: true, account: { id: "1", name: "LI", currency: "INR", status: "ACTIVE" }, error: null }, dm: { available: false, reason: "x" } };
      if (path === "/api/automation/linkedin/campaigns") return { campaigns: [], metricsError: null, currency: "INR" };
      if (path.startsWith("/api/automation/linkedin/ads")) throw new real.ApiError(404, "not found");
      throw new Error(`unexpected API call: ${method} ${path}`);
    }),
  };
});

function renderAt(path: string, withLayout = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const routes = (
    <Routes>
      <Route path="/" element={<div>Dashboard page</div>} />
      <Route path="/automation/linkedin-inbox" element={<LinkedInInboxPage />} />
      <Route path="/automation/linkedin" element={<LinkedInAutomationPage />} />
    </Routes>
  );
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={[path]}>{withLayout ? <Layout>{routes}</Layout> : routes}</MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  Object.assign(s, { inbox: true, automation: true, role: "ADMIN", fullAuto: false, mode: "assisted", paused: false, gate: { ok: true, kinds: ["dm", "request"] }, card: CARD, posts: [] });
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.mocked(api).mockClear();
});

describe("switch and menu", () => {
  it("flag off → the address goes to the Dashboard", async () => {
    s.inbox = false;
    renderAt("/automation/linkedin-inbox");
    expect(await screen.findByText("Dashboard page")).toBeTruthy();
  });

  it("the menu item sits right below LinkedIn Automation, only with the flag on", async () => {
    expect(withLinkedInInboxItem(AUTOMATION_NAV_GROUP, true).items.map((i) => i.label)).toEqual(["LinkedIn Automation", "LinkedIn Inbox", "Instagram Automation"]);
    expect(withLinkedInInboxItem(AUTOMATION_NAV_GROUP, false)).toBe(AUTOMATION_NAV_GROUP);

    renderAt("/", true);
    const nav = await screen.findByRole("link", { name: /LinkedIn Inbox/ });
    expect(nav.getAttribute("href")).toBe("/automation/linkedin-inbox");
    cleanup();
    s.inbox = false;
    renderAt("/", true);
    await screen.findByRole("link", { name: /LinkedIn Automation/ });
    expect(screen.queryByRole("link", { name: /LinkedIn Inbox/ })).toBeNull();
  });

  it("LinkedIn Automation gets a LinkedIn Inbox button only with the flag on", async () => {
    renderAt("/automation/linkedin");
    fireEvent.click(await screen.findByRole("button", { name: "LinkedIn Inbox" }));
    expect(await screen.findByRole("heading", { name: /LinkedIn Inbox/ })).toBeTruthy();
    cleanup();
    s.inbox = false;
    renderAt("/automation/linkedin");
    await screen.findByRole("button", { name: "Refresh" });
    expect(screen.queryByRole("button", { name: "LinkedIn Inbox" })).toBeNull();
  });
});

describe("Assisted mode", () => {
  it("shows one card with the personalised message and the five actions; Mark sent records it", async () => {
    renderAt("/automation/linkedin-inbox");
    const card = await screen.findByRole("region", { name: "Next contact" });
    expect(within(card).getByTestId("li-card-text").textContent).toBe("Hi Priya, I saw your work at Acme as CTO.");
    const open = within(card).getByRole("link", { name: "Open LinkedIn" });
    expect(open.getAttribute("href")).toBe("https://www.linkedin.com/in/priya-raman");
    expect(open.getAttribute("target")).toBe("_blank");
    for (const name of ["Copy message", "Mark sent", "Mark request sent", "Skip"]) expect(within(card).getByRole("button", { name })).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "Mark sent" }));
    await waitFor(() => expect(s.posts).toContainEqual({ path: "/api/automation/linkedin-inbox/queue/a1/complete", json: { outcome: "sent_dm" } }));
    // counters
    expect(screen.getByText("Sent today").parentElement!.textContent).toContain("3");
    expect(screen.getByText("Remaining today").parentElement!.textContent).toContain("18 / 20 messages");
  });

  it("the daily cap stops the queue with a clear message", async () => {
    s.card = null;
    s.gate = { ok: false, reason: "caps_reached", message: "Today's limits are reached. The queue continues tomorrow.", until: null };
    renderAt("/automation/linkedin-inbox");
    expect(await screen.findByText("Today's limits are reached. The queue continues tomorrow.")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Next contact" })).toBeNull();
  });

  it("paused → red banner with the reason; only admins get Resume", async () => {
    s.paused = true;
    s.card = null;
    s.gate = { ok: false, reason: "paused", message: "x", until: null };
    renderAt("/automation/linkedin-inbox");
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toMatch(/Paused.*CAPTCHA/);
    expect(within(banner).getByRole("button", { name: "Resume" })).toBeTruthy();
    cleanup();
    s.role = "EDITOR";
    renderAt("/automation/linkedin-inbox");
    expect(within(await screen.findByRole("alert")).queryByRole("button", { name: "Resume" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Settings" })).toBeNull(); // settings: admins only
  });
});

describe("mode toggle", () => {
  it("Full auto is hidden while the API doesn't offer it (flag off by default)", async () => {
    renderAt("/automation/linkedin-inbox");
    const group = await screen.findByRole("group", { name: "Mode" });
    expect(within(group).getByRole("button", { name: "Assisted" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(group).queryByRole("button", { name: "Full auto" })).toBeNull();
  });

  it("turning it on shows the red warning and needs the checkbox", async () => {
    s.fullAuto = true;
    renderAt("/automation/linkedin-inbox");
    fireEvent.click(await screen.findByRole("button", { name: "Full auto" }));
    const dialog = await screen.findByText("Turn on Full auto?");
    const modal = dialog.closest("div.max-h-\\[85vh\\]") as HTMLElement;
    expect(within(modal).getByRole("alert").textContent).toBe(CONFIG().fullAutoWarning);
    const go = within(modal).getByRole("button", { name: "Turn on Full auto" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.click(within(modal).getByRole("checkbox"));
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    await waitFor(() => expect(s.posts).toContainEqual({ path: "/api/automation/linkedin-inbox/mode", json: { mode: "full_auto", confirm: true } }));
  });
});

describe("template editor", () => {
  it("live preview fills the variables; a note over 200 characters blocks Save", async () => {
    renderAt("/automation/linkedin-inbox");
    fireEvent.click(await screen.findByRole("tab", { name: "Templates" }));
    fireEvent.click(await screen.findByRole("button", { name: "New template" }));
    fireEvent.change(screen.getByLabelText("Template name"), { target: { value: "Intro" } });
    fireEvent.change(screen.getByLabelText("Message (connected people)"), { target: { value: "Hi {{first_name}} at {{company}}" } });
    expect(screen.getByTestId("li-preview").textContent).toBe("Hi Priya at Acme Pvt Ltd");
    const note = screen.getByLabelText("Connection request note (not connected people)");
    fireEvent.change(note, { target: { value: "a".repeat(200) } });
    expect(screen.getByText(/200 \/ 200 characters/)).toBeTruthy();
    const save = screen.getByRole("button", { name: "Save and add files" }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.change(note, { target: { value: "a".repeat(201) } });
    expect(screen.getByRole("alert").textContent).toMatch(/201 \/ 200 characters/);
    expect(save.disabled).toBe(true);
    fireEvent.change(note, { target: { value: "Hi {{nickname}}" } });
    expect(screen.getByText(/Unknown variable: \{\{nickname\}\}/)).toBeTruthy();
    expect(save.disabled).toBe(true);
  });
});
