import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { detectAiCallCustomerColumns, detectImportColumns } from "@dispatch/shared";
import { AiCallCustomersPanel } from "../src/components/AiCallCustomersPanel";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { AiCallLanguageProvider } from "../src/lib/aiCallLanguage";
import type { AiCallsConfig } from "../src/lib/aiCalls";
import { api, apiResponse } from "../src/lib/api";
import { ContactsPage } from "../src/pages/Contacts";
import { WhatsAppContactsPage } from "../src/pages/WhatsAppContacts";

// The one Industry field and column on the three contact pages, and the Email column of Voicecall Contact.

const LONG = "averyveryverylongmailboxname.with.many.parts@a-very-long-company-domain-name.example.com";
type C = Record<string, any>;
const s = vi.hoisted(() => ({ items: [] as Record<string, any>[], optionsFail: false, rows: [] as Record<string, string>[] }));

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: "ADMIN", email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  apiResponse: vi.fn(async () => new Response("x", { headers: { "content-disposition": 'attachment; filename="v.csv"' } })),
  api: vi.fn(async (path: string, opts: { method?: string } = {}) => {
    if ((opts.method ?? "GET") !== "GET") {
      const headers = Object.keys(s.rows[0] ?? {});
      const sheet = { filename: "f.csv", headers, rows: s.rows, totalRows: s.rows.length, maxRows: 1000 };
      if (path === "/api/ai-call-customers/parse") return { ...sheet, mapping: detectAiCallCustomerColumns(headers) };
      if (path === "/api/import-preview/whatsapp") return { ...sheet, columns: detectImportColumns("whatsapp", headers, s.rows), countryCode: "91" };
      if (path.startsWith("/api/ai-call-customers/import")) return { imported: 2, skipped: 0, duplicates: 0, doNotCall: 0, problems: [] };
      return {};
    }
    if (path.startsWith("/api/call-followups/industry-options")) {
      if (s.optionsFail) throw new Error("no access");
      return { items: [{ id: "1", name: "Hospital" }, { id: "2", name: "Retail" }, { id: "3", name: "Generic" }] };
    }
    if (path === "/api/ai-calls/config") return AI;
    if (path === "/api/import-filter/config") return { enabled: false, maxRows: 1000 };
    if (/^\/api\/(ai-call-customers|contacts|whatsapp\/contacts)\?/.test(path)) return { items: s.items, total: s.items.length, page: 1, pageSize: 25, noAnswerMax: 0 };
    return { items: [], total: 0, page: 1, pageSize: 25 };
  }),
}));

const AI: AiCallsConfig = {
  enabled: true, configured: true, canStart: true, maxPerRun: 10, minGapSec: 10, defaultGapSec: 30, defaultCountryCode: "91", flowEditor: false, testCallNumbers: [],
  languages: [{ code: "en", name: "English", configured: true, enabled: true }],
};
const show = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter>
            <AiCallLanguageProvider language="en">{ui}</AiCallLanguageProvider>
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
const row = (id: string, over: C): C => ({
  id, customerName: `Person ${id}`, firstName: "Person", lastName: id, gender: "unspecified", phone: `91987650010${id}`, email: null, industry: null, businessName: null,
  followUpDetail: null, whatsappOptIn: false, stage: "NOT_CALLED", status: "ACTIVE", needsReview: false, doNotCall: false, createdAt: "2026-12-01T10:00:00Z", archivedAt: null, ...over,
});
const saved = () => vi.mocked(api).mock.calls.filter(([, o]) => ["PUT", "POST"].includes((o as C)?.method)).map(([path, o]) => ({ path, json: (o as C).json }));

beforeEach(() => {
  Object.assign(s, { items: [], optionsFail: false, rows: [] });
  vi.mocked(api).mockClear();
  vi.mocked(apiResponse).mockClear();
});
afterEach(cleanup);

const PAGES = [
  { name: "Voicecall Contact", ui: () => <AiCallCustomersPanel config={AI} />, path: /^\/api\/ai-call-customers\/1$/, save: "Save", search: "Search name, industry, phone, email" },
  { name: "WhatsApp Contacts", ui: () => <WhatsAppContactsPage />, path: /^\/api\/whatsapp\/contacts\/1$/, save: "Save changes", search: "Search name, industry or phone" },
  { name: "Email Contacts", ui: () => <ContactsPage />, path: /^\/api\/contacts\/1$/, save: "Save changes", search: "Search name, industry, email or phone" },
];

