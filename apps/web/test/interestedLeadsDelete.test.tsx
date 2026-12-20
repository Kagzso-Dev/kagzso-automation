import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { api } from "../src/lib/api";
import { App } from "../src/App";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";

// WhatsApp follow-ups — DELETE (migration 0059, admins only, a soft delete), the row "…" menu, "Delete selected", the
// Deleted tab with Restore, the Opt-outs tab and the Shadow readiness note. Rendered through the real routes on EVERY
// language view: /whatsapp-followups, /ta/whatsapp-followups, /hi/whatsapp-followups, /kn/whatsapp-followups.
// lib/api is mocked (nothing reaches the API).

const EFFECT = "Hides the lead from every list. The opt-out list, the WhatsApp contact and any AI call settings are not changed";
const RESTORE_WARNING =
  "This number is on the opt-out list (Opted out), so the lead stays Dismissed and nothing can be sent to it until the number is removed from the Opt-outs tab. Removing the number does not reopen the lead by itself.";
const SEND_REFUSED = "This lead has a WhatsApp message in the follow-ups send log (latest: delivered), so it can't be deleted: its message history must stay visible.";

const NONE = { lines: [], callId: null, at: null, savedAt: null, source: null, byEmail: null };
const lead = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  customerName: id,
  phone: "+919876500001",
  waPhone: "919876500001",
  language: "en",
  callDate: "2026-12-11T05:00:00.000Z",
  callOutcome: "interested",
  status: "new",
  reason: null,
  interested: true,
  whatsappConsent: true,
  confidence: 0.9,
  field: "Restaurant",
  snippet: null,
  analysisError: null,
  consent: { ...NONE, lines: ["Customer: Yes, WhatsApp is fine"], source: "ai" },
  sendAttempts: 0,
  canRetry: true,
  qualifiedAt: null,
  qualifiedBy: null,
  contact: { id: null, result: null, note: null, at: null },
  wrongLead: null,
  suppressed: null,
  businessName: null,
  sentBy: null,
  sentByAt: null,
  deletedAt: null,
  deletedByEmail: null,
  createdAt: "2026-12-11T05:05:00.000Z",
  ...over,
});

const s = vi.hoisted(() => ({
  role: "ADMIN" as "ADMIN" | "EDITOR",
  calls: [] as { path: string; method: string; json?: any }[],
  leads: [] as any[],
  deleted: [] as any[],
}));

