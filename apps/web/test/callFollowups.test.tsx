import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { api } from "../src/lib/api";
import { App } from "../src/App";
import { Layout } from "../src/components/Layout";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { followUpStatus } from "../src/components/interestedLeads/InterestedLeadsPage";
import { FOLLOWUP_NAV_ITEMS, sourcesForScope, splitList, withFollowUpItems } from "../src/lib/callFollowups";

// Call follow-ups, Phase A (web). lib/api is mocked (nothing reaches the API):
//   - menu: "WhatsApp follow-ups" + a disabled "Email follow-ups" (Coming soon) at the end of EVERY Calls section, with
//     that language's address; nothing new when the feature's API doesn't answer; editors see it too
//   - the old /interested-leads redirects to /whatsapp-followups; /ta/whatsapp-followups asks for Tamil leads only
//   - the Leads columns: contact, business, language, call, interest (industry · topic, "-" when none), template copy, status
//     (New / Sent manually / Sent automatically / Needs review), who sent it and when
//   - Templates: the Industry → Clients → Listings tree with counts, admin-only add / edit / delete, the copies with
//     their problems and "Re-check status"

const s = vi.hoisted(() => ({
  role: "ADMIN" as "ADMIN" | "EDITOR",
  followUps: true,
  languages: [] as { code: string; name: string; configured: boolean; enabled: boolean }[],
  calls: [] as { path: string; method: string; json?: any }[],
}));

const EN_TA = [
  { code: "en", name: "English", configured: true, enabled: true },
  { code: "ta", name: "Tamil", configured: true, enabled: true },
];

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
  snippet: "Send me the KOT details",
  analysisError: null,
  consent: { lines: ["Customer: Yes, WhatsApp is fine"], callId: "plivo-1", at: "2026-12-11T05:02:00.000Z", savedAt: null, source: "ai", byEmail: null },
  templateId: null,
  templateName: null,
  mappedTemplateId: "tpl-rest",
  mappedTemplateName: "Restaurant intro",
  sentVia: null,
  sendAttempts: 0,
  canRetry: true,
  sentAt: null,
  result: null,
  qualifiedAt: null,
  qualifiedBy: null,
  contact: { id: null, result: null, note: null, at: null },
  wrongLead: null,
  suppressed: null,
  businessName: null,
  topic: null,
  sentBy: null,
  sentByAt: null,
  createdAt: "2026-12-11T05:05:00.000Z",
  ...over,
});

const CATALOG = () => ({
  industries: [
    {
      id: "ind1",
      name: "Real estate",
      keywords: ["flat", "villa"],
      counts: { clients: 1, listings: 2, templates: 1 },
      clients: [
        {
          id: "cl1",
          industryId: "ind1",
          name: "Sea View Homes",
          agentIds: ["ag1"],
          agents: [{ id: "ag1", name: "Kayal", language: "ta" }],
          counts: { listings: 2, activeListings: 1 },
          listings: [
            { id: "li1", clientId: "cl1", title: "2BHK Adyar", area: "1100 sqft", location: "Adyar", price: "₹95L", details: null, photoUrls: ["https://x.test/1.jpg"], active: true },
            { id: "li2", clientId: "cl1", title: "Villa ECR", area: null, location: "ECR", price: null, details: null, photoUrls: [], active: false },
          ],
        },
      ],
    },
    { id: "ind2", name: "Restaurant", keywords: [], counts: { clients: 0, listings: 0, templates: 0 }, clients: [] },
  ],
  companyTemplates: 2,
  agents: [{ id: "ag1", name: "Kayal", language: "ta" }],
});

