import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { App } from "../src/App";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { showLanguage } from "../src/i18n";
import { readTime, suggestedTime } from "../src/components/followups/BulkSend";

// Follow-ups by industry (migration 0063), WhatsApp and Email. lib/api is mocked (nothing reaches the API):
//   - the industry dropdown per row, both comments, "N numbers in this run", "N selected"
//   - Manual Check: no Send on the row; the drawer has the comments, the call and the industry to choose and save
//   - Send selected / Schedule selected: what goes, what doesn't and why, the API's answer per lead; Cancel schedule
//   - Auto ON asks first (an unfinished Shadow trial is a warning), OFF doesn't; admins only
//   - Email: the list, the address, the preview, send now / later, the templates and their approval, the settings

const s = vi.hoisted(() => ({
  role: "ADMIN" as "ADMIN" | "EDITOR",
  calls: [] as { path: string; method: string; json?: any }[],
  mode: "review_first" as string,
  fullAutoAvailable: true,
  shadowReady: true,
  leads: [] as any[],
  emails: [] as any[],
  bulk: null as any,
  email: {} as Record<string, unknown>,
  preview: {} as Record<string, unknown>,
  templates: [] as any[],
  def: {} as Record<string, any>,
}));

const lead = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  callLogId: null,
  customerName: id,
  phone: "+919876500001",
  waPhone: "919876500001",
  language: "en",
  callDate: "2026-12-18T05:00:00.000Z",
  callOutcome: "interested",
  status: "new",
  reason: null,
  interested: true,
  whatsappConsent: true,
  confidence: 0.9,
  field: "Hospital",
  industryId: "i-hosp",
  industryName: "Hospital",
  industryConfirmed: true,
  industryConfirmedByEmail: null,
  manualCheck: false,
  aiComment: "The customer runs a hospital.",
  transcriptComment: "Asked about appointment booking.",
  runTotal: 120,
  scheduledAt: null,
  scheduledByEmail: null,
  snippet: "We are a hospital",
  analysisError: null,
  consent: { lines: ["Customer: yes"], callId: "c1", at: null, savedAt: null, source: "ai", byEmail: null },
  templateId: null,
  templateName: null,
  mappedTemplateId: null,
  mappedTemplateName: null,
  copyId: "cp-hosp",
  copyName: "Doctor template",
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
  createdAt: "2026-12-18T05:05:00.000Z",
  ...over,
});
const COMMENT = "Industry is unclear. The customer is talking about pet care kind of business. Please check the audio.";
const UNCLEAR = { status: "needs_review", industryConfirmed: false, manualCheck: true, aiComment: COMMENT };
const mail = (l: any, over: Record<string, unknown> = {}) => ({
  lead: l,
  email: { status: "new", reason: null, address: `${l.id.toLowerCase()}@example.com`, addressTyped: false, templateName: "Doctor mail", generic: false, sentVia: null, scheduledAt: null, scheduledByEmail: null, sentByEmail: null, sentAt: null, result: null, ...over },
});
const HOURS = { startTime: "09:00", endTime: "18:00", timezone: "Asia/Kolkata" };

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: s.role, email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string, opts: { method?: string; json?: any } = {}) => {
      const method = opts.method ?? "GET";
      if (path === "/api/earlier-messages") return { items: [] }; // earlierMessages.test.tsx
      s.calls.push({ path, method, json: opts.json });
      const [p, query] = path.split("?") as [string, string?];
      const q = new URLSearchParams(query);
      if (p === "/api/settings/sidebar") return { hiddenItems: [] };
      if (p === "/api/branding") return { labels: { appName: "Kagzso" }, customized: [] };
      if (p === "/api/ai-calls/config")
        return {
          enabled: true,
          configured: true,
          canStart: true,
          flowEditor: true,
          languages: [
            { code: "en", name: "English", configured: true, enabled: true },
            { code: "ta", name: "Tamil", configured: true, enabled: true },
          ],
        };
      if (p === "/api/whatsapp/inbox/unread-count") return { messages: 0, conversations: 0 };
      if (p === "/api/interested-leads/config")
        return {
          mode: s.mode,
          effectiveMode: s.mode,
          fullAutoAvailable: s.fullAutoAvailable,
          hasLeads: true,
          canEdit: s.role === "ADMIN",
          canFlag: true,
          languages: [
            { code: "en", name: "English" },
            { code: "ta", name: "Tamil" },
          ],
          decisions: [],
          testMode: true,
          autoIndustries: 2,
          sendingHours: HOURS,
        };
      if (p === "/api/interested-leads/settings")
        return { mode: s.mode, testMode: true, testAllowlist: ["+919876500001"], autoDailyCap: 20, ...HOURS, shadow: { ready: s.shadowReady, days: 2, needDays: 7, decisions: 11, needDecisions: 50 } };
      if (p === "/api/interested-leads/mode") return {};
      if (p === "/api/interested-leads/leads") return { total: s.leads.length, items: s.leads };
      if (p === "/api/call-followups/catalog") return { industries: [], companyTemplates: 0, agents: [] };
      if (p === "/api/call-followups/industry-options")
        return {
          items: [
            { id: "i-hosp", name: "Hospital", copyId: "cp-hosp", approved: true },
            { id: "i-serv", name: "Service business", copyId: null, approved: false },
          ],
        };
      const industry = p.match(/^\/api\/call-followups\/leads\/(.+)\/industry$/);
      if (industry && method === "POST") {
        const id = opts.json.industryId;
        const patch = { manualCheck: false, industryConfirmed: true, industryConfirmedByEmail: "a@example.com", industryId: id, industryName: id && "Service business", field: id && "Service business" };
        for (const l of [...s.leads, ...s.emails.map((e) => e.lead)]) if (l.id === industry[1]) Object.assign(l, patch);
        return { ...lead(industry[1]!), ...patch };
      }
      if (p === "/api/call-followups/bulk-send" || (p === "/api/email-followups/send" && method === "POST")) {
        const ids: string[] = opts.json.leadIds ?? opts.json.items.map((i: any) => i.leadId);
        return s.bulk ?? { accepted: ids.length, refused: 0, at: "", results: ids.map((id) => ({ id, ok: true })) };
      }
      if (p.endsWith("/cancel-schedule")) return { cancelled: (opts.json.ids ?? opts.json.leadIds).length };
      if (p.startsWith("/api/call-followups/industries/") && method === "PATCH") return {};
      if (p === "/api/call-followups/templates") return { items: [], sources: [] };
      if (p === "/api/call-followups/default-message") return { ...s.def, channel: q.get("channel"), language: q.get("language") };
      if (p.startsWith("/api/call-followups/default-message/")) {
        const { missing, unclear, copyId } = opts.json;
        Object.assign(s.def, missing === undefined ? {} : { missing }, unclear === undefined ? {} : { unclear }, copyId === undefined ? {} : { templateId: copyId, templateName: copyId && "General template", state: copyId ? "ready" : "none" });
        return s.def;
      }
      if (p === "/api/email-followups/config")
        return { canEdit: s.role === "ADMIN", autoEnabled: false, autoFromAt: null, dailyCap: 50, sentToday: 3, testMode: true, testAllowlist: ["test@example.com"], industriesOn: 1, genericLanguages: ["en"], reading: true, sendingHours: HOURS, ...s.email };
      if (p === "/api/email-followups/leads" && method === "GET") {
        const items = q.get("tab") === "manual_check" ? s.emails.filter((e) => e.email.status === "manual_check") : s.emails;
        return { total: items.length, manualCheck: s.emails.filter((e) => e.email.status === "manual_check").length, items };
      }
      if (/^\/api\/email-followups\/leads\/.+\/preview$/.test(p)) return { email: "ravi@example.com", templateName: "Doctor mail", generic: false, subject: "For your hospital", html: "<p>Hello Ravi</p>", blocks: [], warnings: [], canSend: true, ...s.preview };
      if (/^\/api\/email-followups\/leads\/.+\/address$/.test(p)) {
        s.preview = { email: opts.json.email, blocks: [], canSend: true };
        return {};
      }
      if (p === "/api/email-followups/templates" && method === "GET")
        return {
          items: s.templates,
          templates: [
            { id: "t-doc", name: "Doctor mail", subject: "For your hospital" },
            { id: "t-gen", name: "General mail", subject: "Hello" },
          ],
        };
      if (p.startsWith("/api/email-followups/") && method !== "GET") return {};
      throw new real.ApiError(404, `unexpected API call: ${method} ${path}`);
    }),
  };
});

