import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";
import { api } from "../src/lib/api";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { AutoSentTab } from "../src/components/interestedLeads/AutoSentTab";
import { FullAutoPanel } from "../src/components/interestedLeads/FullAutoPanel";
import type { Settings } from "../src/lib/interestedLeads";

// Phase D (Full auto) on the page: the Auto-sent tab (outcomes, masked numbers as the API gives them, warnings,
// feedback with a confirmation for Wrong lead / Add to opt-out, only on a sent row) and the Full auto panel in Settings
// (PAUSED banner + Resume, test mode off only after a confirmation, the allowlist, the auto cap). lib/api is mocked.

const s = vi.hoisted(() => ({ calls: [] as { path: string; method: string; json?: any }[], paused: false as boolean }));

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  leadId: `lead-${id}`,
  claimedAt: "2026-12-11T06:30:00.000Z",
  finishedAt: "2026-12-11T06:30:01.000Z",
  state: "sent",
  code: null,
  reason: null,
  waitUntil: null,
  testMode: true,
  customerName: id,
  phone: "+91******0001",
  language: "en",
  industry: "Restaurant",
  template: "Menu",
  listing: null,
  confidence: 0.93,
  threshold: 0.85,
  sendStatus: "delivered",
  result: "delivered",
  leadStatus: "sent",
  wrongLead: false,
  feedback: null,
  feedbackByEmail: null,
  feedbackAt: null,
  ...over,
});

vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string, opts: { method?: string; json?: any } = {}) => {
      const method = opts.method ?? "GET";
      s.calls.push({ path, method, json: opts.json });
      const [p] = path.split("?");
      if (p === "/api/interested-leads/auto")
        return {
          total: 3,
          items: [
            row("Ravi"),
            row("Meena", { state: "test_skipped", reason: "Test mode: the number is not on the allowlist (the lead stays New for a person)", sendStatus: null, result: null }),
            row("Kumar", { state: "review", code: "header_template", reason: "The template has a LOCATION header: never sent by Full auto", sendStatus: null, result: null }),
          ],
          summary: {
            today: { sent: 1, testSkipped: 1, review: 1, failed: 0 },
            waiting: 0,
            interrupted: 0,
            autoDailyCap: 20,
            testMode: true,
            paused: null,
            falsePositive: { pct: 0, wrongLead: 0, sent: 1 },
            optOut24h: { pct: 0, optedOut: 0, sent: 1 },
            warnings: ["12.0% of auto-sent leads were marked Wrong lead (3 of 25)."],
          },
        };
      if (/^\/api\/interested-leads\/auto\/[^/]+\/feedback$/.test(p!) && method === "POST") return row("Ravi", { feedback: opts.json.feedback });
      if (p === "/api/interested-leads/auto/settings" && method === "PUT") return {};
      if (p === "/api/interested-leads/auto/resume" && method === "POST") return {};
      if (p === "/api/interested-leads/auto/pause" && method === "POST") return { paused: true, cancelled: 0 };
      throw new real.ApiError(404, `unexpected API call: ${method} ${path}`);
    }),
  };
});

function wrap(ui: ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter>{ui}</MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const writes = () => s.calls.filter((c) => c.method !== "GET");
const confirmDialog = async (button: string) => fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: button }));

const settings = (over: Partial<Settings> = {}): Settings =>
  ({
    mode: "full_auto",
    effectiveMode: "full_auto",
    fullAutoBuilt: true,
    fullAutoFlag: true,
    fullAutoAvailable: true,
    whatsappLimit: { tier: "TIER_250", perDay: 250, unlimited: false, checkedAt: null, error: null },
    fullAutoMinThreshold: 0.85,
    autoDailyCap: 20,
    testMode: true,
    testAllowlist: ["+919876500001"],
    paused: null,
    ...over,
  }) as Settings;

beforeEach(() => {
  s.calls = [];
});
afterEach(() => {
  cleanup();
  vi.mocked(api).mockClear();
});

