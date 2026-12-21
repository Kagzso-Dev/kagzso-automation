import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";
import { App } from "../src/App";
import { api } from "../src/lib/api";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { AiCallCustomersPanel } from "../src/components/AiCallCustomersPanel";
import { FullAutoPanel, TestModePanel } from "../src/components/interestedLeads/FullAutoPanel";
import { FollowUpSendModal } from "../src/components/callFollowups/SendModal";
import { fmtTime, reasonText, stageName, willSendText } from "../src/components/followups/leads";
import { AiCallLanguageProvider } from "../src/lib/aiCallLanguage";
import type { AiCallsConfig } from "../src/lib/aiCalls";
import type { Lead, Settings } from "../src/lib/interestedLeads";
import { showLanguage } from "../src/i18n";

// Automatic WhatsApp per call stage (0067) on the pages, with lib/api mocked: the stage boxes and their question, the random
// delay, test mode (also for a person's sends), the stage filter, the Voicecall customers of a stage with "Add to
// follow-ups", the waiting message with Cancel, the stage in the popups, the Timeline, and the texts in every language.

const now = new Date(2026, 11, 21, 15, 0).getTime();
const at = (min: number) => new Date(now + min * 60_000).toISOString();
const STAGES = ["INTERESTED", "FOLLOW_UP_NEEDED", "CALLBACK_REQUESTED", "NOT_INTERESTED", "NO_ANSWER", "FAILED"] as const;

const s = vi.hoisted(() => ({
  role: "ADMIN",
  mode: "full_auto",
  testMode: false,
  leads: [] as any[],
  customers: [] as any[],
  plan: { added: 2, refused: 1, aiRequests: 2 } as Record<string, number>,
  timeline: [] as unknown[],
  blocks: [] as { code: string; reason: string }[],
  gets: [] as string[],
  writes: [] as { path: string; json?: any }[],
}));
vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: s.role, email: "a@example.com" }, loading: false, logout: () => undefined }) }));

const AI_CONFIG = {
  enabled: true, configured: true, canStart: true, maxPerRun: 10, minGapSec: 10, defaultGapSec: 30, defaultCountryCode: "91",
  flowEditor: false, testCallNumbers: [], languages: [{ code: "en", name: "English", configured: true, enabled: true }],
} as unknown as AiCallsConfig;
const HOURS = { startTime: "09:00", endTime: "21:00", timezone: "Asia/Kolkata" };

vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string, opts: { method?: string; json?: any } = {}) => {
      const [p, query = ""] = path.split("?");
      const q = new URLSearchParams(query);
      if (path === "/api/earlier-messages") return { items: [] };
      if (p!.endsWith("/preview")) return { copyId: "cp", listingId: null, body: "Hello", values: {}, missing: [], clientName: null, industryName: "Doctor", blocks: s.blocks, canSend: !s.blocks.length };
      if ((opts.method ?? "GET") !== "GET") {
        s.writes.push({ path, json: opts.json });
        return p!.endsWith("/stage-customers/add") ? s.plan : {};
      }
      s.gets.push(path);
      if (p === "/api/settings/sidebar") return { hiddenItems: [] };
      if (p === "/api/branding") return { labels: { appName: "App" }, customized: [] };
      if (p === "/api/ai-calls/config") return AI_CONFIG;
      if (p === "/api/interested-leads/config")
        return {
          mode: s.mode, effectiveMode: s.mode, fullAutoAvailable: true, hasLeads: true, canEdit: s.role === "ADMIN", canFlag: true, testMode: s.testMode, autoIndustries: 1,
          sendingHours: HOURS, languages: [{ code: "en", name: "English" }], decisions: [],
        };
      if (p === "/api/interested-leads/leads") {
        const items = s.leads.filter((l) => !q.get("stage") || l.stage === q.get("stage"));
        return { total: items.length, items };
      }
      if (p === "/api/interested-leads/stage-customers") return { total: s.customers.length, items: s.customers };
      if (p!.endsWith("/transcript")) return { lines: [{ index: 0, speaker: "customer", text: "Customer: yes" }] };
      if (p!.endsWith("/send-options"))
        return {
          leadId: "L1", language: "en", topic: null, location: null, budget: null, matchedBy: "stated", industry: { id: "i", name: "Doctor" }, client: null, hasConsentEvidence: true,
          copies: [{ id: "cp", name: "Doctor", kind: "industry", usable: true, listingId: null }], listings: [], copyId: "cp", listingId: null,
        };
      if (path === "/api/ai-call-customers/c-1") return { customer: customer(), noAnswerMax: 0, calls: [], followups: [], timeline: s.timeline };
      if (path.startsWith("/api/ai-call-customers?")) return { items: [customer()], total: 1, page: 1, pageSize: 25, noAnswerMax: 0 };
      if (p === "/api/ai-calls/recordings/status") return { items: {} };
      return { items: [], total: 0 };
    }),
  };
});
const customer = () => ({
  id: "c-1", customerName: "Asha", gender: "female", phone: "+919876543210", businessName: null, followUpDetail: null, email: null, whatsappOptIn: false,
  stage: "FOLLOW_UP_NEEDED", needsReview: false, doNotCall: false, doNotCallSetIn: null, language: "en", archivedAt: null, archiveReason: null, deletedAt: null,
  createdAt: "2026-12-01T10:00:00Z", lastInsight: null,
});

