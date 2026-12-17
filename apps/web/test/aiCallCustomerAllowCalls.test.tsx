import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { api } from "../src/lib/api";
import { AiCallLanguageProvider } from "../src/lib/aiCallLanguage";
import { AiCallCustomersPanel } from "../src/components/AiCallCustomersPanel";
import type { AiCallsConfig } from "../src/lib/aiCalls";

// Call detail → "Allow calls again" (admins only): reason + consent required, then the badge goes and the timeline
// shows the entry. lib/api is mocked; the customer is Do not call until the POST succeeds.

const state = vi.hoisted(() => ({ role: "ADMIN" as "ADMIN" | "EDITOR", dnc: true }));

vi.mock("../src/lib/auth", () => ({
  useAuth: () => ({ user: { role: state.role, email: "a@example.com" }, loading: false, logout: () => undefined }),
}));

const AI_CONFIG: AiCallsConfig = {
  enabled: true,
  configured: true,
  canStart: true,
  maxPerRun: 10,
  minGapSec: 10,
  defaultGapSec: 30,
  defaultCountryCode: "91",
  flowEditor: false,
  testCallNumbers: [],
  languages: [{ code: "en", name: "English", configured: true, enabled: true }],
};

const customer = () => ({
  id: "c-1",
  customerName: "Asha",
  gender: "female",
  phone: "+919876543210",
  businessName: null,
  followUpDetail: null,
  email: null,
  whatsappOptIn: false,
  stage: state.dnc ? "DO_NOT_CALL" : "NOT_CALLED",
  needsReview: false,
  doNotCall: state.dnc,
  doNotCallSetIn: null,
  language: "en",
  archivedAt: null,
  archiveReason: null,
  deletedAt: null,
  createdAt: "2026-12-01T10:00:00Z",
  lastInsight: null,
});

vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string, opts: { method?: string } = {}) => {
      const method = opts.method ?? "GET";
      if (path === "/api/ai-call-customers/c-1/do-not-call/remove" && method === "POST") {
        state.dnc = false;
        return customer();
      }
      if (path === "/api/ai-call-customers/c-1") {
        const timeline = [
          ...(!state.dnc
            ? [{ at: "2026-12-17T10:00:00Z", type: "do_not_call_removed", stage: "NOT_CALLED", detail: "Removed from do-not-call by a@example.com. Reason: Asked for a call.", actor: "a@example.com" }]
            : []),
          { at: "2026-12-01T10:00:00Z", type: "created", stage: "DO_NOT_CALL", detail: "Added — number is already on the do-not-call list", actor: "a@example.com" },
        ];
        return { customer: customer(), noAnswerMax: 0, calls: [], followups: [], timeline };
      }
      if (path.startsWith("/api/ai-call-customers?")) return { items: [customer()], total: 1, page: 1, pageSize: 25, noAnswerMax: 0 };
      if (path === "/api/ai-calls/config") return AI_CONFIG;
      return { items: [] };
    }),
  };
});

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter>
            <AiCallLanguageProvider language="en">
              <AiCallCustomersPanel config={AI_CONFIG} />
            </AiCallLanguageProvider>
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

async function openDetail() {
  renderPanel();
  fireEvent.click(await screen.findByRole("button", { name: "Asha" }));
  await screen.findByText("Permanently blocked from calls");
}

const removePosts = () =>
  vi.mocked(api).mock.calls.filter(([p, o]) => p.endsWith("/do-not-call/remove") && (o as { method?: string } | undefined)?.method === "POST");

beforeEach(() => {
  state.role = "ADMIN";
  state.dnc = true;
  vi.mocked(api).mockClear();
});
afterEach(cleanup);

describe("Call detail: Allow calls again", () => {
  it("admin: needs a reason and consent, then the badge goes and the timeline shows it", async () => {
    await openDetail();
    fireEvent.click(screen.getByRole("button", { name: "Allow calls again" }));
    const submit = (await screen.findAllByRole("button", { name: "Allow calls again" })).at(-1)!;
    expect((submit as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: "Asked for a call" } });
    expect((submit as HTMLButtonElement).disabled).toBe(true); // consent still missing
    fireEvent.click(screen.getByRole("checkbox", { name: "Customer has consented to be called again" }));
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(submit);

    await waitFor(() => expect(removePosts()).toHaveLength(1));
    expect(removePosts()[0]![1]).toMatchObject({ json: { reason: "Asked for a call", consent: true } });
    // The toast and the new timeline entry's label.
    await waitFor(() => expect(screen.getAllByText("Calls allowed again").length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(screen.queryByText("Permanently blocked from calls")).toBeNull());
    expect(await screen.findByText(/Removed from do-not-call by a@example.com/)).toBeTruthy();
  });

  it("editors don't see the button", async () => {
    state.role = "EDITOR";
    await openDetail();
    expect(screen.queryByRole("button", { name: "Allow calls again" })).toBeNull();
  });
});
