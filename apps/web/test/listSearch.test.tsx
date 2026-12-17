import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { ListSearch, NoSearchResults, useListSearch } from "../src/components/ListSearch";
import { api } from "../src/lib/api";
import { AiCallLanguageProvider } from "../src/lib/aiCallLanguage";
import { WhatsAppContactsPage } from "../src/pages/WhatsAppContacts";

// The shared list search box (components/ListSearch.tsx): waits 300 ms, cleans the term, × and Escape clear, a new
// search runs the page's reset (back to page 1) once. And on a real page (WhatsApp Contacts): the box sits at the
// right end of the Status row, the API gets the search with page 1, and "No results" offers Clear search.

vi.mock("../src/lib/auth", () => ({
  useAuth: () => ({ user: { role: "ADMIN", email: "a@example.com" }, loading: false, logout: () => undefined }),
}));

const CONTACT = { id: "c1", phone: "919876543210", firstName: "Ravi", lastName: "Kumar", businessName: "Sri Balaji Stores", status: "ACTIVE", createdAt: "2026-12-01T09:00:00Z", archivedAt: null };

vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string) => {
      if (path.startsWith("/api/whatsapp/contacts?")) {
        const q = new URLSearchParams(path.split("?")[1]);
        const search = q.get("search");
        // The API's own matching is tested in apps/api/test/listSearch.test.ts: here, only "found" or not.
        const items = !search || search === "+91 98765 43210" ? [CONTACT] : [];
        return { items, total: search ? items.length : 60, page: Number(q.get("page")), pageSize: 25 };
      }
      if (path === "/api/whatsapp/config") return { configured: false };
      return { items: [] };
    }),
  };
});

/* ------------------------------------------------------------------ the box on its own */

function Harness({ onSearch }: { onSearch: (term: string) => void }) {
  const s = useListSearch(onSearch);
  return (
    <div>
      <ListSearch value={s.text} onChange={s.setText} label="Search things" />
      <output data-testid="term">{s.term}</output>
    </div>
  );
}

describe("ListSearch + useListSearch", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it("searches 300 ms after the last key, with the cleaned term, once", () => {
    const onSearch = vi.fn();
    render(<Harness onSearch={onSearch} />);
    const box = screen.getByRole("searchbox", { name: "Search things" });
    fireEvent.change(box, { target: { value: "  ரவி " } });
    act(() => void vi.advanceTimersByTime(200));
    fireEvent.change(box, { target: { value: "  ரவி  குமார் " } });
    act(() => void vi.advanceTimersByTime(299));
    expect(screen.getByTestId("term").textContent).toBe("");
    expect(onSearch).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1));
    expect(screen.getByTestId("term").textContent).toBe("ரவி குமார்");
    expect(onSearch).toHaveBeenCalledTimes(1);
    expect(onSearch).toHaveBeenCalledWith("ரவி குமார்");
  });

  it("× clears the box and the search at once; Escape does too", () => {
    const onSearch = vi.fn();
    render(<Harness onSearch={onSearch} />);
    const box = screen.getByRole("searchbox", { name: "Search things" }) as HTMLInputElement;
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull(); // nothing typed: no ×
    fireEvent.change(box, { target: { value: "ravi" } });
    act(() => void vi.advanceTimersByTime(300));
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(box.value).toBe("");
    act(() => void vi.advanceTimersByTime(0));
    expect(screen.getByTestId("term").textContent).toBe("");
    expect(onSearch).toHaveBeenLastCalledWith("");

    fireEvent.change(box, { target: { value: "kumar" } });
    act(() => void vi.advanceTimersByTime(300));
    fireEvent.keyDown(box, { key: "Escape" });
    expect(box.value).toBe("");
  });

  it("spaces only is no search", () => {
    const onSearch = vi.fn();
    render(<Harness onSearch={onSearch} />);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "    " } });
    act(() => void vi.advanceTimersByTime(1000));
    expect(onSearch).not.toHaveBeenCalled();
  });

  it("NoSearchResults says No results with the term, and clears", () => {
    const onClear = vi.fn();
    render(<NoSearchResults term="ravi" onClear={onClear}>{" with this status."}</NoSearchResults>);
    expect(screen.getByText("No results")).toBeTruthy();
    expect(screen.getByText(/Nothing matches “ravi” with this status\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------------------------------------------ on a page: WhatsApp Contacts */

function renderContacts() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter>
            <AiCallLanguageProvider language="en">
              <WhatsAppContactsPage />
            </AiCallLanguageProvider>
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const listCalls = () =>
  vi
    .mocked(api)
    .mock.calls.map(([p]) => p as string)
    .filter((p) => p.startsWith("/api/whatsapp/contacts?"));

describe("WhatsApp Contacts search", () => {
  beforeEach(() => {
    vi.mocked(api).mockClear();
  });
  afterEach(cleanup);

  it("sits at the right end of the Status filter row", async () => {
    renderContacts();
    const box = await screen.findByRole("searchbox", { name: "Search contacts" });
    const row = screen.getByRole("combobox", { name: "Status filter" }).parentElement!;
    expect(row.lastElementChild).toBe(box.closest("[role=search]"));
  });

  it("searches every contact on the server from page 1, with the phone as typed; No results → Clear search", async () => {
    renderContacts();
    await screen.findByText("Sri Balaji Stores");
    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    await waitFor(() => expect(listCalls().some((p) => p.includes("page=2"))).toBe(true));

    fireEvent.change(screen.getByRole("searchbox", { name: "Search contacts" }), { target: { value: "+91 98765 43210" } });
    await waitFor(() => expect(listCalls().some((p) => p.includes("search="))).toBe(true));
    const searched = listCalls().filter((p) => p.includes("search="));
    expect(searched).toHaveLength(1); // one request after the pause, not one per key
    const q = new URLSearchParams(searched[0]!.split("?")[1]);
    expect(q.get("search")).toBe("+91 98765 43210");
    expect(q.get("page")).toBe("1");
    expect(await screen.findByText("Sri Balaji Stores")).toBeTruthy();

    fireEvent.change(screen.getByRole("searchbox", { name: "Search contacts" }), { target: { value: "nobody" } });
    expect(await screen.findByText("No results")).toBeTruthy();
    expect(screen.getByText(/Nothing matches “nobody”/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Clear search" }).at(-1)!);
    expect(await screen.findByText("Sri Balaji Stores")).toBeTruthy();
    expect((screen.getByRole("searchbox", { name: "Search contacts" }) as HTMLInputElement).value).toBe("");
  });
});
