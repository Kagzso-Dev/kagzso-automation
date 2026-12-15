import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { api } from "../src/lib/api";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { applyFilters, mockLeads, NO_FILTERS, templatesFor } from "../src/components/followupsRedesign/mock";
import { WhatsAppFollowUpsRedesignPage } from "../src/pages/WhatsAppFollowUpsRedesign";

// WhatsApp Follow-ups redesign (preview, made-up data): one page for every language, and nothing reaches the API.

vi.mock("../src/lib/api", async (original) => ({ ...(await original<typeof import("../src/lib/api")>()), api: vi.fn() }));

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
async function open(address = "") {
  render(
    <MemoryRouter initialEntries={[`/whatsapp-followups/preview${address}`]}>
      <ToastProvider>
        <ConfirmProvider>
          <WhatsAppFollowUpsRedesignPage />
        </ConfirmProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
  await wait(700);
}
const row = (name: string) => screen.getAllByTestId("fu-row").find((r) => within(r).queryByRole("button", { name }))!;
const tab = (name: string) => screen.getByRole("tab", { name: new RegExp(`^${name}`) });

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(2026, 11, 15, 15, 0) });
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  expect(api).not.toHaveBeenCalled();
  vi.useRealTimers();
});

describe("WhatsApp Follow-ups redesign", () => {
  it("shows the sample lead with its three statuses, template and sender", async () => {
    await open();
    const r = within(row("raagul"));
    for (const text of ["+91 88389 31463", "Restaurant", "Restaurant booking enquiries and guest follow-ups", "Sent manually", "Read", "admin@kagzso.com"]) r.getByText(text);
    expect(r.getByTitle("Tagged in WhatsApp Contacts")).toBeTruthy();
    expect((r.getByLabelText("Template for raagul") as HTMLSelectElement).selectedOptions[0]!.text).toBe("restaurant");
  });

  it("switches language on the same page, and offers only that language's templates", async () => {
    await open();
    fireEvent.change(screen.getByLabelText("Language"), { target: { value: "ta" } });
    expect(screen.getByLabelText("Loading leads")).toBeTruthy();
    await wait(700);
    expect(screen.getAllByTestId("fu-row")).toHaveLength(3);
    const options = [...(screen.getByLabelText("Template for Kavitha S") as HTMLSelectElement).options].map((o) => o.text);
    expect(options).toEqual(["restaurant_ta", "salon_ta", "clinic_ta", "general_ta"]);
    expect(templatesFor("kn").map((t) => t.name)).not.toContain("salon_kn"); // still in review at Meta
  });

  it("opens at the address's language and tab, with an empty state when there are no leads", async () => {
    await open("?lang=kn");
    screen.getByText("No Kannada leads yet");
    fireEvent.click(tab("Templates"));
    screen.getByText("restaurant_kn");
  });

  it("finds one lead by phone and counts it", async () => {
    await open();
    fireEvent.change(screen.getByPlaceholderText("Search name or phone"), { target: { value: "88389 31463" } });
    expect(screen.getAllByTestId("fu-row")).toHaveLength(1);
    screen.getByText("1 total");
  });

  it("sends with a toast, and shows Meta's error code when it is refused", async () => {
    await open();
    fireEvent.click(within(row("Kavitha S")).getByRole("button", { name: "Send WhatsApp" }));
    within(row("Kavitha S")).getByText("Sending");
    await wait(1000);
    screen.getByText("WhatsApp sent to Kavitha S");
    within(row("Kavitha S")).getByText("Sent manually");
    fireEvent.click(within(row("Grace Joseph")).getByRole("button", { name: "Send WhatsApp" }));
    await wait(1000);
    screen.getByText("131049: Marketing limit reached, send by SMS");
    within(row("Grace Joseph")).getByText("Failed · 131049");
  });

  it("sends in bulk only to leads that can be sent to", async () => {
    await open();
    for (const name of ["raagul", "Kavitha S", "Rohit Sharma"]) fireEvent.click(screen.getByLabelText(`Select ${name}`));
    fireEvent.click(within(screen.getByTestId("fu-bulk")).getByRole("button", { name: "Send template" }));
    await wait(1000);
    screen.getByText("WhatsApp sent to 2 leads");
    screen.getByText("1 lead skipped: already sent, or not ready to send");
  });

  it("holds a lead without consent until a person approves it", async () => {
    await open("?tab=needs_review");
    fireEvent.click(within(row("Anita Verma")).getByRole("button", { name: "Review" }));
    const drawer = within(screen.getByRole("dialog", { name: "Lead: Anita Verma" }));
    expect(drawer.queryByRole("button", { name: "Send WhatsApp" })).toBeNull();
    drawer.getByText("No consent found on this call");
    fireEvent.click(drawer.getByRole("button", { name: "Approve lead" }));
    drawer.getByRole("button", { name: "Send WhatsApp" });
  });

  it("deletes to the Deleted tab and restores", async () => {
    await open();
    fireEvent.click(screen.getByLabelText("More actions for Meena Rajan"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await wait(300); // the confirm dialog answers after its closing animation
    expect(row("Meena Rajan")).toBeUndefined();
    fireEvent.click(tab("Deleted"));
    fireEvent.click(within(row("Meena Rajan")).getByRole("button", { name: "Restore" }));
    expect(row("Meena Rajan")).toBeUndefined();
  });

  it("closes only the top layer with Escape: the preview first, then the drawer", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Kavitha S" }));
    fireEvent.click(screen.getByRole("button", { name: "Preview on phone" }));
    fireEvent.click(screen.getByRole("button", { name: "Hindi" }));
    screen.getByText("salon_hi in Hindi");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Message preview" })).toBeNull();
    screen.getByRole("dialog", { name: "Lead: Kavitha S" });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("takes its dark mode with it when the page closes", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Use dark mode" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    cleanup();
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it("filters by date and status", () => {
    const now = new Date(2026, 11, 15, 15, 0).getTime();
    const all = mockLeads(now);
    const names = (f: object) => applyFilters(all, { ...NO_FILTERS, ...f }, now).map((l) => l.name);
    expect(names({ status: "read" })).toEqual(["raagul", "Faizal K"]);
    expect(names({ date: "yesterday", business: "Hotel" })).toEqual(["Murugan P"]);
    expect(names({ date: "custom", from: "2026-12-11", to: "2026-12-12" })).toEqual(["Neha Gupta", "Vijay Kumar"]);
  });
});
