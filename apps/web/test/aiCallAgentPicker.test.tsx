import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AiCallLanguage } from "@dispatch/shared";
import { AiCallModal } from "../src/components/AiCallModal";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { AiCallLanguageProvider } from "../src/lib/aiCallLanguage";
import type { AiCallsConfig } from "../src/lib/aiCalls";

// HIDE_TAMIL_CALL_FLOWS (2026-11-28): the Start AI Calls window's flow picker becomes a picker of published Autonomous
// AI Agents on the Tamil page; off, or any other language, it lists every published flow exactly as before. fetch is
// stubbed: nothing reaches the API, a voice backend or a phone.

const published = { version: 3, publishedAt: "2026-11-28T00:00:00Z" };
const FLOWS = [
  { id: "f_script", name: "Tamil script", base: "nila", language: "ta", published, draft: null, managedBy: null },
  { id: "f_agent", name: "Agent flow", base: "executive", language: "ta", published, draft: null, managedBy: { agentId: "a1", agentName: "Kayal", autonomous: true } },
  { id: "f_guided", name: "Guided agent's old flow", base: "executive", language: "ta", published, draft: null, managedBy: { agentId: "a2", agentName: "Old guided", autonomous: false } },
];
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.startsWith("/api/call-flows")) return json({ items: FLOWS });
      if (url.includes("/callable")) return json({ items: [{ id: "c1", customerName: "Kumar", gender: "male", followUpDetail: null, phone: "+919876500001" }] });
      if (url.includes("/runs")) return json({ items: [] });
      return json({ items: [] });
    }),
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const config = (hideTamilCallFlows: boolean): AiCallsConfig => ({
  enabled: true, configured: true, canStart: true, maxPerRun: 10, minGapSec: 10, defaultGapSec: 30, defaultCountryCode: "91",
  flowEditor: true, hideTamilCallFlows, testCallNumbers: [],
});

function modal(language: AiCallLanguage, hide: boolean) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <ConfirmProvider>
          <AiCallLanguageProvider language={language}>
            <AiCallModal open onClose={() => {}} config={config(hide)} preselectedCustomerIds={["c1"]} />
          </AiCallLanguageProvider>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const options = (name: string) =>
  [...(screen.getByRole("combobox", { name }) as HTMLSelectElement).options].filter((o) => !o.disabled).map((o) => o.textContent);

describe("Start AI Calls: the Tamil agent picker (HIDE_TAMIL_CALL_FLOWS)", () => {
  it("on, Tamil: only published Autonomous agents, by agent name", async () => {
    modal("ta", true);
    await waitFor(() => expect(options("AI Agent")).toEqual(["Kayal — v3"]));
    expect(screen.queryByRole("combobox", { name: "Call flow" })).toBeNull();
  });

  it("off, Tamil: every published flow, as before", async () => {
    modal("ta", false);
    await waitFor(() => expect(options("Call flow")).toEqual(["Tamil script — v3", "Agent flow — v3", "Guided agent's old flow — v3"]));
  });
});
