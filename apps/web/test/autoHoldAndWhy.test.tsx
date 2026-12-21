import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { App } from "../src/App";
import { AiCallCustomersPanel } from "../src/components/AiCallCustomersPanel";
import { ConfirmProvider } from "../src/components/confirm";
import { whyText } from "../src/components/followups/Hold";
import { autoSkipText } from "../src/components/followups/leads";
import { FullAutoPanel } from "../src/components/interestedLeads/FullAutoPanel";
import { ToastProvider } from "../src/components/toast";
import { showLanguage } from "../src/i18n";
import en from "../src/i18n/locales/en.json";
import { AiCallLanguageProvider } from "../src/lib/aiCallLanguage";
import type { AiCallsConfig } from "../src/lib/aiCalls";
import type { HoldCode, Settings, WhyNot } from "../src/lib/interestedLeads";
// The API's own lists: every code it can send must have a text here.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Automatic sending that does not go out is visible: the hold banner (WhatsApp and Email follow-ups, Settings → Full auto,
// next to the switch), the same reason in the row and the Timeline, and "Not sent because: …" in the lead drawer and the
// Call detail. In all six languages. lib/api is mocked: nothing reaches the API.

const HOURS = { startTime: "09:00", endTime: "21:00", timezone: "Asia/Kolkata" };
const AT = "2026-12-21T05:00:00.000Z";
const LANGS = [{ code: "en", name: "English" }, { code: "ta", name: "Tamil" }];
const s = vi.hoisted(() => ({ hold: null as unknown, emailHold: null as unknown, paused: false, why: null as any, whyFails: false, skip: null as unknown, calls: [] as unknown[], timeline: [] as unknown[], asked: [] as string[], writes: [] as string[] }));

const hold = (code: HoldCode, o: Record<string, unknown> = {}) => ({ code, detail: null, since: AT, resume: ["quality_yellow", "quality_red", "opt_out_rate", "failures", "template_lost", "paused", "email_failures"].includes(code), ...o });
const why = (code: string, fix: WhyNot["fix"], o: Partial<WhyNot> = {}): WhyNot => ({ code, text: `API text ${code}`, fix, detail: null, industry: null, stage: null, hold: null, at: null, ...o });
const lead = () => ({
  id: "l-1", callLogId: "log-1", customerName: "Ravi", phone: "+919876500001", waPhone: "919876500001", language: "en", callDate: AT, createdAt: AT, callOutcome: "interested",
  status: "new", reason: null, interested: true, whatsappConsent: true, confidence: 0.9, field: "Restaurant", topic: null, snippet: null, analysisError: null,
  consent: { lines: ["Customer: yes"], callId: "c1", at: AT, savedAt: null, source: "ai", byEmail: null }, templateId: null, templateName: null, mappedTemplateId: null, mappedTemplateName: null,
  sentVia: null, sendAttempts: 0, canRetry: true, sentAt: null, result: null, qualifiedAt: null, qualifiedBy: null, contact: { id: null, result: null, note: null, at: null }, wrongLead: null, suppressed: null,
  sentBy: null, sentByAt: null, autoSkip: s.skip,
});
const customer = { id: "c-1", customerName: "Asha", gender: "female", phone: "+919876543210", businessName: null, followUpDetail: null, email: null, whatsappOptIn: true, stage: "INTERESTED", needsReview: false, doNotCall: false, doNotCallSetIn: null, language: "en", archivedAt: null, archiveReason: null, deletedAt: null, createdAt: AT, lastInsight: null };
const callLog = (id: string, status: string) => ({ id, runId: "r", status, outcome: status === "COMPLETED" ? "interested" : null, summary: null, transcript: null, error: null, durationSec: 40, startedAt: AT, endedAt: AT, createdAt: AT });

vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: "ADMIN", email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string, opts: { method?: string } = {}) => {
      if (path === "/api/earlier-messages") return { items: [] };
      if ((opts.method ?? "GET") !== "GET") {
        s.writes.push(path);
        return {};
      }
      const p = path.split("?")[0]!;
      if (p === "/api/interested-leads/why") {
        s.asked.push(path);
        if (s.whyFails) throw new real.ApiError(404, "Not found");
        return s.why;
      }
      if (p === "/api/settings/sidebar") return { hiddenItems: [] };
      if (p === "/api/branding") return { labels: { appName: "App" }, customized: [] };
      if (p === "/api/ai-calls/config") return AI_CONFIG;
      if (p === "/api/interested-leads/config")
        return { mode: "full_auto", effectiveMode: "full_auto", fullAutoAvailable: true, hasLeads: true, canEdit: true, canFlag: true, languages: LANGS, decisions: [], paused: s.paused, hold: s.hold, testMode: false, autoIndustries: 1, sendingHours: HOURS };
      if (p === "/api/email-followups/config")
        return { canEdit: true, autoEnabled: true, autoFromAt: AT, dailyCap: 20, sentToday: 0, testMode: false, testAllowlist: [], industriesOn: 1, genericLanguages: [], reading: true, sendingHours: HOURS, hold: s.emailHold };
      if (p === "/api/interested-leads/leads") return { total: 1, items: [lead()] };
      if (p === "/api/email-followups/leads")
        return { total: 1, manualCheck: 0, items: [{ lead: lead(), email: { status: "new", reason: null, autoSkip: s.skip, address: "a@example.com", addressTyped: false, templateName: null, generic: false, sentVia: null, scheduledAt: null, scheduledByEmail: null, sentByEmail: null, sentAt: null, result: null } }] };
      if (p.endsWith("/transcript")) return { lines: [] };
      if (p === "/api/ai-call-customers/c-1") return { customer, noAnswerMax: 0, calls: s.calls, followups: [], timeline: s.timeline };
      if (p === "/api/ai-call-customers") return { items: [customer], total: 1, page: 1, pageSize: 25, noAnswerMax: 0 };
      if (p === "/api/hard-stop/config") return { enabled: false };
      return { total: 0, items: [] };
    }),
  };
});
const AI_CONFIG: AiCallsConfig = {
  enabled: true, configured: true, canStart: true, maxPerRun: 10, minGapSec: 10, defaultGapSec: 30, defaultCountryCode: "91", flowEditor: false, testCallNumbers: [],
  languages: LANGS.map((l) => ({ ...l, configured: true, enabled: true })),
};

const show = (ui: React.ReactElement, path = "/") =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
const page = (path: string) => show(<App />, path);
const contacts = () => show(<AiCallLanguageProvider language="en"><AiCallCustomersPanel config={AI_CONFIG} /></AiCallLanguageProvider>);
const openDetail = async () => {
  contacts();
  fireEvent.click(await screen.findByText("Asha"));
  await screen.findByText("Call detail — Asha");
};

beforeEach(() => {
  Object.assign(s, { hold: null, emailHold: null, paused: false, why: { callLogId: "log-1", leadId: "l-1", whatsapp: null, email: null }, whyFails: false, skip: null, calls: [], timeline: [], asked: [], writes: [] });
});
afterEach(async () => {
  cleanup();
  expect(s.writes).toEqual([]); // looking changes nothing
  await showLanguage("en");
});

