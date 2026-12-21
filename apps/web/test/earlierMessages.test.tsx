import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { AiCallFollowupsQueue } from "../src/components/AiCallFollowupsQueue";
import { FollowUpSendModal } from "../src/components/callFollowups/SendModal";
import { ConfirmProvider } from "../src/components/confirm";
import { BulkSendModal } from "../src/components/followups/BulkSend";
import { ReceivedBadge } from "../src/components/followups/EarlierMessages";
import { EmailSendModal } from "../src/components/followups/EmailSendModal";
import { fmtWhen } from "../src/components/followups/leads";
import { StatusNotes, StatusPills } from "../src/components/followups/parts";
import { ToastProvider } from "../src/components/toast";
import { showLanguage } from "../src/i18n";
import type { EmailItem } from "../src/lib/emailFollowups";
import type { Lead } from "../src/lib/interestedLeads";

// "Already received": the popup before a single send, a bulk send or schedule, an email and an approval in the Send
// Queue; the badge and the automatic note. lib/api is mocked: nothing is sent.

const s = vi.hoisted(() => ({ earlier: [] as any[], down: false, blocks: [] as any[], asked: [] as any[], sent: [] as { path: string; json: any }[], followup: {} as any }));
vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: "ADMIN", email: "a@example.com" } }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string, opts: { method?: string; json?: any } = {}) => {
      if (path === "/api/earlier-messages") {
        s.asked.push(opts.json);
        if (s.down) throw new real.ApiError(500, "The check did not work");
        return { items: s.earlier };
      }
      if (path.endsWith("/send-options")) return { copies: [{ id: "cp-1", name: "Menu", kind: "industry", usable: true, listingId: null }], listings: [], copyId: "cp-1", listingId: null, industry: null, client: null };
      if (path === "/api/call-followups/leads/L1/preview") return { body: "Hello Ravi", blocks: s.blocks, canSend: !s.blocks.length };
      if (path.startsWith("/api/email-followups/leads/L1/preview")) return { email: "x@example.com", templateId: "et-1", templateName: "Menu mail", generic: false, subject: "Hi", html: "<p>Hi</p>", blocks: s.blocks, warnings: [], canSend: !s.blocks.length, templates: [] };
      if (path === "/api/call-followups/industry-options") return { items: [] };
      if (path.startsWith("/api/ai-call-followups?")) return { items: [s.followup], total: 1, pending: 1, page: 1, pageSize: 25 };
      if (opts.method === "POST") {
        s.sent.push({ path, json: opts.json });
        return { id: "L1", accepted: 1, refused: 0, at: null, results: [{ id: "L1", ok: true }] };
      }
      return { items: [] };
    }),
  };
});

const AT = "2026-11-10T06:00:00.000Z";
const msg = (o: Record<string, unknown> = {}) => ({ channel: "whatsapp", kind: "template", template: "Old offer", at: AT, by: "person", status: "delivered", ...o });
const answer = (id: string, o: Record<string, unknown> = {}) => ({ id, received: true, lastAt: AT, blocked: false, messages: [msg()], ...o });
const LEAD = { id: "L1", customerName: "Ravi", phone: "+919876500001", language: "en", status: "new", contact: {}, consent: { lines: ["Customer: yes"] } } as unknown as Lead;
const onClose = vi.fn();
function show(ui: ReactNode) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter>{ui}</MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const button = (name: string | RegExp) => screen.findByRole("button", { name }) as Promise<HTMLButtonElement>;
const press = async (name: string | RegExp) => {
  await waitFor(async () => expect((await button(name)).disabled).toBe(false));
  fireEvent.click(await button(name));
};
const popup = () => screen.findByTestId("fu-earlier-modal");
const lines = (box: HTMLElement) => within(box).getAllByTestId("fu-earlier-message").map((li) => li.textContent!.replace(` · ${fmtWhen(AT)}`, ""));

beforeEach(() => {
  Object.assign(s, { earlier: [], down: false, blocks: [], asked: [], sent: [], followup: {} });
  onClose.mockClear();
});
afterEach(async () => {
  cleanup();
  await showLanguage("en");
});

