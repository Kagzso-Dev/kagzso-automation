import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AiAgentInstructionsSection } from "../src/components/AiAgentInstructionsSection";
import { api } from "../src/lib/api";

// Settings → AI agent instructions length: the field, its bounds, its messages and what it saves. lib/api is mocked:
// nothing reaches the API.

let config: Record<string, unknown> = {};
vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  api: vi.fn(async (path: string, init?: { method?: string; json?: { maxChars: number } }) => {
    if (path === "/api/ai-calls/config") return config;
    if (path === "/api/settings/ai-agent-instructions" && init?.method === "PUT") {
      const max = init.json!.maxChars;
      config = { ...config, aiAgentInstructions: { ...(config.aiAgentInstructions as object), max } };
      return { maxChars: max };
    }
    throw new Error(`unexpected ${path}`);
  }),
}));

const LIMIT = { max: 10000, min: 1000, ceiling: 13000, default: 10000 };
beforeEach(() => {
  config = { enabled: true, aiAgentInstructions: LIMIT };
  vi.mocked(api).mockClear();
});
afterEach(cleanup);

function section() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AiAgentInstructionsSection />
    </QueryClientProvider>,
  );
}
const field = () => screen.getByLabelText("Maximum characters") as HTMLInputElement;
const saveButton = () => screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
const puts = () => vi.mocked(api).mock.calls.filter(([, init]) => (init as { method?: string } | undefined)?.method === "PUT");

describe("Settings → AI agent instructions length", () => {
  it("shows the current value and the bounds, for every agent language", async () => {
    section();
    await waitFor(() => expect(field().value).toBe("10000"));
    expect(screen.getByText(/English, Tamil, Hindi and Kannada agents: 1,000 to 13,000, default 10,000/)).toBeTruthy();
    expect(field().min).toBe("1000");
    expect(field().max).toBe("13000");
    expect(saveButton().disabled).toBe(true); // nothing changed yet
  });

  it.each(["999", "13001", "1500.5", ""])("%s is refused with the rule, and nothing is saved", async (value) => {
    section();
    await waitFor(() => expect(field().value).toBe("10000"));
    fireEvent.change(field(), { target: { value } });
    expect(screen.getByRole("alert").textContent).toBe("Enter a whole number from 1,000 to 13,000");
    expect(saveButton().disabled).toBe(true);
    fireEvent.submit(field().closest("form")!);
    expect(puts()).toEqual([]);
  });

  it("saves a value in range; Use default puts back 10,000", async () => {
    section();
    await waitFor(() => expect(field().value).toBe("10000"));
    fireEvent.change(field(), { target: { value: "12500" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(saveButton());
    await waitFor(() => expect(screen.getByText("Saved.")).toBeTruthy());
    expect(puts()).toEqual([["/api/settings/ai-agent-instructions", { method: "PUT", json: { maxChars: 12500 } }]]);
    await waitFor(() => expect(field().value).toBe("12500"));
    fireEvent.click(screen.getByRole("button", { name: "Use default (10,000)" }));
    await waitFor(() => expect(puts()).toHaveLength(2));
    expect(puts()[1]).toEqual(["/api/settings/ai-agent-instructions", { method: "PUT", json: { maxChars: 10000 } }]);
  });

  it("AI calls off: not shown, like the other AI sections", async () => {
    config = { enabled: false, aiAgentInstructions: LIMIT };
    section();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText("AI agent instructions length")).toBeNull();
  });
});