describe("the hold banner", () => {
  it.each(["YELLOW", "RED"])("%s: on the WhatsApp page, with what an admin must do", async (rating) => {
    Object.assign(s, { paused: true, hold: hold(`quality_${rating.toLowerCase()}` as HoldCode) });
    page("/whatsapp-followups");
    const banner = await screen.findByTestId("il-paused-banner");
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.textContent).toBe(`Auto sending is held: Meta quality rating is ${rating}. When the rating is GREEN again, an admin must press Resume in Settings → Full auto.`);
    expect(screen.getByTestId("auto-held-whatsapp").textContent).toContain("Held");
    expect(screen.getByTestId("auto-held-whatsapp").title).toBe(`Auto sending is held: Meta quality rating is ${rating}`);
  });

  it("unreadable: another banner, with Meta's short reason", async () => {
    s.hold = hold("quality_unreadable", { detail: "Meta 401 (#190): token expired" });
    page("/whatsapp-followups");
    expect((await screen.findByTestId("auto-hold")).textContent).toBe(
      "Auto sending is held: the Meta quality rating could not be read (Meta 401 (#190): token expired). Check the WhatsApp token and permissions. It goes on by itself when Meta answers.",
    );
    expect(screen.queryByTestId("il-paused-banner")).toBeNull();
  });

  it("GREEN: no banner and nothing beside the switch; an older API that only says paused keeps its old banner", async () => {
    page("/whatsapp-followups");
    await screen.findByTestId("fu-auto");
    expect(screen.queryByTestId("auto-hold")).toBeNull();
    expect(screen.queryByTestId("auto-held-whatsapp")).toBeNull();
    cleanup();
    Object.assign(s, { paused: true, hold: undefined });
    page("/whatsapp-followups");
    expect((await screen.findByTestId("il-paused-banner")).textContent).toContain("Full auto is PAUSED");
  });

  it("Email page: the hours, OFF by itself; the normal gap has no banner", async () => {
    s.emailHold = hold("hours");
    page("/email-followups");
    const note = await screen.findByTestId("auto-hold");
    expect(note.getAttribute("role")).toBe("note");
    expect(note.textContent).toContain("Waiting for the sending hours. It goes when the sending hours open");
    cleanup();
    s.emailHold = hold("email_failures");
    page("/email-followups");
    expect((await screen.findByTestId("auto-hold")).textContent).toContain("Auto Email turned itself OFF: the last emails all failed. Check the email settings, then turn Auto Email ON again.");
    cleanup();
    s.emailHold = hold("gap");
    page("/email-followups");
    await screen.findByTestId("fu-auto");
    expect(screen.queryByTestId("auto-hold")).toBeNull();
    expect(screen.queryByTestId("auto-held-email")).toBeNull();
  });

  it("next to the switches on the Voicecall Contact page", async () => {
    Object.assign(s, { paused: true, hold: hold("quality_yellow"), emailHold: hold("cap") });
    contacts();
    expect((await screen.findByTestId("auto-held-whatsapp")).textContent).toBe("Auto sending is held: Meta quality rating is YELLOW");
    expect((await screen.findByTestId("auto-held-email")).textContent).toBe("Today's limit is reached");
  });

  it("Settings → Full auto: the held template, too many opt-outs and repeated failures say what to do", async () => {
    for (const code of ["template_lost", "opt_out_rate", "failures"] as const) {
      const settings = { mode: "full_auto", testMode: false, testAllowlist: [], autoDailyCap: 20, paused: { at: AT, reason: "why", byEmail: null }, hold: hold(code, { detail: "why" }) } as unknown as Settings;
      show(<FullAutoPanel s={settings} />);
      const text = screen.getByTestId("auto-hold").textContent!;
      expect(text).toContain(`${en.followups.hold.text[code]} (why).`);
      expect(text).toContain("Fix the cause, then an admin must press Resume in Settings → Full auto.");
      expect(within(screen.getByTestId("il-paused")).getByRole("button", { name: "Resume" })).toBeTruthy();
      cleanup();
    }
  });
});

describe("the row and the Timeline", () => {
  it("a waiting lead says the same reason in its row", async () => {
    s.skip = { code: "held", hold: "quality_yellow", industry: null };
    page("/whatsapp-followups");
    expect((await screen.findAllByText("Auto sending is held: Meta quality rating is YELLOW")).length).toBeGreaterThan(0);
  });

  it("the Timeline: held (WhatsApp, Email) and the late result", async () => {
    const entry = (type: string, o = {}) => ({ at: AT, type, stage: null, detail: null, actor: null, ...o });
    s.timeline = [
      entry("auto_whatsapp_held", { skip: { code: "held", hold: "quality_unreadable", industry: null }, detail: "Meta 401" }),
      entry("auto_email_held", { skip: { code: "held", hold: "cap", industry: null } }),
      entry("auto_late_result"),
    ];
    await openDetail();
    for (const text of ["Automatic WhatsApp is held", "Meta 401", "Auto sending is held: the Meta quality rating could not be read", "Automatic email is held", "Today's limit is reached", "Result arrived after the first reading; read again"])
      expect(screen.getByText(text), text).toBeTruthy();
  });
});

