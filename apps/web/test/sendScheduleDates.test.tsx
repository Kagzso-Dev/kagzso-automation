import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";
import { dayKeyIn } from "@dispatch/shared";
import { SendScheduleCard } from "../src/components/SendScheduleCard";

// The Scheduled sending card (one component for Email, WhatsApp and every call language): Start date / End date,
// Weekly 1–2 days, Monthly hidden (shown read-only only for a schedule already saved as Monthly), Completed.

const state = vi.hoisted(() => ({ schedule: null as unknown, puts: [] as unknown[] }));

vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  api: vi.fn(async (path: string, opts?: { method?: string; json?: unknown }) => {
    if (path === "/api/send-schedule/config") return { email: true, whatsapp: true, calls: true };
    if (path === "/api/send-schedule/whatsapp" && opts?.method === "PUT") {
      state.puts.push(opts.json);
      return { schedule: opts.json };
    }
    if (path === "/api/send-schedule/whatsapp") {
      return { schedule: state.schedule, nextRunAt: null, pendingNow: 0, runs: [], stats: null, defaultTimezone: "Asia/Kolkata" };
    }
    if (path === "/api/whatsapp/templates") return { items: [{ id: "wt1", name: "Promo", providerTemplateName: "promo" }] };
    return {};
  }),
}));

afterEach(() => {
  cleanup();
  state.schedule = null;
  state.puts = [];
});

function renderCard() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (node: ReactNode) => (
    <MemoryRouter>
      <QueryClientProvider client={qc}>{node}</QueryClientProvider>
    </MemoryRouter>
  );
  return render(wrap(<SendScheduleCard channel="whatsapp" />));
}

const today = dayKeyIn("Asia/Kolkata");
const saveButton = () => screen.getByRole("button", { name: "Save & Start" }) as HTMLButtonElement;
const optionLabels = (select: HTMLElement) => Array.from((select as HTMLSelectElement).options).map((o) => o.textContent);

async function freshCard() {
  renderCard();
  const frequency = await screen.findByLabelText("Frequency");
  // Templates load separately: wait until the option is there before picking it.
  await screen.findByRole("option", { name: "Promo" });
  fireEvent.change(screen.getByLabelText("WhatsApp template"), { target: { value: "wt1" } });
  return frequency;
}