const lead = (id: string, over: Record<string, unknown> = {}) =>
  ({
    id, callLogId: `log-${id}`, customerName: id, phone: "+919876500001", waPhone: "919876500001", language: "en", callDate: at(-60), createdAt: at(-60),
    status: "new", reason: null, whatsappConsent: true, confidence: 0.9, field: "Doctor", topic: null, snippet: null,
    consent: { lines: ["Customer: yes"], callId: "c1", at: at(-60), savedAt: null, source: "ai", byEmail: null }, templateName: null, canRetry: true, sentAt: null,
    result: null, qualifiedAt: null, contact: { id: null, result: null, note: null, at: null }, wrongLead: null, suppressed: null, businessName: null, sentBy: null,
    sentByAt: null, stage: "INTERESTED", interestedLead: true, addedByEmail: null, stopHeard: false, willSendAt: null, ...over,
  }) as unknown as Lead;
const stageCustomer = (id: string, why: string | null = null) => ({
  id, customerName: id, phone: "+919876500009", businessName: null, language: "en", stage: "FOLLOW_UP_NEEDED", callStage: "FOLLOW_UP_NEEDED", callDate: at(-90), why,
});

const wrap = (ui: ReactNode, path = "/") =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
const settings = (over: Partial<Settings> = {}): Settings =>
  ({
    mode: "full_auto", effectiveMode: "full_auto", fullAutoBuilt: true, fullAutoFlag: true, fullAutoAvailable: true,
    whatsappLimit: { tier: "TIER_250", perDay: 250, unlimited: false, checkedAt: null, error: null }, fullAutoMinThreshold: 0.85, autoDailyCap: 20,
    testMode: true, testAllowlist: ["+919876500001"], paused: null,
    autoStages: STAGES.map((stage) => ({ stage, on: stage === "INTERESTED", since: null })),
    randomDelayEnabled: false, randomDelayMinSec: 30, randomDelayMaxSec: 180, ...over,
  }) as Settings;
const dialog = () => screen.findByRole("alertdialog");
const stageBox = (name: string) => within(screen.getByTestId("il-stage-boxes")).getByRole("checkbox", { name }) as HTMLInputElement;
const openPage = async () => {
  wrap(<App />, "/interested-leads");
  await screen.findAllByTestId("il-lead-row");
};
const pickStage = (value: string) => fireEvent.change(screen.getByRole("combobox", { name: "Call stage" }), { target: { value } });

beforeEach(() => {
  vi.useFakeTimers({ now, toFake: ["Date"] });
  Object.assign(s, { role: "ADMIN", mode: "full_auto", testMode: false, plan: { added: 2, refused: 1, aiRequests: 2 }, timeline: [], blocks: [], gets: [], writes: [] });
  s.leads = [lead("Ravi"), lead("Meena", { stage: "FOLLOW_UP_NEEDED", interestedLead: false })];
  s.customers = [stageCustomer("Kumar"), stageCustomer("Devi"), stageCustomer("Hari", "hung_up")];
  localStorage.clear();
});
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  vi.mocked(api).mockClear();
  await showLanguage("en");
});