describe("Not sent because", () => {
  it("the lead drawer: the reason and the setting that fixes it, once; the Email page asks for the email's own", async () => {
    s.skip = { code: "industry_off", industry: "Restaurant" };
    s.why.whatsapp = why("industry_off", "industry", { industry: "Restaurant" });
    s.why.email = why("no_address", "address");
    page("/whatsapp-followups");
    fireEvent.click(await screen.findByRole("button", { name: "Ravi" }));
    const drawer = await screen.findByRole("dialog");
    expect((await within(drawer).findByTestId("not-sent-because")).textContent).toBe("Not sent because: Restaurant auto-send is OFF. Turn Restaurant ON in Templates, or send this one by hand.");
    expect(within(drawer).queryByTestId("fu-auto-skip")).toBeNull();
    expect(s.asked[0]).toBe("/api/interested-leads/why?leadId=l-1");
    cleanup();
    page("/email-followups");
    fireEvent.click(await screen.findByRole("button", { name: "Ravi" }));
    expect((await within(await screen.findByRole("dialog")).findByTestId("not-sent-because")).textContent).toBe("Not sent because: No email address is saved. Add a valid email address, then send it.");
  });

  it("sent, or an API without it: no line, and the drawer is as before", async () => {
    page("/whatsapp-followups");
    fireEvent.click(await screen.findByRole("button", { name: "Ravi" }));
    await waitFor(() => expect(s.asked).toHaveLength(1));
    expect(screen.queryByTestId("not-sent-because")).toBeNull();
    cleanup();
    Object.assign(s, { whyFails: true, skip: { code: "industry_off", industry: "Restaurant" } });
    page("/whatsapp-followups");
    fireEvent.click(await screen.findByRole("button", { name: "Ravi" }));
    await waitFor(() => expect(s.asked).toHaveLength(2));
    expect(screen.queryByTestId("not-sent-because")).toBeNull();
    expect(within(screen.getByRole("dialog")).getByText("Restaurant auto-send is OFF")).toBeTruthy();
  });

  it("the Call detail: both channels, for the last call that ended", async () => {
    s.calls = [callLog("log-3", "CALLING"), callLog("log-2", "COMPLETED"), callLog("log-1", "COMPLETED")];
    s.why.whatsapp = why("reading_soon", "wait");
    s.why.email = why("held", "cap", { hold: "cap" });
    await openDetail();
    const line = await screen.findByTestId("not-sent-because");
    expect([...line.querySelectorAll("p")].map((p) => p.textContent)).toEqual([
      "WhatsApp: Not sent yet: The call is read about 2 minutes after it ends. Nothing to do: it goes on by itself.",
      "Email: Not sent because: Today's limit is reached. It goes tomorrow, or raise the daily limit in Settings.",
    ]);
    expect(s.asked).toEqual(["/api/interested-leads/why?callLogId=log-2"]);
  });

  const api = (f: string) => readFileSync(resolve(__dirname, "../../api/src/domain/interestedLeads", f), "utf8");
  const between = (text: string, a: string, b: string) => text.slice(text.indexOf(a), text.indexOf(b, text.indexOf(a)));
  const codes = (block: string) => [...block.matchAll(/^ {2}(\w+): /gm)].map((m) => m[1]!);
  const WHY = codes(between(api("whyNotSent.ts"), "const REASONS = {", "} as const"));
  const FIXES = codes(between(api("whyNotSent.ts"), "const FIX_TEXT = {", "} as const"));
  const HOLDS = [...between(api("holds.ts"), "export const HOLD_CODES = [", "] as const").matchAll(/"(\w+)"/g)].map((m) => m[1]!);

  it.each(["en", "ta", "hi", "te", "kn", "ml"])("every reason, fix and hold of the API has its own text in %s", async (language) => {
    expect([WHY.length, FIXES.length, HOLDS.length]).toEqual([65, 18, 13]);
    const english = [...WHY, ...FIXES, ...HOLDS].map((c) => c.replace(/_/g, " "));
    await showLanguage(language);
    const texts = [
      ...WHY.filter((c) => c !== "held").map((c) => whyText("whatsapp", why(c, "wait", { industry: "Restaurant", stage: "INTERESTED" })).reason),
      ...FIXES.map((f) => whyText("email", why("reading", f as WhyNot["fix"], { industry: "Restaurant", stage: "INTERESTED" })).fix),
      ...HOLDS.map((h) => whyText("email", why("held", "wait", { hold: h as HoldCode })).reason),
      ...HOLDS.map((h) => autoSkipText("whatsapp", { code: "held", hold: h as HoldCode, industry: null })),
    ];
    for (const text of texts) {
      expect(text).not.toMatch(/API text|[{}]|followups\./);
      expect(english).not.toContain(text);
      // The channel's name, a code name and the English button and rating names stay; the sentence itself is translated.
      if (language !== "en") expect(text).toMatch(/[\u0900-\u0D7F]{3}/);
    }
  });
});
