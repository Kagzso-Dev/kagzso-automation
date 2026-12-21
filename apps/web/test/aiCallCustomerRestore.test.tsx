import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { api } from "../src/lib/api";
import { AiCallLanguageProvider } from "../src/lib/aiCallLanguage";
import { AiCallCustomersPanel } from "../src/components/AiCallCustomersPanel";
import type { AiCallsConfig } from "../src/lib/aiCalls";

// Archived customers: "Restore this customer" in the Add customer dialog (409 ARCHIVED_DUPLICATE), the same in
// the several-lists results, and "Restore" for the ticked rows of the Archived filter. lib/api is mocked.

const state = vi.hoisted(() => ({ addError: "archived" as "archived" | "active" }));

vi.mock("../src/lib/auth", () => ({
  useAuth: () => ({ user: { role: "ADMIN", email: "a@example.com" }, loading: false, logout: () => undefined }),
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
  languages: [
    { code: "en", name: "English", configured: true, enabled: true },
    { code: "ta", name: "Tamil", configured: true, enabled: true },
  ],
};

const row = (id: string, name: string, archived: boolean) => ({
  id,
  customerName: name,
  gender: "female",
  phone: `+9198765${id.padStart(5, "0")}`,
  businessName: null,
  followUpDetail: null,
  email: null,
  whatsappOptIn: false,
  stage: "INTERESTED",
  needsReview: false,
  doNotCall: false,
  doNotCallSetIn: null,
  language: "en",
  archivedAt: archived ? "2026-12-10T10:00:00Z" : null,
  archiveReason: archived ? "interested" : null,
  createdAt: "2026-12-01T10:00:00Z",
  lastInsight: null,
});

vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string, opts: { method?: string; json?: { ids?: string[] } } = {}) => {
      const method = opts.method ?? "GET";
      if (path === "/api/ai-call-customers" && method === "POST") {
        if (state.addError === "active") throw new real.ApiError(409, "A customer with this phone number already exists in the English list");
        throw new real.ApiError(409, 'This number is in the English Call completed list (pick "Call completed" in the stage filter to bring it back)', {
          code: "ARCHIVED_DUPLICATE",
          customerId: "c-arch",
          language: "en",
        });
      }
      if (path === "/api/ai-call-customers/add-to-languages") {
        return {
          results: [
            { language: "en", status: "exists", message: "This number is archived in the English list", customerId: null, archivedCustomerId: "c-arch" },
            { language: "ta", status: "added", message: null, customerId: "c-ta" },
          ],
        };
      }
      if (path === "/api/ai-call-customers/restore") return { restored: opts.json!.ids!.length };
      if (/^\/api\/ai-call-customers\/[^/]+\/restore$/.test(path)) return { restored: true };
      if (path.startsWith("/api/ai-call-customers?") && method === "GET") {
        const archived = path.includes("stage=ARCHIVED");
        const items = archived ? [row("1", "Asha", true), row("2", "Bala", true)] : [row("3", "Chitra", false)];
        return { items, total: items.length, page: 1, pageSize: 25, noAnswerMax: 0 };
      }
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

const posts = (path: string | RegExp) =>
  vi.mocked(api).mock.calls.filter(
    ([p, o]) => (typeof path === "string" ? p === path : path.test(p)) && (o as { method?: string } | undefined)?.method === "POST",
  );

async function submitNewCustomer(opts: { alsoTamil?: boolean } = {}) {
  fireEvent.click(await screen.findByRole("button", { name: "Add contact" }));
  // The Modal has no dialog role: its box is the heading's card.
  const dialog = (await screen.findByRole("heading", { name: "Add customer" })).closest(".shadow-pop") as HTMLElement;
  fireEvent.change(within(dialog).getByPlaceholderText("98765 43210"), { target: { value: "9876543210" } });
  if (opts.alsoTamil) fireEvent.click(within(dialog).getByRole("checkbox", { name: "Tamil" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Add customer" }));
  return dialog;
}

beforeEach(() => {
  state.addError = "archived";
  vi.mocked(api).mockClear();
});
afterEach(cleanup);

describe("Add customer: the number is archived in this list", () => {
  it("offers Restore this customer; restoring closes the dialog, says so and refreshes the list", async () => {
    renderPanel();
    const dialog = await submitNewCustomer();
    const restore = await within(dialog).findByRole("button", { name: "Restore this customer" });
    expect(within(dialog).getByText(/in the English Call completed list/)).toBeTruthy();

    const listCalls = () => vi.mocked(api).mock.calls.filter(([p]) => p.startsWith("/api/ai-call-customers?")).length;
    const before = listCalls();
    fireEvent.click(restore);
    await waitFor(() => expect(posts("/api/ai-call-customers/c-arch/restore")).toHaveLength(1));
    expect(await screen.findByText("Contact restored")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Add customer" })).toBeNull());
    await waitFor(() => expect(listCalls()).toBeGreaterThan(before));
  });

  it("an active duplicate shows the plain error, with nothing to restore", async () => {
    state.addError = "active";
    renderPanel();
    const dialog = await submitNewCustomer();
    expect(await within(dialog).findByText("A customer with this phone number already exists in the English list")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Restore this customer" })).toBeNull();
  });

  it("several lists: Tamil is added, the archived English customer can be restored from the results", async () => {
    renderPanel();
    const dialog = await submitNewCustomer({ alsoTamil: true });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Restore this customer" }));
    await waitFor(() => expect(posts("/api/ai-call-customers/c-arch/restore")).toHaveLength(1));
    expect(await within(dialog).findByText("Restored")).toBeTruthy();
    expect(within(dialog).getByText("Added")).toBeTruthy(); // Tamil
    expect(posts("/api/ai-call-customers/add-to-languages")[0]![1]).toMatchObject({ json: { languages: ["en", "ta"] } });
  });
});

describe("Archived filter: Restore selected", () => {
  it("archived rows can be ticked there, and only Restore is offered for them", async () => {
    renderPanel();
    const filter = await screen.findByRole("combobox", { name: "Call stage filter" });
    expect((within(filter).getByRole("option", { name: "Call completed" }) as HTMLOptionElement).value).toBe("ARCHIVED");
    expect(within(filter).queryByRole("option", { name: "Restore" })).toBeNull();
    fireEvent.change(filter, { target: { value: "ARCHIVED" } });
    await screen.findByText("Asha");
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all customers on this page" }));

    expect(screen.queryByRole("button", { name: /Start voice call/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restore (2)" }));
    await waitFor(() => expect(posts("/api/ai-call-customers/restore")).toHaveLength(1));
    expect(posts("/api/ai-call-customers/restore")[0]![1]).toMatchObject({ json: { ids: ["1", "2"] } });
    expect(await screen.findByText("2 contacts restored")).toBeTruthy();
  });

  it("outside the Archived filter the usual actions stay", async () => {
    renderPanel();
    await screen.findByText("Chitra");
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Chitra" }));
    expect(screen.getByRole("button", { name: /Start voice call \(1\)/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Restore \(/ })).toBeNull();
  });
});
