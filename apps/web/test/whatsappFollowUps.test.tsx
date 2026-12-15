import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { App } from "../src/App";
import { ConfirmProvider } from "../src/components/confirm";
import { applyFilters, dayStats, metaError, NO_FILTERS } from "../src/components/followups/leads";
import { ToastProvider } from "../src/components/toast";
import type { Lead } from "../src/lib/interestedLeads";

// The WhatsApp follow-ups page itself (one page for every language), rendered through the real routes with lib/api mocked:
// the language menu and the address, the menu highlight, the tabs with their totals, the filters, Meta's error codes, the
// lead drawer and the mode. What each action sends is tested in interestedLeads*.test.tsx and callFollowups*.test.tsx.

const now = new Date(2026, 11, 15, 15, 0).getTime();
const at = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000).toISOString();
const lead = (id: string, over: Record<string, unknown> = {}) =>
  ({
    id,
    callLogId: `log-${id}`,
    customerName: id,
    phone: "+919876500001",
    waPhone: "919876500001",
    language: "en",
    callDate: at(1),
    createdAt: at(1),
    status: "new",
    reason: null,
    whatsappConsent: true,
    confidence: 0.9,
    field: "Restaurant",
    topic: null,
    snippet: null,
    consent: { lines: ["Customer: yes"], callId: "c1", at: at(1), savedAt: null, source: "ai", byEmail: null },
    templateName: null,
    canRetry: true,
    sentAt: null,
    result: null,
    qualifiedAt: null,
    contact: { id: null, result: null, note: null, at: null },
    wrongLead: null,
    suppressed: null,
    businessName: null,
    sentBy: null,
    sentByAt: null,
    ...over,
  }) as unknown as Lead;

const s = vi.hoisted(() => ({ role: "ADMIN", mode: "shadow", leads: [] as any[], calls: [] as string[] }));
vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: s.role, email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  const LANGS = [
    { code: "en", name: "English" },
    { code: "ta", name: "Tamil" },
  ];
  return {
    ...real,
    api: vi.fn(async (path: string) => {
      s.calls.push(path);
      const [p, query = ""] = path.split("?");
      const q = new URLSearchParams(query);
      if (p === "/api/settings/sidebar") return { hiddenItems: [] };
      if (p === "/api/branding") return { labels: { appName: "App" }, customized: [] };
      if (p === "/api/ai-calls/config") return { enabled: true, configured: true, canStart: true, flowEditor: true, languages: LANGS.map((l) => ({ ...l, configured: true, enabled: true })) };
      if (p === "/api/ai-calls/recordings/status") return { items: { "log-Ravi": "completed" } };
      if (p === "/api/interested-leads/config")
        return { mode: s.mode, effectiveMode: s.mode, fullAutoAvailable: false, hasLeads: true, canEdit: s.role === "ADMIN", canFlag: true, languages: LANGS, decisions: [] };
      if (p === "/api/interested-leads/leads") {
        const tab = q.get("tab");
        const items = s.leads.filter((l) => (!q.get("language") || l.language === q.get("language")) && (tab === "needs_review" ? l.status === tab : tab === "leads" ? l.status !== "needs_review" : tab !== "deleted"));
        const size = Number(q.get("pageSize"));
        return { total: items.length, items: items.slice((Number(q.get("page")) - 1) * size, Number(q.get("page")) * size) };
      }
      if (p.endsWith("/transcript")) return { lines: [{ index: 0, speaker: "agent", text: "Agent: வணக்கம்" }, { index: 1, speaker: "customer", text: "Customer: சரி, அனுப்புங்கள்" }] };
      if (p === "/api/interested-leads/auto" || p === "/api/interested-leads/opt-outs") return { total: 3, items: [] };
      throw new real.ApiError(404, `unexpected API call: ${path}`);
    }),
  };
});