function open(path: string) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={[path]}>
            <App />
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const rowOf = async (name: string) => (await screen.findByRole("button", { name })).closest("tr")!;
const writes = () => s.calls.filter((c) => c.method !== "GET").map(({ path, json }) => ({ path, json }));
const click = (el: HTMLElement, name: string | RegExp) => fireEvent.click(within(el).getByRole("button", { name }));
const tick = async (name: string) => fireEvent.click(within(await rowOf(name)).getByRole("checkbox", { name: `Select ${name}` }));
const confirmDialog = async (button: string) => click(await screen.findByRole("alertdialog"), button);
/** A time tomorrow, as <input type="datetime-local"> has it, and as the API gets it. */
const tomorrow = () => {
  const value = suggestedTime(Date.now() + 86_400_000);
  return { value, iso: new Date(value).toISOString() };
};

beforeEach(() => {
  Object.assign(s, { role: "ADMIN", calls: [], mode: "review_first", fullAutoAvailable: true, shadowReady: true, bulk: null, email: {}, preview: {} });
  s.def = { missing: false, unclear: false, autoOn: true, testMode: true, templateId: "cp-gen", templateName: "General template", body: "Hello {{1}}", state: "ready", problem: null, options: [{ id: "cp-gen", name: "General template" }, { id: "cp-two", name: "Second template" }] };
  s.leads = [lead("Ravi"), lead("Asha", UNCLEAR)];
  s.emails = [mail(lead("Ravi")), mail(lead("Asha", UNCLEAR), { status: "manual_check", reason: "Industry is unclear", templateName: null })];
  s.templates = [
    { industryId: "i-hosp", name: "Hospital", autoSend: false, templateId: "t-doc", templateName: "Doctor mail", subject: "For your hospital", state: "not_approved", approvedByEmail: null, approvedAt: null },
    { industryId: "i-serv", name: "Service business", autoSend: false, templateId: null, templateName: null, subject: null, state: null, approvedByEmail: null, approvedAt: null },
    { industryId: "", name: "Generic", autoSend: false, templateId: "t-gen", templateName: "General mail", subject: "Hello", state: "approved", approvedByEmail: "a@example.com", approvedAt: "2026-12-18T05:00:00.000Z" },
  ];
  localStorage.clear();
});
afterEach(cleanup);