describe("one customer, WhatsApp", () => {
  const open = () => show(<FollowUpSendModal lead={LEAD} onClose={onClose} consent={null} consentReady />);
  const sent = () => s.sent.filter((x) => x.path === "/api/call-followups/leads/L1/send");

  it("no earlier message (or only failed ones): no popup, sent at once", async () => {
    s.earlier = [answer("L1", { received: false, lastAt: null, messages: [msg({ status: "failed" })] })];
    open();
    await press("Send");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(s.asked).toEqual([{ channel: "whatsapp", leads: [{ leadId: "L1", templateId: "cp-1" }] }]);
    expect(screen.queryByTestId("fu-earlier-modal")).toBeNull();
  });

  it("an earlier message: every one is listed; Cancel sends nothing, Send anyway sends", async () => {
    s.earlier = [
      answer("L1", {
        messages: [msg(), msg({ channel: "email", template: "News", by: "auto", status: "opened" }), msg({ kind: "inbox_reply", template: null, status: "read" }), msg({ template: null, status: "failed" })],
      }),
    ];
    open();
    await press("Send");
    const box = await popup();
    expect(screen.getByText("This customer already received a message")).toBeTruthy();
    expect(lines(box)).toEqual([
      "WhatsApp · Old offer · Sent by a person · Delivered",
      "Email · News · Sent automatically · Opened",
      "WhatsApp · Inbox reply · Sent by a person · Read",
      "WhatsApp · Deleted template · Sent by a person · Failed",
    ]);
    expect(within(box).getAllByRole("button").map((b) => b.textContent)).toEqual(["Cancel", "Send anyway"]);
    await press("Cancel");
    expect(await screen.findByTestId("cf-send-modal")).toBeTruthy(); // back to the message, not closed
    expect([sent(), onClose.mock.calls]).toEqual([[], []]);
    await press("Send");
    await press("Send anyway");
    await waitFor(() => expect(sent()).toHaveLength(1));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("the same template: the popup says Blocked and can't send", async () => {
    s.blocks = [{ code: "duplicate_template", reason: "This number already received this template (from this or any other feature)." }];
    s.earlier = [answer("L1", { blocked: true })];
    open();
    await press("Send");
    const box = await popup();
    expect(within(box).getByText("Blocked: same template already sent")).toBeTruthy();
    expect(within(box).getAllByRole("button").map((b) => b.textContent)).toEqual(["Cancel"]);
    expect(sent()).toEqual([]);
  });

  it("the check fails: nothing is sent and the reason is shown", async () => {
    s.down = true;
    open();
    await press("Send");
    expect(await screen.findByText(/The check did not work/)).toBeTruthy();
    expect(sent()).toEqual([]);
  });
});

describe("one customer, email", () => {
  const open = () => show(<EmailSendModal item={{ lead: LEAD, email: { status: "new", addressTyped: false } } as unknown as EmailItem} onClose={onClose} />);

  it("the same popup; Send anyway sends the email", async () => {
    s.earlier = [answer("L1")];
    open();
    await press("Send now");
    expect(s.asked).toEqual([{ channel: "email", leads: [{ leadId: "L1", templateId: null }] }]);
    await popup();
    expect(s.sent).toEqual([]);
    await press("Send anyway");
    await waitFor(() => expect(s.sent).toEqual([{ path: "/api/email-followups/send", json: { leadIds: ["L1"] } }]));
  });

  it("the same template: Blocked, no Send anyway", async () => {
    s.blocks = [{ code: "duplicate_template", reason: "This address already received this email." }];
    s.earlier = [answer("L1", { blocked: true })];
    open();
    await press("Send now");
    expect(within(await popup()).queryByText("Send anyway")).toBeNull();
  });
});

describe("Send selected and Schedule selected: one popup", () => {
  const submit = vi.fn(async (ids: string[]) => ({ accepted: ids.length, refused: 0, at: null, results: ids.map((id) => ({ id, ok: true })) }) as any);
  const ROWS = ["Asha", "Bala", "Chitra", "Devi"].map((id) => ({ id, name: id, template: "Menu", problem: id === "Devi" ? "Manual Check" : null }));
  const open = (o: { schedule?: boolean; channel?: "whatsapp" | "email" } = {}) =>
    show(<BulkSendModal channel={o.channel ?? "whatsapp"} rows={ROWS} schedule={!!o.schedule} submit={submit} onDone={() => undefined} onClose={onClose} />);
  beforeEach(() => void submit.mockClear());
  const MIX = () => [answer("Asha", { messages: Array.from({ length: 5 }, () => msg()) }), answer("Bala", { blocked: true }), answer("Chitra", { received: false, lastAt: null, messages: [] })];

  it("nobody received anything: no popup", async () => {
    s.earlier = ["Asha", "Bala", "Chitra"].map((id) => answer(id, { received: false, messages: [] }));
    open();
    await press(/^Send 3 now/);
    await waitFor(() => expect(submit).toHaveBeenCalledWith(["Asha", "Bala", "Chitra"], null));
  });

  it("a mix: the count, who, and what; Skip sends to the others only", async () => {
    s.earlier = MIX();
    open();
    await press(/^Send 3 now/);
    const box = await popup();
    expect(s.asked).toEqual([{ channel: "whatsapp", leads: ["Asha", "Bala", "Chitra"].map((leadId) => ({ leadId })) }]);
    expect(screen.getByText("2 of 3 customers already received a message")).toBeTruthy();
    const [asha, bala, more] = within(box).getAllByTestId("fu-earlier-customer");
    expect(more).toBeUndefined();
    expect(within(asha!).getAllByTestId("fu-earlier-message")).toHaveLength(3);
    expect(within(asha!).getByText("and 2 more messages")).toBeTruthy();
    expect(within(asha!).queryByText(/Blocked/)).toBeNull();
    expect(within(bala!).getByText("Blocked: same template already sent")).toBeTruthy();
    expect(within(box).getByText("1 of them is blocked: it is not sent, whatever you choose.")).toBeTruthy();
    expect(within(box).getAllByRole("button").map((b) => b.textContent)).toEqual(["Cancel", "Send to all anyway", "Skip these customers"]);
    await press("Skip these customers");
    await waitFor(() => expect(submit).toHaveBeenCalledWith(["Chitra"], null));
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("Send to all anyway sends all (the API refuses the blocked one and says so); Cancel sends nothing", async () => {
    s.earlier = MIX();
    submit.mockResolvedValueOnce({ accepted: 2, refused: 1, at: null, results: [{ id: "Asha", ok: true }, { id: "Bala", ok: false, error: "Already received this template" }, { id: "Chitra", ok: true }] } as any);
    open({ channel: "email" });
    await press(/^Send 3 now/);
    await popup();
    await press("Cancel");
    expect(await screen.findByTestId("fu-bulk-modal")).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();
    await press(/^Send 3 now/);
    await press("Send to all anyway");
    await waitFor(() => expect(submit).toHaveBeenCalledWith(["Asha", "Bala", "Chitra"], null));
    expect((await screen.findByTestId("fu-bulk-reasons")).textContent).toContain("Bala: Already received this template");
  });

  it("a schedule keeps its time; everybody received something: there is nobody left to skip to", async () => {
    s.earlier = ["Asha", "Bala", "Chitra"].map((id) => answer(id));
    open({ schedule: true });
    await press(/^Schedule 3/);
    expect(((await button("Skip these customers")) as HTMLButtonElement).disabled).toBe(true);
    await press("Send to all anyway");
    await waitFor(() => expect(submit).toHaveBeenCalledWith(["Asha", "Bala", "Chitra"], expect.stringMatching(/^\d{4}-.*Z$/)));
  });
});

describe("Send Queue → Approve", () => {
  const open = (o: Record<string, unknown> = {}) => {
    s.followup = { id: "f1", channel: "WHATSAPP", status: "PENDING_APPROVAL", reason: "Interested", attempt: 1, whatsappTemplateId: "t", whatsappTemplateName: "Menu", createdAt: AT, customer: { customerName: "Ravi", phone: "+919876500001", stage: "INTERESTED", language: "en" }, ...o };
    show(<AiCallFollowupsQueue view={{ status: "PENDING_APPROVAL", page: 1, pageSize: 25, search: "" } as any} setView={() => undefined} />);
  };
  const APPROVED = [{ path: "/api/ai-call-followups/f1/approve", json: undefined }];

  it("an earlier message: the popup instead of the plain question; Cancel approves nothing", async () => {
    s.earlier = [answer("f1")];
    open();
    await press("Approve");
    await popup();
    expect(s.asked).toEqual([{ followupId: "f1" }]);
    await press("Cancel");
    expect(s.sent).toEqual([]);
    await press("Approve");
    await press("Send anyway");
    await waitFor(() => expect(s.sent).toEqual(APPROVED));
    expect(screen.queryByText("Send this WhatsApp message?")).toBeNull();
  });

  it("the same template: Blocked", async () => {
    s.earlier = [answer("f1", { blocked: true })];
    open();
    await press("Approve");
    expect(within(await popup()).getAllByRole("button").map((b) => b.textContent)).toEqual(["Cancel"]);
  });

  it("no earlier message: the question as before; a call is never checked", async () => {
    open();
    await press("Approve");
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Send this WhatsApp message?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(s.sent).toEqual(APPROVED));
    cleanup();
    s.asked = [];
    open({ channel: "CALL" });
    await press("Approve");
    expect((await screen.findByRole("alertdialog")).textContent).toContain("Schedule this call?");
    expect(s.asked).toEqual([]);
  });
});

describe("the badge and the note in a row", () => {
  it("the badge has the last date; none without an earlier message; the automatic note is a line of its own", () => {
    show(
      <>
        <StatusPills lead={{ ...LEAD, received: { at: AT, channel: "email" } }} />
        <StatusNotes lead={{ ...LEAD, reason: null, earlierNote: AT }} />
      </>,
    );
    expect(screen.getByTestId("fu-received").textContent).toMatch(/^\s*Already received · 10 Nov$/);
    expect(screen.getByTestId("fu-received").title).toMatch(/^Last message: Email, 10 Nov, /);
    expect(screen.getByTestId("fu-earlier-note").textContent).toMatch(/^Already received an earlier message \(10 Nov, .+\)$/);
    cleanup();
    show(<StatusPills lead={LEAD} />);
    expect(screen.queryByTestId("fu-received")).toBeNull();
  });

  it.each([["ta", "ஏற்கனவே பெற்றவர்"], ["hi", "पहले ही मिल चुका है"], ["te", "ఇప్పటికే అందింది"], ["kn", "ಈಗಾಗಲೇ ತಲುಪಿದೆ"], ["ml", "ഇതിനകം ലഭിച്ചു"]])("%s", async (code, text) => {
    await showLanguage(code);
    show(<ReceivedBadge received={{ at: AT, channel: "whatsapp" }} />);
    expect(screen.getByTestId("fu-received").textContent).toContain(text);
  });
});
