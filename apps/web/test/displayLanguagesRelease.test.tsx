import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { showLanguage, startLanguage } from "../src/i18n";

// DISPLAY_LANGUAGES_RELEASED (src/i18n/release.ts): before the release only admins get the language switcher, and
// everyone else sees English whatever this browser had saved. Through the real app shell, with lib/api mocked.

const s = vi.hoisted(() => ({ role: "ADMIN", released: false as boolean | "error" }));
vi.mock("../src/lib/auth", () => ({ useAuth: () => ({ user: { role: s.role, email: "a@example.com" }, loading: false, logout: () => undefined }) }));
vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string) => {
      if (path === "/api/display-languages" && s.released !== "error") return { released: s.released };
      if (path === "/api/settings/sidebar") return { hiddenItems: [] };
      if (path === "/api/branding") return { labels: { appName: "App" }, customized: [] };
      throw new real.ApiError(404, `unexpected API call: ${path}`);
    }),
  };
});

const open = async () => {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <ConfirmProvider>
          <MemoryRouter initialEntries={["/lists"]}>
            <App />
          </MemoryRouter>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  await screen.findByText("a@example.com");
};
const switcher = () => document.querySelector<HTMLSelectElement>(".ui-language-select");
const shown = () => document.documentElement.lang;
const access = () => localStorage.getItem("dispatch:ui-languages");
const browser = (...langs: string[]) => vi.spyOn(navigator, "languages", "get").mockReturnValue(langs);

beforeEach(async () => {
  localStorage.clear();
  Object.assign(s, { role: "ADMIN", released: false });
  await showLanguage("en");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("before the release", () => {
  it("an admin has the switcher, starts in English, and keeps the language they pick", async () => {
    browser("hi-IN");
    await open();
    await waitFor(() => expect(access()).toBe("admin"));
    expect([shown(), startLanguage()]).toEqual(["en", "en"]); // not the browser's Hindi
    fireEvent.change(switcher()!, { target: { value: "ta" } });
    await waitFor(() => expect(shown()).toBe("ta"));
    await waitFor(() => expect(startLanguage()).toBe("ta")); // the next visit's first frame
  });

  it("an admin who had picked a language before this switch existed still gets it", async () => {
    localStorage.setItem("dispatch:ui-language", "ta");
    await open();
    await waitFor(() => expect(shown()).toBe("ta"));
  });

  it.each([[false], ["error" as const]])("an editor has no switcher and sees English, whatever was saved here (answer: %s)", async (released) => {
    Object.assign(s, { role: "EDITOR", released });
    localStorage.setItem("dispatch:ui-language", "ta");
    localStorage.setItem("dispatch:ui-languages", "admin"); // an admin used this browser before
    browser("hi-IN");
    await showLanguage("ta");
    await open();
    await waitFor(() => expect(access()).toBeNull());
    expect(document.querySelector(".ui-language-select, .ui-language-globe")).toBeNull();
    expect([shown(), startLanguage()]).toEqual(["en", "en"]);
  });
});

describe("after the release", () => {
  beforeEach(() => void Object.assign(s, { role: "EDITOR", released: true }));

  it("an editor gets the switcher and their browser's language, also on the next visit's first frame", async () => {
    browser("hi-IN", "en-US");
    await open();
    await waitFor(() => expect(shown()).toBe("hi"));
    expect(switcher()!.value).toBe("hi");
    expect(startLanguage()).toBe("hi");
  });

  it("a saved English stays English", async () => {
    localStorage.setItem("dispatch:ui-language", "en");
    browser("hi-IN");
    await open();
    await waitFor(() => expect(switcher()).toBeTruthy());
    expect(shown()).toBe("en");
  });
});
