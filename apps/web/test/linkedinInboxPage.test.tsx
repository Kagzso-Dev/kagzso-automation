import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { Layout } from "../src/components/Layout";
import { api } from "../src/lib/api";
import { App } from "../src/App";
import { LinkedInAutomationPage } from "../src/pages/LinkedInAutomation";

// LinkedIn Inbox = the "Inbox" tab of LinkedIn Automation (ENABLE_AUTOMATION + ENABLE_LINKEDIN_INBOX):
//   - flag off → no tabs, the campaigns page as before (?tab=inbox too)
//   - flag on → "Campaigns & Ads" (default, the campaigns page unchanged) and "Inbox" tabs; the tab is in the
//     address (?tab=inbox); the old /automation/linkedin-inbox redirects there; no separate sidebar item
//   - Assisted (default): one card with the personalised message, Open LinkedIn / Copy / Mark sent / Mark request sent / Skip
//   - the daily cap stops the queue with a clear message; paused shows the banner
//   - Full auto: hidden unless the API offers it; turning it on needs the red warning's checkbox
//   - template editor: live preview with variables, the 200-character note counter blocks Save
//   - Run DM: hidden with the Full auto flag off; the form needs the red risk box; the live panel highlights the
//     current step, shows the contact and the countdown; Flow view; Stop; a paused run shows the reason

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
  run: null as any,
  runDm: null as any, // Settings → Run DM, as the API keeps it
  adsConnected: true,
}));

const RUN_DM = () => ({
  enabled: true,
  helperUrl: "http://127.0.0.1:8765",
  helperToken: { set: true, masked: "lir_••••••••a1B2", createdAt: "2026-12-09T10:00:00.000Z", createdBy: "a@example.com" },
  dailyDmCap: 20,
  dailyRequestCap: 10,
  weeklyRequestCap: 60,
  gapMinSeconds: 60,
  gapMaxSeconds: 180,
  startTime: "10:00",
  endTime: "18:00",
  timezone: "Asia/Kolkata",
  fallbackCompany: null,
  fallbackPosition: null,
});
const RUN_DM_LIMITS = () => ({ dailyDmCap: LIMIT(20, 50), dailyRequestCap: LIMIT(10, 25), weeklyRequestCap: LIMIT(60, 60), gapMinSeconds: LIMIT(60, 600, 60), gapMaxSeconds: LIMIT(180, 900, 60) });