const LANGS = [
  { code: "en", name: "English" },
  { code: "ta", name: "Tamil" },
  { code: "hi", name: "Hindi" },
  { code: "kn", name: "Kannada" },
];
const ROUTES: [string, string][] = [
  ["/whatsapp-followups", "en"],
  ["/ta/whatsapp-followups", "ta"],
  ["/hi/whatsapp-followups", "hi"],
  ["/kn/whatsapp-followups", "kn"],
];

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: s.role, email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string, opts: { method?: string; json?: any } = {}) => {
      const method = opts.method ?? "GET";
      s.calls.push({ path, method, json: opts.json });
      const [p, query = ""] = path.split("?");
      const q = new URLSearchParams(query);
      if (p === "/api/settings/sidebar") return { hiddenItems: [] };
      if (p === "/api/branding") return { labels: { appName: "Kagzso" }, customized: [] };
      if (p === "/api/ai-calls/config") return { enabled: true, configured: true, canStart: true, flowEditor: true, languages: LANGS.map((l) => ({ ...l, configured: true, enabled: true })) };
      if (p === "/api/whatsapp/inbox/unread-count") return { messages: 0, conversations: 0 };
      if (p === "/api/import-filter/config") return { enabled: false };
      const IL = "/api/interested-leads";
      if (p === `${IL}/config`)
        return { mode: "review_first", effectiveMode: "review_first", fullAutoAvailable: false, hasLeads: true, canEdit: s.role === "ADMIN", canFlag: true, languages: LANGS, decisions: ["would_send", "would_queue", "would_review"] };
      if (p === `${IL}/leads`) {
        if (q.get("tab") === "deleted") {
          if (s.role !== "ADMIN") throw new real.ApiError(403, "Only admins can see deleted leads.");
          return { total: s.deleted.length, items: s.deleted };
        }
        return { total: s.leads.length, items: s.leads };
      }
      const del = p.match(/^\/api\/interested-leads\/leads\/([^/]+)\/delete$/);
      if (del && method === "POST") {
        if (del[1] === "Sent") throw new real.ApiError(409, SEND_REFUSED, { code: "has_sends" });
        return { deleted: true, id: del[1], status: "new", phone: "+91******0001" };
      }
      const restore = p.match(/^\/api\/interested-leads\/leads\/([^/]+)\/restore$/);
      if (restore && method === "POST") {
        const opted = restore[1] === "Opted";
        const back = lead(restore[1]!, { status: opted ? "dismissed" : "needs_review" });
        s.deleted = s.deleted.filter((l) => l.id !== back.id);
        s.leads = [back, ...s.leads]; // the API puts it first (contactRestore.test.ts)
        return { restored: true, warning: opted ? RESTORE_WARNING : null, onOptOutList: opted, lead: back };
      }
      if (p === `${IL}/leads/bulk-delete` && method === "POST") {
        const ids: string[] = opts.json.ids;
        const results = ids.map((id) => (id === "Sent" ? { id, ok: false, error: SEND_REFUSED, code: "has_sends" } : { id, ok: true }));
        return { deleted: results.filter((r) => r.ok).length, refused: results.filter((r) => !r.ok).length, results };
      }
      if (p === `${IL}/opt-outs`)
        return {
          total: 2,
          items: [
            { id: "op1", phone: "91******0001", reason: "opted_out", reasonLabel: "Opted out", addedByEmail: null, automatic: true, addedAt: "2026-12-12T06:00:00.000Z" },
            { id: "op2", phone: "91******0002", reason: "wrong_lead", reasonLabel: "Wrong lead", addedByEmail: "editor@test", automatic: false, addedAt: "2026-12-12T05:00:00.000Z" },
          ],
        };
      if (p === `${IL}/opt-outs/op1`)
        return { id: "op1", phone: "+919876500001", maskedPhone: "91******0001", reason: "opted_out", reasonLabel: "Opted out", note: null, leadId: null, leads: 0, addedByEmail: null, automatic: true, addedAt: "2026-12-12T06:00:00.000Z" };
      if (p === `${IL}/opt-outs/op1/remove` && method === "POST") return { removed: true, phone: "91******0001", reason: "opted_out", contactNote: null };
      if (p === `${IL}/shadow`)
        return {
          total: 0,
          items: [],
          summary: {
            total: 0,
            byDecision: { would_send: 0, would_queue: 0, would_review: 0 },
            comparison: { agree: 0, disagree: 0, pending: 0, wouldSendDismissed: 0, wouldReviewSent: 0 },
            progress: { ready: false, days: 2, decisions: 12, needDays: 7, needDecisions: 50, startedAt: "2026-12-10T05:00:00.000Z", endedAt: null, running: true },
          },
        };
      if (p.startsWith("/api/call-followups/")) return { items: [], sources: [], industries: [], agents: [] };
      throw new real.ApiError(404, `unexpected API call: ${method} ${path}`);
    }),
  };
});

function Where() {
  const l = useLocation();
  return <output data-testid="location">{l.pathname}</output>;
}
function renderAt(path: string) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={[path]}>
            <App />
            <Where />
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const writes = () => s.calls.filter((c) => c.method !== "GET");
const rowOf = async (name: string) => (await screen.findByRole("button", { name })).closest("tr")!;
const openMenu = (row: HTMLElement, name: string) => {
  fireEvent.click(within(row).getByRole("button", { name: `More actions for ${name}` }));
  return screen.getByRole("menu", { name: `More actions for ${name}` });
};
const tab = (name: string) => screen.queryByRole("tab", { name });

