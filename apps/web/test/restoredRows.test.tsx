import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiCallCustomersPanel } from "../src/components/AiCallCustomersPanel";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { showLanguage } from "../src/i18n";
import { AiCallLanguageProvider } from "../src/lib/aiCallLanguage";
import type { AiCallsConfig } from "../src/lib/aiCalls";
import { api } from "../src/lib/api";
import { ContactsPage } from "../src/pages/Contacts";
import { WhatsAppContactsPage } from "../src/pages/WhatsAppContacts";

// After a restore, on every contact page (components/restoredRows.ts): the toast, then page 1 of the list with the
// restored row first, in view and marked for a few seconds; a search stays. lib/api is mocked with a small list that
// answers like the API (restored first); the API's own order is tested in apps/api/test/contactRestore*.test.ts.

vi.mock("../src/lib/auth", () => ({
  useAuth: () => ({ user: { role: "ADMIN", email: "a@example.com" }, loading: false, logout: () => undefined }),
}));

interface Row {
  id: string;
  archivedAt: string | null;
  status: string;
  place: number; // higher = nearer the top
}
const s = vi.hoisted(() => ({ rows: [] as Row[], restoreFails: false }));

const person = (r: Row) => ({
  ...r,
  email: `${r.id}@example.com`,
  phone: `9198765000${r.id.slice(1).padStart(2, "0")}`,
  firstName: r.id,
  customerName: r.id,
  businessName: null,
  gender: "female",
  language: "en",
  stage: "INTERESTED",
  archiveReason: r.archivedAt ? "sent" : null,
  createdAt: "2026-12-01T10:00:00Z",
  lastInsight: null,
  lastResult: null,
  tags: [],
});

vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string, opts: { method?: string; json?: any } = {}) => {
      const [p = "", query] = path.split("?");
      const back = (ids: string[]) => {
        if (s.restoreFails) throw new real.ApiError(500, "");
        const top = Math.max(...s.rows.map((r) => r.place)) + 1;
        const found = s.rows.filter((r) => ids.includes(r.id) && r.archivedAt);
        for (const r of found) Object.assign(r, { archivedAt: null, place: top + r.place / 1000 }); // together, in the order they had
        return found.length;
      };
      if (p === "/api/ai-call-customers/restore") return { restored: back(opts.json.ids) };
      const one = p.match(/\/([^/]+)\/restore$/);
      if (one) return { restored: back([one[1]!]) > 0 };
      if (opts.method === "PUT") {
        const r = s.rows.find((x) => p.endsWith(`/${x.id}`))!;
        Object.assign(r, { status: opts.json.status, place: Math.max(...s.rows.map((x) => x.place)) + 1 });
        return r;
      }
      if (["/api/contacts", "/api/whatsapp/contacts", "/api/ai-call-customers"].includes(p) && query) {
        const q = new URLSearchParams(query);
        const archived = [q.get("status"), q.get("stage")].includes("ARCHIVED");
        const hits = s.rows.filter((r) => !!r.archivedAt === archived && r.id.includes(q.get("search") ?? "")).sort((a, b) => b.place - a.place);
        const page = Number(q.get("page"));
        return { items: hits.slice((page - 1) * 25, page * 25).map(person), total: hits.length, page, pageSize: 25, noAnswerMax: 0 };
      }
      if (p === "/api/whatsapp/config") return { configured: false };
      return { items: [] };
    }),
  };
});

const CONFIG = { enabled: true, configured: true, canStart: true, languages: [{ code: "en", name: "English", configured: true, enabled: true }], testCallNumbers: [] } as unknown as AiCallsConfig;
const PAGES: { name: string; page: ReactElement; filter: string }[] = [
  { name: "Email Contacts", page: <ContactsPage />, filter: "Status filter" },
  { name: "WhatsApp Contacts", page: <WhatsAppContactsPage />, filter: "Status filter" },
  { name: "Voicecall Contact", page: <AiCallCustomersPanel config={CONFIG} />, filter: "Call stage filter" },
];

const open = (page: ReactElement) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter>
            <AiCallLanguageProvider language="en">{page}</AiCallLanguageProvider>
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
const rows = () => [...document.querySelectorAll<HTMLElement>("tbody tr")];
const names = () => rows().map((r) => r.textContent!.match(/p\d+/)![0]);
const marked = () => rows().filter((r) => r.dataset.restored).map((r) => r.textContent!.match(/p\d+/)![0]);
const pick = (filter: string, value: string) => fireEvent.change(screen.getByRole("combobox", { name: filter }), { target: { value } });
const restoreRow = (name: string) => fireEvent.click(within(rows().find((r) => names()[rows().indexOf(r)] === name)!).getByRole("button", { name: "Restore" }));

const scrolled: Element[] = [];
beforeEach(() => {
  // p0 … p29, p29 the newest; p0 and p2 are in Restore.
  s.rows = Array.from({ length: 30 }, (_, n) => ({ id: `p${n}`, archivedAt: n === 0 || n === 2 ? "2026-12-10T10:00:00Z" : null, status: "ACTIVE", place: n }));
  s.restoreFails = false;
  scrolled.length = 0;
  Element.prototype.scrollIntoView = function () {
    scrolled.push(this);
  };
  vi.mocked(api).mockClear();
});
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  delete (Element.prototype as Partial<Element>).scrollIntoView;
  await showLanguage("en");
});

