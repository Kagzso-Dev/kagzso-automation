import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18next from "i18next";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { labels, preferredLanguage, showLanguage, t } from "../src/i18n";
import { formatCount, formatShortDate, formatTime, languageName, relativeDay } from "../src/i18n/format";
import { directionOf, fontOf, ownName, UI_LANGUAGES } from "../src/i18n/languages";

// The app's display language (src/i18n): the files themselves, the fallback to English, dates and plurals, and the Call
// list (WhatsApp follow-ups) switched from the sidebar through the real routes, with lib/api mocked.

const now = new Date(2026, 11, 17, 15, 0).getTime();
const day = (daysAgo: number, h: number, m: number) => new Date(2026, 11, 17 - daysAgo, h, m).toISOString();
const lead = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  callLogId: `log-${id}`,
  customerName: id,
  phone: "+919876500001",
  waPhone: "919876500001",
  language: "en",
  callDate: day(0, 11, 5),
  createdAt: day(0, 11, 5),
  status: "new",
  reason: null,
  whatsappConsent: true,
  confidence: 0.9,
  field: "Restaurant",
  topic: "POS",
  snippet: "Yes, please send it",
  consent: { lines: ["Customer: yes"], callId: "c1", at: day(0, 11, 5), savedAt: null, source: "ai", byEmail: null },
  templateName: null,
  canRetry: true,
  sentAt: null,
  result: null,
  qualifiedAt: null,
  contact: { id: null, result: null, note: null, at: null },
  wrongLead: null,
  suppressed: null,
  businessName: null,
  sentBy: null,
  sentByAt: null,
  ...over,
});
const LEADS = [
  lead("Ravi Today", { contact: { id: "c", result: "created", note: null, at: day(0, 11, 6) } }),
  lead("Priya Recorded", { callDate: day(1, 20, 27), businessName: "Yesterday Salon", status: "failed", reason: "Meta 131049: not delivered", sentBy: "x@y.test", sentByAt: day(1, 21, 5) }),
  lead("Arun Sent", { callDate: day(2, 9, 12), status: "sent", result: "read", sentBy: "Full auto", sentByAt: day(2, 9, 30), templateName: "salon_offer_v2" }),
];

const s = vi.hoisted(() => ({ writes: [] as string[] }));
vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: "ADMIN", email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  const LANGS = [{ code: "en", name: "English" }, { code: "ta", name: "Tamil" }];
  return {
    ...real,
    api: vi.fn(async (path: string, opts: { method?: string } = {}) => {
      if (opts.method && opts.method !== "GET") s.writes.push(path);
      const p = path.split("?")[0]!;
      if (p === "/api/settings/sidebar") return { hiddenItems: [] };
      if (p === "/api/branding") return { labels: { appName: "App" }, customized: [] };
      if (p === "/api/ai-calls/config") return { enabled: true, configured: true, canStart: true, flowEditor: true, languages: LANGS.map((l) => ({ ...l, configured: true, enabled: true })) };
      if (p === "/api/ai-calls/recordings/status") return { items: { "log-Priya Recorded": "completed" } };
      if (p === "/api/interested-leads/config") return { mode: "shadow", effectiveMode: "shadow", fullAutoAvailable: false, hasLeads: true, canEdit: true, canFlag: true, languages: LANGS, decisions: [] };
      if (p === "/api/interested-leads/leads") return { total: LEADS.length, items: LEADS };
      if (p.endsWith("/transcript")) return { lines: [{ index: 0, speaker: "customer", text: "Customer: Recorded yesterday" }] };
      if (p === "/api/interested-leads/auto" || p === "/api/interested-leads/opt-outs") return { total: 3, items: [] };
      throw new real.ApiError(404, `unexpected API call: ${path}`);
    }),
  };
});