describe("WhatsApp follow-ups", () => {
  it("a row shows its industry (selected by itself), both comments and the run's number count; picking another industry saves it", async () => {
    open("/whatsapp-followups");
    const ravi = await rowOf("Ravi");
    const select = within(ravi).getByRole("combobox", { name: "Industry of Ravi" }) as HTMLSelectElement;
    await waitFor(() => expect([...select.options].map((o) => o.textContent)).toEqual(["Choose…", "Hospital", "Service business (uses Generic)", "Generic"]));
    expect(select.value).toBe("i-hosp");
    expect(within(ravi).getByTestId("fu-comments").textContent).toBe("AI: The customer runs a hospital.Call: Asked about appointment booking.");
    expect(within(ravi).getByTestId("fu-run-total").textContent).toBe("120 numbers in this run");
    fireEvent.change(select, { target: { value: "i-serv" } });
    expect(await screen.findByText("Industry saved: Service business")).toBeTruthy();
    expect(writes()).toEqual([{ path: "/api/call-followups/leads/Ravi/industry", json: { industryId: "i-serv" } }]); // saved, nothing sent
  });

  it("Manual Check: no Send on the row; the panel has the AI comment; Generic can be saved, then Send appears", async () => {
    open("/whatsapp-followups");
    const asha = await rowOf("Asha");
    expect(within(asha).queryByRole("button", { name: /Send WhatsApp/ })).toBeNull();
    expect((within(asha).getByRole("combobox") as HTMLSelectElement).value).toBe("");
    click(asha, "Manual Check: Asha");
    const drawer = await screen.findByRole("dialog");
    expect(within(drawer).getByText("Check the industry")).toBeTruthy();
    expect(drawer.textContent).toContain(COMMENT);
    expect(within(drawer).queryByRole("button", { name: /Send WhatsApp/ })).toBeNull();
    const save = within(drawer).getByRole("button", { name: "Save industry" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(within(drawer).getByRole("combobox", { name: "Industry" }), { target: { value: "generic" } });
    fireEvent.click(save);
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/call-followups/leads/Asha/industry", json: { industryId: null } }]));
    expect(await within(drawer).findByRole("button", { name: /Send WhatsApp/ })).toBeTruthy();
  });

  it("one click selects every row; Send selected goes with each lead's template and leaves Manual Check out", async () => {
    s.leads.push(lead("Bala", { copyName: "Generic template" }));
    open("/whatsapp-followups");
    await rowOf("Ravi");
    fireEvent.click(screen.getByRole("checkbox", { name: "Select every lead on this page" }));
    const bar = screen.getByTestId("il-selection-bar");
    expect(bar.textContent).toMatch(/^3 selected/);
    click(bar, "Send selected");
    const modal = await screen.findByTestId("fu-bulk-modal");
    expect(within(modal).getAllByRole("row").map((r) => r.textContent)).toEqual(["TemplateLeads", "Doctor template1", "Generic template1"]);
    expect(within(modal).getByTestId("fu-bulk-reasons").textContent).toBe("Asha: Manual Check");
    click(modal, "Send 2 now");
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/call-followups/bulk-send", json: { items: [{ leadId: "Ravi" }, { leadId: "Bala" }] } }]));
    expect(await screen.findByText("2 messages are on their way")).toBeTruthy();
    expect(screen.getByTestId("il-selection-bar").textContent).toMatch(/^1 selected/); // only the one not sent
  });

  it("Schedule selected sends the picked time; what the API refuses is listed with its reason", async () => {
    s.bulk = { accepted: 0, refused: 1, at: "", results: [{ id: "Ravi", ok: false, error: "Outside the sending hours" }] };
    open("/whatsapp-followups");
    await tick("Ravi");
    click(screen.getByTestId("il-selection-bar"), "Schedule selected");
    const modal = await screen.findByTestId("fu-bulk-modal");
    expect(modal.textContent).toContain("WhatsApp goes out only from 09:00 to 18:00 (Asia/Kolkata).");
    const time = tomorrow();
    fireEvent.change(within(modal).getByLabelText("Date and time"), { target: { value: time.value } });
    click(modal, "Schedule 1");
    expect((await within(modal).findByTestId("fu-bulk-reasons")).textContent).toBe("Ravi: Outside the sending hours");
    expect(writes()).toEqual([{ path: "/api/call-followups/bulk-send", json: { items: [{ leadId: "Ravi" }], scheduledAt: time.iso } }]);
  });

  it("a scheduled lead shows its time and who set it, and can be cancelled", async () => {
    s.leads = [lead("Ravi", { status: "scheduled", scheduledAt: "2026-12-30T05:00:00.000Z", scheduledByEmail: "boss@example.com" })];
    open("/whatsapp-followups");
    const ravi = await rowOf("Ravi");
    expect(within(ravi).getByText("Scheduled")).toBeTruthy();
    expect(ravi.textContent).toContain("by boss@example.com");
    expect(within(ravi).queryByRole("combobox")).toBeNull(); // the industry is fixed while it is scheduled
    await tick("Ravi");
    click(screen.getByTestId("il-selection-bar"), "Cancel schedule");
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/call-followups/cancel-schedule", json: { ids: ["Ravi"] } }]));
  });

  it("Auto ON: an unfinished Shadow trial is a warning, not a block; nothing changes before the tick", async () => {
    s.shadowReady = false;
    open("/whatsapp-followups");
    const auto = await screen.findByTestId("fu-auto");
    expect(auto.textContent).toContain("Auto WhatsApp: OFF");
    click(auto, "Turn ON");
    const modal = await screen.findByTestId("fu-auto-modal");
    // Two clear warnings: the unfinished trial, and that only test contacts get messages.
    const warnings = (await within(modal).findAllByRole("alert")).map((a) => a.textContent);
    expect(warnings[0]).toContain("The Shadow trial is not finished: 2 of 7 days, 11 of 50 decisions.");
    expect(warnings[1]).toContain("Test mode is ON: only the 1 test contact gets messages.");
    const on = within(modal).getByRole("button", { name: "Turn ON anyway" }) as HTMLButtonElement;
    expect(on.disabled).toBe(true);
    fireEvent.click(within(modal).getByRole("checkbox"));
    fireEvent.click(on);
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/interested-leads/mode", json: { mode: "full_auto", confirmRisks: true, overrideShadow: true } }]));
  });

  it("Auto OFF needs no question; without the server flag ON is not offered; editors can't change it", async () => {
    s.mode = "full_auto";
    open("/whatsapp-followups");
    click(await screen.findByTestId("fu-auto"), "Turn OFF");
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/interested-leads/mode", json: { mode: "review_first" } }]));
    cleanup();
    Object.assign(s, { mode: "review_first", fullAutoAvailable: false });
    open("/whatsapp-followups");
    const off = within(await screen.findByTestId("fu-auto")).getByRole("button") as HTMLButtonElement;
    expect(off.disabled).toBe(true);
    expect(off.title).toContain("INTERESTED_LEADS_FULL_AUTO_ENABLED");
    cleanup();
    Object.assign(s, { role: "EDITOR", fullAutoAvailable: true });
    open("/whatsapp-followups");
    const ravi = await rowOf("Ravi");
    expect((within(screen.getByTestId("fu-auto")).getByRole("button") as HTMLButtonElement).disabled).toBe(true);
    expect(within(ravi).queryByRole("combobox")).toBeNull();
  });
});

describe("Email follow-ups", () => {
  it("/ta/email-followups asks for Tamil only; the row has the address, the industry, the comments and the status", async () => {
    open("/ta/email-followups");
    expect(await screen.findByRole("heading", { name: "Email follow-ups · Tamil" })).toBeTruthy();
    const ravi = await rowOf("Ravi");
    expect(s.calls.find((c) => c.path.startsWith("/api/email-followups/leads"))!.path).toContain("language=ta");
    expect(ravi.textContent).toContain("ravi@example.com");
    expect(ravi.textContent).toContain("Doctor mail");
    expect(within(ravi).getByTestId("fu-run-total")).toBeTruthy();
    expect(within(ravi).getByTestId("fu-comments")).toBeTruthy();
    expect(within(ravi).getByTestId("ef-status").textContent).toBe(" New");
    expect(screen.getByRole("tab", { name: /Manual Check/ }).textContent).toContain("1");
  });

  it("Manual Check: the same panel and the same saved industry as WhatsApp; nothing is sent", async () => {
    open("/email-followups?tab=manual_check");
    const asha = await rowOf("Asha");
    expect(screen.queryByRole("button", { name: "Ravi" })).toBeNull();
    click(asha, "Manual Check: Asha");
    const drawer = await screen.findByRole("dialog");
    expect(drawer.textContent).toContain(COMMENT);
    expect(within(drawer).queryByRole("button", { name: "Send email" })).toBeNull();
    fireEvent.change(within(drawer).getByRole("combobox", { name: "Industry" }), { target: { value: "i-serv" } });
    click(drawer, "Save industry");
    expect(await within(drawer).findByRole("button", { name: "Send email" })).toBeTruthy();
    expect(writes()).toEqual([{ path: "/api/call-followups/leads/Asha/industry", json: { industryId: "i-serv" } }]);
  });

  it("one email: the preview can't run scripts; Send now sends that one lead", async () => {
    open("/email-followups");
    click(await rowOf("Ravi"), "Send email");
    const modal = await screen.findByTestId("ef-send-modal");
    expect((await within(modal).findByTestId("ef-subject")).textContent).toBe("Subject: For your hospital");
    const frame = within(modal).getByTitle("Email preview");
    expect(frame.getAttribute("sandbox")).toBe("");
    expect(frame.getAttribute("srcdoc")).toBe("<p>Hello Ravi</p>");
    click(modal, "Send now");
    expect(await screen.findByText("Email to Ravi is on its way")).toBeTruthy();
    expect(writes()).toEqual([{ path: "/api/email-followups/send", json: { leadIds: ["Ravi"] } }]);
  });

  it("no address: the reason is shown and Send is off; typing one and saving it turns Send on; Send later takes a time", async () => {
    s.preview = { email: null, html: null, blocks: [{ code: "no_address", reason: "No email address is saved for this customer." }], canSend: false };
    open("/email-followups");
    click(await rowOf("Ravi"), "Send email");
    const modal = await screen.findByTestId("ef-send-modal");
    expect((await within(modal).findByTestId("ef-problems")).textContent).toBe("No email address is saved for this customer.");
    const send = () => within(modal).getByRole("button", { name: /^(Send now|Schedule)$/ }) as HTMLButtonElement;
    expect(send().disabled).toBe(true);
    fireEvent.change(within(modal).getByLabelText("To"), { target: { value: "ravi@clinic.example" } });
    click(modal, "Save address");
    await waitFor(() => expect(send().disabled).toBe(false));
    fireEvent.click(within(modal).getByRole("checkbox", { name: "Send later" }));
    const time = tomorrow();
    fireEvent.change(within(modal).getByLabelText("Date and time"), { target: { value: time.value } });
    fireEvent.click(send());
    await waitFor(() =>
      expect(writes()).toEqual([
        { path: "/api/email-followups/leads/Ravi/address", json: { email: "ravi@clinic.example" } },
        { path: "/api/email-followups/send", json: { leadIds: ["Ravi"], scheduledAt: time.iso } },
      ]),
    );
  });

  it("the API refuses the one email: the dialog stays open with the reason", async () => {
    s.bulk = { accepted: 0, refused: 1, at: "", results: [{ id: "Ravi", ok: false, error: "This address has unsubscribed." }] };
    open("/email-followups");
    click(await rowOf("Ravi"), "Send email");
    const modal = await screen.findByTestId("ef-send-modal");
    await within(modal).findByTestId("ef-subject");
    click(modal, "Send now");
    expect(await within(modal).findByText("This address has unsubscribed.")).toBeTruthy();
  });

  it("Schedule selected: Manual Check, no address and sent ones are left out with the reason; a schedule can be cancelled", async () => {
    s.emails.push(mail(lead("Bala"), { address: null }), mail(lead("Devi"), { status: "sent", sentVia: "auto", sentAt: "2026-12-18T06:00:00.000Z", result: "opened" }), mail(lead("Esha"), { status: "scheduled", scheduledAt: "2026-12-30T05:00:00.000Z" }));
    open("/email-followups");
    const devi = await rowOf("Devi");
    expect(within(devi).getByTestId("ef-status").textContent).toBe(" Sent automaticallyOpened");
    fireEvent.click(screen.getByRole("checkbox", { name: "Select every lead on this page" }));
    const bar = screen.getByTestId("ef-selection-bar");
    expect(bar.textContent).toMatch(/^5 selected/);
    click(bar, "Schedule selected");
    const modal = await screen.findByTestId("fu-bulk-modal");
    expect([...within(modal).getByTestId("fu-bulk-reasons").querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "Asha: Manual Check",
      "Bala: No address",
      "Devi: Already Sent automatically",
      "Esha: Already Scheduled",
    ]);
    const time = tomorrow();
    fireEvent.change(within(modal).getByLabelText("Date and time"), { target: { value: time.value } });
    click(modal, "Schedule 1");
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/email-followups/send", json: { leadIds: ["Ravi"], scheduledAt: time.iso } }]));
    click(await screen.findByTestId("ef-selection-bar"), "Cancel schedule");
    await waitFor(() => expect(writes()[1]).toEqual({ path: "/api/email-followups/cancel-schedule", json: { leadIds: ["Esha"] } }));
  });

  it("Auto email has its own ON / OFF; WhatsApp's mode is not touched", async () => {
    open("/email-followups");
    const auto = await screen.findByTestId("fu-auto");
    expect(auto.textContent).toContain("Auto Email: OFF");
    click(auto, "Turn ON");
    const modal = await screen.findByTestId("fu-auto-modal");
    expect(modal.textContent).toContain("At most 50 a day, from 09:00 to 18:00 (Asia/Kolkata).");
    fireEvent.click(within(modal).getByRole("checkbox"));
    click(modal, "Turn ON");
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/email-followups/auto", json: { enabled: true, confirmRisks: true } }]));
    cleanup();
    s.calls = [];
    s.email = { autoEnabled: true };
    open("/email-followups");
    click(await screen.findByTestId("fu-auto"), "Turn OFF");
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/email-followups/auto", json: { enabled: false } }]));
  });

  it("Templates: pick and approve one per industry, its auto switch asks first; the default has none and can't be removed", async () => {
    open("/email-followups?tab=templates");
    const rows = await screen.findAllByTestId("ef-template-row");
    expect(rows.map((r) => within(r).getByRole("rowheader").textContent)).toEqual(["Hospital", "Service business"]);
    const [hospital, service] = rows as [HTMLElement, HTMLElement];
    const generic = screen.getByTestId("fu-default");
    expect(within(generic).queryByRole("checkbox")).toBeNull();
    expect((within(generic).getByRole("option", { name: "No default message" }) as HTMLOptionElement).disabled).toBe(true);
    fireEvent.change(within(service).getByRole("combobox"), { target: { value: "t-gen" } });
    await waitFor(() => expect(writes().at(-1)).toEqual({ path: "/api/email-followups/templates", json: { industryId: "i-serv", language: "en", templateId: "t-gen" } }));
    click(hospital, "Approve");
    await confirmDialog("Approve");
    await waitFor(() => expect(writes().at(-1)).toEqual({ path: "/api/email-followups/templates/approve", json: { industryId: "i-hosp", language: "en" } }));
    fireEvent.click(within(hospital).getByRole("checkbox", { name: "Automatic email for Hospital" }));
    await confirmDialog("Turn on");
    await waitFor(() => expect(writes().at(-1)).toEqual({ path: "/api/call-followups/industries/i-hosp", json: { emailAutoSend: true } }));
    expect(writes()).toHaveLength(3);
  });

  it("Settings: test mode OFF asks first; the test addresses and the daily limit are saved together", async () => {
    open("/email-followups?tab=templates");
    fireEvent.click(await screen.findByRole("checkbox", { name: "Test mode: only send to the test addresses" }));
    await confirmDialog("Turn test mode off");
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/email-followups/settings", json: { testMode: false, confirmTestModeOff: true } }]));
    fireEvent.change(screen.getByLabelText(/^Test addresses/), { target: { value: "one@example.com\n two@example.com," } });
    fireEvent.change(screen.getByLabelText("Automatic emails a day"), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes()[1]).toEqual({ path: "/api/email-followups/settings", json: { testAllowlist: ["one@example.com", "two@example.com"], dailyCap: 30 } }));
  });

  it("editors only look: no checkboxes, no send, no settings", async () => {
    s.role = "EDITOR";
    open("/email-followups");
    const ravi = await rowOf("Ravi");
    expect(within(ravi).queryByRole("checkbox")).toBeNull();
    expect(within(ravi).queryByRole("button", { name: "Send email" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /Templates/ }));
    await screen.findAllByTestId("ef-template-row");
    expect(screen.queryByText("Automatic email settings")).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });
});

describe("the default message (0065)", () => {
  const section = async () => {
    const el = await screen.findByTestId("fu-default");
    await within(el).findAllByRole("switch");
    return el;
  };
  const MISSING = "Send default when the industry template is missing or not approved";
  const UNCLEAR_ON = "Send default when the industry is unclear";
  const toggle = (el: HTMLElement, name: string) => within(el).getByRole("switch", { name }) as HTMLButtonElement;

  it("WhatsApp: only the approved templates can be picked; picking and removing is saved for the page's language", async () => {
    open("/ta/whatsapp-followups?tab=templates");
    const el = await section();
    expect(el.textContent).toContain("Default message · Tamil");
    const select = within(el).getByLabelText("Default template") as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["No default message", "General template", "Second template"]);
    expect(select.value).toBe("cp-gen");
    expect(within(el).queryByRole("alert")).toBeNull();
    fireEvent.change(select, { target: { value: "cp-two" } });
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/call-followups/default-message/template", json: { language: "ta", copyId: "cp-two" } }]));
    await waitFor(() => expect(select.disabled).toBe(false));
    fireEvent.change(select, { target: { value: "" } });
    await waitFor(() => expect(writes()[1]!.json).toEqual({ language: "ta", copyId: null }));
    expect((await within(el).findByRole("alert")).textContent).toContain("No default message is set for this language");
  });

  it.each(["whatsapp", "email"] as const)("%s: both options start OFF; ON says who gets it and warns about the test mode; cancel changes nothing; OFF needs no question", async (channel) => {
    open(`/${channel}-followups?tab=templates`);
    const el = await section();
    for (const name of [MISSING, UNCLEAR_ON]) expect(toggle(el, name).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle(el, UNCLEAR_ON));
    let dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("customers whose industry is unclear get the default message without a click");
    expect(dialog.textContent).toContain("Opt-outs, sending hours and the daily limit still apply.");
    expect(dialog.textContent).toContain("Test mode is ON: only test contacts get it");
    click(dialog, "Cancel");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(writes()).toEqual([]);
    fireEvent.click(toggle(el, MISSING));
    dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("has no approved template, get the default message without a click");
    click(dialog, "Turn ON");
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/call-followups/default-message/options", json: { channel, language: "en", missing: true, confirm: true } }]));
    await waitFor(() => expect(toggle(el, MISSING).getAttribute("aria-checked")).toBe("true"));
    expect(toggle(el, UNCLEAR_ON).getAttribute("aria-checked")).toBe("false");
    await waitFor(() => expect(toggle(el, MISSING).disabled).toBe(false));
    fireEvent.click(toggle(el, MISSING));
    await waitFor(() => expect(writes()[1]!.json).toEqual({ channel, language: "en", missing: false }));
  });

  it("test mode OFF and no default set: the question says so", async () => {
    Object.assign(s.def, { testMode: false, state: "none", templateId: null, templateName: null, body: null });
    open("/whatsapp-followups?tab=templates");
    const el = await section();
    fireEvent.click(toggle(el, UNCLEAR_ON));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Test mode is OFF: real customers will get messages.");
    expect(dialog.textContent).toContain("No approved default message is set for English yet");
  });

  it("approval lost: a warning with Meta's reason, and it can't be picked again", async () => {
    Object.assign(s.def, { state: "lost", problem: "Paused in Meta", options: [{ id: "cp-two", name: "Second template" }] });
    open("/whatsapp-followups?tab=templates");
    const el = await section();
    const alert = within(el).getByRole("alert").textContent;
    expect(alert).toContain("“General template” is no longer approved, so there is no default message now");
    expect(alert).toContain("Paused in Meta");
    expect((within(el).getByRole("option", { name: "General template" }) as HTMLOptionElement).disabled).toBe(true);
  });

  it("Email: the default is picked and approved in the section; not approved yet is a warning", async () => {
    Object.assign(s.templates[2]!, { state: "not_approved" });
    Object.assign(s.def, { state: "unapproved", templateName: "General mail" });
    open("/email-followups?tab=templates");
    const el = await section();
    expect(within(el).getByRole("alert").textContent).toContain("“General mail” is not approved yet");
    click(el, "Approve");
    await confirmDialog("Approve");
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/email-followups/templates/approve", json: { industryId: "", language: "en" } }]));
    fireEvent.change(within(el).getByRole("combobox", { name: "Template: Default message" }), { target: { value: "t-doc" } });
    await waitFor(() => expect(writes()[1]).toEqual({ path: "/api/email-followups/templates", json: { industryId: "", language: "en", templateId: "t-doc" } }));
  });

  it.each(["whatsapp", "email"] as const)("%s: editors see it but can't change anything", async (channel) => {
    s.role = "EDITOR";
    open(`/${channel}-followups?tab=templates`);
    const el = await section();
    expect(within(el).queryByRole("combobox")).toBeNull();
    for (const name of [MISSING, UNCLEAR_ON]) {
      expect(toggle(el, name).disabled).toBe(true);
      fireEvent.click(toggle(el, name));
    }
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(writes()).toEqual([]);
  });

  it("the email window: the default is pre-selected when the industry has no template, and another one can be chosen", async () => {
    s.preview = { templateId: "t-gen", templateName: "General mail", generic: true, templates: [{ id: "t-gen", name: "General mail", generic: true }, { id: "t-doc", name: "Doctor mail", generic: false }] };
    open("/email-followups");
    click(await rowOf("Ravi"), "Send email");
    const modal = await screen.findByTestId("ef-send-modal");
    const select = (await within(modal).findByLabelText("Template")) as HTMLSelectElement;
    expect(select.value).toBe("t-gen");
    expect([...select.options].map((o) => o.textContent)).toEqual(["General mail (default message)", "Doctor mail"]);
    fireEvent.change(select, { target: { value: "t-doc" } });
    await waitFor(() => expect(s.calls.some((c) => c.path === "/api/email-followups/leads/Ravi/preview?templateId=t-doc")).toBe(true));
    await waitFor(() => expect((within(modal).getByRole("button", { name: "Send now" }) as HTMLButtonElement).disabled).toBe(false));
    click(modal, "Send now");
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/email-followups/send", json: { leadIds: ["Ravi"], templateId: "t-doc" } }]));
  });

  it("the rows say the default message was used and why, also when it failed", async () => {
    s.leads = [lead("Ravi", { status: "sent", sentVia: "auto", copyName: "General template", defaultUsed: "missing" }), lead("Bala", { status: "failed", sentVia: "auto", copyName: "General template", defaultUsed: "unclear" })];
    open("/whatsapp-followups?tab=all");
    expect((await rowOf("Ravi")).textContent).toContain("General template · Default message, industry template missing");
    expect((await rowOf("Bala")).textContent).toContain("General template · Default message, industry unclear");
    cleanup();
    s.emails = [mail(lead("Devi"), { status: "failed", sentVia: "auto", templateName: "General mail", generic: true, defaultUsed: "unclear" })];
    open("/email-followups?tab=all");
    expect((await rowOf("Devi")).textContent).toContain("General mail · Default message, industry unclear");
  });

  it.each(["ta", "hi", "te", "kn", "ml"])("%s: the section and the question are translated", async (code) => {
    const texts = (l: string) => JSON.parse(readFileSync(resolve(__dirname, `../src/i18n/locales/${l}.json`), "utf8")).followups.default;
    const [own, en] = [texts(code), texts("en")];
    await showLanguage(code);
    try {
      open("/whatsapp-followups?tab=templates");
      const el = await section();
      expect(el.textContent).toContain(own.body);
      expect(el.textContent).toContain(own.hint.unclear);
      fireEvent.click(toggle(el, own.option.unclear));
      expect((await screen.findByRole("alertdialog")).textContent).toContain(own.who.unclear);
      for (const k of Object.keys(en)) if (k !== "title") expect(own[k], k).not.toEqual(en[k]);
    } finally {
      await showLanguage("en");
    }
  });
});

