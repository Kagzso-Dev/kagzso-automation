import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { detectAiCallColumns, detectImportColumns, type ImportKind } from "@dispatch/shared";
import { AiCallCustomersPanel } from "../src/components/AiCallCustomersPanel";
import { AiCallModal } from "../src/components/AiCallModal";
import { ConfirmProvider } from "../src/components/confirm";
import { ContactsTab as OutreachContacts } from "../src/components/linkedinAssistant/ContactsTab";
import { ContactsTab as InboxContacts } from "../src/components/linkedinInbox/ContactsTab";
import { ToastProvider } from "../src/components/toast";
import { AiCallLanguageProvider } from "../src/lib/aiCallLanguage";
import type { AiCallsConfig } from "../src/lib/aiCalls";
import { api } from "../src/lib/api";
import { ContactsPage } from "../src/pages/Contacts";
import { DataQualityPage } from "../src/pages/DataQuality";
import { WhatsAppContactsPage } from "../src/pages/WhatsAppContacts";

// The preview before every contact import: names, phones, skipped rows with the reason, the column picker when no name
// column is found, and nothing sent to an importer before "Import". The API is mocked; it detects columns with the same
// shared function as the real one.

type Row = Record<string, string>;
const s = vi.hoisted(() => ({ rows: [] as Record<string, string>[], saved: {} as Record<string, unknown>, filter: false, calls: [] as { path: string; body?: FormData; json?: any }[] }));

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: "ADMIN", email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  api: vi.fn(async (path: string, opts: { method?: string; body?: FormData; json?: unknown } = {}) => {
    if ((opts.method ?? "GET") === "POST") s.calls.push({ path, body: opts.body, json: opts.json });
    const headers = Object.keys(s.rows[0] ?? {});
    const kind = /^\/api\/import-preview\/(\w+)$/.exec(path)?.[1] as ImportKind | undefined;
    const sheet = { filename: "people.csv", headers, rows: s.rows, totalRows: s.rows.length, maxRows: 1000, truncated: false };
    if (kind) return { ...sheet, columns: detectImportColumns(kind, headers, s.rows), countryCode: "91" };
    if (path.startsWith("/api/import-preview/")) return { rows: s.saved };
    if (path === "/api/import-filter/config") return { enabled: s.filter, maxRows: 1000 };
    if (path === "/api/import-filter/whatsapp/preview") return { ...sheet, columns: detectImportColumns("whatsapp", headers, s.rows), checks: [] };
    if (path === "/api/whatsapp/contacts/import") return { totalRows: 1, maxRows: 1000, selectedRows: 1, skippedOverLimit: 0, created: 1, updated: 0, unchanged: 0, duplicates: 0, failed: 0 };
    if (path === "/api/ai-call-customers/parse" || path === "/api/ai-calls/parse") return { ...sheet, mapping: detectAiCallColumns(headers, s.rows) };
    if (path.startsWith("/api/ai-call-customers/import")) return { imported: 1, skipped: 0, duplicates: 0, doNotCall: 0, problems: [] };
    if (path === "/api/ai-calls/config") return AI;
    if (path === "/api/data-quality/jobs" && opts.method === "POST") throw new Error("stop here"); // the request is what is checked
    if (path === "/api/automation/linkedin-inbox/contacts/import") return { source: "csv", totalRows: 1, duplicatesInFile: 0, invalidUrl: 0, created: 1, updated: 0, unchanged: 0 };
    if (path === "/api/contacts/import") return { jobId: "job1" };
    if (path === "/api/whatsapp/config") return { configured: false };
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
const file = () => new File(["x"], "people.csv", { type: "text/csv" });
const choose = async () => {
  const input = await waitFor(() => {
    const el = document.querySelector('input[type="file"]') as HTMLInputElement | null;
    if (!el) throw new Error("no file input");
    return el;
  });
  fireEvent.change(input, { target: { files: [file()] } });
};
const dialogRows = async () => {
  const counts = await screen.findByTestId("import-preview-counts");
  return within(counts.parentElement!).getAllByRole("row").slice(1).map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent));
};
const sentTo = (path: string) => s.calls.filter((c) => c.path === path);

beforeEach(() => {
  Object.assign(s, { rows: [], saved: {}, filter: false, calls: [] });
  vi.mocked(api).mockClear();
});
afterEach(cleanup);

interface Screen {
  name: string;
  ui: () => React.ReactNode;
  open?: () => Promise<void>;
  key: string;
  values: [string, string];
  bad: string;
  importer: string;
}
const LI = { key: "URL", values: ["https://www.linkedin.com/in/a1", "https://www.linkedin.com/in/b2"] as [string, string], bad: "not a link" };
const SCREENS: Screen[] = [
  { name: "WhatsApp Contacts", ui: () => <WhatsAppContactsPage />, key: "Phone", values: ["9876500101", "9876500102"], bad: "12", importer: "/api/whatsapp/contacts/import" },
  { name: "Email Contacts", ui: () => <ContactsPage />, key: "Email", values: ["a@example.com", "b@example.com"], bad: "nobody", importer: "/api/contacts/import" },
  { name: "Data Quality", ui: () => <DataQualityPage />, key: "Phone", values: ["9876500101", "9876500102"], bad: "", importer: "/api/data-quality/jobs" },
  { name: "LinkedIn Inbox", ui: () => <InboxContacts config={{ queueMaxContacts: 100 } as any} importOpen onImportClose={() => undefined} />, ...LI, importer: "/api/automation/linkedin-inbox/contacts/import" },
  {
    name: "LinkedIn Outreach",
    ui: () => <OutreachContacts config={{ statuses: [], limits: {}, variables: [], actions: [] } as any} />,
    open: async () => fireEvent.click(await screen.findByRole("button", { name: "Import CSV / XLSX" })),
    ...LI,
    importer: "/api/automation/linkedin-assistant/contacts/import",
  },
];