const COPY = {
  id: "cp1",
  name: "Adyar flat",
  kind: "industry",
  industryId: "ind1",
  clientId: "cl1",
  listingId: "li1",
  language: "ta",
  sourceTemplateId: "tpl-flat",
  sourceTemplateName: "Flat details",
  sourceState: "same",
  metaTemplateName: "flat_details",
  metaLanguageCode: "ta",
  body: "Hi {{first_name}}, {{title}} is ready: {{photo}}",
  placeholders: ["first_name", "title", "photo"],
  placeholderMap: { first_name: "contact.first_name", title: "listing.title", photo: "listing.photo_url" },
  headerType: null,
  approvalAtCopy: "approved",
  approvalStatus: "unchecked",
  approvalDetail: null,
  approvalCheckedAt: null,
  ready: false,
  problems: ["Approval not checked yet: use Re-check status."],
  createdByEmail: "admin@test",
  updatedAt: "2026-12-11T06:00:00.000Z",
};

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: s.role, email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string, opts: { method?: string; json?: any } = {}) => {
      const method = opts.method ?? "GET";
      s.calls.push({ path, method, json: opts.json });
      const p = path.split("?")[0];
      if (p === "/api/settings/sidebar") return { hiddenItems: [] };
      if (p === "/api/branding") return { labels: { appName: "Kagzso" }, customized: [] };
      if (p === "/api/ai-calls/config") return { enabled: true, configured: true, canStart: true, flowEditor: true, languages: s.languages };
      if (p === "/api/whatsapp/inbox/unread-count") return { messages: 0, conversations: 0 };
      if (p === "/api/import-filter/config") return { enabled: false };
      if (p === "/api/interested-leads/config") {
        if (!s.followUps) throw new real.ApiError(404, "not found");
        return {
          mode: "review_first",
          effectiveMode: "review_first",
          fullAutoAvailable: false,
          hasLeads: true,
          canEdit: s.role === "ADMIN",
          canFlag: true,
          languages: [
            { code: "en", name: "English" },
            { code: "ta", name: "Tamil" },
          ],
          decisions: ["would_send", "would_queue", "would_review"],
        };
      }
      if (p === "/api/interested-leads/leads")
        return {
          total: 4,
          items: [
            lead("Ravi", { businessName: "Ravi Foods", topic: "KOT", copyId: "cp-rest", copyName: "Restaurant intro" }),
            lead("Asha", { status: "sent", sentVia: "manual", sentAt: "2026-12-11T07:00:00.000Z", sentBy: "admin@test", sentByAt: "2026-12-11T07:00:00.000Z", templateName: "Restaurant intro" }),
            lead("Bala", { status: "sent", sentAt: "2026-12-11T08:00:00.000Z", sentBy: "Full auto", sentByAt: "2026-12-11T08:00:00.000Z" }),
            lead("Devi", { status: "needs_review", consent: { lines: [], callId: null, at: null, savedAt: null, source: null, byEmail: null } }),
          ],
        };
      if (p === "/api/call-followups/catalog") return CATALOG();
      if (p === "/api/call-followups/templates" && method === "GET")
        return {
          items: [COPY],
          sources: [
            { value: "contact.first_name", label: "Contact: first name" },
            { value: "listing.title", label: "Listing: title" },
            { value: "listing.photo_url", label: "Listing: first photo link" },
          ],
        };
      if (method !== "GET" && p.startsWith("/api/call-followups/")) return { ok: true };
      throw new real.ApiError(404, `unexpected API call: ${method} ${path}`);
    }),
  };
});

function Where() {
  const l = useLocation();
  return <output data-testid="location">{l.pathname}</output>;
}

function renderAt(path: string, how: "app" | "layout") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={[path]}>
            {how === "app" ? (
              <App />
            ) : (
              <Layout>
                <p>page</p>
              </Layout>
            )}
            <Where />
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const menu = () => within(screen.getByRole("navigation", { name: "Main" }));
const region = (button: HTMLElement) => document.getElementById(button.getAttribute("aria-controls")!)!;
const writes = () => s.calls.filter((c) => c.method !== "GET");

beforeEach(() => {
  Object.assign(s, { role: "ADMIN", followUps: true, languages: EN_TA, calls: [] });
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.mocked(api).mockClear();
});

