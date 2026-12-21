import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { Switch } from "../src/components/Switch";
import { AiCallLanguageProvider } from "../src/lib/aiCallLanguage";
import { AiCallCustomersPanel } from "../src/components/AiCallCustomersPanel";
import { SectionHardStopStatus } from "../src/components/HardStopButton";
import type { AiCallsConfig } from "../src/lib/aiCalls";
import { showLanguage } from "../src/i18n";

// Voicecall Contact → "Auto WhatsApp" and "Auto Email" on the right of the "Stopped: …" banner, or alone without one: the
// channel's own settings (the ones of the follow-ups pages). State, colours, ON (asks first, with the test mode warning),
// OFF, admins only, the tooltip and the texts in every language. The Call detail has no switches: only its "Add follow-up"
// note and the Timeline's automatic entries. lib/api is mocked: nothing reaches the API.

const s = vi.hoisted(() => ({
  role: "ADMIN" as "ADMIN" | "EDITOR",
  wa: {} as Record<string, unknown>,
  email: {} as Record<string, unknown>,
  shadowReady: true,
  dnc: false,
  hardStop: false,
  stop: null as unknown,
  timeline: [] as unknown[],
  earlier: [] as unknown[],
  writes: [] as { path: string; json?: unknown }[],
}));

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: s.role, email: "a@example.com" }, loading: false, logout: () => undefined }) }));

const AI_CONFIG: AiCallsConfig = {
  enabled: true, configured: true, canStart: true, maxPerRun: 10, minGapSec: 10, defaultGapSec: 30, defaultCountryCode: "91",
  flowEditor: false, testCallNumbers: [], languages: [{ code: "en", name: "English", configured: true, enabled: true }],
};
const HOURS = { startTime: "09:00", endTime: "21:00", timezone: "Asia/Kolkata" };
const customer = () => ({
  id: "c-1", customerName: "Asha", gender: "female", phone: "+919876543210", businessName: null, followUpDetail: null, email: null,
  whatsappOptIn: true, stage: "INTERESTED", needsReview: true, doNotCall: s.dnc, doNotCallSetIn: null, language: "en", archivedAt: null,
  archiveReason: null, deletedAt: null, createdAt: "2026-12-01T10:00:00Z", lastInsight: null,
});

vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string, opts: { method?: string; json?: any } = {}) => {
      if (path === "/api/earlier-messages") return { items: s.earlier }; // a question, not a write
      if ((opts.method ?? "GET") !== "GET") {
        s.writes.push({ path, json: opts.json });
        // The one shared setting: every page reads it back from here.
        if (path === "/api/interested-leads/mode") Object.assign(s.wa, { mode: opts.json.mode, effectiveMode: opts.json.mode });
        if (path === "/api/email-followups/auto") s.email.autoEnabled = opts.json.enabled;
        return {};
      }
      if (path === "/api/interested-leads/config") return { canEdit: s.role === "ADMIN", languages: [], ...s.wa };
      if (path === "/api/interested-leads/settings")
        return { ...s.wa, ...HOURS, testAllowlist: ["919800000001"], autoDailyCap: 20, shadow: { ready: s.shadowReady, days: 2, needDays: 7, decisions: 11, needDecisions: 50 } };
      if (path === "/api/email-followups/config") return { canEdit: s.role === "ADMIN", dailyCap: 20, sentToday: 0, testAllowlist: ["t@example.com"], sendingHours: HOURS, genericLanguages: [], reading: true, ...s.email };
      if (path === "/api/ai-call-customers/c-1") return { customer: customer(), noAnswerMax: 0, calls: [], followups: [], timeline: s.timeline };
      if (path.startsWith("/api/ai-call-customers?")) return { items: [customer()], total: 1, page: 1, pageSize: 25, noAnswerMax: 0 };
      if (path === "/api/ai-calls/config") return AI_CONFIG;
      if (path === "/api/hard-stop/config") return { enabled: s.hardStop };
      if (path.startsWith("/api/hard-stop/latest-section")) return { stop: s.stop };
      return { items: [] };
    }),
  };
});

