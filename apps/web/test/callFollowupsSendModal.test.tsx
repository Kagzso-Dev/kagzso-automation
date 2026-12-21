import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "../src/components/toast";
import { FollowUpSendModal } from "../src/components/callFollowups/SendModal";
import type { Lead } from "../src/lib/interestedLeads";

// Call follow-ups, Phase C — the "WhatsApp" send modal. lib/api is mocked (only /api/call-followups/leads/:id/*):
//   - the match line (industry and how, client, topic / place / budget), the matched copy and the first suggested
//     listing pre-selected; the suggestions first, marked ★; one listing per message
//   - the preview is the message as it will be sent (the photo as a link), refreshed when the copy or listing changes
//   - every block is listed with its reason and Send stays disabled; a copy made for one listing locks the listing
//   - Send posts the chosen copy and listing

const s = vi.hoisted(() => ({ calls: [] as { path: string; method: string; json?: any }[], blocks: [] as { code: string; reason: string }[] }));

const LISTINGS = [
  { id: "li-adyar", title: "2BHK Adyar", area: null, location: "Adyar", price: "₹95L", active: true, photoUrls: ["https://cdn.example.com/a.jpg"], suggested: true },
  { id: "li-omr", title: "1BHK OMR", area: null, location: "OMR", price: "60L", active: true, photoUrls: [], suggested: true },
  { id: "li-vel", title: "3BHK Velachery", area: null, location: "Velachery", price: "1.4 Cr", active: true, photoUrls: [], suggested: false },
];
const copy = (id: string, name: string, over: Record<string, unknown> = {}) => ({ id, name, kind: "industry", usable: true, listingId: null, ...over });

vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  api: vi.fn(async (path: string, opts: { method?: string; json?: any } = {}) => {
    const method = opts.method ?? "GET";
    if (path === "/api/earlier-messages") return { items: [] }; // earlierMessages.test.tsx
    s.calls.push({ path, method, json: opts.json });
    if (path === "/api/call-followups/leads/L1/send-options")
      return {
        leadId: "L1",
        language: "ta",
        topic: "2BHK flat",
        location: "Adyar",
        budget: "1 crore",
        matchedBy: "business",
        industry: { id: "i-re", name: "Real estate" },
        client: { id: "cl-1", name: "Sea View Homes" },
        hasConsentEvidence: true,
        copies: [copy("cp-re", "Flat details"), copy("cp-one", "Adyar only", { listingId: "li-adyar" }), copy("cp-bad", "Old flat", { usable: false })],
        listings: LISTINGS,
        copyId: "cp-re",
        listingId: "li-adyar",
      };
    if (path === "/api/call-followups/leads/L1/preview") {
      const l = LISTINGS.find((x) => x.id === opts.json.listingId);
      return { copyId: opts.json.copyId, listingId: opts.json.listingId, body: `வணக்கம் Ravi, ${l?.title ?? ""}: ${l?.photoUrls[0] ?? ""}`, values: {}, missing: [], clientName: "Sea View Homes", industryName: "Real estate", blocks: s.blocks, canSend: !s.blocks.length };
    }
    if (path === "/api/call-followups/leads/L1/send") return { id: "L1", status: "sending" };
    throw new Error(`unexpected API call: ${method} ${path}`);
  }),
}));

const LEAD = { id: "L1", customerName: "Ravi", phone: "+919876500001", consent: { lines: ["Customer: yes"] } } as unknown as Lead;
function open(onClose = () => {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <FollowUpSendModal lead={LEAD} onClose={onClose} consent={<div>saved evidence</div>} consentReady />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return screen.findByTestId("cf-send-modal");
}
const previews = () => s.calls.filter((c) => c.path.endsWith("/preview")).map((c) => c.json);

beforeEach(() => {
  s.calls = [];
  s.blocks = [];
});
afterEach(cleanup);

describe("FollowUpSendModal", () => {
  it("pre-selects the matched copy and the first suggestion; suggestions first with ★; the preview shows the photo link", async () => {
    const m = await open();
    expect((await within(m).findByTestId("cf-send-match")).textContent).toBe(
      "Industry: Real estate (from the business name) · Client: Sea View Homes · Topic: 2BHK flat · Place: Adyar · Budget: 1 crore",
    );
    const copySel = within(m).getByLabelText("Template") as HTMLSelectElement;
    const listSel = within(m).getByLabelText("Listing (one per message)") as HTMLSelectElement;
    await waitFor(() => expect(copySel.value).toBe("cp-re"));
    expect(listSel.value).toBe("li-adyar");
    expect([...listSel.options].map((o) => o.textContent)).toEqual(["No listing", "★ 2BHK Adyar — Adyar — ₹95L", "★ 1BHK OMR — OMR — 60L", "3BHK Velachery — Velachery — 1.4 Cr"]);
    expect([...copySel.options].find((o) => o.value === "cp-bad")!.disabled).toBe(true);
    expect((await within(m).findByTestId("cf-send-preview")).textContent).toBe("வணக்கம் Ravi, 2BHK Adyar: https://cdn.example.com/a.jpg");
  });

  it("picking another listing refreshes the preview; Send posts the copy and that ONE listing", async () => {
    const m = await open();
    const listSel = (await within(m).findByLabelText("Listing (one per message)")) as HTMLSelectElement;
    await waitFor(() => expect(listSel.value).toBe("li-adyar"));
    fireEvent.change(listSel, { target: { value: "li-omr" } });
    await waitFor(() => expect(within(m).getByTestId("cf-send-preview").textContent).toBe("வணக்கம் Ravi, 1BHK OMR: "));
    expect(previews().at(-1)).toEqual({ copyId: "cp-re", listingId: "li-omr" });
    const send = within(m).getByRole("button", { name: "Send" }) as HTMLButtonElement;
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await waitFor(() => expect(s.calls.filter((c) => c.path.endsWith("/send"))).toEqual([{ path: "/api/call-followups/leads/L1/send", method: "POST", json: { copyId: "cp-re", listingId: "li-omr" } }]));
  });

  it("lists every block with its reason and keeps Send disabled", async () => {
    s.blocks = [
      { code: "duplicate_template", reason: "This number already received this template (from this or any other feature)." },
      { code: "outside_window", reason: "Outside the sending hours: next window opens 2026-12-12T03:30:00.000Z." },
    ];
    const m = await open();
    const list = await within(m).findByTestId("cf-send-blocks");
    expect([...list.querySelectorAll("li")].map((li) => [li.getAttribute("data-code"), li.textContent])).toEqual([
      ["duplicate_template", "This number already received this template (from this or any other feature)."],
      ["outside_window", "Outside the sending hours: next window opens 2026-12-12T03:30:00.000Z."],
    ]);
    expect((within(m).getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("a copy made for one listing locks the listing to it", async () => {
    const m = await open();
    const copySel = (await within(m).findByLabelText("Template")) as HTMLSelectElement;
    await waitFor(() => expect(copySel.value).toBe("cp-re"));
    fireEvent.change(copySel, { target: { value: "cp-one" } });
    const listSel = within(m).getByLabelText("Listing (one per message)") as HTMLSelectElement;
    expect(listSel.disabled).toBe(true);
    expect(listSel.value).toBe("li-adyar");
  });
});