describe.each(SCREENS)("$name: the import preview", (sc) => {
  const start = async (rows: Row[]) => {
    s.rows = rows;
    show(sc.ui());
    await sc.open?.();
    await choose();
  };
  const confirm = () => screen.getByRole("button", { name: /^(Import|Check) \d+ rows?$/ });

  it("First Name + Last Name joined, Tamil kept; nothing is sent before the button", async () => {
    await start([
      { "First Name": "Priya", LAST_NAME: "Kumar", [sc.key]: sc.values[0] },
      { "First Name": "முருகன்", LAST_NAME: "", [sc.key]: sc.values[1] },
    ]);
    expect((await dialogRows()).map((r) => r[1])).toEqual(["Priya Kumar", "முருகன்"]);
    expect(sentTo(sc.importer)).toEqual([]);
    fireEvent.click(confirm());
    await waitFor(() => expect(sentTo(sc.importer)).toHaveLength(1));
    expect(JSON.parse(String(sentTo(sc.importer)[0]!.body!.get("columns")))).toMatchObject({ name: "First Name", last_name: "LAST_NAME" });
  });

  it("no name column: a note, and the column picked by hand is shown and sent", async () => {
    await start([{ "Person in charge": "Anitha 🌸", [sc.key]: sc.values[0] }]);
    expect((await dialogRows())[0]![1]).toBe("—");
    expect(screen.getByRole("note").textContent).toContain("No name column was found");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Person in charge" } });
    expect((await dialogRows())[0]![1]).toBe("Anitha 🌸");
    expect(screen.queryByRole("note")).toBeNull();
    fireEvent.click(confirm());
    await waitFor(() => expect(sentTo(sc.importer)).toHaveLength(1));
    expect(JSON.parse(String(sentTo(sc.importer)[0]!.body!.get("columns")))).toMatchObject({ name: "Person in charge" });
  });

  it("a row that can't be used is shown with the reason", async () => {
    await start([
      { Name: "Good", [sc.key]: sc.values[0] },
      { Name: "Bad", [sc.key]: sc.bad },
    ]);
    const bad = (await dialogRows())[1]!;
    expect(bad[1]).toBe("Bad");
    expect(bad.at(-1)).not.toBe("Will be imported");
    expect(bad.at(-1)!.length).toBeGreaterThan(5);
  });
});

describe("WhatsApp Contacts", () => {
  it("an archived contact is shown as skipped with the reason", async () => {
    s.rows = [{ Name: "A", Phone: "9876500101" }, { Name: "B", Phone: "9876500102" }];
    s.saved = { "919876500101": { saved: true, skip: "Archived contact" } };
    show(<WhatsAppContactsPage />);
    await choose();
    await screen.findByText(/Skipped: Archived contact/);
    expect(screen.getByRole("button", { name: "Import 1 row" })).toBeTruthy();
  });

  it("filter step on, no name column: the column choice opens first; the pick goes on to the filter step", async () => {
    s.filter = true;
    s.rows = [{ "Person in charge": "Anitha", Phone: "9876500101" }];
    show(<WhatsAppContactsPage />);
    await choose();
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Person in charge" } });
    fireEvent.click(screen.getByRole("button", { name: "Next: filter 1 row" }));
    await waitFor(() => expect(sentTo("/api/import-filter/whatsapp/preview")).toHaveLength(2));
    expect(JSON.parse(String(sentTo("/api/import-filter/whatsapp/preview")[1]!.body!.get("columns")))).toMatchObject({ name: "Person in charge" });
    expect(sentTo("/api/whatsapp/contacts/import")).toEqual([]);
  });
});

describe("the AI call imports", () => {
  it("Voicecall Contact: names joined in the preview and in what is sent; a number already in the list is named", async () => {
    s.rows = [{ first_name: "Priya", "Last Name": "Kumar", Mobile: "9876500101" }];
    s.saved = { "+919876500101": { saved: true } };
    show(<AiCallCustomersPanel config={AI} />);
    fireEvent.click(await screen.findByRole("button", { name: /Import file/ }));
    await choose();
    await screen.findByText("Priya Kumar");
    await screen.findByText(/Already in this list/);
    expect((screen.getByLabelText(/^Last name/) as HTMLSelectElement).value).toBe("Last Name");
    fireEvent.click(screen.getByRole("button", { name: /^Import 1/ }));
    await waitFor(() => expect(s.calls.some((c) => c.path.startsWith("/api/ai-call-customers/import"))).toBe(true));
    const sent = s.calls.find((c) => c.path.startsWith("/api/ai-call-customers/import"))!;
    expect(sent.json.rows[0]).toMatchObject({ customerName: "Priya Kumar" });
  });

  it("Start AI Calls from a file: joined names; the note when no name column is found", async () => {
    s.rows = [{ "First Name": "Priya", "Last Name": "Kumar", Phone: "9876500101" }];
    show(<AiCallModal open onClose={() => undefined} config={AI} />);
    await choose();
    expect(await screen.findByDisplayValue("Priya Kumar").catch(() => screen.getByText("Priya Kumar"))).toBeTruthy();
    cleanup();
    s.rows = [{ "Person in charge": "Priya", Phone: "9876500101" }];
    show(<AiCallModal open onClose={() => undefined} config={AI} />);
    await choose();
    await screen.findByText(/No name column was found/);
  });
});