describe("Settings: the stage boxes", () => {
  it("Interested is the only box ON by default, and its label says what else it covers", () => {
    wrap(<FullAutoPanel s={settings()} />);
    expect(STAGES.map((x) => stageBox(stageName(x)).checked)).toEqual([true, false, false, false, false, false]);
    expect(STAGES.every((x) => !stageBox(stageName(x)).disabled)).toBe(true);
    const text = screen.getByTestId("il-stage-boxes").textContent!;
    expect(text).toContain("Also covers calls the AI insights rate as interested, even when the stage is Follow-up needed or Callback requested.");
    expect(text).toContain("Customers who hung up without speaking and wrong persons are never sent.");
    expect(text).toContain("Do not call is never sent and has no box.");
  });

  it("the stages that are not a call result are disabled with the reason; Do not call and All call stages have no box", () => {
    wrap(<FullAutoPanel s={settings()} />);
    for (const name of ["Not called", "Queued", "Calling", "Approved", "Rejected", "Call completed"]) {
      expect(stageBox(name).disabled).toBe(true);
      expect(stageBox(name).checked).toBe(false);
      expect(stageBox(name).closest("li")!.textContent).toContain("Not a call result");
    }
    const all = within(screen.getByTestId("il-stage-boxes"));
    expect(all.queryByRole("checkbox", { name: "Do not call" })).toBeNull();
    expect(all.queryByRole("checkbox", { name: "All call stages" })).toBeNull();
  });

  it("ON asks first: who gets it, that few were asked, and test mode OFF as a warning; only then it saves", async () => {
    wrap(<FullAutoPanel s={settings({ testMode: false })} />);
    fireEvent.click(stageBox("Follow-up needed"));
    const d = await dialog();
    expect(d.textContent).toContain("Customers whose call ends in Follow-up needed from now on");
    expect(d.textContent).toContain("Older calls are never sent.");
    expect(d.textContent).toContain("never asked about WhatsApp on the call, so few messages will be sent");
    expect(d.textContent).toContain("Test mode is OFF: real customers will get these messages.");
    expect(s.writes).toEqual([]);
    fireEvent.click(within(d).getByRole("button", { name: "Turn ON" }));
    await waitFor(() => expect(s.writes).toEqual([{ path: "/api/interested-leads/auto/settings", json: { stages: ["INTERESTED", "FOLLOW_UP_NEEDED"], confirmStages: true } }]));
  });

  it("Cancel in the question saves nothing; No answer says that no message will be sent", async () => {
    wrap(<FullAutoPanel s={settings()} />);
    fireEvent.click(stageBox("No answer"));
    const d = await dialog();
    expect(d.textContent).toContain("no message will be sent");
    expect(d.textContent).toContain("Test mode is ON");
    expect(d.textContent).not.toContain("Test mode is OFF");
    fireEvent.click(within(d).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(s.writes).toEqual([]);
  });

  it("OFF saves at once, without a question", async () => {
    wrap(<FullAutoPanel s={settings({ autoStages: STAGES.map((stage) => ({ stage, on: stage !== "FAILED", since: at(-10) })) })} />);
    fireEvent.click(stageBox("Callback requested"));
    await waitFor(() => expect(s.writes[0]?.json).toEqual({ stages: ["INTERESTED", "FOLLOW_UP_NEEDED", "NOT_INTERESTED", "NO_ANSWER"] }));
  });

  it("an older API (no boxes, no delay) shows the panel as before", () => {
    wrap(<FullAutoPanel s={settings({ autoStages: undefined, randomDelayEnabled: undefined })} />);
    expect(screen.queryByTestId("il-stage-boxes")).toBeNull();
    expect(screen.queryByTestId("il-random-delay")).toBeNull();
  });
});

describe("Settings: the random delay and test mode", () => {
  const field = (name: RegExp) => screen.getByLabelText(name) as HTMLInputElement;
  const save = () => screen.getByRole("button", { name: "Save delay" }) as HTMLButtonElement;

  it("is OFF with 30 to 180 seconds; the switch and the range are saved", async () => {
    wrap(<FullAutoPanel s={settings()} />);
    expect([field(/^Shortest wait/).value, field(/^Longest wait/).value]).toEqual(["30", "180"]);
    const on = screen.getByRole("checkbox", { name: "Wait a random time before each automatic message" }) as HTMLInputElement;
    expect(on.checked).toBe(false);
    fireEvent.click(on);
    await waitFor(() => expect(s.writes[0]?.json).toEqual({ randomDelayEnabled: true }));
    fireEvent.change(field(/^Shortest wait/), { target: { value: "5" } });
    fireEvent.change(field(/^Longest wait/), { target: { value: "10" } });
    await waitFor(() => expect(save().disabled).toBe(false));
    fireEvent.click(save());
    await waitFor(() => expect(s.writes[1]?.json).toEqual({ randomDelayMinSec: 5, randomDelayMaxSec: 10 }));
  });

  it.each([["200", "100"], ["0", "901"], ["-1", "10"], ["1.5", "10"], ["", "10"]])("refuses %s to %s", (min, max) => {
    wrap(<FullAutoPanel s={settings()} />);
    fireEvent.change(field(/^Shortest wait/), { target: { value: min } });
    fireEvent.change(field(/^Longest wait/), { target: { value: max } });
    expect(save().disabled).toBe(true);
    expect(within(screen.getByTestId("il-random-delay")).getByRole("alert").textContent).toContain("from 0 to 900");
  });

  it("test mode says it also holds a person's sends, and can be changed without Full auto", async () => {
    wrap(<TestModePanel s={settings({ mode: "review_first" })} />);
    expect(screen.getByTestId("il-test-note").textContent).toContain("also when a person sends it");
    fireEvent.click(screen.getByTestId("il-test-mode"));
    const d = await dialog();
    expect(d.textContent).toContain("people can send to any number again");
    fireEvent.click(within(d).getByRole("button", { name: "Turn test mode off" }));
    await waitFor(() => expect(s.writes[0]?.json).toEqual({ testMode: false, confirmTestModeOff: true }));
  });
});

describe("WhatsApp follow-ups: every stage", () => {
  it("the filter asks the API for one stage, and each row shows its stage", async () => {
    await openPage();
    expect(screen.getAllByTestId("fu-stage").map((x) => x.textContent)).toEqual(["Interested", "Follow-up needed"]);
    expect(screen.queryByTestId("fu-stage-customers")).toBeNull();
    pickStage("FOLLOW_UP_NEEDED");
    await waitFor(() => expect(screen.getAllByTestId("il-lead-row")).toHaveLength(1));
    expect(s.gets.some((p) => p.startsWith("/api/interested-leads/leads?") && p.includes("stage=FOLLOW_UP_NEEDED"))).toBe(true);
    expect(await screen.findByTestId("fu-stage-customers")).toBeTruthy();
  });

  it("offers all call stages and the Call completed list", async () => {
    await openPage();
    const options = [...(screen.getByRole("combobox", { name: "Call stage" }) as HTMLSelectElement).options].map((o) => o.textContent);
    expect(options).toEqual(["All call stages", "Interested", "Follow-up needed", "Callback requested", "Not interested", "No answer", "Failed", "Do not call", "Not called", "Queued", "Calling", "Approved", "Rejected", "Call completed"]);
  });

  it("Add selected: counts first, says the AI requests, and adds only after Yes; who can't be added shows why", async () => {
    await openPage();
    pickStage("FOLLOW_UP_NEEDED");
    const box = await screen.findByTestId("fu-stage-customers");
    await within(box).findAllByTestId("fu-stage-customer");
    const hari = within(box).getAllByTestId("fu-stage-customer")[2]!;
    expect(hari.textContent).toContain("the customer hung up without speaking");
    expect((within(hari).getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
    expect(within(hari).queryByRole("button")).toBeNull();
    fireEvent.click(within(box).getByRole("checkbox", { name: "Select all on this page" }));
    fireEvent.click(within(box).getByRole("button", { name: "Add selected (2)" }));
    const d = await dialog();
    expect(d.textContent).toContain("Add 2 customers to the follow-ups?");
    expect(d.textContent).toContain("2 AI requests");
    expect(d.textContent).toContain("Nothing is sent");
    expect(d.textContent).toContain("1 of them can't be added");
    expect(s.writes.map((w) => w.json)).toEqual([{ ids: ["Kumar", "Devi"], dryRun: true }]);
    fireEvent.click(within(d).getByRole("button", { name: "Add to follow-ups" }));
    await waitFor(() => expect(s.writes[1]?.json).toEqual({ ids: ["Kumar", "Devi"] }));
  });

  it("nobody can be added → no question and no adding", async () => {
    s.plan = { added: 0, refused: 1, aiRequests: 0 };
    await openPage();
    pickStage("FOLLOW_UP_NEEDED");
    const row = (await screen.findAllByTestId("fu-stage-customer"))[0]!;
    fireEvent.click(within(row).getByRole("button", { name: "Add to follow-ups" }));
    expect(await screen.findByText("None of them can be added")).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(s.writes).toHaveLength(1);
  });

  it("an editor sees the customers but cannot add them", async () => {
    s.role = "EDITOR";
    await openPage();
    pickStage("FOLLOW_UP_NEEDED");
    const box = await screen.findByTestId("fu-stage-customers");
    await within(box).findAllByTestId("fu-stage-customer");
    expect(within(box).queryByRole("checkbox")).toBeNull();
    expect(within(box).queryByRole("button", { name: /Add/ })).toBeNull();
  });

  it("a waiting lead shows when it goes out, and Cancel sending stops it; an editor has no Cancel", async () => {
    s.leads = [lead("Ravi", { willSendAt: at(5) })];
    await openPage();
    expect(screen.getByTestId("fu-will-send").textContent).toBe(`Will send at ${fmtTime(at(5))}`);
    fireEvent.click(screen.getByRole("button", { name: "Ravi" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel sending" }));
    await waitFor(() => expect(s.writes).toEqual([{ path: "/api/interested-leads/leads/Ravi/cancel-auto", json: undefined }]));
    cleanup();
    s.role = "EDITOR";
    await openPage();
    fireEvent.click(screen.getByRole("button", { name: "Ravi" }));
    await screen.findByRole("dialog");
    expect(screen.queryByRole("button", { name: "Cancel sending" })).toBeNull();
  });

  it("the reasons: the box that is OFF, nobody spoke, who added it", async () => {
    s.leads = [
      lead("A", { stage: "FOLLOW_UP_NEEDED", interestedLead: false, autoSkip: { code: "stage_off", industry: null, stage: "FOLLOW_UP_NEEDED" } }),
      lead("B", { stage: "NO_ANSWER", interestedLead: false, status: "dismissed", whatsappConsent: false, reason: "No consent: nobody spoke on this call" }),
      lead("C", { stage: "CALLBACK_REQUESTED", interestedLead: false, addedByEmail: "x@y.test" }),
    ];
    await openPage();
    const text = (i: number) => screen.getAllByTestId("il-lead-row")[i]!.textContent;
    expect(text(0)).toContain("Auto for Follow-up needed is OFF");
    expect(text(1)).toContain("No consent: nobody spoke on this call");
    expect(text(2)).toContain("Added by x@y.test: never sent automatically");
  });

  it("another stage: Send with the AI's evidence, no hand-confirmed consent, no Approve; a stop request blocks everybody", async () => {
    const other = { interestedLead: false, stage: "CALLBACK_REQUESTED" };
    const none = { whatsappConsent: false, canOverrideConsent: true, consent: { lines: [], callId: null, at: null, savedAt: null, source: null, byEmail: null } };
    s.mode = "review_first";
    s.leads = [lead("Yes", other), lead("No", { ...other, ...none }), lead("Stop", { stopHeard: true }), lead("Review", { ...other, status: "needs_review" })];
    await openPage();
    const sendIn = async (name: string) => {
      fireEvent.click(screen.getByRole("button", { name }));
      const d = await screen.findByRole("dialog");
      const found = { send: !!within(d).queryByRole("button", { name: /^Send/ }), approve: !!within(d).queryByRole("button", { name: /^Approve/ }) };
      fireEvent.click(within(d).getAllByRole("button", { name: "Close" })[0]!);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      return found;
    };
    expect(await sendIn("Yes")).toEqual({ send: true, approve: false });
    expect(await sendIn("No")).toEqual({ send: false, approve: false });
    expect(await sendIn("Stop")).toEqual({ send: false, approve: false });
    expect((await sendIn("Review")).approve).toBe(false);
  });

  it("confirming consent by hand warns: only if the customer clearly agrees", async () => {
    s.mode = "review_first";
    s.leads = [lead("Ravi", { status: "needs_review", whatsappConsent: false, canOverrideConsent: true, consent: { lines: [], callId: null, at: null, savedAt: null, source: null, byEmail: null } })];
    await openPage();
    fireEvent.click(screen.getByRole("button", { name: "Ravi" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: /^Approve/ }));
    expect((await screen.findByTestId("il-pick-warning")).textContent).toBe("Tick a line only if the customer clearly agrees to WhatsApp.");
  });

  it("Send selected shows the stages, and test mode", async () => {
    s.mode = "review_first";
    s.testMode = true;
    s.leads = [lead("Ravi", { templateName: "Doctor" }), lead("Meena", { stage: "FOLLOW_UP_NEEDED", interestedLead: false, templateName: "Doctor" })];
    await openPage();
    for (const name of ["Select Ravi", "Select Meena"]) fireEvent.click(screen.getByRole("checkbox", { name }));
    fireEvent.click(screen.getByRole("button", { name: /^Send selected/ }));
    expect((await screen.findByTestId("fu-bulk-stages")).textContent).toBe("Call stage: Interested (1), Follow-up needed (1)");
    expect(screen.getByTestId("fu-bulk-modal").textContent).toContain("also when a person sends it");
  });
});

describe("the send popup and the Timeline", () => {
  const popup = async () => {
    wrap(<FollowUpSendModal lead={lead("L1", { stage: "CALLBACK_REQUESTED", interestedLead: false })} onClose={() => {}} consent={<div />} consentReady />);
    return screen.findByTestId("cf-send-modal");
  };
  it("the popup shows the stage, and its blocks in the reader's language", async () => {
    s.blocks = [{ code: "test_mode", reason: "x" }, { code: "stop_heard", reason: "y" }];
    const m = await popup();
    expect((await within(m).findByTestId("cf-send-stage")).textContent).toContain("Call stage: Callback requested");
    const list = await within(m).findByTestId("cf-send-blocks");
    expect(list.textContent).toContain("Test mode is ON: this number is not on the test allowlist");
    expect(list.textContent).toContain("request not to be contacted");
    expect((within(m).getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("the Timeline says the stage and the template, the waiting time, who cancelled, and which box is OFF", async () => {
    const e = (type: string, over: Record<string, unknown> = {}) => ({ at: at(-5), type, stage: null, detail: null, actor: null, callStage: "CALLBACK_REQUESTED", ...over });
    s.timeline = [
      e("auto_whatsapp_sent", { detail: "Doctor template" }),
      e("auto_whatsapp_waiting", { sendAt: at(3) }),
      e("auto_whatsapp_cancelled", { detail: "Rejected was set by x@y.test" }),
      e("auto_whatsapp_not_sent", { callStage: "FOLLOW_UP_NEEDED", skip: { code: "stage_off", industry: null, stage: "FOLLOW_UP_NEEDED" } }),
      e("auto_whatsapp_not_sent", { callStage: "NO_ANSWER", detail: "No consent: nobody spoke on this call" }),
    ];
    wrap(
      <AiCallLanguageProvider language="en">
        <AiCallCustomersPanel config={AI_CONFIG} />
      </AiCallLanguageProvider>,
    );
    fireEvent.click(await screen.findByText("Asha"));
    await screen.findByText("Call detail — Asha");
    expect(await screen.findByText("Auto WhatsApp: Callback requested, Doctor template")).toBeTruthy();
    expect(screen.getByText("Automatic WhatsApp is waiting")).toBeTruthy();
    expect(screen.getByText(`Will send at ${fmtTime(at(3))}`)).toBeTruthy();
    expect(screen.getByText("Automatic WhatsApp cancelled")).toBeTruthy();
    expect(screen.getByText("Auto WhatsApp: Callback requested, Rejected was set by x@y.test")).toBeTruthy();
    expect(screen.getByText("Auto for Follow-up needed is OFF")).toBeTruthy();
    expect(screen.getByText("Auto WhatsApp: No answer, No consent: nobody spoke on this call")).toBeTruthy();
  });
});

describe("every language", () => {
  it.each(["ta", "hi", "te", "kn", "ml"])("%s: stages, reasons, boxes and delay are translated", async (lang) => {
    const en = [stageName("FOLLOW_UP_NEEDED"), reasonText("No consent: nobody spoke on this call"), reasonText("Cancelled by x@y"), reasonText("Stopped with “Stop all now” by x@y"), willSendText(at(3))];
    await showLanguage(lang as "ta");
    const now = [stageName("FOLLOW_UP_NEEDED"), reasonText("No consent: nobody spoke on this call"), reasonText("Cancelled by x@y"), reasonText("Stopped with “Stop all now” by x@y"), willSendText(at(3))];
    now.forEach((text, i) => expect(text).not.toBe(en[i]));
    expect(now[2]).toContain("x@y");
    expect(reasonText("Not sent: Rejected was set by x@y")).toContain(stageName("REJECTED"));
    expect(reasonText("Something Meta said")).toBe("Something Meta said"); // unknown: unchanged
    wrap(<FullAutoPanel s={settings()} />);
    const text = screen.getByTestId("il-stage-boxes").textContent! + screen.getByTestId("il-random-delay").textContent!;
    expect(text).not.toMatch(/Also covers|A mixed group|Not a call result|Random delay|Shortest wait|stages\./);
  });
});