const Where = () => {
  const l = useLocation();
  return <output data-testid="location">{l.pathname + l.search}</output>;
};
const open = (path: string) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={[path]}>
            <App />
            <Where />
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
const where = () => screen.getByTestId("location").textContent;
const names = () => screen.getAllByTestId("il-lead-row").map((r) => within(r).getByRole("checkbox").getAttribute("aria-label")!.replace("Select ", ""));
const rowOf = async (name: string) => (await screen.findByRole("button", { name })).closest("tr")!;

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ["Date"] });
  Object.assign(s, { role: "ADMIN", mode: "shadow", calls: [] });
  s.leads = [
    lead("Ravi", { contact: { id: "c", result: "created", note: null, at: at(1) } }),
    lead("Priya", { language: "ta", field: "Salon", status: "failed", reason: "Meta 131049: This message was not delivered to maintain healthy ecosystem engagement.", sentBy: "x@y.test", sentByAt: at(1) }),
    lead("Old", { field: "Salon", callDate: at(24 * 20), createdAt: at(24 * 20) }),
    lead("Asha", { language: "ta", status: "needs_review", reason: "No consent evidence" }),
  ];
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("addresses and languages", () => {
  it("the old preview address goes to the page", async () => {
    open("/whatsapp-followups/preview");
    await rowOf("Ravi");
    expect(where()).toBe("/whatsapp-followups");
    expect(names()).toEqual(["Ravi", "Old"]); // English leads only
  });

  it("the Language menu goes to the language's own address (the tab stays), and the menu on the left follows", async () => {
    open("/whatsapp-followups?tab=needs_review");
    await screen.findByText("Nothing needs review");
    const active = () => screen.getAllByRole("link", { name: "WhatsApp follow-ups" }).filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.getAttribute("href"));
    await waitFor(() => expect(active()).toEqual(["/whatsapp-followups"]));
    const menu = screen.getByLabelText("Language");
    await waitFor(() => expect([...(menu as HTMLSelectElement).options].map((o) => o.text)).toEqual(["All languages", "English", "Tamil"]));
    fireEvent.change(menu, { target: { value: "ta" } });
    await rowOf("Asha");
    expect(where()).toBe("/ta/whatsapp-followups?tab=needs_review");
    await waitFor(() => expect(active()).toEqual(["/ta/whatsapp-followups"]));
    fireEvent.change(screen.getByLabelText("Language"), { target: { value: "all" } });
    await waitFor(() => expect(where()).toBe("/whatsapp-followups?lang=all&tab=needs_review"));
    expect(s.calls.some((c) => c === "/api/interested-leads/leads?tab=needs_review&page=1&pageSize=25")).toBe(true); // no language: every one
  });
});