const open = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={["/whatsapp-followups"]}>
            <App />
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
const rowOf = async (name: string) => (await screen.findByRole("button", { name })).closest("tr")!;
const switcher = () => document.querySelector<HTMLSelectElement>(".ui-language-select")!;
const browser = (...langs: string[]) => vi.spyOn(navigator, "languages", "get").mockReturnValue(langs);

beforeEach(async () => {
  vi.useFakeTimers({ now, toFake: ["Date"] });
  localStorage.clear();
  s.writes = [];
  await showLanguage("en");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/* ================================================================== the files */

const DIR = resolve(__dirname, "../src/i18n/locales");
type Texts = Record<string, string>;
const flat = (o: object, at = ""): [string, string][] => Object.entries(o).flatMap(([k, v]) => (typeof v === "object" ? flat(v, `${at}${k}.`) : [[at + k, v] as [string, string]]));
const read = (file: string): Texts => Object.fromEntries(flat(JSON.parse(readFileSync(resolve(DIR, file), "utf8"))));
const places = (text: string) => [...text.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort();
const en = read("en.json");
/** English alone needs "an English AI call". */
const ENGLISH_ONLY = ["leads.subtitle_an"];
/**
 * Still to translate: these show in English in every language. Take a line out once the five files have it.
 * A new English text that is neither translated nor listed here fails the test, so none is forgotten.
 */
const TO_TRANSLATE = [/^followups\.(?!auto\.|default\.)/, /^emailFollowups\./, /^status\.scheduled$/, /^sendDialog\.matchedBy\.person$/, /^leads\.column\.(industry|comments)$/];

describe("the language files", () => {
  it("one file = one language, named in its own script, with its font and direction", () => {
    expect([...UI_LANGUAGES].sort()).toEqual(readdirSync(DIR).map((f) => f.replace(".json", "")).sort());
    expect(UI_LANGUAGES.slice(0, 6)).toEqual(["en", "ta", "hi", "te", "kn", "ml"]);
    expect(UI_LANGUAGES.slice(0, 6).map(ownName)).toEqual(["English", "தமிழ்", "हिन्दी", "తెలుగు", "ಕನ್ನಡ", "മലയാളം"]);
    expect(UI_LANGUAGES.slice(0, 6).map(fontOf)).toEqual([undefined, "Noto Sans Tamil", "Noto Sans Devanagari", "Noto Sans Telugu", "Noto Sans Kannada", "Noto Sans Malayalam"]);
    expect([directionOf("ta"), directionOf("ur"), directionOf("ar")]).toEqual(["ltr", "rtl", "rtl"]);
  });

  it.each(readdirSync(DIR).filter((f) => f !== "en.json"))("%s: every text (but the ones still to translate), none empty, the same {placeholders} as English", (file) => {
    const texts = read(file);
    expect(Object.keys(en).filter((k) => !(k in texts) && !ENGLISH_ONLY.includes(k) && !TO_TRANSLATE.some((x) => x.test(k)))).toEqual([]);
    expect(Object.keys(texts).filter((k) => !texts[k]!.trim())).toEqual([]);
    expect(Object.keys(texts).filter((k) => k in en && places(texts[k]!).join() !== places(en[k]!).join())).toEqual([]);
  });
});

/* ================================================================== fallback, dates, numbers */

describe("texts, dates and numbers", () => {
  it("a missing or empty translation shows English; an unknown key shows words, never the key", async () => {
    await showLanguage("ta");
    expect(t("call.recorded")).toBe("பதிவானது");
    const own = i18next.getResource("ta", "translation", "call.recorded");
    try {
      i18next.addResource("ta", "translation", "call.recorded", "");
      expect(t("call.recorded")).toBe("Recorded");
      i18next.addResource("ta", "translation", "call.recorded", undefined as unknown as string);
      expect(t("call.recorded")).toBe("Recorded");
    } finally {
      i18next.addResource("ta", "translation", "call.recorded", own);
    }
    expect(t("status.brand_new_status" as never)).toBe("brand new status");
  });

  it("days, times and dates follow the language", async () => {
    const at = day(1, 20, 27);
    const look = () => [relativeDay(0), relativeDay(-1), formatShortDate(at)];
    expect([...look(), formatTime(at)]).toEqual(["Today", "Yesterday", "16 Dec", "8:27 pm"]);
    await showLanguage("ta");
    expect(look().slice(0, 2)).toEqual(["இன்று", "நேற்று"]);
    expect(formatShortDate(at)).toMatch(/டிச/);
    expect(formatTime(at)).toMatch(/8:27/);
    await showLanguage("hi");
    expect(look()).toEqual(["आज", "कल", "16 दिस॰"]);
    // Another year's date says so in every language.
    expect(formatShortDate(new Date(2025, 11, 2))).toMatch(/2025/);
  });

  it("plurals and numbers: each language's own rules; English counts look as before", async () => {
    const title = (count: number) => t("remove.bulkTitle", { count });
    expect([title(1), title(2), title(0)]).toEqual(["Delete 1 selected lead?", "Delete 2 selected leads?", "Delete 0 selected leads?"]);
    expect(formatCount(123456)).toBe("123456");
    const hi = read("hi.json");
    await showLanguage("hi");
    // Hindi's "one" form is also used for 0.
    expect([title(0), title(1), title(2)]).toEqual([hi["remove.bulkTitle_one"]!.replace("{count}", "0"), hi["remove.bulkTitle_one"]!.replace("{count}", "1"), hi["remove.bulkTitle_other"]!.replace("{count}", "2")]);
    expect(formatCount(123456)).toBe("1,23,456");
  });

  it("label lists follow the language too; a language's name is translated, its English name stays the app's", async () => {
    const status = labels("status", ["failed"]);
    expect([status.failed, languageName("ta", "Tamil")]).toEqual(["Failed", "Tamil"]);
    await showLanguage("ta");
    expect([status.failed, languageName("ta", "Tamil")]).toEqual(["தோல்வி", "தமிழ்"]);
  });
});

/* ================================================================== which language */

describe("the language at the start", () => {
  it("the browser's first language the app has, else English; a saved choice wins", () => {
    browser("fr-FR", "hi-IN", "en-US");
    expect(preferredLanguage()).toBe("hi");
    browser("fr-FR");
    expect(preferredLanguage()).toBe("en");
    localStorage.setItem("dispatch:ui-language", "ml");
    expect(preferredLanguage()).toBe("ml");
    localStorage.setItem("dispatch:ui-language", "xx"); // a language that was removed
    expect(preferredLanguage()).toBe("en");
  });
});

/* ================================================================== the Call list */

describe("the Call list", () => {
  it("switches at once, without a reload, saves the choice, and sends nothing to the server", async () => {
    open();
    const row = await rowOf("Priya Recorded");
    expect(within(row).getByText("Yesterday")).toBeTruthy();
    expect(within(row).getByText("8:27 pm")).toBeTruthy();
    expect(await within(row).findByText("Recorded")).toBeTruthy();
    expect([...switcher().options].map((o) => o.text)).toEqual(["English", "தமிழ்", "हिन्दी", "తెలుగు", "ಕನ್ನಡ", "മലയാളം"]);

    fireEvent.change(switcher(), { target: { value: "ta" } });
    await waitFor(() => expect(within(row).getByText("நேற்று")).toBeTruthy());
    expect(row.isConnected).toBe(true); // the same row, redrawn: no reload
    expect(within(row).getByText("பதிவானது")).toBeTruthy();
    expect(within(row).queryByText("Recorded")).toBeNull();
    expect(document.documentElement.lang).toBe("ta");
    await waitFor(() => expect(localStorage.getItem("dispatch:ui-language")).toBe("ta"));

    fireEvent.change(switcher(), { target: { value: "en" } });
    await waitFor(() => expect(within(row).getByText("Yesterday")).toBeTruthy());
    expect(s.writes).toEqual([]);
  });

  it.each(["ta", "hi", "te", "kn", "ml"])("%s: headings, statuses and buttons translated; names, numbers, businesses, templates and messages as they are", async (code) => {
    await showLanguage(code);
    const texts = read(`${code}.json`);
    open();
    const row = await rowOf("Priya Recorded");
    const heads = screen.getAllByRole("columnheader").map((h) => h.textContent);
    expect(heads).toEqual(expect.arrayContaining(["contact", "business", "language", "call", "interest", "status", "sentBy", "actions"].map((k) => texts[`leads.column.${k}`])));
    expect(within(row).getByText(texts["action.retryWhatsApp"]!)).toBeTruthy();
    expect(within(row).getByText(texts["status.failedCode"]!.replace("{code}", "131049"))).toBeTruthy();
    for (const data of ["Priya Recorded", "Yesterday Salon", "+919876500001", "Restaurant · POS", "x@y.test", "“Yes, please send it”"]) expect(within(row).getByText(data)).toBeTruthy();
    const sent = await rowOf("Arun Sent");
    expect(within(sent).getByText("salon_offer_v2")).toBeTruthy();
    expect(within(sent).getByText(texts["mode.full_auto"]!)).toBeTruthy(); // the API's "Full auto", as a label
    // No raw key anywhere on the page ("leads.column.call").
    expect(document.body.textContent).not.toMatch(/\b(leads|status|call|filter|action|nav|shell|consent|lead)\.[a-z][A-Za-z_.]+/);
    expect(document.body.textContent).not.toMatch(/\{\w+\}/);
  });

  it.each(["ta", "hi"])("%s: long texts wrap or shrink: no fixed box around them", async (code) => {
    await showLanguage(code);
    open();
    const row = await rowOf("Arun Sent");
    const pill = within(row).getByText(read(`${code}.json`)["status.sentAutomatically"]!);
    expect(pill.classList.contains("fu-pill")).toBe(true);
    for (const button of row.querySelectorAll("button.fu-btn")) expect(button.className).not.toMatch(/(^|\s)!?w-/);
    const css = readFileSync(resolve(__dirname, "../src/i18n/i18n.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = (selector: string) => css.match(new RegExp(`html:not\\(:lang\\(en\\)\\) ${selector.replace(".", "\\.")} \\{([^}]*)\\}`))?.[1] ?? "";
    for (const selector of [".fu-pill", ".fu-btn"]) {
      expect(rule(selector)).toMatch(/height: auto/);
      expect(rule(selector)).toMatch(/white-space: normal/);
    }
    // Every rule here that isn't the switcher's own leaves English alone.
    const selectors = [...css.matchAll(/([^{}]+)\{/g)].map((m) => m[1]!.trim()).filter((x) => !x.startsWith("@"));
    expect(selectors.filter((x) => !x.startsWith("html:not(:lang(en))") && !x.startsWith(".ui-language-"))).toEqual([]);
  });

  it("the transcript stays in the customer's own words", async () => {
    await showLanguage("ta");
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Priya Recorded" }));
    expect(await screen.findByText("Recorded yesterday")).toBeTruthy();
  });

  it("a language that can't be downloaded: the page stays as it is and says so", async () => {
    open();
    await rowOf("Ravi Today");
    const bundle = i18next.getResourceBundle("kn", "translation");
    i18next.removeResourceBundle("kn", "translation");
    const spy = vi.spyOn(i18next, "addResourceBundle").mockImplementation(() => {
      throw new Error("offline");
    });
    fireEvent.change(switcher(), { target: { value: "kn" } });
    expect((await screen.findByRole("alert")).textContent).toBe(en["language.failed"]);
    expect(document.documentElement.lang).toBe("en");
    expect(localStorage.getItem("dispatch:ui-language")).toBeNull();
    spy.mockRestore();
    if (bundle) i18next.addResourceBundle("kn", "translation", bundle);
  });
});