const STOP = {
  id: "st-1", scope: "CALLS", targetId: "en", status: "STOPPED", reason: "Hard stop all English calls", completed: 1, inProgress: 0, cancelled: 2, followupsCancelled: 0,
  notImported: 0, paused: { campaigns: [], triggers: [] }, csvRows: { email: 0, whatsapp: 0, calls: 0 }, createdAt: "2026-12-21T05:00:00Z", finishedAt: "2026-12-21T05:01:00Z",
};
const STOPPED = /^Stopped: 1 completed/;

/** The page alone, once both switches are there. */
async function openPage(language: "en" | "ta" = "en") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter>
            <AiCallLanguageProvider language={language}>
              <AiCallCustomersPanel config={AI_CONFIG} />
            </AiCallLanguageProvider>
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  await screen.findByText("Asha");
  await box("email");
  return client;
}
async function openDetail() {
  await openPage();
  fireEvent.click(screen.getByText("Asha"));
  await screen.findByText("Call detail — Asha");
}
const box = (c: "whatsapp" | "email") => screen.findByTestId(`auto-${c}`);
const toggle = async (c: "whatsapp" | "email") => within(await box(c)).getByRole("switch") as HTMLButtonElement;

beforeEach(() => {
  Object.assign(s, {
    role: "ADMIN", shadowReady: true, dnc: false, hardStop: false, stop: null, timeline: [], earlier: [], writes: [],
    wa: { mode: "review_first", effectiveMode: "review_first", fullAutoAvailable: true, testMode: true, autoIndustries: 1, paused: false, sendingHours: HOURS },
    email: { autoEnabled: false, testMode: true, industriesOn: 1 },
  });
});
afterEach(async () => {
  cleanup();
  await showLanguage("en");
});