describe("Scheduled sending: start date / end date", () => {
  it("Monthly is not in the Frequency dropdown", async () => {
    const frequency = await freshCard();
    expect(optionLabels(frequency)).toEqual(["Daily", "Weekly"]);
  });

  it("start date defaults to today (IST); end date is required and must not be before the start", async () => {
    await freshCard();
    const start = screen.getByLabelText("Start date") as HTMLInputElement;
    const end = screen.getByLabelText("End date") as HTMLInputElement;
    expect(start.value).toBe(today);
    expect(start.min).toBe(today);
    expect(screen.getByText("Pick an end date.")).toBeTruthy();
    expect(saveButton().disabled).toBe(true);

    fireEvent.change(start, { target: { value: "2099-12-12" } });
    fireEvent.change(end, { target: { value: "2099-12-11" } });
    expect(screen.getByText("The end date must be on or after the start date.")).toBeTruthy();
    expect(saveButton().disabled).toBe(true);

    fireEvent.change(start, { target: { value: "2000-01-01" } });
    expect(screen.getByText("The start date can't be in the past.")).toBeTruthy();

    fireEvent.change(start, { target: { value: "2099-12-09" } });
    fireEvent.change(end, { target: { value: "2099-12-15" } });
    expect(saveButton().disabled).toBe(false);
    expect(screen.getByText(/Every day, 8:00 AM–9:00 AM IST, from 9 Dec 2099 to 15 Dec 2099\. Up to 50 contacts, one every 20–60 s\./)).toBeTruthy();
    // The existing "fits in your window" line is still there.
    expect(screen.getByText(/fits in your 60 min window/)).toBeTruthy();

    fireEvent.click(saveButton());
    await waitFor(() => expect(state.puts).toHaveLength(1));
    expect(state.puts[0]).toMatchObject({ frequency: "daily", startDate: "2099-12-09", endDate: "2099-12-15", windowStart: "08:00", windowEnd: "09:00" });
  });

  it("Weekly: 1 day is enough, at most 2 (the other chips switch off), and the summary lists them", async () => {
    const frequency = await freshCard();
    fireEvent.change(frequency, { target: { value: "weekly" } });
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2099-12-31" } });
    const chip = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
    expect(chip("Mon").getAttribute("aria-pressed")).toBe("true");
    expect(saveButton().disabled).toBe(false); // 1 day
    expect(screen.getByText(/Every Mon, 8:00 AM/)).toBeTruthy();

    fireEvent.click(chip("Thu"));
    expect(chip("Thu").getAttribute("aria-pressed")).toBe("true");
    expect(chip("Wed").disabled).toBe(true);
    expect(screen.getByText(/Every Mon, Thu, 8:00 AM–9:00 AM IST, from .* to 31 Dec 2099/)).toBeTruthy();

    fireEvent.click(chip("Mon"));
    fireEvent.click(chip("Thu"));
    expect(screen.getByText("Pick at least one day.")).toBeTruthy();
    expect(saveButton().disabled).toBe(true);
  });

  it("a schedule already saved as Monthly: kept, shown read-only, Monthly can't be picked again", async () => {
    state.schedule = {
      channel: "whatsapp",
      frequency: "monthly",
      daysOfWeek: [],
      dayOfMonth: 15,
      windowStart: "08:00",
      windowEnd: "09:00",
      timezone: "Asia/Kolkata",
      templateId: "wt1",
      listId: null,
      gapSeconds: null,
      contactsPerRun: 50,
      gapMinSeconds: 20,
      gapMaxSeconds: 60,
      dailyLimit: null,
      autoIncrease: false,
      overnightConfirmed: false,
      removeAfterSend: false,
      startDate: "2026-11-20",
      endDate: null,
      completedAt: null,
      cron: "0 8 15 * *",
      enabled: true,
      savedAt: "2026-11-20T04:30:00.000Z",
      savedBy: null,
    };
    renderCard();
    expect(await screen.findByText(/Monthly on day 15, 8:00 AM–9:00 AM IST, from 20 Nov 2026, no end date/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit schedule" }));
    const frequency = screen.getByLabelText("Frequency") as HTMLSelectElement;
    expect(frequency.value).toBe("monthly");
    expect(optionLabels(frequency)).toEqual(["Daily", "Weekly", "Monthly (saved schedule)"]);
    expect(frequency.options[2]!.disabled).toBe(true);
    expect((screen.getByLabelText("Day of the month") as HTMLInputElement).readOnly).toBe(true);
    // Its old start date shows as today (past days can't be picked); its missing end date must be filled to save.
    expect((screen.getByLabelText("Start date") as HTMLInputElement).value).toBe(today);
    expect(screen.getByText("Pick an end date.")).toBeTruthy();
  });

  it("after the end date: Completed, no Resume / Pause", async () => {
    state.schedule = {
      channel: "whatsapp",
      frequency: "daily",
      daysOfWeek: [],
      dayOfMonth: null,
      windowStart: "08:00",
      windowEnd: "09:00",
      timezone: "Asia/Kolkata",
      templateId: "wt1",
      listId: null,
      gapSeconds: null,
      contactsPerRun: 50,
      gapMinSeconds: 20,
      gapMaxSeconds: 60,
      dailyLimit: null,
      autoIncrease: false,
      overnightConfirmed: false,
      removeAfterSend: false,
      startDate: "2026-12-01",
      endDate: "2026-12-03",
      completedAt: "2026-12-04T00:00:10.000Z",
      cron: "0 8 * * *",
      enabled: false,
      savedAt: "2026-12-01T02:00:00.000Z",
      savedBy: null,
    };
    renderCard();
    expect(await screen.findByText("Completed")).toBeTruthy();
    expect(screen.getByText(/Completed: the end date \(3 Dec 2026\) has passed/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Resume/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Pause/ })).toBeNull();
  });
});