it("a schedule time must be picked and in the future", () => {
  expect(readTime("")).toEqual({ problem: "Pick a date and time." });
  expect(readTime("2020-01-01T10:00")).toEqual({ problem: "Pick a time in the future." });
  expect(readTime(tomorrow().value)).toEqual({ at: tomorrow().iso });
});

describe("why automatic sending passed a call by: the switch that is off", () => {
  const OWN = "No clear WhatsApp consent on the call";
  const skip = (code: string, industry: string | null = null) => ({ code, industry });
  const rowsNow = () => screen.findAllByTestId("il-lead-row");
  afterEach(() => showLanguage("en"));

  it("WhatsApp: one short line in the row, a second one under the lead's own problem, also in the panel", async () => {
    s.leads = [
      lead("Asha", { autoSkip: skip("auto_off") }),
      lead("Ravi", { status: "needs_review", reason: OWN, autoSkip: skip("industry_off", "Restaurant") }),
      lead("Meena", { autoSkip: skip("test_mode") }),
      lead("Sent", { status: "sent", sentVia: "manual", sentBy: "a@example.com", sentByAt: "2026-12-18T06:00:00.000Z", autoSkip: null }),
    ];
    open("/whatsapp-followups");
    const rows = await rowsNow();
    const line = (r: HTMLElement) => within(r).queryByTestId("fu-auto-skip")?.textContent;
    expect(rows.map(line)).toEqual(["Auto WhatsApp is OFF", "Restaurant auto-send is OFF", "Test mode: number not in the allowlist", undefined]);
    expect(within(rows[1]!).getByText(OWN)).toBeTruthy();
    fireEvent.click(within(rows[1]!).getByRole("button", { name: "Ravi" }));
    const panel = await screen.findByRole("dialog");
    expect(within(panel).getByText(OWN)).toBeTruthy();
    expect(within(panel).getByText("Restaurant auto-send is OFF")).toBeTruthy();
  });

  it("Email: the same, in its own words", async () => {
    const own = "No email address is saved for this customer.";
    s.emails = [
      mail(lead("Asha"), { autoSkip: skip("auto_off") }),
      mail(lead("Ravi"), { status: "manual_check", address: null, reason: own, autoSkip: skip("industry_off", "Restaurant") }),
      mail(lead("Meena"), { autoSkip: skip("test_mode") }),
    ];
    open("/email-followups");
    const rows = [await rowOf("Asha"), await rowOf("Ravi"), await rowOf("Meena")];
    expect(rows.map((r) => within(r).getByTestId("fu-auto-skip").textContent)).toEqual(["Auto Email is OFF", "Restaurant auto-send is OFF", "Test mode: address not in the allowlist"]);
    expect(within(rows[1]!).getByText(own)).toBeTruthy();
    fireEvent.click(within(rows[1]!).getByRole("button", { name: "Ravi" }));
    const panel = await screen.findByRole("dialog");
    expect(within(panel).getByText(own)).toBeTruthy();
    expect(within(panel).getByText("Restaurant auto-send is OFF")).toBeTruthy();
  });

  it.each(["ta", "hi", "te", "kn", "ml"])("%s: every line is translated and names the industry", async (code) => {
    const texts = (l: string) => JSON.parse(readFileSync(resolve(__dirname, `../src/i18n/locales/${l}.json`), "utf8")).followups.auto.skip;
    const [own, en] = [texts(code), texts("en")];
    expect(own.industry_off).toContain("{name}");
    for (const [a, b] of [[own.auto_off.whatsapp, en.auto_off.whatsapp], [own.auto_off.email, en.auto_off.email], [own.industry_off, en.industry_off], [own.test_mode.whatsapp, en.test_mode.whatsapp], [own.test_mode.email, en.test_mode.email]]) expect(a).not.toBe(b);
    s.leads = [lead("Ravi", { autoSkip: skip("industry_off", "Restaurant") })];
    await showLanguage(code);
    open("/whatsapp-followups");
    expect((await screen.findByTestId("fu-auto-skip")).textContent).toBe(own.industry_off.replace("{name}", "Restaurant"));
  });
});