describe("Auto WhatsApp and Auto Email on the Voicecall Contact page", () => {
  it("both OFF: gray, with the state and the test mode beside each", async () => {
    await openPage();
    const [wa, email] = [await toggle("whatsapp"), await toggle("email")];
    for (const b of [wa, email]) {
      expect(b.getAttribute("aria-checked")).toBe("false");
      expect(b.className).toContain("bg-gray-300");
      expect(b.className).not.toMatch(/green|red|gradient/);
    }
    expect((await box("whatsapp")).textContent).toBe("Auto WhatsApp: OFFTest mode ON: only test contacts");
    expect((await box("email")).textContent).toBe("Auto Email: OFFTest mode ON: only test contacts");
    expect(screen.queryByText("Applies to all customers")).toBeNull();
  });

  it("without a banner (Hard stop off, or never used) they stand alone, on the right", async () => {
    for (const hardStop of [false, true]) {
      s.hardStop = hardStop;
      await openPage();
      const row = screen.getByRole("group", { name: "Automatic messages" }).parentElement!.parentElement!;
      expect(row.className).toContain("justify-end");
      expect(row.className).not.toContain("border");
      expect(row.children).toHaveLength(1);
      expect(screen.queryByText(STOPPED)).toBeNull();
      cleanup();
    }
  });

  it("with the banner they are inside it, after its text, and wrap below it on narrow screens", async () => {
    Object.assign(s, { hardStop: true, stop: STOP });
    await openPage();
    const status = (await screen.findByText(STOPPED)).closest('[role="status"]')!;
    const row = screen.getByRole("group", { name: "Automatic messages" }).parentElement!.parentElement!;
    expect(row.className).toMatch(/flex-wrap.*rounded-lg border/);
    expect([...row.children].map((c) => c.contains(status))).toEqual([true, false]);
    expect(row.firstElementChild!.className).toContain("grow");
    expect(status.className).not.toContain("border"); // one box, not two
    expect(status.textContent).toContain("Hard stop all English calls");
  });

  it("a banner that arrives does not close an open question", async () => {
    s.hardStop = true;
    const client = await openPage();
    fireEvent.click(await toggle("email"));
    await screen.findByTestId("fu-auto-modal");
    s.stop = STOP;
    await client.invalidateQueries({ queryKey: ["hard-stop-latest-section"] });
    await screen.findByText(STOPPED);
    expect(screen.getByTestId("fu-auto-modal")).toBeTruthy();
  });

  it("the banner of the other pages keeps its own box and has no switches", async () => {
    Object.assign(s, { hardStop: true, stop: STOP });
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <SectionHardStopStatus section="EMAIL" />
      </QueryClientProvider>,
    );
    const status = (await screen.findByText(STOPPED)).closest('[role="status"]')!;
    expect(status.className).toBe("text-xs rounded-lg border border-line bg-surface-sunken px-3 py-2");
    expect(container.firstElementChild!.className).toBe("mb-4");
    expect(container.firstElementChild!.children).toHaveLength(1);
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("another language's page has the same switches; the tooltip says they apply to all call languages", async () => {
    for (const language of ["en", "ta"] as const) {
      await openPage(language);
      for (const c of ["whatsapp", "email"] as const) expect((await box(c)).title).toBe("Applies to all call languages");
      cleanup();
    }
  });

  it("both ON: light green and light red with a white knob; test mode off is said", async () => {
    Object.assign(s.wa, { mode: "full_auto", effectiveMode: "full_auto", testMode: false });
    Object.assign(s.email, { autoEnabled: true, testMode: false });
    await openPage();
    const [wa, email] = [await toggle("whatsapp"), await toggle("email")];
    expect([wa, email].map((b) => b.getAttribute("aria-checked"))).toEqual(["true", "true"]);
    expect(wa.className).toContain("bg-green-300");
    expect(email.className).toContain("bg-red-300");
    for (const b of [wa, email]) expect(b.firstElementChild!.className).toContain("bg-white");
    expect((await box("whatsapp")).textContent).toBe("Auto WhatsApp: ONTest mode OFF: real customers");
    expect((await box("email")).textContent).toBe("Auto Email: ONTest mode OFF: real customers");
  });

  it("WhatsApp ON but paused says Paused; OFF never does", async () => {
    Object.assign(s.wa, { mode: "full_auto", effectiveMode: "full_auto", paused: true });
    await openPage();
    expect((await box("whatsapp")).textContent).toContain("ON · Paused");
    cleanup();
    Object.assign(s.wa, { mode: "review_first", effectiveMode: "review_first" });
    await openPage();
    expect((await box("whatsapp")).textContent).not.toContain("Paused");
  });

  it("WhatsApp ON asks first, warns about the test mode, then saves the shared setting; OFF needs no question", async () => {
    s.shadowReady = false;
    await openPage();
    fireEvent.click(await toggle("whatsapp"));
    const modal = await screen.findByTestId("fu-auto-modal");
    const warnings = (await within(modal).findAllByRole("alert")).map((a) => a.textContent);
    expect(warnings).toEqual([expect.stringContaining("The Shadow trial is not finished"), expect.stringContaining("Test mode is ON: only the 1 test contact gets messages.")]);
    const on = within(modal).getByRole("button", { name: "Turn ON anyway" }) as HTMLButtonElement;
    expect(on.disabled).toBe(true);
    expect(s.writes).toEqual([]);
    expect(modal.textContent).not.toContain("If you turn this OFF later"); // it is on Review first already
    fireEvent.click(within(modal).getByRole("checkbox"));
    fireEvent.click(on);
    await waitFor(() => expect(s.writes).toEqual([{ path: "/api/interested-leads/mode", json: { mode: "full_auto", confirmRisks: true, overrideShadow: true } }]));
    await waitFor(async () => expect((await toggle("whatsapp")).getAttribute("aria-checked")).toBe("true"));
    expect((await toggle("email")).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(await toggle("whatsapp"));
    await waitFor(() => expect(s.writes[1]).toEqual({ path: "/api/interested-leads/mode", json: { mode: "review_first" } }));
  });

  it("test mode OFF: the question of each switch warns that real customers get messages", async () => {
    s.wa.testMode = false;
    s.email.testMode = false;
    await openPage();
    for (const c of ["whatsapp", "email"] as const) {
      fireEvent.click(await toggle(c));
      const modal = await screen.findByTestId("fu-auto-modal");
      expect((await within(modal).findByRole("alert")).textContent).toContain("Test mode is OFF: real customers will get messages.");
      fireEvent.click(within(modal).getByRole("button", { name: "Cancel" }));
    }
    expect(s.writes).toEqual([]);
  });

  it.each([["shadow", "Shadow"], ["off", "Off"]])("WhatsApp ON from %s says that OFF later goes to Review first", async (mode, name) => {
    Object.assign(s.wa, { mode, effectiveMode: mode });
    await openPage();
    expect((await toggle("whatsapp")).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(await toggle("whatsapp"));
    expect(await screen.findByText(`The mode is ${name} now. If you turn this OFF later, it goes to Review first, not back to ${name}.`)).toBeTruthy();
  });

  it("Email ON and OFF: its own setting; cancelling the question changes nothing", async () => {
    await openPage();
    fireEvent.click(await toggle("email"));
    let modal = await screen.findByTestId("fu-auto-modal");
    expect(within(modal).getByRole("alert").textContent).toContain("Test mode is ON: only the 1 test contact gets messages.");
    fireEvent.click(within(modal).getByRole("button", { name: "Cancel" }));
    expect(s.writes).toEqual([]);
    fireEvent.click(await toggle("email"));
    modal = await screen.findByTestId("fu-auto-modal");
    fireEvent.click(within(modal).getByRole("checkbox"));
    fireEvent.click(within(modal).getByRole("button", { name: "Turn ON" }));
    await waitFor(() => expect(s.writes).toEqual([{ path: "/api/email-followups/auto", json: { enabled: true, confirmRisks: true } }]));
    await waitFor(async () => expect((await toggle("email")).getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(await toggle("email"));
    await waitFor(() => expect(s.writes[1]).toEqual({ path: "/api/email-followups/auto", json: { enabled: false } }));
  });

  it("editors see the state but can't change it; without the server flag WhatsApp can't be turned on", async () => {
    s.role = "EDITOR";
    await openPage();
    for (const c of ["whatsapp", "email"] as const) {
      expect((await toggle(c)).disabled).toBe(true);
      expect((await box(c)).title).toBe("Only an admin can change this. Applies to all call languages");
      fireEvent.click(await toggle(c));
    }
    expect(screen.queryByTestId("fu-auto-modal")).toBeNull();
    expect(s.writes).toEqual([]);
    cleanup();
    Object.assign(s, { role: "ADMIN" });
    s.wa.fullAutoAvailable = false;
    await openPage();
    expect((await toggle("whatsapp")).disabled).toBe(true);
    expect((await toggle("email")).disabled).toBe(false);
  });

  it.each(["ta", "hi", "te", "kn", "ml"])("%s: the switches, the notes and the question are translated", async (code) => {
    const auto = (l: string) => JSON.parse(readFileSync(resolve(__dirname, `../src/i18n/locales/${l}.json`), "utf8")).followups.auto;
    const [own, en] = [auto(code), auto("en")];
    expect(Object.keys(own).sort()).toEqual(Object.keys(en).sort());
    await showLanguage(code);
    await openPage();
    expect((await box("whatsapp")).textContent).toBe(`${own.whatsapp}: ${own.off}${own.testModeOn}`);
    expect((await box("email")).title).toBe(own.allLanguages);
    fireEvent.click(await toggle("email"));
    const modal = await screen.findByTestId("fu-auto-modal");
    expect(modal.textContent).toContain(own.body);
    expect(modal.textContent).toContain(own.testOn_one.replace("{count}", "1"));
    for (const k of ["{from}", "{to}"]) expect(own.offLater).toContain(k);
    for (const k of ["body", "confirm", "testOff", "noIndustry", "allLanguages", "offLater", "email"]) expect(own[k], k).not.toBe(en[k]);
  });
});

describe("the Call detail", () => {
  it("has no switches and no \"all customers\" text, but keeps Add follow-up with its note", async () => {
    await openDetail();
    expect(screen.getAllByRole("switch")).toHaveLength(2); // the page's own two
    const detail = screen.getByRole("button", { name: "Add follow-up" }).closest("section")!;
    expect(within(detail).queryByRole("switch")).toBeNull();
    expect(detail.textContent).not.toMatch(/Auto WhatsApp|Auto Email|Applies to all/);
    expect(within(detail).getByText(/“Add follow-up” only: it is not sent until approved/)).toBeTruthy();
    expect(screen.queryByText(/^Nothing is sent until approved/)).toBeNull();
  });

  it("the Timeline names the automatic results, sent or not, with the template or the reason", async () => {
    const at = "2026-12-17T10:00:00Z";
    s.timeline = [
      { at, type: "auto_whatsapp_sent", stage: null, detail: "Doctor template · delivered", actor: null },
      { at, type: "auto_email_not_sent", stage: null, detail: "No email address is saved for this customer.", actor: null },
      { at, type: "auto_whatsapp_queued", stage: null, detail: "Generic template", actor: null },
    ];
    await openDetail();
    const entry = (label: string) => screen.getByText(label).closest("li")!.textContent;
    expect(entry("WhatsApp sent automatically")).toContain("Doctor template · delivered");
    expect(entry("Email not sent automatically")).toContain("No email address is saved for this customer.");
    expect(entry("WhatsApp queued automatically")).toContain("Generic template");
  });

  it("Already received: the badge with the last message that arrived, and the note on the Timeline", async () => {
    const m = { channel: "whatsapp", kind: "template", template: "Menu", by: "person" };
    s.earlier = [{ id: "c-1", received: true, lastAt: "2026-11-10T06:00:00Z", blocked: false, messages: [{ ...m, at: "2026-11-12T06:00:00Z", status: "failed" }, { ...m, at: "2026-11-10T06:00:00Z", status: "read" }] }];
    s.timeline = [{ at: "2026-12-17T10:00:00Z", type: "auto_whatsapp_sent", stage: null, detail: "Doctor template", actor: null, earlier: "2026-11-10T06:00:00Z" }];
    await openDetail();
    expect((await screen.findByTestId("fu-received")).textContent).toContain("Already received · 10 Nov");
    expect(screen.getByText("WhatsApp sent automatically").closest("li")!.textContent).toContain("Already received an earlier message (10 Nov, ");
  });

  it("no earlier message: no badge", async () => {
    await openDetail();
    expect(screen.queryByTestId("fu-received")).toBeNull();
  });

  it("the Timeline says the default message was used and why, also when it failed, in the reader's language", async () => {
    const at = "2026-12-17T10:00:00Z";
    s.timeline = [
      { at, type: "auto_whatsapp_sent", stage: null, detail: "delivered", actor: null, defaultUsed: "missing" },
      { at, type: "auto_email_not_sent", stage: null, detail: "The mail server refused it", actor: null, defaultUsed: "unclear" },
      { at, type: "auto_whatsapp_queued", stage: null, detail: "Doctor template", actor: null, defaultUsed: null },
    ];
    await openDetail();
    const entry = (label: string) => screen.getByText(label).closest("li")!.textContent;
    expect(entry("WhatsApp sent automatically")).toContain("Default message, industry template missingdelivered");
    expect(entry("Email not sent automatically")).toContain("Default message, industry unclearThe mail server refused it");
    expect(entry("WhatsApp queued automatically")).not.toContain("Default message");
    cleanup();
    await showLanguage("ta");
    await openDetail();
    expect(entry("WhatsApp sent automatically")).toContain("இயல்புச் செய்தி, தொழில் வகை வார்ப்புரு இல்லை");
  });

  it("the Timeline says which switch is off, under the lead's own problem when there is one", async () => {
    const at = "2026-12-17T10:00:00Z";
    const own = "No clear WhatsApp consent on the call";
    s.timeline = [
      { at, type: "auto_whatsapp_not_sent", stage: null, detail: own, actor: null, skip: { code: "industry_off", industry: "Restaurant" } },
      { at, type: "auto_email_not_sent", stage: null, detail: null, actor: null, skip: { code: "auto_off", industry: null } },
    ];
    await openDetail();
    const lines = (label: string) => [...screen.getByText(label).closest("li")!.querySelectorAll("div.text-xs")].map((d) => d.textContent);
    expect(lines("WhatsApp not sent automatically")).toEqual([own, "Restaurant auto-send is OFF"]);
    expect(lines("Email not sent automatically")).toEqual(["Auto Email is OFF"]);
    cleanup();
    s.timeline = [{ at, type: "auto_email_not_sent", stage: null, detail: null, actor: null, skip: { code: "test_mode", industry: null } }];
    await showLanguage("hi");
    await openDetail();
    expect(lines("Email not sent automatically")).toEqual(["टेस्ट मोड: यह पता अनुमति सूची में नहीं है"]);
  });
});

describe("the shared Switch", () => {
  it("without a colour it looks as before: the app's accent ON, the line colour OFF", () => {
    const { rerender } = render(<Switch on label="x" onChange={() => undefined} />);
    expect(screen.getByRole("switch").className).toContain("bg-gradient-accent shadow-[0_2px_8px_rgba(0,194,255,0.3)]");
    rerender(<Switch on={false} label="x" onChange={() => undefined} />);
    expect(screen.getByRole("switch").className).toContain("bg-line-strong");
    expect(screen.getByRole("switch").className).not.toContain("gray");
  });
});
