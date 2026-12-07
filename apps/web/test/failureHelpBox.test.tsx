import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";
import { FailureHelpBox, failureActionHref } from "../src/components/FailureHelpBox";
import { FailedRecipients } from "../src/components/sendQueue/FailedRecipients";

// "Why it failed" box (FAILURE_HELP_ENABLED, display only). lib/api is mocked: the switch comes from
// GET /api/settings/config → failureHelp.

const state = vi.hoisted(() => ({ enabled: false as boolean | undefined, fail: false }));

vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  api: vi.fn(async (path: string) => {
    if (path === "/api/settings/config") {
      if (state.fail) throw new Error("boom");
      return state.enabled === undefined ? {} : { failureHelp: state.enabled };
    }
    return {};
  }),
}));

afterEach(() => {
  cleanup();
  state.enabled = false;
  state.fail = false;
});

function wrap(node: ReactNode) {
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>
  );
}

const SCREENSHOT_CALL = {
  channel: "call" as const,
  status: "COMPLETED",
  outcome: "voice_error",
  summary: "The AI's voice failed (text-to-speech error), so the customer heard nothing before the call ended.",
  error: null,
};

const FAILED = [
  { id: "1", contact: "a@x.test", error: "SMTP rejected (550): 550 5.1.1 user unknown" },
  { id: "2", contact: "b@x.test", error: "SMTP rejected (EAUTH): Invalid login: 535 5.7.8" },
];

describe("switch off", () => {
  for (const [label, setup] of [
    ["false", () => (state.enabled = false)],
    ["absent (older API)", () => (state.enabled = undefined)],
    ["config read failed", () => (state.fail = true)],
  ] as const) {
    it(`renders nothing (${label})`, async () => {
      setup();
      const { container } = render(wrap(<FailureHelpBox input={SCREENSHOT_CALL} language="ta" />));
      await new Promise((r) => setTimeout(r, 20));
      expect(container.innerHTML).toBe("");
    });
  }

  it("Send Queue failed recipients are identical to the version without the help slot", async () => {
    const before = render(wrap(<FailedRecipients total={5} items={FAILED} note="note" />));
    // React's useId counter differs between two renders (":r0:" vs ":r1:"): not a change in what is shown.
    const ids = (h: string) => h.replace(/:r\d+:/g, ":id:");
    const html = ids(before.container.innerHTML);
    cleanup();
    const after = render(
      wrap(<FailedRecipients total={5} items={FAILED} note="note" help={(error) => <FailureHelpBox input={{ channel: "email", status: "FAILED", error }} />} />),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(ids(after.container.innerHTML)).toBe(html);
  });
});

describe("switch on", () => {
  it("the call in the screenshot shows reason, cause, numbered steps, who fixes it, retry and the agent link", async () => {
    state.enabled = true;
    render(wrap(<FailureHelpBox input={SCREENSHOT_CALL} language="ta" />));
    const box = await screen.findByRole("region", { name: "Why it failed" });
    expect(box.getAttribute("data-failure-code")).toBe("call.tts.failed");
    expect(box.textContent).toContain("The AI's voice failed, so the customer heard nothing.");
    expect(box.textContent).toContain("Likely cause:");
    expect(box.querySelectorAll("ol > li").length).toBeGreaterThanOrEqual(2);
    expect(box.textContent).toContain("Who fixes it:");
    expect(box.textContent).toContain("Retry:");
    expect(screen.getByRole("link", { name: "Open the AI agent" }).getAttribute("href")).toBe("/ta/ai-agents");
    // The raw error (here the summary) sits in the Technical details fold.
    expect(screen.getByText("Technical details")).toBeTruthy();
  });

  it("every language's call opens that language's agents", async () => {
    state.enabled = true;
    for (const lang of ["en", "ta", "hi", "kn"]) {
      expect(failureActionHref("open_agent", lang)).toBe(`/${lang}/ai-agents`);
      render(wrap(<FailureHelpBox input={SCREENSHOT_CALL} language={lang} />));
      const link = await screen.findByRole("link", { name: "Open the AI agent" });
      expect(link.getAttribute("href")).toBe(`/${lang}/ai-agents`);
      cleanup();
    }
  });

  it("a successful call gets no box", async () => {
    state.enabled = true;
    const { container } = render(wrap(<FailureHelpBox input={{ channel: "call", status: "COMPLETED", outcome: "interested" }} />));
    await new Promise((r) => setTimeout(r, 20));
    expect(container.innerHTML).toBe("");
  });

  it("an unknown WhatsApp error shows Unknown with the raw text, phone number masked", async () => {
    state.enabled = true;
    render(wrap(<FailureHelpBox input={{ channel: "whatsapp", status: "FAILED", error: "Meta 400 (#999999): odd thing for +917397111142" }} />));
    const box = await screen.findByRole("region", { name: "Why it failed" });
    expect(box.getAttribute("data-failure-code")).toBe("unknown");
    expect(box.textContent).toContain("Unknown");
    expect(box.textContent).toContain("#999999");
    expect(box.textContent).not.toContain("7397111142");
  });

  it("Send Queue groups get a box per reason; nothing else in the panel changes", async () => {
    state.enabled = true;
    render(
      wrap(<FailedRecipients total={5} items={FAILED} help={(error) => <FailureHelpBox input={{ channel: "email", status: "FAILED", error }} />} />),
    );
    await waitFor(() => expect(screen.getAllByRole("region", { name: "Why it failed" }).length).toBe(2));
    const codes = screen.getAllByRole("region", { name: "Why it failed" }).map((b) => b.getAttribute("data-failure-code"));
    expect(codes.sort()).toEqual(["email.hard_bounce", "email.smtp_auth"]);
    expect(screen.getByText("2 of 5 recipients failed")).toBeTruthy();
  });
});
