import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { detectAiCallColumns, detectImportColumns, type ImportKind } from "@dispatch/shared";
import { AiCallCustomersPanel } from "../src/components/AiCallCustomersPanel";
import { AiCallModal } from "../src/components/AiCallModal";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { AiCallLanguageProvider } from "../src/lib/aiCallLanguage";
import type { AiCallsConfig } from "../src/lib/aiCalls";
import { ContactsPage } from "../src/pages/Contacts";
import { WhatsAppContactsPage } from "../src/pages/WhatsAppContacts";

// The Gender column: the AI's guess in the contact lists and the import previews, changed by hand, and what is sent.
// The API is mocked.

const s = vi.hoisted(() => ({ rows: [] as Record<string, string>[], items: [] as any[], aiDown: false, filter: false, calls: [] as { method: string; path: string; body?: FormData; json?: any }[] }));
const GUESS: Record<string, unknown> = { Priya: { gender: "female", confidence: 0.98 }, Karthik: { gender: "male", confidence: 0.99 }, Alex: { gender: "unspecified", confidence: 0.4 } };

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: "ADMIN", email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  api: vi.fn(async (path: string, opts: { method?: string; body?: FormData; json?: any } = {}) => {
    const method = opts.method ?? "GET";
    if (method !== "GET") s.calls.push({ method, path, body: opts.body, json: opts.json });
    const headers = Object.keys(s.rows[0] ?? {});
    const sheet = { filename: "people.csv", headers, rows: s.rows, totalRows: s.rows.length, maxRows: 1000, truncated: false };
    const kind = /^\/api\/import-preview\/(\w+)$/.exec(path)?.[1] as ImportKind | undefined;
    if (path === "/api/gender/guess") {
      if (s.aiDown) return { available: false, results: opts.json.names.map(() => null) };
      return { available: true, results: opts.json.names.map((n: string) => GUESS[n] ?? { gender: "unspecified", confidence: 0 }) };
    }
    if (kind) return { ...sheet, columns: detectImportColumns(kind, headers, s.rows), countryCode: "91" };
    if (path === "/api/import-filter/config") return { enabled: s.filter, maxRows: 1000 };
    if (path === "/api/import-filter/whatsapp/preview") {
      const checks = s.rows.map((r, rowIndex) => ({
        rowIndex, name: r.Name, phone: `+91${r.Phone}`, phoneRaw: r.Phone, phoneType: "mobile", email: null, businessName: null, status: "VALID", excludedReason: null,
        review: "PENDING", issues: [], flags: [], score: 80, ruleScore: 80, importable: true, importProblem: null, alreadySaved: false, used: {},
      }));
      return { ...sheet, columns: detectImportColumns("whatsapp", headers, s.rows), checks };
    }
    if (path === "/api/ai-call-customers/parse" || path === "/api/ai-calls/parse") return { ...sheet, mapping: detectAiCallColumns(headers, s.rows) };
    if (path.startsWith("/api/ai-call-customers/import")) return { imported: 1, skipped: 0, duplicates: 0, doNotCall: 0, problems: [] };
    if (path === "/api/ai-calls/config") return AI;
    if (path === "/api/whatsapp/config") return { configured: false };
    if (path.startsWith("/api/gender/")) {
      const c = s.items.find((x) => path.endsWith(`/${x.id}`));
      Object.assign(c, { gender: opts.json.gender, genderSource: "manual", genderConfidence: null });
      return c;
    }
    if (/^\/api\/(whatsapp\/contacts|contacts|ai-call-customers)\?/.test(path)) return { items: s.items.map((x) => ({ ...x })), total: s.items.length, page: 1, pageSize: 25 };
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
const choose = async () => {
  const input = await waitFor(() => {
    const el = document.querySelector('input[type="file"]') as HTMLInputElement | null;
    if (!el) throw new Error("no file input");
    return el;
  });
  fireEvent.change(input, { target: { files: [new File(["x"], "people.csv", { type: "text/csv" })] } });
};
const gender = async (name: string) => (await screen.findByLabelText(`Gender of ${name}`)) as HTMLSelectElement;
const note = (el: HTMLElement) => el.parentElement!.textContent!.replace(el.textContent!, "");
const sent = (path: string) => s.calls.filter((c) => c.path.startsWith(path));

beforeEach(() => Object.assign(s, { rows: [], items: [], aiDown: false, filter: false, calls: [] }));
afterEach(cleanup);

describe("contact lists", () => {
  const item = (id: string, name: string, more: object) => ({ id, firstName: name, customerName: name, email: `${id}@x.com`, phone: "+919876543210", status: "ACTIVE", stage: "NOT_CALLED", createdAt: "2026-12-19T00:00:00Z", ...more });
  it.each([
    ["WhatsApp Contacts", "whatsapp", () => <WhatsAppContactsPage />],
    ["Email Contacts", "email", () => <ContactsPage />],
    ["Voicecall Contact", "voicecall", () => <AiCallCustomersPanel config={AI} />],
  ])("%s: the guess is shown; a change is saved and set by hand", async (_n, list, ui) => {
    s.items = [
      item("c1", "Priya", { gender: "female", genderSource: "llm", genderConfidence: 0.98 }),
      item("c2", "Alex", { gender: "unspecified", genderSource: "llm", genderConfidence: 0.4 }),
      item("c3", "Ravi", { gender: "male", genderSource: "manual" }),
      item("c4", "Selvi", { gender: "unspecified", genderSource: null }),
    ];
    show(ui());
    const priya = await gender("Priya");
    expect([priya.value, note(priya)]).toEqual(["female", "AI guess 98%"]);
    expect(priya.selectedOptions[0]!.textContent).toBe("Female (Mam)");
    expect(note(await gender("Alex"))).toBe("AI: not sure");
    expect(note(await gender("Ravi"))).toBe("Set by hand");
    expect(note(await gender("Selvi"))).toBe("Not checked yet");
    fireEvent.change(priya, { target: { value: "male" } });
    await waitFor(async () => expect(note(await gender("Priya"))).toBe("Set by hand"));
    expect(sent("/api/gender/")).toEqual([{ method: "PATCH", path: `/api/gender/${list}/c1`, body: undefined, json: { gender: "male" } }]);
    expect((await gender("Priya")).value).toBe("male");
  });
});

describe("import previews", () => {
  const ROWS = [
    { Name: "Priya", Gender: "", Phone: "9876500101" },
    { Name: "Karthik", Gender: "female", Phone: "9876500102" },
    { Name: "Alex", Gender: "", Phone: "9876500103" },
  ];
  it("WhatsApp: guess, file value and not sure are shown; only what was changed by hand is sent", async () => {
    s.rows = ROWS;
    show(<WhatsAppContactsPage />);
    await choose();
    await waitFor(async () => expect((await gender("Priya")).value).toBe("female"));
    expect(note(await gender("Karthik"))).toBe("From the file");
    expect((await gender("Karthik")).value).toBe("female"); // the file wins, whatever the name looks like
    expect(note(await gender("Alex"))).toBe("AI: not sure");
    expect(sent("/api/gender/guess").map((c) => c.json.names)).toEqual([["Priya", "Alex"]]);
    fireEvent.change(await gender("Alex"), { target: { value: "male" } });
    expect(note(await gender("Alex"))).toBe("Set by hand");
    fireEvent.click(screen.getByRole("button", { name: "Import 3 rows" }));
    await waitFor(() => expect(sent("/api/whatsapp/contacts/import")).toHaveLength(1));
    expect(JSON.parse(String(sent("/api/whatsapp/contacts/import")[0]!.body!.get("genders")))).toEqual({ "919876500103": "male" });
  });

  it("the AI can't answer: said so, and the import is open", async () => {
    Object.assign(s, { rows: ROWS, aiDown: true });
    show(<WhatsAppContactsPage />);
    await choose();
    await screen.findByText(/can't be guessed from the names right now/);
    expect((await gender("Priya")).value).toBe("unspecified");
    fireEvent.click(screen.getByRole("button", { name: "Import 3 rows" }));
    await waitFor(() => expect(sent("/api/whatsapp/contacts/import")).toHaveLength(1));
    expect(sent("/api/whatsapp/contacts/import")[0]!.body!.get("genders")).toBeNull();
    expect(sent("/api/gender/guess")).toHaveLength(1); // not asked again and again
  });

  it("the filter step shows the same column and sends the change", async () => {
    Object.assign(s, { rows: ROWS, filter: true });
    show(<WhatsAppContactsPage />);
    await choose();
    await waitFor(async () => expect((await gender("Priya")).value).toBe("female"));
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual(expect.arrayContaining(["Name", "Gender", "Phone"]));
    fireEvent.change(await gender("Priya"), { target: { value: "unspecified" } });
    fireEvent.click(await screen.findByRole("button", { name: "Import 3 selected" }));
    await waitFor(() => expect(sent("/api/whatsapp/contacts/import")).toHaveLength(1));
    expect(JSON.parse(String(sent("/api/whatsapp/contacts/import")[0]!.body!.get("genders")))).toEqual({ "919876500101": "unspecified" });
  });

  it("Voicecall: the change goes with its row, marked as made by hand", async () => {
    s.rows = ROWS;
    show(<AiCallCustomersPanel config={AI} />);
    fireEvent.click(await screen.findByRole("button", { name: /Import file/ }));
    await choose();
    await waitFor(async () => expect((await gender("Priya")).value).toBe("female"));
    fireEvent.change(await gender("Priya"), { target: { value: "male" } });
    fireEvent.click(screen.getByRole("button", { name: /^Import 3/ }));
    await waitFor(() => expect(sent("/api/ai-call-customers/import")).toHaveLength(1));
    const rows = sent("/api/ai-call-customers/import")[0]!.json.rows;
    expect(rows[0]).toMatchObject({ customerName: "Priya", gender: "male", genderEdited: true });
    expect(rows[2]).not.toHaveProperty("genderEdited"); // guessed by the API, not sent as if a person chose it
  });

  it("AI calls from a file: no Male any more, the guess is shown", async () => {
    s.rows = ROWS;
    show(<AiCallModal open onClose={() => undefined} config={AI} />);
    await choose();
    await waitFor(async () => expect((await gender("Priya")).value).toBe("female"));
    expect((await gender("Alex")).value).toBe("unspecified");
    expect(screen.queryByText(/\(Male\)|→ male/)).toBeNull();
  });
});