const FLOW = [
  { key: "write", n: "1", name: "Write in inbox", hint: "text, image, video" },
  { key: "open_linkedin", n: "2", name: "Click Open LinkedIn", hint: "you log in, incl. 2FA" },
  { key: "messaging", n: "3", name: "Messaging page", hint: "pick business contacts" },
  { key: "connected", n: "4", name: "Already connected?", hint: "connected / not connected / pending" },
  { key: "send_dm", n: "5A", name: "Send DM", hint: "text + image or video" },
  { key: "send_request", n: "5B", name: "Send connect request", hint: "short note, no media" },
  { key: "limits", n: "6", name: "Limit check", hint: "daily cap, random gap" },
  { key: "log", n: "7", name: "Log result", hint: "sent, pending, replied" },
  { key: "next", n: "8", name: "Next contact, or stop", hint: "queue empty, cap, window, Stop" },
];
const RUN = (o: Record<string, unknown> = {}) => ({
  id: "r1",
  status: "running",
  templateId: "t1",
  templateName: "Intro",
  requestedCount: 5,
  maxCount: 5,
  processed: 1,
  counts: { sentDm: 1, sentRequest: 0, skipped: 0, pending: 0, failed: 0, replied: 0 },
  currentStep: "send_dm",
  currentContactName: "Arun Kumar",
  nextActionAt: new Date(Date.now() + 95_000).toISOString(),
  endReason: null,
  endMessage: null,
  startedByEmail: "a@example.com",
  startedAt: new Date().toISOString(),
  endedAt: null,
  helperSeenAt: new Date().toISOString(),
  ...o,
});
const RUNS_CURRENT = () => ({
  run: s.run,
  steps: s.run ? [{ id: "st1", step: "send_dm", contactName: "Priya Raman", actionId: "a1", result: "sent", detail: null, error: null, createdAt: new Date().toISOString() }] : [],
  flow: FLOW,
  options: { enabled: s.runDm?.enabled ?? true, templates: [{ id: "t1", name: "Intro", queued: 7 }], capacity: { total: 4, dm: 3, request: 1 }, window: { open: true, closesAt: null }, maxContacts: 200 },
  helper: { keyActive: true, keyExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), seenAt: new Date().toISOString(), loggedIn: true, url: s.runDm?.helperUrl ?? null, tokenSet: !!s.runDm?.helperToken?.set },
});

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
      if (path === "/api/automation/linkedin-inbox/runs/current") return RUNS_CURRENT();
      if (path === "/api/automation/linkedin-inbox/settings/run-dm") {
        if (method === "PUT") s.runDm = { ...s.runDm, ...opts!.json };
        return { settings: s.runDm, limits: RUN_DM_LIMITS() };
      }
      if (path === "/api/automation/linkedin-inbox/settings/run-dm/token") {
        if (method === "DELETE") {
          s.runDm = { ...s.runDm, helperToken: { set: false } };
          return { settings: s.runDm };
        }
        s.runDm = { ...s.runDm, helperToken: { set: true, masked: "lir_••••••••Zz9Q", createdAt: new Date().toISOString(), createdBy: "a@example.com" } };
        return { token: "lir_THIS-IS-THE-NEW-TOKEN-shown-once-Zz9Q", settings: s.runDm };
      }
      if (path === "/api/automation/linkedin-inbox/events") return { items: [] };
      if (path === "/api/automation/linkedin-inbox/runs") return { run: RUN({ status: "waiting_helper" }) };
      if (path === "/api/automation/linkedin-inbox/runs/r1/stop") return { run: RUN({ status: "paused", endReason: "stopped", endMessage: "Stopped by a@example.com." }) };
      if (path === "/api/automation/linkedin/status")
        return s.adsConnected
          ? { platform: "linkedin", ads: { configured: true, connected: true, account: { id: "1", name: "LI", currency: "INR", status: "ACTIVE" }, error: null }, dm: { available: false, reason: "x" } }
          : { platform: "linkedin", ads: { configured: true, connected: false, account: null, error: { code: "token_invalid", message: "LinkedIn rejected the access token." } }, dm: { available: false, reason: "x" } };
      if (path === "/api/automation/linkedin/campaigns") return { campaigns: [], metricsError: null, currency: "INR" };
      if (path.startsWith("/api/automation/linkedin/ads")) throw new real.ApiError(404, "not found");
      throw new Error(`unexpected API call: ${method} ${path}`);
    }),
  };
});

const INBOX = "/automation/linkedin?tab=inbox";

/** The current address, to check the tab is kept in the URL. */
function Where() {
  const l = useLocation();
  return <output data-testid="location">{l.pathname + l.search}</output>;
}