describe.each(PAGES)("$name", ({ page, filter }) => {
  it("restored from the Restore filter, reached from page 2: page 1 of the list, the row first, in view and marked, then unmarked", async () => {
    open(page);
    await waitFor(() => expect(names()[0]).toBe("p29"));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => expect(names()).toEqual(["p4", "p3", "p1"]));
    pick(filter, "ARCHIVED");
    await waitFor(() => expect(names()).toEqual(["p2", "p0"]));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    restoreRow("p0");
    expect(await screen.findByText("Contact restored")).toBeTruthy();
    await waitFor(() => expect(marked()).toEqual(["p0"]));
    expect(names().slice(0, 3)).toEqual(["p0", "p29", "p28"]);
    expect((screen.getByRole("combobox", { name: filter }) as HTMLSelectElement).value).toBe("");
    expect(scrolled).toEqual([rows()[0]]);
    act(() => void vi.advanceTimersByTime(4100));
    expect(marked()).toEqual([]);
    expect(names()[0]).toBe("p0");
  });

  it("after a search in Restore: the search stays and finds it first", async () => {
    open(page);
    await waitFor(() => expect(names()[0]).toBe("p29"));
    pick(filter, "ARCHIVED");
    await waitFor(() => expect(names()).toEqual(["p2", "p0"]));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "p2" } });
    await waitFor(() => expect(names()).toEqual(["p2"]));
    restoreRow("p2");
    await waitFor(() => expect(marked()).toEqual(["p2"]));
    expect(names().slice(0, 2)).toEqual(["p2", "p29"]); // p2, then p29 … p20 match too
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("p2");
  });

  it("a restore that fails: says so, and stays in Restore", async () => {
    open(page);
    await waitFor(() => expect(names()[0]).toBe("p29"));
    pick(filter, "ARCHIVED");
    await waitFor(() => expect(names()).toEqual(["p2", "p0"]));
    s.restoreFails = true;
    restoreRow("p0");
    expect(await screen.findByText("Couldn't restore")).toBeTruthy();
    expect(names()).toEqual(["p2", "p0"]);
  });
});

it("Voicecall, Restore selected: all marked, on top, in the order they had; one scroll", async () => {
  open(PAGES[2]!.page);
  await waitFor(() => expect(names()[0]).toBe("p29"));
  pick("Call stage filter", "ARCHIVED");
  await waitFor(() => expect(names()).toEqual(["p2", "p0"]));
  fireEvent.click(screen.getByRole("checkbox", { name: "Select all customers on this page" }));
  fireEvent.click(screen.getByRole("button", { name: "Restore (2)" }));
  expect(await screen.findByText("2 contacts restored")).toBeTruthy();
  await waitFor(() => expect(marked()).toEqual(["p2", "p0"]));
  expect(names().slice(0, 3)).toEqual(["p2", "p0", "p29"]);
  expect(scrolled).toHaveLength(1);
});

it("WhatsApp: an unsubscribed contact set back to Active counts as restored; a plain edit does not", async () => {
  s.rows.find((r) => r.id === "p20")!.status = "UNSUBSCRIBED";
  open(PAGES[1]!.page);
  await waitFor(() => expect(names()[0]).toBe("p29"));
  const edit = async (name: string) => {
    fireEvent.click(within(rows()[names().indexOf(name)]!).getByRole("button", { name: "Edit" }));
    return (await screen.findByRole("button", { name: "Save changes" })).closest("form")!;
  };
  const form = await edit("p20");
  fireEvent.change(within(form).getByDisplayValue("UNSUBSCRIBED"), { target: { value: "ACTIVE" } });
  fireEvent.click(within(form).getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(marked()).toEqual(["p20"]));
  expect(names()[0]).toBe("p20");
  expect(screen.getAllByText("Contact restored")).toHaveLength(1);

  fireEvent.click(within(await edit("p28")).getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull());
  expect(marked()).not.toContain("p28");
});

it.each([
  ["ta", "தொடர்பு மீட்டெடுக்கப்பட்டது"],
  ["hi", "संपर्क वापस लाया गया"],
  ["te", "కాంటాక్ట్ పునరుద్ధరించబడింది"],
  ["kn", "ಸಂಪರ್ಕ ಮರುಸ್ಥಾಪಿಸಲಾಗಿದೆ"],
  ["ml", "കോൺടാക്റ്റ് പുനഃസ്ഥാപിച്ചു"],
])("the toast in %s", async (language, text) => {
  await showLanguage(language);
  open(PAGES[1]!.page);
  await waitFor(() => expect(names()[0]).toBe("p29"));
  pick("Status filter", "ARCHIVED");
  await waitFor(() => expect(names()).toEqual(["p2", "p0"]));
  restoreRow("p0");
  expect(await screen.findByText(text)).toBeTruthy();
});
