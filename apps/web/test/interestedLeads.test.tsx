import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { api } from "../src/lib/api";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { InterestedLeadsSection } from "../src/components/interestedLeads/InterestedLeadsSection";
import { WhatsAppFollowUpsPage } from "../src/pages/WhatsAppFollowUps";
import { ContactTagBadges, ContactTagFilter } from "../src/components/interestedLeads/ContactTags";

// Interested leads UI, PHASE 1 + 2a. lib/api is mocked (only /api/interested-leads/* answers):
//   - Settings: Off by default; Off / Review first / Shadow; Full auto shown but disabled (Phase 2) with what it will
//     need; Shadow asks first; "Stop all now" asks first; the FP rate beside the threshold (not measured yet); the
//     WhatsApp messaging limit beside the cap; the change log; an editor sees no Settings section
//   - the page: consent evidence per lead; "WhatsApp" (Call follow-ups Phase C's send modal) with saved evidence sends
//     at once, without evidence needs a customer line ticked from the transcript; Shadow decisions with counters and the person's action
//   - (the menu: Call follow-ups Phase A moved it under each Calls section — test/callFollowups.test.tsx)
//   - Phase 2a: the measured false-positive and opt-out rates; whether a lead went to WhatsApp Contacts; Approve
//     (admins), Add to opt-out and Wrong lead (admins and editors); the WhatsApp Contacts tag badges and filter

const s = vi.hoisted(() => ({
  mode: "off" as string,
  canEdit: true,
  canFlag: true,
  measured: false,
  // Full auto gate (null = Phase 2 not built, as before): the server flag, the Shadow run, the env gate values
  full: null as null | { flag: boolean; ready: boolean; days: number; decisions: number },
  tagLabels: [] as { label: string; count: number }[],
  calls: [] as { path: string; method: string; json?: any }[],
}));