describe("the page", () => {
  it("every tab with its total; editors get no Deleted and no Opt-outs, not even in the address", async () => {
    open("/whatsapp-followups");
    await rowOf("Ravi");
    expect(screen.getAllByRole("tab").map((t) => t.getAttribute("aria-label"))).toEqual(["Leads", "Needs review", "Templates", "Shadow decisions", "Auto-sent", "Opt-outs", "Deleted", "All"]);
    await waitFor(() => expect(screen.getByRole("tab", { name: "Leads" }).textContent).toBe("Leads2"));
    cleanup();
    s.role = "EDITOR";
    s.calls = [];
    open("/whatsapp-followups?tab=deleted");
    await screen.findByRole("button", { name: "Ravi" });
    expect(screen.queryByRole("tab", { name: "Deleted" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Opt-outs" })).toBeNull();
    expect(s.calls.filter((c) => /tab=deleted|opt-outs/.test(c))).toEqual([]);
  });

  it("the mode is shown, and only Settings changes it; the Shadow note can be closed", async () => {
    open("/whatsapp-followups");
    const badge = await screen.findByRole("link", { name: "Mode: Shadow mode" });
    expect(badge.getAttribute("href")).toBe("/settings");
    expect(screen.getByText("Shadow mode is ON.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss this note" }));
    expect(screen.queryByText("Shadow mode is ON.")).toBeNull();
  });

  it("the search waits for a pause, then asks the server; the filters read the leads and filter here", async () => {
    open("/whatsapp-followups");
    await rowOf("Ravi");
    s.calls = [];
    for (const v of ["R", "Ra", "Rav"]) fireEvent.change(screen.getByLabelText("Search leads"), { target: { value: v } });
    await waitFor(() => expect(s.calls.filter((c) => c.includes("search="))).toEqual(["/api/interested-leads/leads?tab=leads&language=en&page=1&pageSize=25&search=Rav"]));
    fireEvent.change(screen.getByLabelText("Search leads"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Filter by call date"), { target: { value: "today" } });
    await waitFor(() => expect(names()).toEqual(["Ravi"]));
    await waitFor(() => expect(s.calls).toContain("/api/interested-leads/leads?tab=leads&language=en&page=1&pageSize=100"));
    fireEvent.change(screen.getByLabelText("Filter by business type"), { target: { value: "Salon" } });
    fireEvent.click(await screen.findByRole("button", { name: "Clear search and filters" }));
    await waitFor(() => expect(names()).toEqual(["Ravi", "Old"]));
  });

  it("a failed message says what Meta's code means", async () => {
    open("/ta/whatsapp-followups");
    const row = await rowOf("Priya");
    const pill = within(row).getByText(/Failed · 131049/);
    expect(within(row).getByText("Marketing message limit reached for this customer. Send by SMS or email, or retry after 24 hours", { exact: false })).toBeTruthy();
    expect(pill.getAttribute("tabindex")).toBe("0"); // the tooltip opens from the keyboard too
    expect(within(row).getByRole("button", { name: "Retry WhatsApp" })).toBeTruthy();
  });

  it("the drawer: the recording and the transcript (admins); its Send opens the send dialog", async () => {
    open("/whatsapp-followups");
    fireEvent.click(await screen.findByRole("button", { name: "Ravi" }));
    const drawer = screen.getByRole("dialog", { name: "Lead: Ravi" });
    expect((await within(drawer).findByText("சரி, அனுப்புங்கள்")).textContent).toBe("சரி, அனுப்புங்கள்");
    expect(await within(drawer).findByRole("button", { name: "Recording" })).toBeTruthy();
    fireEvent.click(within(drawer).getByRole("button", { name: "Send WhatsApp" }));
    expect(screen.queryByRole("dialog", { name: "Lead: Ravi" })).toBeNull();
    expect(screen.getByText("WhatsApp follow-up to Ravi")).toBeTruthy();
  });
});

describe("rules", () => {
  it.each([
    ["Meta 131026: Message undeliverable", "131026", "Number not on WhatsApp or app outdated. Verify the number"],
    ["(#131042) Business eligibility payment issue", "131042", "Payment/billing issue"],
    ["Meta 131047: Re-engagement message", "131047", null],
  ])("metaError(%s)", (reason, code, text) => expect(metaError(reason)).toEqual({ code, text }));
  it("metaError: no code", () => {
    expect(metaError("No consent evidence")).toBeNull();
    expect(metaError("Call 91310490001 failed")).toBeNull();
    expect(metaError(null)).toBeNull();
  });

  it("filters: industry, status (tagged, delivered) and a custom date range with both days in it", () => {
    const all = [...s.leads, lead("Done", { status: "sent", result: "delivered" })] as Lead[];
    const pick = (f: Partial<typeof NO_FILTERS>) => applyFilters(all, { ...NO_FILTERS, ...f }, now).map((l) => l.id);
    expect(pick({ field: "Salon" })).toEqual(["Priya", "Old"]);
    expect(pick({ status: "tagged" })).toEqual(["Ravi"]);
    expect(pick({ status: "delivered" })).toEqual(["Done"]);
    expect(pick({ date: "custom", from: "2026-11-25", to: "2026-11-25" })).toEqual(["Old"]);
  });

  it("today's numbers; no comparison when the newest leads don't reach back to the day before yesterday", () => {
    const today = dayStats(s.leads as Lead[], 4, now);
    expect(today).toEqual({ leads: { today: 3, yesterday: 0 }, sent: { today: 0, yesterday: 0 }, reviewToday: 1, failed: { all: 1, today: 1 } });
    expect(dayStats([lead("A")], 300, now).leads).toEqual({ today: 1, yesterday: null });
  });
});
