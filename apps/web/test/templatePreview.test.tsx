import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { ApiError, api } from "../src/lib/api";
import { TemplatesPage } from "../src/pages/Templates";

// Templates → Edit template → Preview: the panel shows the rendered email (Letter and Meeting), "Rendering the
// preview…" while it loads, and a clear error instead of the placeholder when it fails. lib/api is mocked.

const PLACEHOLDER = /Save the template, then click Preview to render it with sample values/;
const base = {
  subject: "Hi {{first_name}}", bodyText: "Hello {{first_name}}{{last_name}}", signature: "", htmlBody: "<p>Hello</p>",
  textBody: null, links: [], meeting: null, images: [], videos: [], imageUrl: null, videoUrl: null,
  variables: ["first_name", "last_name", "email", "status"], createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
};
const TEMPLATES = [
  { ...base, id: "t-letter", name: "Kagzso_Introduction", kind: "LETTER" },
  { ...base, id: "t-meeting", name: "Kagzso_Meeting", kind: "MEETING", meeting: { title: "Intro call" } },
  // Uses the built-in fields without declaring them (the editor's default).
  { ...base, id: "t-plain", name: "Plain_Builtins", kind: "LETTER", variables: [] },
];

const state = vi.hoisted(() => ({ preview: null as null | (() => Promise<unknown>) }));
vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { id: "u", role: "ADMIN", email: "me@kagzso.test" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (orig) => ({
  ...(await orig<typeof import("../src/lib/api")>()),
  api: vi.fn(async (path: string, opts: { method?: string; json?: Record<string, unknown> } = {}) => {
    const m = opts.method ?? "GET";
    if (path === "/api/templates" && m === "GET") return { items: TEMPLATES };
    if (/^\/api\/templates\/t-[a-z]+$/.test(path) && m === "PUT") return TEMPLATES.find((t) => path.endsWith(t.id));
    if (path.endsWith("/preview")) return state.preview!();
    return {};
  }),
}));
afterEach(() => {
  cleanup();
  vi.mocked(api).mockClear();
});

function open(name: string) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter>
            <TemplatesPage />
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return screen.findByText(name).then((el) => fireEvent.click(el));
}

describe("Preview panel", () => {
  for (const [name, id] of [["Kagzso_Introduction", "t-letter"], ["Kagzso_Meeting", "t-meeting"]] as const) {
    it(`${name}: Save, then Preview shows the rendered email and hides the placeholder`, async () => {
      state.preview = async () => ({ subject: "Hi «first_name»", html: "<p>Hello «first_name»«last_name»</p>", text: "Hello" });
      await open(name);
      expect(screen.getByText(PLACEHOLDER)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      fireEvent.click(await screen.findByRole("button", { name: "Preview" }));
      const frame = (await screen.findByTitle("preview")) as HTMLIFrameElement;
      expect(frame.getAttribute("srcdoc")).toContain("Hello «first_name»«last_name»");
      expect(screen.getByText("Hi «first_name»")).toBeTruthy();
      expect(screen.queryByText(PLACEHOLDER)).toBeNull();
      const call = vi.mocked(api).mock.calls.find(([p]) => String(p).endsWith("/preview"))!;
      expect(call[0]).toBe(`/api/templates/${id}/preview`);
      expect(call[1]).toMatchObject({
        method: "POST",
        json: { variables: { first_name: "«first_name»", last_name: "«last_name»", email: "«email»", status: "«status»" } },
      });
    });
  }

  it("built-in contact fields get sample values even when the template declares no variables", async () => {
    state.preview = async () => ({ subject: "Hi", html: "<p>Hi</p>" });
    await open("Plain_Builtins");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await screen.findByTitle("preview");
    const call = vi.mocked(api).mock.calls.find(([p]) => String(p).endsWith("/preview"))!;
    expect((call[1] as { json: { variables: Record<string, string> } }).json.variables).toEqual({
      first_name: "«first_name»", last_name: "«last_name»", full_name: "«full_name»", email: "«email»",
      phone: "«phone»", business_name: "«business_name»", status: "«status»",
    });
  });

  it("Send test still sends only the declared variables, as before", async () => {
    await open("Plain_Builtins");
    fireEvent.change(screen.getByPlaceholderText("you@example.com"), { target: { value: "me@kagzso.test" } });
    fireEvent.click(screen.getByRole("button", { name: "Send test" }));
    await new Promise((r) => setTimeout(r, 20));
    const call = vi.mocked(api).mock.calls.find(([p]) => String(p).endsWith("/send-test"))!;
    expect((call[1] as { json: unknown }).json).toEqual({ to: "me@kagzso.test", variables: {} });
  });

  it("shows 'Rendering the preview…' while waiting, not the placeholder", async () => {
    state.preview = () => new Promise(() => undefined); // never answers
    await open("Kagzso_Introduction");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByText("Rendering the preview…")).toBeTruthy();
    expect(screen.queryByText(PLACEHOLDER)).toBeNull();
    expect((screen.getByRole("button", { name: "Preview" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("a server error shows its message in the panel", async () => {
    state.preview = async () => {
      throw new ApiError(400, 'Missing value for declared variable "company"');
    };
    await open("Kagzso_Introduction");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByText('Missing value for declared variable "company"')).toBeTruthy();
    expect(screen.queryByText(PLACEHOLDER)).toBeNull();
  });

  it("an answer that isn't a rendered email shows a clear error, not a blank panel", async () => {
    state.preview = async () => "<!doctype html><html>index</html>";
    await open("Kagzso_Introduction");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByText("The server did not return a preview. Reload the page and try again.")).toBeTruthy();
    expect(screen.queryByTitle("preview")).toBeNull();
  });

  it("a request that times out shows a clear error", async () => {
    state.preview = async () => {
      throw new DOMException("signal timed out", "TimeoutError");
    };
    await open("Kagzso_Introduction");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByText("The preview took too long to come back. Please try again.")).toBeTruthy();
  });
});