beforeEach(() => {
  s.role = "ADMIN";
  s.calls = [];
  s.leads = [lead("Ravi"), lead("Sent", { status: "sent", sentBy: "admin@test", sentByAt: "2026-12-11T07:00:00.000Z" }), lead("Flagged", { status: "dismissed", suppressed: "opted_out", wrongLead: { at: "2026-12-11T07:00:00.000Z", byEmail: "editor@test" } })];
  s.deleted = [lead("Gone", { status: "needs_review", deletedAt: "2026-12-12T06:00:00.000Z", deletedByEmail: "admin@test" }), lead("Opted", { status: "dismissed", deletedAt: "2026-12-12T06:10:00.000Z", deletedByEmail: "admin@test" })];
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.mocked(api).mockClear();
});

describe("every language view", () => {
  for (const [route, code] of ROUTES) {
    it(`${route}: admins get Delete in the "…" menu, row checkboxes, and the Deleted and Opt-outs tabs`, async () => {
      renderAt(route);
      const ravi = await rowOf("Ravi");
      expect(screen.getByTestId("location").textContent).toBe(route);
      await waitFor(() => expect(s.calls.some((c) => c.path.includes(`/api/interested-leads/leads?tab=leads&language=${code}`))).toBe(true));
      expect(within(ravi).getByRole("checkbox", { name: "Select Ravi" })).toBeTruthy();
      expect(within(openMenu(ravi, "Ravi")).getByRole("menuitem", { name: "Delete" })).toBeTruthy();
      expect(tab("Deleted")).toBeTruthy();
      expect(tab("Opt-outs")).toBeTruthy();
    });

    it(`${route}: editors see no Delete, no checkboxes, no Deleted or Opt-outs tab`, async () => {
      s.role = "EDITOR";
      renderAt(route);
      const ravi = await rowOf("Ravi");
      expect(screen.getByTestId("location").textContent).toBe(route);
      expect(within(ravi).queryByRole("checkbox")).toBeNull();
      expect(screen.queryByRole("button", { name: "Delete selected" })).toBeNull();
      const menu = openMenu(ravi, "Ravi");
      expect(within(menu).queryByRole("menuitem", { name: "Delete" })).toBeNull();
      expect(within(menu).getByRole("menuitem", { name: "Add to opt-out" })).toBeTruthy(); // editors keep their flags
      expect(tab("Deleted")).toBeNull();
      expect(tab("Opt-outs")).toBeNull();
      expect(s.calls.some((c) => c.path.includes("tab=deleted") || c.path.includes("/opt-outs"))).toBe(false);
    });
  }
});

