import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { Layout } from "../src/components/Layout";
import { ToastProvider } from "../src/components/toast";
import { api } from "../src/lib/api";
import { AUTOMATION_NAV_GROUP } from "../src/lib/automation";
import { LINKEDIN_ASSISTANT_NAV_ITEM, withLinkedInAssistantItem } from "../src/lib/linkedinAssistant";
import { LinkedInAssistantPage } from "../src/pages/LinkedInAssistant";

// The "LinkedIn Outreach" page (ENABLE_AUTOMATION + LINKEDIN_OUTREACH_ASSISTANT_ENABLED, admins only).
//   - flag off (config 404), automation off, or an editor: the Dashboard, and no menu item; an editor never asks
//   - "You send each message yourself on LinkedIn." is on the page
//   - Today: progress bar, Open profile in a new tab, Copy note disabled while a variable is missing
//   - Follow-ups: "Request still pending", and "Copy WhatsApp link" copies the wa.me link
//   - every API call goes to the assistant's own endpoints (the mock throws on anything else)

const s = vi.hoisted(() => ({ flag: true, automation: true, role: "ADMIN" }));

const CONFIG = {
  enabled: true,
  sendsNothing: true,
  variables: ["first_name", "last_name", "company", "role"],
  statuses: [
    { key: "new", label: "New" },
    { key: "sent", label: "Sent" },
    { key: "accepted", label: "Accepted" },
    { key: "replied", label: "Replied" },
    { key: "whatsapp", label: "Moved to WhatsApp" },
    { key: "not_interested", label: "Not interested" },
    { key: "no_response", label: "No response" },
  ],
  actions: [
    { key: "sent", label: "Sent" },
    { key: "accepted", label: "Accepted" },
    { key: "replied", label: "Replied" },
    { key: "whatsapp", label: "Moved to WhatsApp" },
    { key: "not_interested", label: "Not interested" },
    { key: "skip", label: "Skip" },
    { key: "follow_up", label: "Follow-up sent" },
    { key: "no_response", label: "No response" },
  ],
  limits: { noteMax: 300, noteWarn: 200, messageMax: 8000, nameMax: 120, notesMax: 1000, whatsappTextMax: 500, goal: { default: 15, min: 1, max: 100 }, addMax: 1000 },
  followUps: { minDays: 5, maxDays: 7, max: 2 },
};
const WA = "https://wa.me/919092490661?text=Hi%2C%20I'm%20Priya%20from%20Acme.";
const contact = (id: string, over: Record<string, unknown>) => ({
  id,
  profileUrl: `https://www.linkedin.com/in/${id}`,
  name: id,
  firstName: id,
  lastName: null,
  company: "Acme",
  role: "CTO",
  notes: null,
  source: "csv",
  templateId: "t1",
  status: "new",
  skippedOn: null,
  sentAt: null,
  acceptedAt: null,
  repliedAt: null,
  whatsappAt: null,
  closedAt: null,
  followUps: 0,
  lastFollowUpAt: null,
  createdAt: "2026-12-10T00:00:00Z",
  draft: {
    template: { id: "t1", name: "Intro" },
    note: { text: `Hi ${id}, glad to connect.`, missing: [], ready: true, length: 25, tooLong: false, warn: false },
    followUp: { number: 1, text: `Thanks ${id}`, missing: [], ready: true },
    whatsapp: { link: WA, missing: [] },
  },
  ...over,
});

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: s.role, email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  const B = "/api/automation/linkedin-assistant";
  return {
    ...real,
    api: vi.fn(async (path: string, opts?: { method?: string }) => {
      const method = opts?.method ?? "GET";
      if (path === "/api/settings/sidebar") return { hiddenItems: [] };
      if (path === "/api/branding") return { labels: { appName: "Kagzso" }, customized: [] };
      if (path === "/api/ai-calls/config") return { enabled: false, configured: false, canStart: false, flowEditor: false, languages: [] };
      if (path === "/api/whatsapp/inbox/unread-count") return { messages: 0, conversations: 0 };
      if (path === "/api/import-filter/config") return { enabled: false };
      if (path === "/api/automation/meta-ads/config" || path === "/api/automation/google-ads/config") throw new real.ApiError(404, "not found");
      if (path === "/api/automation/config") {
        if (!s.automation) throw new real.ApiError(404, "Automation not found");
        return { enabled: true, linkedin: { adsConfigured: true, dmAvailable: false, dmReason: "x" }, instagram: { adsConfigured: true, messagingConfigured: true, humanAgentEnabled: false } };
      }
      if (path === `${B}/config`) {
        if (!s.flag) throw new real.ApiError(404, "LinkedIn Outreach not found");
        return CONFIG;
      }
      if (path === `${B}/today`)
        return {
          day: "2026-12-10",
          goal: 15,
          sentToday: 3,
          remaining: 12,
          waiting: 2,
          items: [
            contact("priya", {}),
            contact("arun", {
              company: null,
              draft: { template: { id: "t1", name: "Intro" }, note: { text: "Hi arun at [company missing]", missing: ["company"], ready: false, length: 27, tooLong: false, warn: false }, followUp: null, whatsapp: { link: WA, missing: ["company"] } },
            }),
          ],
        };
      if (path === `${B}/follow-ups`)
        return {
          maxFollowUps: 2,
          items: [
            { ...contact("kavya", { status: "sent", sentAt: "2026-12-07T00:00:00Z" }), followUp: { state: "pending_request", days: 3 } },
            { ...contact("priya", { status: "accepted", sentAt: "2026-12-01T00:00:00Z" }), followUp: { state: "due", days: 6, number: 1 } },
          ],
        };
      if (path === `${B}/contacts/priya/action` && method === "POST") return { contact: {}, label: "Sent" };
      throw new Error(`unexpected API call: ${method} ${path}`);
    }),
  };
});

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
function renderAt(path: string, withLayout = false) {
  const page = <LinkedInAssistantPage />;
  render(
    <QueryClientProvider client={client()}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={[path]}>
            {withLayout ? (
              <Layout>
                <p>page</p>
              </Layout>
            ) : (
              <Routes>
                <Route path="/" element={<p>dashboard</p>} />
                <Route path="/automation/linkedin-assistant" element={page} />
              </Routes>
            )}
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const calls = () => vi.mocked(api).mock.calls.map(([p, o]) => `${(o as { method?: string } | undefined)?.method ?? "GET"} ${p}`);

beforeEach(() => {
  Object.assign(s, { flag: true, automation: true, role: "ADMIN" });
  vi.mocked(api).mockClear();
  localStorage.clear();
});
afterEach(cleanup);

describe("access and menu", () => {
  it("flag off, automation off, or an editor: the Dashboard (an editor never asks)", async () => {
    s.flag = false;
    renderAt("/automation/linkedin-assistant");
    expect(await screen.findByText("dashboard")).toBeTruthy();
    cleanup();
    Object.assign(s, { flag: true, automation: false });
    renderAt("/automation/linkedin-assistant");
    expect(await screen.findByText("dashboard")).toBeTruthy();
    cleanup();
    Object.assign(s, { automation: true, role: "EDITOR" });
    vi.mocked(api).mockClear();
    renderAt("/automation/linkedin-assistant");
    expect(await screen.findByText("dashboard")).toBeTruthy();
    expect(calls().some((c) => c.includes("/linkedin-assistant"))).toBe(false);
  });

  it("the menu item is added only when on", () => {
    expect(withLinkedInAssistantItem(AUTOMATION_NAV_GROUP, false)).toBe(AUTOMATION_NAV_GROUP);
    expect(withLinkedInAssistantItem(AUTOMATION_NAV_GROUP, true).items.at(-1)).toEqual(LINKEDIN_ASSISTANT_NAV_ITEM);
  });

  it("sidebar: “LinkedIn Outreach” for an admin only while the flag is on", async () => {
    renderAt("/", true);
    expect(await screen.findByRole("link", { name: /LinkedIn Outreach/ })).toBeTruthy();
    cleanup();
    s.flag = false;
    renderAt("/", true);
    await screen.findByRole("link", { name: /LinkedIn Automation/ });
    await waitFor(() => expect(calls()).toContain("GET /api/automation/linkedin-assistant/config"));
    expect(screen.queryByRole("link", { name: /LinkedIn Outreach/ })).toBeNull();
    cleanup();
    Object.assign(s, { flag: true, role: "EDITOR" });
    vi.mocked(api).mockClear();
    renderAt("/", true);
    await screen.findByRole("link", { name: /LinkedIn Automation/ });
    expect(screen.queryByRole("link", { name: /LinkedIn Outreach/ })).toBeNull();
    expect(calls().some((c) => c.includes("/linkedin-assistant"))).toBe(false);
  });
});

describe("the page", () => {
  it("says the admin sends each message; Today shows the goal, Open profile in a new tab, Copy note blocked on a missing variable", async () => {
    renderAt("/automation/linkedin-assistant");
    expect(await screen.findByText(/You send each message yourself on LinkedIn\./)).toBeTruthy();
    const bar = await screen.findByRole("progressbar", { name: "Today's goal" });
    expect(bar.getAttribute("aria-valuenow")).toBe("3");
    expect(screen.getByText("3 of 15 sent")).toBeTruthy();

    const priya = screen.getByRole("region", { name: "priya" });
    const open = within(priya).getByRole("link", { name: "Open profile" });
    expect(open.getAttribute("href")).toBe("https://www.linkedin.com/in/priya");
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toContain("noopener");
    expect((within(priya).getByRole("button", { name: "Copy note" }) as HTMLButtonElement).disabled).toBe(false);
    for (const b of ["Sent", "Not interested", "Skip"]) expect(within(priya).getByRole("button", { name: b })).toBeTruthy();

    const arun = screen.getByRole("region", { name: "arun" });
    expect((within(arun).getByRole("button", { name: "Copy note" }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(arun).getByRole("alert").textContent).toMatch(/Missing: \{\{company\}\}/);
    expect(within(arun).getByText("Hi arun at [company missing]")).toBeTruthy();

    fireEvent.click(within(priya).getByRole("button", { name: "Sent" }));
    await waitFor(() => expect(calls()).toContain("POST /api/automation/linkedin-assistant/contacts/priya/action"));
  });

  it("Follow-ups: request still pending, and Copy WhatsApp link copies the wa.me link", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    renderAt("/automation/linkedin-assistant");
    fireEvent.click(await screen.findByRole("tab", { name: "Follow-ups" }));
    const kavya = await screen.findByRole("region", { name: "kavya" });
    expect(within(kavya).getByText("Request still pending · 3 days")).toBeTruthy();
    expect(within(kavya).queryByRole("button", { name: "Copy WhatsApp link" })).toBeNull();
    const priya = screen.getByRole("region", { name: "priya" });
    expect(within(priya).getByText(/Follow-up 1 due · 6 days/)).toBeTruthy();
    fireEvent.click(within(priya).getByRole("button", { name: "Copy WhatsApp link" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(WA));
    expect(WA.startsWith("https://wa.me/919092490661?text=")).toBe(true);
  });
});
