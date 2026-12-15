import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { WhatsAppFollowUpsPage } from "../src/pages/WhatsAppFollowUps";

// Interested leads (0058) — the lead list, one row per rule:
//   - "Said no to WhatsApp" only when the customer really said no (no Send / Approve)
//   - a stop request on the call shows "Asked not to be contacted" with its line (no Send / Approve)
//   - WhatsApp offered without a clear yes or no: "No WhatsApp consent" and a person may confirm it (Send + Approve)
//   - never offered / read before 0058: "No WhatsApp consent", nothing to confirm (no Send / Approve)
//   - an industry that differs from the contact record shows both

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
  whatsappConsent: false,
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

const LEADS = [
  lead("Declined", { status: "dismissed", whatsappDeclined: true, reason: "Declined WhatsApp on the call" }),
  lead("Stopped", { stopRequested: true, stopLine: "Customer: please don't message me" }),
  lead("Offered", { whatsappDeclined: false, canOverrideConsent: true }),
  lead("NeverAsked", { whatsappDeclined: null, canOverrideConsent: false }),
  lead("Conflict", { whatsappConsent: true, consent: { ...NONE, lines: ["Customer: yes"] }, matchedBy: "stated_conflict", statedBusiness: "restaurant", businessName: "Real estate business" }),
];

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: "ADMIN" } }) }));
vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  api: vi.fn(async (path: string) => {
    const p = path.replace("/api/interested-leads", "").split("?")[0];
    if (p === "/config")
      return { mode: "review_first", effectiveMode: "review_first", fullAutoAvailable: false, hasLeads: true, canEdit: true, canFlag: true, languages: [{ code: "en", name: "English" }], decisions: [] };
    if (p === "/leads") return { total: LEADS.length, items: LEADS };
    throw new Error(`unexpected API call: ${path}`);
  }),
}));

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
const state = (row: HTMLElement) => within(detailOf(row)).queryByTestId("il-consent-state")?.textContent ?? null;
const buttons = (row: HTMLElement) => ["Send WhatsApp", "Approve"].filter((b) => within(row).queryByRole("button", { name: b }));

describe("Interested leads: declined, stop request, consent override, industry conflict (0058)", () => {
  it.each([
    ["Declined", "Said no to WhatsApp", []],
    ["Stopped", "Asked not to be contacted: “Customer: please don't message me”", []],
    ["Offered", "No WhatsApp consent (offered on the call: a person may confirm it with the call's lines)", ["Send WhatsApp", "Approve"]],
    ["NeverAsked", "No WhatsApp consent", []],
  ])("%s → %s", async (name, text, want) => {
    wrap();
    const row = await rowOf(name);
    expect(state(row)).toBe(text);
    expect(buttons(row)).toEqual(want);
  });

  it("an industry conflict shows both: what the call said and the contact record", async () => {
    wrap();
    const row = await rowOf("Conflict");
    expect(within(row).getByTestId("il-industry-conflict").textContent).toBe("Call says: restaurant · contact record: Real estate business");
  });
});