/** `how`: just the routes; inside the Layout (sidebar); or the real App (its routes, incl. the old-address redirect). */
function renderAt(path: string, how: boolean | "app" = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const routes = (
    <Routes>
      <Route path="/" element={<div>Dashboard page</div>} />
      <Route path="/automation/linkedin" element={<LinkedInAutomationPage />} />
    </Routes>
  );
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={[path]}>
            {how === "app" ? <App /> : how ? <Layout>{routes}</Layout> : routes}
            <Where />
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const where = () => screen.getByTestId("location").textContent;
const pageTab = (name: string) => within(screen.getByRole("tablist", { name: "LinkedIn Automation" })).getByRole("tab", { name });

beforeEach(() => {
  Object.assign(s, { inbox: true, automation: true, role: "ADMIN", fullAuto: false, mode: "assisted", paused: false, gate: { ok: true, kinds: ["dm", "request"] }, card: CARD, posts: [], run: null, runDm: RUN_DM(), adsConnected: true });
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.mocked(api).mockClear();
});

describe("tabs on LinkedIn Automation, switch and menu", () => {
  it("flag off → no tabs: the campaigns page as before, ?tab=inbox too; automation off → Dashboard", async () => {
    s.inbox = false;
    renderAt(INBOX);
    expect(await screen.findByRole("button", { name: "Create campaign" })).toBeTruthy();
    expect(screen.queryByRole("tablist", { name: "LinkedIn Automation" })).toBeNull();
    expect(screen.queryByText("Sent today")).toBeNull();
    cleanup();
    s.automation = false;
    renderAt(INBOX);
    expect(await screen.findByText("Dashboard page")).toBeTruthy();
  });

  it("the sidebar has no separate LinkedIn Inbox item (flag on)", async () => {
    renderAt("/", true);
    const li = await screen.findByRole("link", { name: /LinkedIn Automation/ });
    expect(li.getAttribute("href")).toBe("/automation/linkedin");
    expect(screen.queryByRole("link", { name: /LinkedIn Inbox/ })).toBeNull();
    expect(screen.getAllByRole("link").some((a) => a.getAttribute("href") === "/automation/linkedin-inbox")).toBe(false);
  });

  it("Campaigns & Ads is the default tab: the campaigns page unchanged, no Inbox button, no Inbox calls", async () => {
    renderAt("/automation/linkedin");
    expect(await screen.findByRole("button", { name: "Create campaign" })).toBeTruthy();
    expect(pageTab("Campaigns & Ads").getAttribute("aria-selected")).toBe("true");
    expect(pageTab("Inbox").getAttribute("aria-selected")).toBe("false");
    expect(screen.getByRole("heading", { level: 1, name: /LinkedIn Automation/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(screen.getByText("LinkedIn account")).toBeTruthy();
    expect(await screen.findByRole("heading", { name: /Campaigns/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "LinkedIn Inbox" })).toBeNull();
    expect(screen.queryByText("Sent today")).toBeNull();
    const paths = vi.mocked(api).mock.calls.map(([p]) => String(p));
    expect(paths).toContain("/api/automation/linkedin/status");
    expect(paths.some((p) => p.startsWith("/api/automation/linkedin-inbox/") && !p.endsWith("/config"))).toBe(false);
    expect(where()).toBe("/automation/linkedin");
  });

  it("switching tabs shows the Inbox (counters, sub-tabs, Import contacts, Export log) and keeps the tab in the URL", async () => {
    renderAt("/automation/linkedin");
    fireEvent.click(await screen.findByRole("tab", { name: "Inbox" }));
    expect(await screen.findByText("Sent today")).toBeTruthy();
    expect(where()).toBe(INBOX);
    expect(pageTab("Inbox").getAttribute("aria-selected")).toBe("true");
    for (const label of ["Remaining today", "Requests pending", "Replied", "Failed"]) expect(screen.getByText(label)).toBeTruthy();
    const sections = screen.getByRole("tablist", { name: "LinkedIn Inbox sections" });
    expect(within(sections).getAllByRole("tab").map((t) => t.textContent)).toEqual(["Queue", "Contacts", "Templates", "Log", "Settings"]);
    expect(screen.getByRole("button", { name: "Import contacts" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Export log" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "LinkedIn Automation" })).toBeNull(); // the old "back" button is gone
    expect(screen.queryByRole("button", { name: "Create campaign" })).toBeNull();

    fireEvent.click(pageTab("Campaigns & Ads"));
    expect(await screen.findByRole("button", { name: "Create campaign" })).toBeTruthy();
    expect(where()).toBe("/automation/linkedin");
  });

  it("?tab=inbox deep link opens the Inbox tab", async () => {
    renderAt(INBOX);
    expect(await screen.findByRole("region", { name: "Next contact" })).toBeTruthy();
    expect(pageTab("Inbox").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("group", { name: "Mode" })).toBeTruthy();
  });

  it("the old /automation/linkedin-inbox address lands on the Inbox tab", async () => {
    renderAt("/automation/linkedin-inbox", "app");
    expect(await screen.findByRole("region", { name: "Next contact" })).toBeTruthy();
    expect(where()).toBe(INBOX);
    expect(pageTab("Inbox").getAttribute("aria-selected")).toBe("true");
  });
});

describe("Assisted mode", () => {
  it("shows one card with the personalised message and the five actions; Mark sent records it", async () => {
    renderAt(INBOX);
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
    renderAt(INBOX);
    expect(await screen.findByText("Today's limits are reached. The queue continues tomorrow.")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Next contact" })).toBeNull();
  });

  it("paused → red banner with the reason; only admins get Resume", async () => {
    s.paused = true;
    s.card = null;
    s.gate = { ok: false, reason: "paused", message: "x", until: null };
    renderAt(INBOX);
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toMatch(/Paused.*CAPTCHA/);
    expect(within(banner).getByRole("button", { name: "Resume" })).toBeTruthy();
    cleanup();
    s.role = "EDITOR";
    renderAt(INBOX);
    expect(within(await screen.findByRole("alert")).queryByRole("button", { name: "Resume" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Settings" })).toBeNull(); // settings: admins only
  });
});

describe("mode toggle", () => {
  it("Full auto is hidden while the API doesn't offer it (flag off by default)", async () => {
    renderAt(INBOX);
    const group = await screen.findByRole("group", { name: "Mode" });
    expect(within(group).getByRole("button", { name: "Assisted" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(group).queryByRole("button", { name: "Full auto" })).toBeNull();
  });

  it("turning it on shows the red warning and needs the checkbox", async () => {
    s.fullAuto = true;
    renderAt(INBOX);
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
    renderAt(INBOX);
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

describe("Run DM", () => {
  it("is hidden while the Full auto flag is off (no button, no panel, no call)", async () => {
    renderAt(INBOX);
    expect(await screen.findByRole("region", { name: "Next contact" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Run DM/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "Run DM" })).toBeNull();
    expect(vi.mocked(api).mock.calls.some(([p]) => String(p).includes("/runs"))).toBe(false);
  });

  it("Assisted: admins get a Run DM… button that opens the risk confirmation; editors don't", async () => {
    s.fullAuto = true;
    renderAt(INBOX);
    fireEvent.click(await screen.findByRole("button", { name: "Run DM…" }));
    expect(await screen.findByText("Turn on Full auto?")).toBeTruthy();
    cleanup();
    s.role = "EDITOR";
    renderAt(INBOX);
    await screen.findByRole("region", { name: "Next contact" });
    expect(screen.queryByRole("button", { name: "Run DM…" })).toBeNull();
  });

  it("the form needs the red risk box and caps the count by today's limits", async () => {
    s.fullAuto = true;
    s.mode = "full_auto";
    renderAt(INBOX);
    const panel = await screen.findByRole("region", { name: "Run DM" });
    expect((await within(panel).findAllByRole("alert"))[0]!.textContent).toBe(CONFIG().fullAutoWarning);
    expect(within(panel).getByText(/Up to 4 now: 3 messages and 1 connection requests left today/)).toBeTruthy();
    const count = within(panel).getByLabelText("How many contacts") as HTMLInputElement;
    fireEvent.change(count, { target: { value: "50" } });
    expect(count.value).toBe("4");
    const go = within(panel).getByRole("button", { name: "Run DM" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    fireEvent.click(within(panel).getByRole("checkbox"));
    expect(go.disabled).toBe(false);
    fireEvent.click(go);
    await waitFor(() => expect(s.posts).toContainEqual({ path: "/api/automation/linkedin-inbox/runs", json: { templateId: "t1", count: 4, confirm: true } }));
  });

  it("the live panel highlights the current step, the contact and the countdown; Flow shows the chart; Stop stops", async () => {
    s.fullAuto = true;
    s.mode = "full_auto";
    s.run = RUN();
    renderAt(INBOX);
    expect((await screen.findByTestId("li-run-step")).textContent).toBe("Step 5A - Send DM");
    expect(screen.getByText("Arun Kumar")).toBeTruthy();
    expect(screen.getByTestId("li-run-countdown").textContent).toMatch(/^Next action in 1:3\d$/);
    const list = screen.getByRole("list", { name: "Run DM steps" });
    expect(list.querySelector('[aria-current="step"]')?.getAttribute("data-step")).toBe("send_dm");

    fireEvent.click(screen.getByRole("button", { name: "Flow" }));
    const chart = await screen.findByRole("figure", { name: "Run DM flow" });
    expect(chart.querySelector('[aria-current="step"]')?.getAttribute("data-step")).toBe("send_dm");
    expect(within(chart).getByText("Already connected?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Live panel" }));

    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    await screen.findByText("Stop this run?");
    fireEvent.click(screen.getAllByRole("button", { name: "Stop" }).at(-1)!); // the confirm dialog's button
    await waitFor(() => expect(s.posts.map((p) => p.path)).toContain("/api/automation/linkedin-inbox/runs/r1/stop"));
  });

  it("a paused run shows the reason in a red banner, with what it did", async () => {
    s.fullAuto = true;
    s.mode = "full_auto";
    s.run = RUN({ status: "paused", endReason: "warning", endMessage: "LinkedIn showed a CAPTCHA. The run was paused.", nextActionAt: null, currentContactName: null });
    renderAt(INBOX);
    const panel = await screen.findByRole("region", { name: "Run DM" });
    const banner = (await within(panel).findAllByRole("alert")).find((a) => /Last run paused/.test(a.textContent ?? ""))!;
    expect(banner.textContent).toMatch(/Last run paused: LinkedIn showed a CAPTCHA/);
    expect(within(banner).getByText("Messages sent").nextSibling?.textContent).toBe("1");
  });
});

describe("Inbox without the LinkedIn Ads connection", () => {
  it("the Inbox tab works while the ads account is disconnected, and never asks the ads API", async () => {
    s.adsConnected = false;
    renderAt(INBOX);
    expect(await screen.findByRole("region", { name: "Next contact" })).toBeTruthy();
    for (const label of ["Sent today", "Remaining today", "Requests pending", "Replied", "Failed"]) expect(screen.getByText(label)).toBeTruthy();
    expect(within(screen.getByRole("tablist", { name: "LinkedIn Inbox sections" })).getAllByRole("tab")).toHaveLength(5);
    const paths = vi.mocked(api).mock.calls.map(([p]) => String(p));
    expect(paths.filter((p) => p.startsWith("/api/automation/linkedin/"))).toEqual([]);
    // Campaigns & Ads still shows the disconnected account as before.
    fireEvent.click(pageTab("Campaigns & Ads"));
    expect(await screen.findByText("Token expired")).toBeTruthy();
  });
});

describe("Settings → Run DM", () => {
  const openSettings = async () => {
    renderAt(INBOX);
    fireEvent.click(await within(await screen.findByRole("tablist", { name: "LinkedIn Inbox sections" })).findByRole("tab", { name: "Settings" }));
    return screen.findByRole("region", { name: "Run DM" }).catch(async () => (await screen.findByRole("heading", { name: "Run DM" })).closest("section") as HTMLElement);
  };

  it("is hidden while the Full auto flag is off", async () => {
    renderAt(INBOX);
    fireEvent.click(await screen.findByRole("tab", { name: "Settings" }));
    await screen.findByRole("heading", { name: "Safety limits" });
    expect(screen.queryByRole("heading", { name: "Run DM" })).toBeNull();
    expect(vi.mocked(api).mock.calls.some(([p]) => String(p).includes("/settings/run-dm"))).toBe(false);
  });

  it("loads the keys, saves them, and they are there after a refresh", async () => {
    s.fullAuto = true;
    const section = await openSettings();
    const dm = (await within(section).findByLabelText("Messages per day")) as HTMLInputElement;
    expect(dm.value).toBe("20");
    expect((within(section).getByLabelText("Helper address") as HTMLInputElement).value).toBe("http://127.0.0.1:8765");
    fireEvent.change(dm, { target: { value: "35" } });
    fireEvent.change(within(section).getByLabelText("Connection requests per day"), { target: { value: "20" } });
    fireEvent.change(within(section).getByLabelText("Fallback company"), { target: { value: "your team" } });
    fireEvent.change(within(section).getByLabelText("Run DM end time: hour"), { target: { value: "5" } }); // 5 PM
    fireEvent.click(within(section).getByRole("button", { name: "Save Run DM settings" }));
    await waitFor(() => expect(s.posts.find((p) => p.path.endsWith("/settings/run-dm"))).toBeTruthy());
    const sent = s.posts.find((p) => p.path.endsWith("/settings/run-dm"))!.json;
    expect(sent).toMatchObject({ enabled: true, dailyDmCap: 35, dailyRequestCap: 20, weeklyRequestCap: 60, endTime: "17:00", fallbackCompany: "your team", helperUrl: "http://127.0.0.1:8765" });
    expect(sent).not.toHaveProperty("helperToken");
    // The Assisted settings were not sent.
    expect(s.posts.some((p) => p.path.endsWith("/linkedin-inbox/settings"))).toBe(false);

    cleanup();
    const again = await openSettings();
    expect(((await within(again).findByLabelText("Messages per day")) as HTMLInputElement).value).toBe("35");
    expect((within(again).getByLabelText("Fallback company") as HTMLInputElement).value).toBe("your team");
  });

  it("validates: max 50 / 25 / 60, end time after start time, the helper address", async () => {
    s.fullAuto = true;
    const section = await openSettings();
    const save = (await within(section).findByRole("button", { name: "Save Run DM settings" })) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    const field = (label: string) => within(section).getByLabelText(label);
    fireEvent.change(field("Messages per day"), { target: { value: "51" } });
    expect(within(section).getByText("1 to 50")).toBeTruthy();
    fireEvent.change(field("Messages per day"), { target: { value: "50" } });
    fireEvent.change(field("Connection requests per day"), { target: { value: "26" } });
    expect(within(section).getByText("1 to 25")).toBeTruthy();
    fireEvent.change(field("Connection requests per day"), { target: { value: "10" } });
    fireEvent.change(field("Connection requests per 7 days"), { target: { value: "61" } });
    expect(within(section).getByText("1 to 60")).toBeTruthy();
    fireEvent.change(field("Connection requests per 7 days"), { target: { value: "60" } });
    expect(save.disabled).toBe(false);
    const endAmPm = within(section).getByRole("radiogroup", { name: "Run DM end time: AM or PM" });
    fireEvent.change(field("Run DM end time: hour"), { target: { value: "9" } });
    fireEvent.click(within(endAmPm).getByRole("radio", { name: "AM" })); // 9 AM, before the 10 AM start
    expect(within(section).getByText("End time must be after the start time")).toBeTruthy();
    expect(save.disabled).toBe(true);
    fireEvent.click(within(endAmPm).getByRole("radio", { name: "PM" })); // 9 PM: fine
    fireEvent.change(field("Helper address"), { target: { value: "ftp://my-pc" } });
    expect(within(section).getByText("Must start with http:// or https://")).toBeTruthy();
    fireEvent.change(field("Helper address"), { target: { value: "http://me:pw@127.0.0.1:8765" } });
    expect(within(section).getByText("Leave out any user name or password")).toBeTruthy();
    expect(save.disabled).toBe(true);
    fireEvent.change(field("Helper address"), { target: { value: "" } });
    expect(save.disabled).toBe(false);
  });

  it("the helper token is masked; a new one is shown once, then only masked again", async () => {
    s.fullAuto = true;
    const section = await openSettings();
    expect((await within(section).findByTestId("li-rd-token")).textContent).toBe("lir_••••••••a1B2");
    expect(section.textContent).not.toMatch(/THIS-IS-THE-NEW-TOKEN/);
    fireEvent.click(within(section).getByRole("button", { name: "New token" }));
    fireEvent.click(await screen.findByRole("button", { name: "Replace" }));
    expect((await screen.findByTestId("li-rd-token-new")).textContent).toBe("lir_THIS-IS-THE-NEW-TOKEN-shown-once-Zz9Q");
    await waitFor(() => expect(screen.getByTestId("li-rd-token").textContent).toBe("lir_••••••••Zz9Q"));

    cleanup(); // a refresh: the token is gone from the page, only the masked value is left
    const again = await openSettings();
    expect((await within(again).findByTestId("li-rd-token")).textContent).toBe("lir_••••••••Zz9Q");
    expect(screen.queryByTestId("li-rd-token-new")).toBeNull();
    expect(document.body.textContent).not.toMatch(/THIS-IS-THE-NEW-TOKEN/);
  });

  it("Run DM off in Settings: the Run DM panel says so and can't start", async () => {
    s.fullAuto = true;
    s.mode = "full_auto";
    s.runDm = { ...RUN_DM(), enabled: false };
    renderAt(INBOX);
    const panel = await screen.findByRole("region", { name: "Run DM" });
    expect(await within(panel).findByText("Run DM is off. Turn it on in Settings → Run DM.")).toBeTruthy();
    fireEvent.click(within(panel).getByRole("checkbox"));
    expect((within(panel).getByRole("button", { name: "Run DM" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(panel).getByTestId("li-run-helper-url").textContent).toContain("http://127.0.0.1:8765");
  });
});