const SETTINGS = () => ({
  mode: s.mode,
  effectiveMode: s.mode,
  fullAutoBuilt: !!s.full,
  fullAutoFlag: !!s.full?.flag,
  fullAutoAvailable: !!s.full?.flag,
  confidenceThreshold: 0.85,
  dailyCap: 50,
  effectiveDailyCap: 50,
  gapMinSec: 20,
  gapMaxSec: 60,
  startTime: "09:00",
  endTime: "21:00",
  timezone: "Asia/Kolkata",
  fields: ["Website"],
  templateMap: { Website: { en: "tpl-web" } },
  optOutPausePct: 3,
  failurePauseCount: 3,
  shadowMinDays: s.full?.days ?? 7,
  shadowMinDecisions: s.full?.decisions ?? 50,
  shadow: { ready: !!s.full?.ready, days: 2.5, decisions: 12, needDays: s.full?.days ?? 7, needDecisions: s.full?.decisions ?? 50, startedAt: "2026-12-09T00:00:00.000Z", endedAt: null, running: s.mode === "shadow" },
  shadowComparison: { agree: 9, disagree: 2, pending: 1, wouldSendDismissed: 1, wouldReviewSent: 1 },
  falsePositive: s.measured ? { rate: 0.05, wrongLead: 2, qualified: 40, wrongLeadAll: 3, measured: true } : { rate: null, wrongLead: 0, qualified: 0, wrongLeadAll: 0, measured: false },
  optOut: s.measured ? { rate: 0.025, optedOut: 1, sent: 40, measured: true } : { rate: null, optedOut: 0, sent: 0, measured: false },
  suppressed: s.measured ? { total: 4, opted_out: 1, wrong_lead: 3, do_not_contact: 0 } : { total: 0, opted_out: 0, wrong_lead: 0, do_not_contact: 0 },
  whatsappLimit: { tier: "TIER_250", perDay: 250, unlimited: false, checkedAt: "2026-12-11T06:00:00.000Z", error: null },
  updatedByEmail: null,
  updatedAt: "2026-12-11T06:00:00.000Z",
  counts: { needsReview: 1, waiting: 2 },
  limits: {
    threshold: { min: 0.7, max: 1 },
    dailyCap: { min: 1, max: 200 },
    gap: { min: 5, max: 3600 },
    optOutPausePct: { min: 0.1, max: 50 },
    failurePauseCount: { min: 1, max: 20 },
    shadowMinDays: { min: 1, max: 90 },
    shadowMinDecisions: { min: 1, max: 1000 },
    fields: { max: 20, nameMax: 60 },
  },
});
const CONFIG = () => ({
  mode: s.mode,
  effectiveMode: s.mode,
  fullAutoAvailable: false,
  hasLeads: true,
  canEdit: s.canEdit,
  canFlag: s.canFlag,
  languages: [
    { code: "en", name: "English" },
    { code: "ta", name: "Tamil" },
  ],
  decisions: ["would_send", "would_queue", "would_review"],
});
const EVIDENCE = { lines: ["Agent: May I send the details on WhatsApp?", "Customer: Yes please"], callId: "plivo-1", at: "2026-12-11T05:02:00.000Z", savedAt: "2026-12-11T05:05:00.000Z", source: "ai", byEmail: null };
const NONE = { lines: [], callId: null, at: null, savedAt: null, source: null, byEmail: null };
const lead = (id: string, over: Record<string, unknown>) => ({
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
  field: "Website",
  snippet: "I want a website",
  analysisError: null,
  consent: EVIDENCE,
  templateId: null,
  templateName: null,
  mappedTemplateId: "tpl-web",
  mappedTemplateName: "Website details",
  sentVia: null,
  sendAttempts: 0,
  canRetry: true,
  sentAt: null,
  result: null,
  qualifiedAt: "2026-12-11T05:05:00.000Z",
  qualifiedBy: "ai",
  contact: { id: "wc1", result: "created", note: null, at: "2026-12-11T05:05:00.000Z" },
  wrongLead: null,
  suppressed: null,
  createdAt: "2026-12-11T05:05:00.000Z",
  ...over,
});
const NOT_MOVED = { qualifiedAt: null, qualifiedBy: null, contact: { id: null, result: null, note: null, at: null } };

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: "ADMIN" } }) }));
vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  api: vi.fn(async (path: string, opts: { method?: string; json?: any } = {}) => {
    const method = opts.method ?? "GET";
    if (path === "/api/earlier-messages") return { items: [] }; // earlierMessages.test.tsx
    s.calls.push({ path, method, json: opts.json });
    const B = "/api/interested-leads";
    // Call follow-ups Phase C: the "WhatsApp" send modal's options, preview and send.
    const cf = path.match(/^\/api\/call-followups\/leads\/([^/]+)\/(send-options|preview|send)$/);
    if (cf) {
      const [, id, what] = cf;
      if (what === "send-options")
        return {
          leadId: id,
          language: "en",
          topic: "website",
          location: null,
          budget: null,
          matchedBy: "topic",
          industry: { id: "i-web", name: "Website" },
          client: null,
          hasConsentEvidence: id !== "NoEvidence",
          copies: [{ id: "cp-web", name: "Website details", kind: "industry", usable: true, listingId: null }],
          listings: [],
          copyId: "cp-web",
          listingId: null,
        };
      const ticked: number[] = opts.json?.consentLines ?? [];
      const blocks = id === "NoEvidence" && !ticked.includes(1) ? [{ code: "no_consent_evidence", reason: "No consent evidence: tick the transcript line(s)." }] : [];
      if (what === "preview") return { copyId: "cp-web", listingId: null, body: `Hi ${id}`, values: {}, missing: [], clientName: null, industryName: "Website", blocks, canSend: !blocks.length };
      return lead(id, { status: "sending" });
    }
    if (!path.startsWith(B)) throw new Error(`unexpected API call: ${path}`);
    const p = path.slice(B.length).split("?")[0];
    if (p === "/config") return CONFIG();
    if (p === "/settings") return SETTINGS();
    if (p === "/events")
      return { total: 1, items: [{ id: "e1", type: "setting_changed", oldValue: "dailyCap: 50", newValue: "dailyCap: 40", detail: null, userEmail: "admin@test", createdAt: "2026-12-11T06:00:00.000Z" }] };
    if (p === "/templates") return { items: [{ id: "tpl-web", name: "Website details", languageCode: "en", providerTemplateName: "website_details", approved: true, approvalDetail: "APPROVED" }] };
    if (p === "/mode") {
      s.mode = opts.json.mode;
      return SETTINGS();
    }
    if (p === "/stop-all") {
      s.mode = "review_first";
      return { cancelled: 1, mode: "review_first" };
    }
    if (p === "/leads")
      return {
        total: 3,
        items: [
          lead("Ravi", {}),
          lead("NoEvidence", { status: "needs_review", consent: NONE, reason: "No consent evidence", ...NOT_MOVED }),
          lead("SaidNo", { whatsappConsent: false, status: "needs_review", consent: NONE, reason: "No clear WhatsApp consent on the call", ...NOT_MOVED }),
          lead("Low", { confidence: 0.6, ...NOT_MOVED }),
          lead("Skipped", { contact: { id: null, result: "skipped", note: "On a do-not-contact / unsubscribe list", at: "2026-12-11T05:05:00.000Z" } }),
          lead("Flagged", { status: "dismissed", wrongLead: { at: "2026-12-11T06:00:00.000Z", byEmail: "editor@test" }, suppressed: "wrong_lead" }),
        ],
      };
    if (p.endsWith("/transcript"))
      return {
        lines: [
          { index: 0, speaker: "agent", text: "Agent: May I send the details on WhatsApp?" },
          { index: 1, speaker: "customer", text: "Customer: Sure, send it" },
        ],
      };
    if (p.startsWith("/leads/") && p.endsWith("/send")) return lead("Ravi", { status: "sending" });
    if (p.startsWith("/leads/") && p.endsWith("/approve")) return lead("Low", { qualifiedBy: "person" });
    if (p.startsWith("/leads/") && (p.endsWith("/opt-out") || p.endsWith("/wrong-lead"))) return { ok: true };
    if (p === "/contact-tags") return { items: s.tagLabels };
    if (p === "/shadow")
      return {
        total: 1,
        items: [
          {
            id: "sh1",
            leadId: "l1",
            decidedAt: "2026-12-11T05:06:00.000Z",
            decision: "would_send",
            code: null,
            reason: "Every rule passed: Full auto would send it now",
            customerName: "Meena",
            phone: "+919876500002",
            field: "Website",
            language: "ta",
            templateName: "Website details (Tamil)",
            confidence: 0.95,
            threshold: 0.85,
            consentLines: [],
            personAction: "dismissed",
            personTemplateName: null,
            agreement: "disagree",
          },
        ],
        summary: {
          total: 1,
          byDecision: { would_send: 1, would_queue: 0, would_review: 0 },
          comparison: { agree: 0, disagree: 1, pending: 0, wouldSendDismissed: 1, wouldReviewSent: 0 },
          progress: { ready: false, days: 2.5, decisions: 1, needDays: 7, needDecisions: 50, startedAt: "2026-12-09T00:00:00.000Z", endedAt: null, running: true },
        },
      };
    throw new Error(`unexpected API call: ${method} ${path}`);
  }),
}));