describe("the row menu", () => {
  it("keeps every action reachable: WhatsApp and Approve on the row, the rest in “…”", async () => {
    s.leads = [lead("Low", { confidence: 0.5 }), lead("Flagged", { status: "needs_review", suppressed: "opted_out" })];
    renderAt("/whatsapp-followups");
    const low = await rowOf("Low");
    expect(within(low).getByRole("button", { name: "Send WhatsApp" })).toBeTruthy();
    expect(within(low).getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(within(low).queryByRole("button", { name: /^(Add to opt-out|Wrong lead|Dismiss|Delete)$/ })).toBeNull(); // not on the row itself
    expect(within(openMenu(low, "Low")).getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["Add to opt-out", "Wrong lead", "Dismiss", "Delete"]);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    const flagged = await rowOf("Flagged");
    expect(within(openMenu(flagged, "Flagged")).getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["Remove from opt-out", "Wrong lead", "Dismiss", "Delete"]);
    // each item opens its own dialog
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove from opt-out" }));
    expect(await screen.findByText(/Remove Flagged from the opt-out list\?/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(openMenu(low, "Low")).getByRole("menuitem", { name: "Wrong lead" }));
    expect(await screen.findByText(/counts in the false-positive rate/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(openMenu(low, "Low")).getByRole("menuitem", { name: "Dismiss" }));
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(openMenu(low, "Low")).getByRole("menuitem", { name: "Add to opt-out" }));
    expect(await screen.findByLabelText("Reason")).toBeTruthy();
    expect(writes()).toEqual([]);
  });
});

describe("Delete (admins)", () => {
  it("the confirmation dialog shows the name, the masked number, the status and what a delete does; Delete posts it", async () => {
    renderAt("/ta/whatsapp-followups");
    fireEvent.click(within(openMenu(await rowOf("Ravi"), "Ravi")).getByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByTestId("il-delete-dialog");
    expect(screen.getByText("Delete this lead?")).toBeTruthy();
    expect(within(dialog).getByTestId("il-delete-name").textContent).toBe("Ravi");
    expect(within(dialog).getByTestId("il-delete-number").textContent).toBe("+91******0001");
    expect(within(dialog).getByTestId("il-delete-status").textContent).toBe("Waiting for a click");
    expect(within(dialog).getByTestId("il-delete-effect").textContent).toBe(EFFECT);
    expect(dialog.textContent).not.toContain("9876500001");
    expect(writes()).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/interested-leads/leads/Ravi/delete", method: "POST", json: undefined }]));
    await waitFor(() => expect(screen.queryByTestId("il-delete-dialog")).toBeNull());
  });

  it("a lead with a message in the send log: the dialog says why, and the API's refusal is shown", async () => {
    renderAt("/whatsapp-followups");
    fireEvent.click(within(openMenu(await rowOf("Sent"), "Sent")).getByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByTestId("il-delete-dialog");
    expect(within(dialog).getByTestId("il-delete-has-send").textContent).toMatch(/has a WhatsApp message in the follow-ups send log, so it can't be deleted/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect((await within(dialog).findByTestId("il-delete-error")).textContent).toContain(SEND_REFUSED);
    expect(screen.getByTestId("il-delete-dialog")).toBeTruthy(); // stays open
  });
});

describe("Delete selected (admins)", () => {
  it("tick rows → the bar → the dialog → one result per lead (refused ones with their reason)", async () => {
    renderAt("/hi/whatsapp-followups");
    fireEvent.click(within(await rowOf("Ravi")).getByRole("checkbox", { name: "Select Ravi" }));
    fireEvent.click(within(await rowOf("Sent")).getByRole("checkbox", { name: "Select Sent" }));
    const bar = screen.getByTestId("il-selection-bar");
    expect(bar.textContent).toMatch(/^2 selected/);
    fireEvent.click(within(bar).getByRole("button", { name: "Delete selected" }));
    const dialog = await screen.findByTestId("il-bulk-delete-dialog");
    expect(screen.getByText("Delete 2 selected leads?")).toBeTruthy();
    expect(dialog.textContent).toContain(EFFECT);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete 2" }));
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/interested-leads/leads/bulk-delete", method: "POST", json: { ids: ["Ravi", "Sent"] } }]));
    expect((await screen.findByTestId("il-bulk-result")).textContent).toMatch(/1 deleted, 1 not deleted/);
    expect(screen.getByTestId("il-bulk-refused").textContent).toBe(`Sent (+91******0001): ${SEND_REFUSED}`);
  });

  it("at most 200 ticked (0063: Send selected), and Delete takes at most 50 of them", async () => {
    s.leads = Array.from({ length: 205 }, (_, i) => lead(`L${i}`));
    renderAt("/kn/whatsapp-followups");
    // Plain selectors: role and label lookups take seconds with 205 rows.
    const boxes = () => [...document.querySelectorAll<HTMLInputElement>('input[aria-label^="Select L"]')];
    await waitFor(() => expect(boxes()).toHaveLength(205));
    const bar = () => screen.getByTestId("il-selection-bar");
    const remove = () => within(bar()).getByText("Delete selected").closest("button")!;
    // "select every lead on this page" stops at the cap
    fireEvent.click(document.querySelector('input[aria-label="Select every lead on this page"]')!);
    expect(bar().textContent).toMatch(/^200 selected \(at most 200 at a time\)/);
    expect(boxes()[200]!.disabled).toBe(true);
    expect(boxes()[0]!.disabled).toBe(false); // a ticked one can be unticked
    expect(remove().disabled).toBe(true);
    expect(remove().title).toBe("At most 50 leads can be deleted at a time");
    fireEvent.click(within(bar()).getByText("Clear selection"));
    fireEvent.click(boxes()[0]!);
    expect(bar().textContent).toMatch(/^1 selected/);
    expect(remove().disabled).toBe(false);
  }, 20_000);
});

describe("the Deleted tab (admins)", () => {
  it("lists deleted leads with who deleted them and Restore; a plain restore gives no warning", async () => {
    renderAt("/whatsapp-followups");
    await rowOf("Ravi");
    fireEvent.click(tab("Deleted")!);
    const gone = await rowOf("Gone");
    await waitFor(() => expect(s.calls.some((c) => c.path.includes("/api/interested-leads/leads?tab=deleted&language=en"))).toBe(true));
    expect(within(gone).getByTestId("il-deleted-by").textContent).toContain("admin@test");
    expect(within(gone).queryByRole("checkbox")).toBeNull();
    expect(within(gone).queryByRole("button", { name: /More actions/ })).toBeNull();
    expect(within(gone).queryByRole("button", { name: "Send WhatsApp" })).toBeNull();
    fireEvent.click(within(gone).getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/interested-leads/leads/Gone/restore", method: "POST", json: undefined }]));
    expect(await screen.findByText("Gone restored")).toBeTruthy();
    expect(screen.queryByTestId("il-restore-warning")).toBeNull();
    // The page goes to the tab the lead went back to, with its row first and marked.
    await waitFor(() => expect(tab("Needs review")!.getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(screen.getAllByTestId("il-lead-row").map((r) => !!r.dataset.restored)).toEqual([true, false, false, false]));
    expect((await rowOf("Gone")).dataset.restored).toBeTruthy();
  });

  it("restoring a lead whose number is on the opt-out list shows the warning", async () => {
    renderAt("/ta/whatsapp-followups");
    await rowOf("Ravi");
    fireEvent.click(tab("Deleted")!);
    fireEvent.click(within(await rowOf("Opted")).getByRole("button", { name: "Restore" }));
    expect((await screen.findByTestId("il-restore-warning")).textContent).toContain(RESTORE_WARNING);
    expect(screen.getByRole("alert").textContent).toContain("stays Dismissed");
    expect(tab("All")!.getAttribute("aria-selected")).toBe("true"); // where a dismissed lead is listed
    fireEvent.click(tab("Leads")!);
    expect(screen.queryByTestId("il-restore-warning")).toBeNull(); // another tab: gone
  });
});

describe("the Opt-outs tab (admins)", () => {
  it("masked numbers in the list, who added it (automatic when nobody), the full number only in the detail, Remove posts the removal", async () => {
    renderAt("/kn/whatsapp-followups");
    await rowOf("Ravi");
    fireEvent.click(tab("Opt-outs")!);
    const list = await screen.findByTestId("il-optouts");
    const rows = await within(list).findAllByTestId("il-optout-row");
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("91******0001"), expect.stringContaining("91******0002")]);
    expect(rows[0]!.textContent).toContain("Automatic (an opt-out reply)");
    expect(rows[1]!.textContent).toContain("editor@test");
    expect(rows[1]!.textContent).toContain("Wrong lead");
    expect(list.textContent).not.toContain("9876500001");
    fireEvent.click(within(rows[0]!).getByRole("button", { name: "Details" }));
    expect((await screen.findByTestId("il-optout-full-number")).textContent).toBe("+919876500001");
    expect(screen.getByTestId("il-optout-detail").textContent).toContain("No lead has this number");
    fireEvent.click(within(screen.getByTestId("il-optout-detail")).getByRole("button", { name: "Remove from opt-out" }));
    const confirm = await screen.findByTestId("il-optout-remove");
    expect(writes()).toEqual([]);
    fireEvent.click(within(confirm).getByRole("button", { name: "Remove from opt-out list" }));
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/interested-leads/opt-outs/op1/remove", method: "POST", json: undefined }]));
  });
});

describe("the Shadow readiness note", () => {
  it("says the decision count includes deleted leads", async () => {
    renderAt("/hi/whatsapp-followups");
    await rowOf("Ravi");
    fireEvent.click(tab("Shadow decisions")!);
    expect((await screen.findByTestId("il-shadow-progress")).textContent).toMatch(/12 of 50 decisions/);
    expect(screen.getByTestId("il-shadow-deleted-note").textContent).toBe(
      "The decision count includes decisions on leads that were later deleted; the list and the counters above leave them out.",
    );
  });
});
