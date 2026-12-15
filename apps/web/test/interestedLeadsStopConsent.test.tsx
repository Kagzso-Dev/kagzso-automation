import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { WhatsAppFollowUpsPage } from "../src/pages/WhatsAppFollowUps";
import { api } from "../src/lib/api";

// Interested leads, after the decision-flow review:
//   - ticked consent lines need "I confirm this line shows the customer agreed to WhatsApp"; Approve stays disabled
//     until it is ticked, and the answer is sent with the lines
//   - the lead shows who confirmed its lines
//   - a stop request shows what happened to the AI Call Customer: Do not call set (admins: "Undo Do not call"), undone,
//     or not set — then the step a person must take ("Mark Do not call")

const CONFIRM = "I confirm this line shows the customer agreed to WhatsApp";
const NONE = { lines: [], callId: null, at: null, savedAt: null, source: null, byEmail: null };
const lead = (id: string, over: Record<string, unknown>) => ({
  id,
  customerName: id,
  phone: "+919876500001",
  waPhone: "919876500001",
  language: "en",
  callDate: "2026-12-11T05:00:00.000Z",
  callOutcome: "interested",
  status: "needs_review",
  reason: null,
  interested: true,
  whatsappConsent: true,
  confidence: 0.9,
  field: "Restaurant",
  snippet: null,
  analysisError: null,
  consent: NONE,
  sendAttempts: 0,
  canRetry: true,
  qualifiedAt: null,
  qualifiedBy: null,
  contact: { id: null, result: null, note: null, at: null },
  wrongLead: null,
  suppressed: null,
  businessName: null,
  createdAt: "2026-12-11T05:05:00.000Z",
  ...over,
});
const STOP = { whatsappConsent: false, stopRequested: true, stopLine: "Customer: please don't message me" };
const LEADS = [
  lead("NoEvidence", {}),
  lead("Confirmed", { status: "new", consent: { ...NONE, lines: ["Customer: yes send it"], source: "person", byEmail: "admin@test" }, consentConfirmed: { byEmail: "admin@test", at: "2026-12-12T06:30:00.000Z" } }),
  lead("DncSet", { ...STOP, doNotCall: { state: "set", at: "2026-12-12T06:00:00.000Z", byEmail: null, detail: null } }),
  lead("DncUndone", { ...STOP, doNotCall: { state: "undone", at: "2026-12-12T07:00:00.000Z", byEmail: "admin@test", detail: null } }),
  lead("DncNone", { ...STOP, doNotCall: null }),
  lead("DncNoRecord", { ...STOP, doNotCall: { state: "not_set", at: "2026-12-12T06:00:00.000Z", byEmail: null, detail: "No AI Call Customer record for +91******0001 in the en list: Do not call was not set." } }),
];

const cfg = vi.hoisted(() => ({ canEdit: true }));
vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: "ADMIN" } }) }));
vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  api: vi.fn(async (path: string) => {
    const p = path.replace("/api/interested-leads", "").split("?")[0];
    if (p === "/config")
      return { mode: "review_first", effectiveMode: "review_first", fullAutoAvailable: false, hasLeads: true, canEdit: cfg.canEdit, canFlag: true, languages: [{ code: "en", name: "English" }], decisions: [] };
    if (p === "/leads") return { total: LEADS.length, items: LEADS };
    if (p.endsWith("/transcript"))
      return {
        lines: [
          { index: 0, speaker: "agent", text: "Agent: May I send the details on WhatsApp?" },
          { index: 1, speaker: "customer", text: "Customer: sure, send it there" },
        ],
      };
    if (p.endsWith("/approve")) return LEADS[0];
    if (p.endsWith("/undo-do-not-call")) return { restoredStage: "INTERESTED", stillOnDoNotCallList: false };
    throw new Error(`unexpected API call: ${path}`);
  }),
}));
const apiMock = vi.mocked(api);

beforeEach(() => {
  cfg.canEdit = true;
  apiMock.mockClear();
});
afterEach(cleanup);

const wrap = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <ToastProvider>
          <ConfirmProvider>
            <WhatsAppFollowUpsPage />
          </ConfirmProvider>
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );

const rowOf = async (name: string) => (await screen.findByRole("button", { name })).closest("tr")!;
/** The row's "Expand": the consent lines, the Do not call state, the confidence. */
const detailOf = (row: HTMLElement) => {
  fireEvent.click(within(row).getByRole("button", { name: /^Expand .*'s interest$/ }));
  return screen.getByRole("dialog", { name: /'s interest$/ });
};
const dnc = (box: HTMLElement) => within(box).queryByTestId("il-dnc-state")?.textContent ?? null;

describe("the confirmation tick", () => {
  it("Approve stays disabled until the box is ticked; the answer is sent with the lines", async () => {
    wrap();
    fireEvent.click(within(await rowOf("NoEvidence")).getByRole("button", { name: "Approve" }));
    await screen.findByText("Approve NoEvidence?");
    expect(screen.queryByTestId("il-consent-confirm")).toBeNull(); // nothing ticked yet
    fireEvent.click(await screen.findByLabelText("Customer: sure, send it there"));
    const approve = screen.getAllByRole("button", { name: "Approve" }).at(-1)!; // the dialog's (rows come first)
    expect((approve as HTMLButtonElement).disabled).toBe(true);
    const box = screen.getByTestId("il-consent-confirm");
    expect(screen.getByText(CONFIRM)).toBeTruthy();
    fireEvent.click(box);
    expect((approve as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(approve);
    await waitFor(() => expect(apiMock.mock.calls.some(([p]) => String(p).endsWith("/approve"))).toBe(true));
    const [, opts] = apiMock.mock.calls.find(([p]) => String(p).endsWith("/approve"))!;
    expect((opts as { json: unknown }).json).toEqual({ consentLines: [1], consentConfirmed: true });
  });

  it("the lead shows who confirmed its lines", async () => {
    wrap();
    const row = await rowOf("Confirmed");
    expect(within(detailOf(row)).getByTestId("il-consent-confirmed").textContent).toMatch(new RegExp(`^Confirmed by admin@test \\(.+\\): “${CONFIRM}”$`));
  });
});

describe("a stop request and Do not call", () => {
  it.each([
    ["DncSet", /^Do not call set on the AI Call Customer: AI calls and “Call again” are blocked/],
    ["DncUndone", /^Do not call undone by admin@test/],
    ["DncNone", /^A stop request alone does not stop AI calls: use “Mark Do not call” on the customer's call detail\.$/],
    ["DncNoRecord", /^No AI Call Customer record for .* Do not call was not set\. A stop request alone does not stop AI calls/],
  ])("%s", async (name, text) => {
    wrap();
    expect(dnc(detailOf(await rowOf(name)))).toMatch(text);
  });

  it("admins: 'Undo Do not call' asks first, then calls the API", async () => {
    wrap();
    const row = detailOf(await rowOf("DncSet"));
    fireEvent.click(within(row).getByRole("button", { name: "Undo Do not call" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toMatch(/cancelled are not restored/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Undo Do not call" }));
    await waitFor(() => expect(apiMock.mock.calls.some(([p]) => String(p).endsWith("/leads/DncSet/undo-do-not-call"))).toBe(true));
  });

  it("editors: no undo button", async () => {
    cfg.canEdit = false;
    wrap();
    const row = detailOf(await rowOf("DncSet"));
    expect(within(row).queryByRole("button", { name: "Undo Do not call" })).toBeNull();
    expect(dnc(row)).toMatch(/^Do not call set/);
  });
});