describe("menu", () => {
  it("adds WhatsApp follow-ups and a disabled Email follow-ups (Coming soon) at the end of every Calls section", async () => {
    renderAt("/", "layout");
    const en = await menu().findByRole("button", { name: "Calls · English" });
    const ta = await menu().findByRole("button", { name: "Calls · Tamil" });
    await waitFor(() => expect(within(region(ta)).getAllByRole("link")).toHaveLength(4));
    expect(within(region(en)).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["/ai-call-customers", "/call-flows", "/ai-agents", "/whatsapp-followups"]);
    expect(within(region(ta)).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["/ta/ai-call-customers", "/ta/call-flows", "/ta/ai-agents", "/ta/whatsapp-followups"]);
    for (const r of [region(en), region(ta)]) {
      expect(within(r).getByRole("link", { name: "WhatsApp follow-ups" })).toBeTruthy();
      const email = within(r).getByText("Email follow-ups").closest("[aria-disabled]")!;
      expect(email.getAttribute("aria-disabled")).toBe("true");
      expect(email.tagName).toBe("SPAN"); // not a link
      expect(within(email as HTMLElement).getByText("Coming soon")).toBeTruthy();
    }
    // Nothing moved to WhatsApp: its section is exactly as before.
    expect(menu().queryByRole("link", { name: "Interested leads" })).toBeNull();
    expect(
      within(menu().getByRole("group", { name: "WhatsApp" }))
        .getAllByRole("link")
        .map((a) => a.getAttribute("href")),
    ).toEqual(["/whatsapp-contacts", "/whatsapp-templates", "/whatsapp-inbox"]);
  });

  it("one language only: the plain Calls section gets them too", async () => {
    s.languages = [EN_TA[0]!];
    renderAt("/", "layout");
    expect(await menu().findByRole("link", { name: "WhatsApp follow-ups" })).toBeTruthy();
    const calls = menu().getByRole("group", { name: "Calls" });
    expect(within(calls).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["/ai-call-customers", "/call-flows", "/ai-agents", "/whatsapp-followups"]);
  });

  it("editors see WhatsApp follow-ups (they lose only the call-flow and agent editors)", async () => {
    s.role = "EDITOR";
    s.languages = [EN_TA[0]!];
    renderAt("/", "layout");
    expect(await menu().findByRole("link", { name: "WhatsApp follow-ups" })).toBeTruthy();
    expect(within(menu().getByRole("group", { name: "Calls" })).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["/ai-call-customers", "/whatsapp-followups"]);
  });

  it("nothing new while the feature's API doesn't answer", async () => {
    s.followUps = false;
    s.languages = [EN_TA[0]!];
    renderAt("/", "layout");
    await menu().findByRole("link", { name: "AI Agents" });
    await waitFor(() => expect(s.calls.some((c) => c.path === "/api/interested-leads/config")).toBe(true));
    expect(menu().queryByRole("link", { name: "WhatsApp follow-ups" })).toBeNull();
    expect(menu().queryByText("Email follow-ups")).toBeNull();
  });

  it("withFollowUpItems: off leaves the groups as they are; on adds the two items to Calls only", () => {
    const groups = [
      { label: "WhatsApp", items: [{ to: "/whatsapp-contacts" }] },
      { label: "Calls", items: [{ to: "/ai-agents" }] },
    ];
    expect(withFollowUpItems(groups, false)).toBe(groups);
    const on = withFollowUpItems(groups, true);
    expect(on[0]).toBe(groups[0]);
    expect(on[1]!.items).toEqual([{ to: "/ai-agents" }, ...FOLLOWUP_NAV_ITEMS]);
  });
});

describe("pages", () => {
  it("the old /interested-leads address redirects to /whatsapp-followups (English)", async () => {
    s.languages = [EN_TA[0]!];
    renderAt("/interested-leads", "app");
    expect(await screen.findByRole("heading", { name: "WhatsApp follow-ups · English" })).toBeTruthy();
    expect(screen.getByTestId("location").textContent).toBe("/whatsapp-followups");
    await screen.findByText("Ravi Foods");
    expect(s.calls.find((c) => c.path.startsWith("/api/interested-leads/leads"))!.path).toMatch(/[?&]language=en(&|$)/);
  });

  it("/ta/whatsapp-followups shows the Tamil calls' leads", async () => {
    renderAt("/ta/whatsapp-followups", "app");
    expect(await screen.findByRole("heading", { name: "WhatsApp follow-ups · Tamil" })).toBeTruthy();
    await screen.findByText("Ravi Foods");
    expect(s.calls.find((c) => c.path.startsWith("/api/interested-leads/leads"))!.path).toMatch(/[?&]language=ta(&|$)/);
  });

  it("the Leads columns: contact, business, language, call, interest (industry · topic), template copy, status, who sent it", async () => {
    s.languages = [EN_TA[0]!];
    renderAt("/whatsapp-followups", "app");
    const ravi = (await screen.findByText("Ravi")).closest("tr")!;
    const table = ravi.closest("table")!;
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["", "Contact", "Business", "Language", "Call", "Interest", "Template", "Status", "Sent by", ""]); // 0059: admins' row checkboxes first
    expect(within(ravi).getByText("Ravi Foods")).toBeTruthy();
    expect(within(ravi).getByTestId("il-interest").textContent).toBe("Restaurant · KOT"); // Phase C: the topic asked
    expect(within(ravi).getByText("Restaurant intro")).toBeTruthy(); // Phase C: the pre-selected template copy
    expect(within(screen.getByText("Bala").closest("tr")!).getByTestId("il-interest").textContent).toBe("Restaurant · -"); // no topic heard
    expect(within(ravi).getByText("New")).toBeTruthy();
    const asha = screen.getByText("Asha").closest("tr")!;
    expect(within(asha).getByText("Sent manually")).toBeTruthy();
    expect(within(asha).getByText("admin@test")).toBeTruthy();
    expect(within(screen.getByText("Bala").closest("tr")!).getByText("Sent automatically")).toBeTruthy();
    expect(within(screen.getByText("Devi").closest("tr")!).getByText("Needs review")).toBeTruthy();
  });

  it.each([
    ["new", null, "New"],
    ["needs_review", null, "Needs review"],
    ["sent", "admin@test", "Sent manually"],
    ["sent", "Full auto", "Sent automatically"],
    ["failed", "admin@test", "Failed"],
    ["dismissed", null, "Dismissed"],
  ] as const)("followUpStatus(%s, sent by %s) = %s", (status, sentBy, label) => {
    expect(followUpStatus({ status, sentBy })).toBe(label);
  });
});