describe.each(PAGES)("$name", (p) => {
  const column = (heading: string) => screen.getAllByRole("columnheader").findIndex((h) => h.textContent === heading);
  const cells = (heading: string) => {
    const at = column(heading);
    return screen.getAllByRole("row").slice(1).map((r) => r.querySelectorAll("td")[at]!.textContent);
  };

  it("the Industry column: industry, business name, both, neither", async () => {
    s.items = [row("1", { industry: "Hospital", email: "a@x.com" }), row("2", { businessName: "Apollo Clinic" }), row("3", { industry: "Hospital", businessName: "Apollo Clinic" }), row("4", {})];
    show(p.ui());
    await screen.findByRole("columnheader", { name: "Industry" });
    expect(cells("Industry")).toEqual(["Hospital", "Apollo Clinic", "Hospital", "—"]);
    expect(column("Business")).toBe(-1);
    expect(screen.getByPlaceholderText(p.search)).toBeTruthy();
  });

  it("Edit: one field with the shown value; saving it untouched sends neither value", async () => {
    s.items = [row("1", { businessName: "Apollo Clinic", email: "a@x.com" })];
    show(p.ui());
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const field = (await screen.findByLabelText(/^Industry/)) as HTMLInputElement;
    expect(field.value).toBe("Apollo Clinic");
    expect(screen.queryByText(/Business name/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: p.save }));
    await waitFor(() => expect(saved().some((c) => p.path.test(c.path))).toBe(true));
    const { json } = saved().find((c) => p.path.test(c.path))!;
    expect(json).not.toHaveProperty("industry");
    expect(json).not.toHaveProperty("businessName");
  });

  it("Edit: a new industry is sent alone; an emptied one says the business name stays", async () => {
    s.items = [row("1", { industry: "Hospital", businessName: "Apollo Clinic", email: "a@x.com" })];
    show(p.ui());
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const field = (await screen.findByLabelText(/^Industry/)) as HTMLInputElement;
    expect(field.value).toBe("Hospital");
    // The existing industries are offered, never Generic; any other text is allowed.
    await waitFor(() => expect([...document.querySelectorAll("datalist option")].map((o) => (o as HTMLOptionElement).value)).toEqual(["Hospital", "Retail"]));
    fireEvent.change(field, { target: { value: "" } });
    expect(screen.getByText("If this is empty, the saved name “Apollo Clinic” is shown.")).toBeTruthy();
    fireEvent.change(field, { target: { value: "Dental clinic" } });
    fireEvent.click(screen.getByRole("button", { name: p.save }));
    await waitFor(() => expect(saved().some((c) => p.path.test(c.path))).toBe(true));
    const { json } = saved().find((c) => p.path.test(c.path))!;
    expect(json.industry).toBe("Dental clinic");
    expect(json).not.toHaveProperty("businessName");
  });

  it("the industries can't be read: still a text field", async () => {
    s.optionsFail = true;
    show(p.ui());
    fireEvent.click(await screen.findByRole("button", { name: "Add contact" }));
    const field = (await screen.findByLabelText(/^Industry/)) as HTMLInputElement;
    fireEvent.change(field, { target: { value: "Retail" } });
    expect(field.value).toBe("Retail");
    expect(document.querySelector("datalist")).toBeNull();
  });
});

describe("Voicecall Contact: the Email column and the export", () => {
  it("after Phone and Industry; a dash when empty; a long email is cut with its full text as a tooltip", async () => {
    s.items = [row("1", { email: LONG }), row("2", {})];
    show(<AiCallCustomersPanel config={AI} />);
    await screen.findByRole("columnheader", { name: "Email" });
    const heads = screen.getAllByRole("columnheader").map((h) => h.textContent);
    expect(heads.slice(3, 6)).toEqual(["Phone", "Industry", "Email"]);
    const cell = screen.getByText(LONG);
    expect(cell.title).toBe(LONG);
    expect(cell.className).toContain("truncate");
    expect(cell.closest("td")!.className).toMatch(/max-w-/);
    expect(cell.closest("td")!.className).not.toMatch(/(^|\s)(min-)?w-/);
    expect(screen.getAllByRole("row")[2]!.querySelectorAll("td")[5]!.textContent).toBe("—");
  });

  it("Export downloads the list with the filters on screen", async () => {
    Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => undefined });
    s.items = [row("1", {})];
    show(<AiCallCustomersPanel config={AI} />);
    fireEvent.change(await screen.findByRole("combobox", { name: "Gender filter" }), { target: { value: "female" } });
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => expect(vi.mocked(apiResponse)).toHaveBeenCalledWith("/api/ai-call-customers/export?gender=female"));
  });
});

describe("importing", () => {
  const choose = async () => {
    const input = await waitFor(() => {
      const el = document.querySelector('input[type="file"]') as HTMLInputElement | null;
      if (!el) throw new Error("no file input");
      return el;
    });
    fireEvent.change(input, { target: { files: [new File(["x"], "f.csv")] } });
  };

  it("Voicecall: one Industry picker; the preview shows the industry; both values are sent", async () => {
    s.rows = [{ Name: "Asha", Phone: "9876500101", "Business Name": "Apollo Clinic", Industry: "Hospital" }, { Name: "Ravi", Phone: "9876500102", "Business Name": "Ravi Stores", Industry: "" }];
    show(<AiCallCustomersPanel config={AI} />);
    fireEvent.click(await screen.findByRole("button", { name: /Import file/ }));
    await choose();
    const table = (await screen.findByText("WhatsApp")).closest("table")!;
    expect([...table.querySelectorAll("tbody tr")].map((r) => r.querySelectorAll("td")[4]!.textContent)).toEqual(["Hospital", "Ravi Stores"]);
    const labels = [...document.querySelectorAll("label.label")].map((l) => l.textContent!.trim());
    expect(labels.filter((l) => /industry|business/i.test(l))).toEqual(["Industry"]);
    fireEvent.click(screen.getByRole("button", { name: /^Import 2/ }));
    await waitFor(() => expect(saved().some((c) => c.path.startsWith("/api/ai-call-customers/import"))).toBe(true));
    expect(saved().find((c) => c.path.startsWith("/api/ai-call-customers/import"))!.json.rows).toMatchObject([
      { industry: "Hospital", businessName: "Apollo Clinic" },
      { industry: "", businessName: "Ravi Stores" },
    ]);
  });

  it("WhatsApp preview: one Industry picker that finds a Business Name column", async () => {
    s.rows = [{ Name: "Asha", Phone: "9876500101", "Business Name": "Apollo Clinic" }];
    show(<WhatsAppContactsPage />);
    await choose();
    const counts = await screen.findByTestId("import-preview-counts");
    const picker = within(counts.parentElement!).getByLabelText("Industry") as HTMLSelectElement;
    expect(picker.value).toBe("Business Name");
    expect(within(counts.parentElement!).queryByLabelText("Business name")).toBeNull();
  });
});
