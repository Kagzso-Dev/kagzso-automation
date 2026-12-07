import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { api } from "../src/lib/api";
import { FailureHelpSection } from "../src/components/FailureHelpSection";
import { FailureHelpBox } from "../src/components/FailureHelpBox";

// Settings → "Why it failed" help: the UI switch. Hidden while FAILURE_HELP_ENABLED is off; admins flip it and
// the boxes follow at once (same query). lib/api is mocked.

const state = vi.hoisted(() => ({ gate: true, on: true }));

vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  api: vi.fn(async (path: string, opts: { method?: string; json?: { on: boolean } } = {}) => {
    if (path === "/api/settings/config") {
      return { failureHelp: state.gate && state.on, failureHelpSwitch: state.gate, failureHelpOn: state.gate && state.on };
    }
    if (path === "/api/settings/failure-help" && opts.method === "PUT") {
      state.on = opts.json!.on;
      return { on: state.on };
    }
    return {};
  }),
}));

afterEach(() => {
  cleanup();
  state.gate = true;
  state.on = true;
  vi.mocked(api).mockClear();
});

const FAILED_CALL = { channel: "call" as const, status: "COMPLETED", outcome: "voice_error", summary: "text-to-speech error" };

function renderAll(isAdmin: boolean) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <FailureHelpSection isAdmin={isAdmin} />
        <FailureHelpBox input={FAILED_CALL} language="kn" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Settings switch", () => {
  it("gate off: no section, no box", async () => {
    state.gate = false;
    const { container } = renderAll(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(container.innerHTML).toBe("");
  });

  it("admin turns it off: the box goes away; on again: it comes back", async () => {
    renderAll(true);
    const sw = await screen.findByRole("switch", { name: "Show “Why it failed” help" });
    expect(sw.getAttribute("aria-checked")).toBe("true");
    await screen.findByRole("region", { name: "Why it failed" });
    fireEvent.click(sw);
    await waitFor(() => expect(screen.queryByRole("region", { name: "Why it failed" })).toBeNull());
    expect(vi.mocked(api)).toHaveBeenCalledWith("/api/settings/failure-help", expect.objectContaining({ method: "PUT", json: { on: false } }));
    await waitFor(() => expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("false"));
    fireEvent.click(screen.getByRole("switch"));
    await screen.findByRole("region", { name: "Why it failed" });
  });

  it("editors see the switch but can't change it", async () => {
    renderAll(false);
    const sw = await screen.findByRole("switch", { name: "Show “Why it failed” help" });
    expect((sw as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Only admins can change this.")).toBeTruthy();
  });
});