describe("Templates tab", () => {
  const openTemplates = async (path = "/ta/whatsapp-followups") => {
    renderAt(path, "app");
    fireEvent.click(await screen.findByRole("tab", { name: "Templates" }));
    return screen.findByTestId("cf-tree");
  };

  it("the tree Industry → Clients → Listings with counts; the copies for the page's language", async () => {
    const tree = await openTemplates();
    const counts = within(tree).getAllByTestId("cf-industry-counts").map((x) => x.textContent);
    expect(counts).toEqual(["1 client · 2 listings · 1 template", "0 clients · 0 listings · 0 templates"]);
    expect(within(tree).getByText("Keywords: flat, villa")).toBeTruthy();
    expect(within(tree).getByText("Sea View Homes")).toBeTruthy();
    expect(within(tree).getByText(/2 listings \(1 active\) · AI agents: Kayal/)).toBeTruthy();
    expect(within(tree).getByText("2BHK Adyar")).toBeTruthy();
    expect(within(tree).getByText("Inactive")).toBeTruthy();
    // Copies: asked for Tamil; the row shows the scope, approval and the problems.
    await waitFor(() => expect(s.calls.some((c) => c.path === "/api/call-followups/templates?language=ta")).toBe(true));
    const row = await screen.findByTestId("cf-copy-row");
    expect(within(row).getByText("Real estate → Sea View Homes → 2BHK Adyar")).toBeTruthy();
    expect(within(row).getByText("Not checked")).toBeTruthy();
    expect(within(row).getByText("When copied: Approved")).toBeTruthy();
    expect(within(row).getByTestId("cf-copy-problems").textContent).toMatch(/Re-check status/);
    expect(screen.getByRole("heading", { name: "Template copies · Tamil" })).toBeTruthy();
  });

  it("admins: Add industry and Re-check status call the catalogue API; deleting asks first", async () => {
    await openTemplates();
    fireEvent.click(screen.getByRole("button", { name: "Add industry" }));
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Hospital" } });
    fireEvent.change(screen.getByLabelText("Keywords"), { target: { value: "HMS\nclinic, OPD" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/call-followups/industries", method: "POST", json: { name: "Hospital", keywords: ["HMS", "clinic", "OPD"] } }]));

    s.calls = [];
    fireEvent.click(within(await screen.findByTestId("cf-copy-row")).getByRole("button", { name: "Re-check status" }));
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/call-followups/templates/cp1/recheck", method: "POST", json: undefined }]));

    s.calls = [];
    fireEvent.click(within(screen.getByTestId("cf-copy-row")).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("The WhatsApp template it came from is not changed.")).toBeTruthy();
    expect(writes()).toEqual([]);
  });

  it("editors see the tree and the copies but no add / edit / delete", async () => {
    s.role = "EDITOR";
    const tree = await openTemplates();
    expect(within(tree).getByText("Sea View Homes")).toBeTruthy();
    await screen.findByTestId("cf-copy-row");
    for (const name of ["Add industry", "Add client", "Add listing", "Edit", "Delete", "Re-check status", "Copy a WhatsApp template"]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(writes()).toEqual([]);
  });

  it("helpers: splitList and the placeholder sources a copy's scope allows", () => {
    expect(splitList(" a, b\n\nc ,")).toEqual(["a", "b", "c"]);
    const all = ["contact.first_name", "industry.name", "client.name", "listing.title"].map((value) => ({ value, label: value }));
    expect(sourcesForScope(all, { industry: false, client: false, listing: false }).map((x) => x.value)).toEqual(["contact.first_name"]);
    expect(sourcesForScope(all, { industry: true, client: true, listing: false }).map((x) => x.value)).toEqual(["contact.first_name", "industry.name", "client.name"]);
    expect(sourcesForScope(all, { industry: true, client: true, listing: true })).toHaveLength(4);
  });
});
