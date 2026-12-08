import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { ContactStatsBar } from "../src/components/ContactStatsBar";

// The Contacts pages' stats bar. lib/api is mocked: GET /api/contacts/stats?channel=… answers from `state`.

const state = vi.hoisted(() => ({ body: null as unknown, fail: false, calls: [] as string[] }));

vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  api: vi.fn(async (path: string) => {
    if (path.startsWith("/api/contacts/stats")) {
      state.calls.push(path);
      if (state.fail) throw new Error("boom");
      return state.body;
    }
    return {};
  }),
}));

afterEach(() => {
  cleanup();
  state.body = null;
  state.fail = false;
  state.calls = [];
});

function wrap(node: ReactNode, qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return <QueryClientProvider client={qc}>{node}</QueryClientProvider>;
}

const STATS = {
  channel: "whatsapp",
  total: 702,
  pending: 652,
  sentToday: 7,
  scheduledSentToday: 2,
  timezone: "Asia/Kolkata",
  nextRun: { state: "none", at: null, endsAt: null },
};

describe("ContactStatsBar", () => {
  it("asks for its own channel and shows the four cards", async () => {
    state.body = STATS;
    render(wrap(<ContactStatsBar channel="whatsapp" listKey="whatsapp-contacts" />));
    expect(await screen.findByText("702")).toBeTruthy();
    expect(screen.getByText("652")).toBeTruthy();
    expect(screen.getByText("2 by the schedule · IST day")).toBeTruthy();
    expect(screen.getByText("Save a schedule first")).toBeTruthy();
    expect(state.calls).toEqual(["/api/contacts/stats?channel=whatsapp"]);
  });

  it("calls: the language is part of the channel", async () => {
    state.body = { ...STATS, channel: "calls-ta", total: 12 };
    render(wrap(<ContactStatsBar channel="calls-ta" listKey="ai-call-customers" />));
    expect(await screen.findByText("12")).toBeTruthy();
    expect(state.calls).toEqual(["/api/contacts/stats?channel=calls-ta"]);
  });

  it("a malformed answer shows '—' instead of crashing the page", async () => {
    state.body = {};
    render(wrap(<ContactStatsBar channel="email" listKey="contacts" />));
    expect(await screen.findByText("Could not load")).toBeTruthy();
    // Email has five cards (+ "Remaining today").
    expect(screen.getAllByText("—")).toHaveLength(5);
  });

  it("email with a daily limit: Sent today 12 / 50 with a bar, and Remaining today 38", async () => {
    state.body = {
      ...STATS,
      channel: "email",
      sentToday: 15,
      scheduledSentToday: 12,
      nextRun: { state: "scheduled", at: new Date(Date.now() + 3_600_000).toISOString(), endsAt: null },
      daily: { limit: 50, configured: 50, sentToday: 12, remaining: 38, warmingUp: false },
    };
    render(wrap(<ContactStatsBar channel="email" listKey="contacts" />));
    expect(await screen.findByText("/ 50")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "Sent today by the schedule" }).getAttribute("aria-valuenow")).toBe("12");
    expect(screen.getByText("Remaining today")).toBeTruthy();
    expect(screen.getByText("38")).toBeTruthy();
    expect(screen.getByText("of the daily limit (50)")).toBeTruthy();
  });

  it("email without a daily limit: Remaining today says so", async () => {
    state.body = {
      ...STATS,
      channel: "email",
      nextRun: { state: "scheduled", at: new Date(Date.now() + 3_600_000).toISOString(), endsAt: null },
      daily: { limit: null, configured: null, sentToday: 0, remaining: null, warmingUp: false },
    };
    render(wrap(<ContactStatsBar channel="email" listKey="contacts" />));
    expect(await screen.findByText("No daily limit set")).toBeTruthy();
  });

  it("WhatsApp keeps four cards", async () => {
    state.body = STATS;
    render(wrap(<ContactStatsBar channel="whatsapp" listKey="whatsapp-contacts" />));
    await screen.findByText("702");
    expect(screen.queryByText("Remaining today")).toBeNull();
  });

  it("an error shows '—'", async () => {
    state.fail = true;
    render(wrap(<ContactStatsBar channel="email" listKey="contacts" />));
    expect(await screen.findByText("Could not load", {}, { timeout: 4000 })).toBeTruthy();
  });

  it("refreshes when its page's list is invalidated (add / delete / import), not for another page's list", async () => {
    state.body = STATS;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(wrap(<ContactStatsBar channel="whatsapp" listKey="whatsapp-contacts" />, qc));
    await screen.findByText("702");
    expect(state.calls).toHaveLength(1);

    // Other pages' lists, cached and invalidated: this bar must not refetch.
    qc.setQueryData(["contacts", "", "", 1], { items: [], total: 40 });
    qc.setQueryData(["ai-call-customers", "ta", "", "", "", 1], { items: [], total: 12 });
    await act(() => qc.invalidateQueries({ queryKey: ["contacts"] })); // the email page's list
    await act(() => qc.invalidateQueries({ queryKey: ["ai-call-customers"] }));
    expect(state.calls).toHaveLength(1);

    // The list query has to exist for an invalidate event: cache one, as the page would.
    qc.setQueryData(["whatsapp-contacts", "", "", 1], { items: [], total: 702 });
    state.body = { ...STATS, total: 703 };
    await act(() => qc.invalidateQueries({ queryKey: ["whatsapp-contacts"] }));
    expect(await screen.findByText("703")).toBeTruthy();
    expect(state.calls).toHaveLength(2);
  });
});