describe("the Auto-sent tab", () => {
  it("shows each outcome with its reason, the numbers as the API masks them, the counters and the warnings", async () => {
    wrap(<AutoSentTab canFlag />);
    const rows = await screen.findAllByTestId("il-auto-row");
    expect(rows).toHaveLength(3);
    expect(within(rows[0]!).getByText("Sent")).toBeTruthy();
    expect(within(rows[1]!).getByText("Test mode: not sent")).toBeTruthy();
    expect(within(rows[2]!).getByText("Held for review")).toBeTruthy();
    expect(rows[2]!.textContent).toContain("LOCATION header: never sent by Full auto");
    expect(rows[0]!.textContent).toContain("+91******0001");
    expect(screen.getByTestId("il-auto-summary").textContent).toMatch(/Today: 1 sent \(cap 20\)/);
    expect(screen.getByRole("alert").textContent).toMatch(/12\.0% of auto-sent leads were marked Wrong lead/);
  });

  it("feedback buttons only on a sent row; Good posts at once, Wrong lead asks first", async () => {
    wrap(<AutoSentTab canFlag />);
    const rows = await screen.findAllByTestId("il-auto-row");
    expect(within(rows[1]!).queryByRole("button", { name: "Good" })).toBeNull();
    expect(within(rows[2]!).queryByRole("button", { name: "Good" })).toBeNull();
    fireEvent.click(within(rows[0]!).getByRole("button", { name: "Good" }));
    await waitFor(() => expect(writes()).toEqual([expect.objectContaining({ path: "/api/interested-leads/auto/Ravi/feedback", json: { feedback: "good" } })]));
    fireEvent.click(within(rows[0]!).getByRole("button", { name: "Wrong lead" }));
    expect(await screen.findByText("Mark as a wrong lead?")).toBeTruthy();
    expect(writes()).toHaveLength(1);
    await confirmDialog("Wrong lead");
    await waitFor(() => expect(writes()[1]).toMatchObject({ json: { feedback: "wrong_lead" } }));
  });

  it("a viewer who can't flag sees no feedback buttons", async () => {
    wrap(<AutoSentTab canFlag={false} />);
    const rows = await screen.findAllByTestId("il-auto-row");
    expect(within(rows[0]!).queryByRole("button", { name: "Good" })).toBeNull();
  });
});

describe("the Full auto panel (Settings)", () => {
  it("PAUSED: the banner with the reason and Resume (after a confirmation)", async () => {
    wrap(<FullAutoPanel s={settings({ paused: { at: "2026-12-11T06:00:00.000Z", reason: "WhatsApp quality rating is YELLOW", byEmail: null } })} />);
    expect(screen.getByTestId("il-paused").textContent).toMatch(/Full auto is PAUSED: WhatsApp quality rating is YELLOW \(automatically/);
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await confirmDialog("Resume");
    await waitFor(() => expect(writes()).toEqual([expect.objectContaining({ path: "/api/interested-leads/auto/resume", method: "POST" })]));
  });

  it("test mode off only after a confirmation; the allowlist and the auto cap are saved", async () => {
    wrap(<FullAutoPanel s={settings()} />);
    const box = screen.getByTestId("il-test-mode") as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    expect(await screen.findByText("Turn test mode off?")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(writes()).toEqual([]);
    fireEvent.click(box);
    await confirmDialog("Turn test mode off");
    await waitFor(() => expect(writes()).toEqual([expect.objectContaining({ path: "/api/interested-leads/auto/settings", json: { testMode: false, confirmTestModeOff: true } })]));
    fireEvent.change(screen.getByLabelText(/Test allowlist/), { target: { value: "+919876500001\n+919876500002" } });
    fireEvent.click(screen.getByRole("button", { name: "Save allowlist" }));
    await waitFor(() => expect(writes()[1]).toMatchObject({ json: { testAllowlist: ["+919876500001", "+919876500002"] } }));
    fireEvent.change(screen.getByLabelText("Auto daily cap"), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "Save auto cap" }));
    await waitFor(() => expect(writes()[2]).toMatchObject({ json: { autoDailyCap: 10 } }));
  });

  it("running: Pause by hand after a confirmation; the 0.85 floor is stated", async () => {
    wrap(<FullAutoPanel s={settings()} />);
    expect(screen.getByTestId("il-full-auto").textContent).toMatch(/never sends below a confidence of 0\.85/);
    fireEvent.click(screen.getByRole("button", { name: "Pause Full auto" }));
    await confirmDialog("Pause");
    await waitFor(() => expect(writes()).toEqual([expect.objectContaining({ path: "/api/interested-leads/auto/pause", method: "POST" })]));
  });
});