beforeEach(() => {
  s.mode = "off";
  s.canEdit = true;
  s.canFlag = true;
  s.measured = false;
  s.full = null;
  s.tagLabels = [];
  s.calls = [];
});
afterEach(() => {
  cleanup();
  vi.mocked(api).mockClear();
});

const wrap = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <ToastProvider>
          <ConfirmProvider>{ui}</ConfirmProvider>
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
/** The row's "Expand": the consent lines, the Do not call state, the confidence. */
const detailOf = (row: HTMLElement) => {
  fireEvent.click(within(row).getByRole("button", { name: /^Expand .*'s interest$/ }));
  return screen.getByRole("dialog", { name: /'s interest$/ });
};
const writes = () => s.calls.filter((c) => c.method !== "GET" && !c.path.endsWith("/preview"));

describe("Settings → Interested leads", () => {
  it("is Off by default; Full auto is shown disabled (Phase 2); an editor sees nothing", async () => {
    wrap(<InterestedLeadsSection isAdmin />);
    const group = await screen.findByRole("radiogroup", { name: "Interested leads mode" });
    expect(within(group).getByRole("radio", { name: "Off" }).getAttribute("aria-checked")).toBe("true");
    expect(within(group).getByRole("radio", { name: "Shadow" })).toBeTruthy();
    const fullAuto = within(group).getByRole("radio", { name: "Full auto" }) as HTMLButtonElement;
    expect(fullAuto.disabled).toBe(true);
    fireEvent.click(fullAuto);
    expect(writes()).toEqual([]);
    expect(screen.getByTestId("il-full-auto-note").textContent).toMatch(/Phase 2.*7 days or 50 decisions.*2\.5 days, 12 decisions/);
    expect(screen.getByTestId("il-full-auto-note").textContent).toMatch(/The decision count includes decisions on leads that were later deleted\./); // 0059
    expect(screen.queryByRole("button", { name: "Stop all now" })).toBeNull();
    cleanup();
    s.calls = [];
    wrap(<InterestedLeadsSection isAdmin={false} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("heading", { name: /Interested leads/ })).toBeNull();
    expect(s.calls).toEqual([]); // an editor never even asks for the settings
  });

  it("Full auto: disabled with the reason while the server flag is off or the Shadow run is short (no override)", async () => {
    s.mode = "shadow";
    s.full = { flag: false, ready: true, days: 7, decisions: 50 };
    wrap(<InterestedLeadsSection isAdmin />);
    let fullAuto = (await screen.findByRole("radio", { name: "Full auto" })) as HTMLButtonElement;
    expect(fullAuto.disabled).toBe(true);
    expect(fullAuto.title).toMatch(/turned off on this server \(INTERESTED_LEADS_FULL_AUTO_ENABLED\)/);
    cleanup();
    s.full = { flag: true, ready: false, days: 7, decisions: 50 };
    wrap(<InterestedLeadsSection isAdmin />);
    fullAuto = (await screen.findByRole("radio", { name: "Full auto" })) as HTMLButtonElement;
    expect(fullAuto.disabled).toBe(true);
    expect(fullAuto.title).toBe("Full auto needs a Shadow run of 7 days or 50 decisions first (so far 2.5 days, 12 decisions)");
    expect(screen.getByTestId("il-full-auto-note").textContent).toMatch(/^Full auto needs a Shadow run of 7 days or 50 decisions first/);
    fireEvent.click(fullAuto);
    expect(screen.queryByText(/I understand the risks/)).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull(); // no confirm at all, so no "start anyway" override
    expect(writes()).toEqual([]);
  });

  it("Full auto: once the gate is met it can be chosen, after the risk confirm (no override sent)", async () => {
    s.mode = "shadow";
    s.full = { flag: true, ready: true, days: 7, decisions: 50 };
    wrap(<InterestedLeadsSection isAdmin />);
    const fullAuto = (await screen.findByRole("radio", { name: "Full auto" })) as HTMLButtonElement;
    expect(fullAuto.disabled).toBe(false);
    expect(screen.getByTestId("il-full-auto-note").textContent).toMatch(/^Full auto can be chosen\./);
    fireEvent.click(fullAuto);
    expect(await screen.findByText(/I understand the risks/)).toBeTruthy();
    expect(writes()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: /I understand — switch to Full auto/ }));
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/interested-leads/mode", method: "PUT", json: { mode: "full_auto", confirmRisks: true } }]));
  });

  it("the Shadow gate values come from the server and are read-only (no inputs to lower them)", async () => {
    s.mode = "shadow";
    s.full = { flag: true, ready: false, days: 10, decisions: 80 };
    wrap(<InterestedLeadsSection isAdmin />);
    const gate = await screen.findByTestId("il-shadow-gate");
    expect(gate.textContent).toMatch(/^10 days or 80 decisions, whichever comes first\. Set on the server \(FULL_AUTO_MIN_DAYS, FULL_AUTO_MIN_DECISIONS\); there is no override\./);
    expect(gate.closest("fieldset")!.querySelectorAll("input").length).toBe(0);
    expect(screen.queryByTestId("il-shadow-days")).toBeNull();
    expect(screen.queryByTestId("il-shadow-decisions")).toBeNull();
    expect(screen.getByTestId("il-full-auto-note").textContent).toMatch(/10 days or 80 decisions first/);
  });

  it("Shadow asks first (nothing is sent by it), then switches", async () => {
    s.mode = "review_first";
    wrap(<InterestedLeadsSection isAdmin />);
    fireEvent.click(await screen.findByRole("radio", { name: "Shadow" }));
    expect(await screen.findByText(/only LOGS what it would send/)).toBeTruthy();
    expect(writes()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Switch to Shadow" }));
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/interested-leads/mode", method: "PUT", json: { mode: "shadow" } }]));
  });

  it("shows the FP rate beside the threshold, the WhatsApp limit beside the cap, the Shadow comparison and the change log", async () => {
    s.mode = "shadow";
    wrap(<InterestedLeadsSection isAdmin />);
    expect((await screen.findByTestId("il-fp-rate")).textContent).toMatch(/no leads yet.*Wrong lead.*rough filter/);
    expect(screen.getByTestId("il-optout-rate").textContent).toMatch(/nothing sent yet.*Opt-out list: 0 numbers/);
    expect(screen.getByTestId("il-wa-limit").textContent).toMatch(/250 a day \(TIER_250\)/);
    expect(screen.getByTestId("il-shadow-compare").textContent).toMatch(/9 agree, 2 disagree/);
    const log = await screen.findByRole("list", { name: "Interested leads change log" });
    expect(log.textContent).toMatch(/admin@test.*dailyCap: 50 → dailyCap: 40/);
  });

  it("Stop all now asks first, then stops", async () => {
    s.mode = "shadow";
    wrap(<InterestedLeadsSection isAdmin />);
    fireEvent.click(await screen.findByRole("button", { name: "Stop all now" }));
    expect(writes()).toEqual([]);
    const confirmBtn = (await screen.findAllByRole("button", { name: "Stop all now" })).at(-1)!;
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(writes().map((c) => c.path)).toEqual(["/api/interested-leads/stop-all"]));
  });
});

describe("Interested leads page", () => {
  it("shows each lead's consent evidence; with it, WhatsApp sends at once (the matched copy, previewed)", async () => {
    s.mode = "review_first";
    wrap(<WhatsAppFollowUpsPage />);
    const row = (await screen.findByText("Ravi")).closest("tr")!;
    expect(within(row).getByText("Agreed to WhatsApp")).toBeTruthy();
    const detail = detailOf(row);
    expect(within(detail).getByText(/Consent evidence \(2 lines\)/)).toBeTruthy();
    expect(within(detail).getByText("“Customer: Yes please”")).toBeTruthy();
    expect(within(detail).getByText(/Call plivo-1/)).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    // The lead the AI said no for has no Send button at all.
    const no = screen.getByText("SaidNo").closest("tr")!;
    expect(within(no).queryByRole("button", { name: "Send WhatsApp" })).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "Send WhatsApp" }));
    const modal = await screen.findByTestId("cf-send-modal");
    expect((await within(modal).findByTestId("cf-send-preview")).textContent).toBe("Hi Ravi");
    const send = within(modal).getByRole("button", { name: "Send" }) as HTMLButtonElement;
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/call-followups/leads/Ravi/send", method: "POST", json: { copyId: "cp-web", listingId: null } }]));
  });

  it("without evidence, a customer line must be ticked from the transcript", async () => {
    s.mode = "review_first";
    wrap(<WhatsAppFollowUpsPage />);
    const row = (await screen.findByText("NoEvidence")).closest("tr")!;
    expect(within(row).getByText("No consent evidence", { selector: "span" })).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Send WhatsApp" }));
    const modal = await screen.findByTestId("cf-send-modal");
    const agentLine = await within(modal).findByText("Agent: May I send the details on WhatsApp?");
    const send = within(modal).getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect((await within(modal).findByTestId("cf-send-blocks")).textContent).toMatch(/No consent evidence/);
    fireEvent.click(agentLine.closest("label")!.querySelector("input")!);
    expect(send.disabled).toBe(true); // the agent's question alone is not consent
    fireEvent.click(within(modal).getByText("Customer: Sure, send it").closest("label")!.querySelector("input")!);
    expect(send.disabled).toBe(true); // ticked lines also need the confirmation
    fireEvent.click(within(modal).getByTestId("il-consent-confirm"));
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await waitFor(() =>
      expect(writes()).toEqual([{ path: "/api/call-followups/leads/NoEvidence/send", method: "POST", json: { copyId: "cp-web", listingId: null, consentLines: [0, 1], consentConfirmed: true } }]),
    );
  });

  it("Shadow decisions: counters, the decision and reason, and what a person did; editors can view", async () => {
    s.mode = "shadow";
    s.canEdit = false;
    wrap(<WhatsAppFollowUpsPage />);
    expect(await screen.findByText(/only log what they would send/)).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Shadow decisions" }));
    const row = (await screen.findByText("Meena")).closest("tr")!;
    expect(within(row).getByText("Would send")).toBeTruthy();
    expect(within(row).getByText(/Every rule passed/)).toBeTruthy();
    expect(within(row).getByText("Dismissed")).toBeTruthy();
    expect(within(row).getByText("Disagrees")).toBeTruthy();
    expect(screen.getByTestId("il-shadow-progress").textContent).toMatch(/2\.5 of 7 days, 1 of 50 decisions/);
    expect(writes()).toEqual([]);
  });
});

describe("Phase 2a", () => {
  it("settings: the false-positive rate (Wrong lead of AI-qualified) and the opt-out rate, measured", async () => {
    s.mode = "review_first";
    s.measured = true;
    wrap(<InterestedLeadsSection isAdmin />);
    expect((await screen.findByTestId("il-fp-rate")).textContent).toMatch(/5\.0% \(2 “Wrong lead” of 40 leads the AI qualified\)/);
    expect(screen.getByTestId("il-optout-rate").textContent).toMatch(/2\.5% \(1 of 40 sent\).*4 numbers \(1 opted out, 3 wrong lead, 0 do not contact\)/);
  });

  it("each lead shows whether it went to WhatsApp Contacts, and the Wrong lead flag", async () => {
    s.mode = "review_first";
    wrap(<WhatsAppFollowUpsPage />);
    const ravi = (await screen.findByText("Ravi")).closest("tr")!;
    expect(within(ravi).getByTestId("il-contact-state").textContent).toMatch(/Added to WhatsApp Contacts/);
    expect(within(screen.getByText("Skipped").closest("tr")!).getByTestId("il-contact-state").textContent).toMatch(/Not added to WhatsApp Contacts: On a do-not-contact/);
    const flagged = screen.getByText("Flagged").closest("tr")!;
    expect(within(flagged).getByText("Wrong lead", { selector: "span" })).toBeTruthy();
    // 0059: the flags sit in the row's "…" menu
    fireEvent.click(within(flagged).getByRole("button", { name: "More actions for Flagged" }));
    const menu = screen.getByRole("menu", { name: "More actions for Flagged" });
    expect(within(menu).queryByRole("menuitem", { name: "Wrong lead" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "Add to opt-out" })).toBeNull(); // already on the list
  });

  it("Approve (admins): a qualified or said-no lead has none; with saved evidence it approves at once", async () => {
    s.mode = "review_first";
    wrap(<WhatsAppFollowUpsPage />);
    const low = (await screen.findByText("Low")).closest("tr")!;
    expect(within(screen.getByText("Ravi").closest("tr")!).queryByRole("button", { name: "Approve" })).toBeNull();
    expect(within(screen.getByText("SaidNo").closest("tr")!).queryByRole("button", { name: "Approve" })).toBeNull();
    fireEvent.click(within(low).getByRole("button", { name: "Approve" }));
    expect(await screen.findByText(/Nothing is sent/)).toBeTruthy();
    expect(writes()).toEqual([]);
    fireEvent.click(screen.getAllByRole("button", { name: "Approve" }).at(-1)!);
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/interested-leads/leads/Low/approve", method: "POST", json: {} }]));
  });

  it("Approve without evidence needs a customer line ticked", async () => {
    s.mode = "review_first";
    wrap(<WhatsAppFollowUpsPage />);
    const row = (await screen.findByText("NoEvidence")).closest("tr")!;
    fireEvent.click(within(row).getByRole("button", { name: "Approve" }));
    await screen.findByText("Customer: Sure, send it");
    const approve = screen.getAllByRole("button", { name: "Approve" }).at(-1) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.click(screen.getByText("Customer: Sure, send it").closest("label")!.querySelector("input")!);
    expect(approve.disabled).toBe(true); // ticked lines also need the confirmation
    fireEvent.click(screen.getByTestId("il-consent-confirm"));
    expect(approve.disabled).toBe(false);
    fireEvent.click(approve);
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/interested-leads/leads/NoEvidence/approve", method: "POST", json: { consentLines: [1], consentConfirmed: true } }]));
  });

  it("an editor can Add to opt-out (with the reason) and mark a Wrong lead, but not Approve or Send", async () => {
    s.mode = "review_first";
    s.canEdit = false;
    wrap(<WhatsAppFollowUpsPage />);
    const ravi = (await screen.findByText("Ravi")).closest("tr")!;
    expect(within(ravi).queryByRole("button", { name: "Send WhatsApp" })).toBeNull();
    expect(within(screen.getByText("Low").closest("tr")!).queryByRole("button", { name: "Approve" })).toBeNull();

    expect(within(ravi).queryByRole("checkbox")).toBeNull(); // no "Delete selected" for editors
    fireEvent.click(within(ravi).getByRole("button", { name: "More actions for Ravi" }));
    expect(within(screen.getByRole("menu")).queryByRole("menuitem", { name: "Delete" })).toBeNull(); // admins only
    fireEvent.click(screen.getByRole("menuitem", { name: "Add to opt-out" }));
    fireEvent.change(await screen.findByLabelText("Reason"), { target: { value: "do_not_contact" } });
    fireEvent.change(screen.getByLabelText("Note (optional)"), { target: { value: "asked on the phone" } });
    expect(writes()).toEqual([]);
    fireEvent.click(screen.getAllByRole("button", { name: "Add to opt-out" }).at(-1)!);
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/interested-leads/leads/Ravi/opt-out", method: "POST", json: { reason: "do_not_contact", note: "asked on the phone" } }]));

    s.calls = [];
    fireEvent.click(within(screen.getByText("Low").closest("tr")!).getByRole("button", { name: "More actions for Low" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Wrong lead" }));
    expect(await screen.findByText(/counts in the false-positive rate/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Mark wrong lead" }));
    await waitFor(() => expect(writes()).toEqual([{ path: "/api/interested-leads/leads/Low/wrong-lead", method: "POST", json: { note: null } }]));
  });

  it("without the right, nobody sees the flag buttons", async () => {
    s.mode = "review_first";
    s.canEdit = false;
    s.canFlag = false;
    wrap(<WhatsAppFollowUpsPage />);
    await screen.findByText("Ravi");
    expect(screen.queryByRole("button", { name: /Add to opt-out|Wrong lead|Approve|WhatsApp$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^More actions for/ })).toBeNull(); // an empty "…" menu is not shown
  });

  it("WhatsApp Contacts: a badge per tag, nothing without tags; the filter only once tags exist", async () => {
    const { container } = wrap(<ContactTagBadges tags={[{ label: "Interested: Restaurant", field: "Restaurant", callDate: "2026-12-11T05:00:00.000Z", callLanguage: "ta", sourceCallId: "plivo-9" }]} />);
    expect(screen.getByText("Interested: Restaurant").closest("span[title]")!.getAttribute("title")).toMatch(/\(ta\), call plivo-9/);
    cleanup();
    expect(wrap(<ContactTagBadges tags={undefined} />).container.textContent).toBe("");
    cleanup();
    expect(container).toBeTruthy();

    const onChange = vi.fn();
    const none = wrap(<ContactTagFilter value="" onChange={onChange} />);
    await waitFor(() => expect(s.calls.map((c) => c.path)).toContain("/api/interested-leads/contact-tags"));
    expect(none.container.textContent).toBe("");
    cleanup();
    s.tagLabels = [{ label: "Interested: Restaurant", count: 3 }];
    wrap(<ContactTagFilter value="" onChange={onChange} />);
    const select = await screen.findByRole("combobox", { name: "Tag filter" });
    expect(within(select).getByRole("option", { name: "Interested: Restaurant (3)" })).toBeTruthy();
    fireEvent.change(select, { target: { value: "Interested: Restaurant" } });
    expect(onChange).toHaveBeenCalledWith("Interested: Restaurant");
  });
});
