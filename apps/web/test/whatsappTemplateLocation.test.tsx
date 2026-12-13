import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SendWhatsApp } from "../src/components/SendWhatsApp";
import { CreateInMetaForm } from "../src/components/WhatsAppTemplateCreate";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";

// LOCATION header templates in the UI (canned API, nothing sent to Meta): the
// create form's Location header option, and the Send dialog's location — the
// template's default, a different one for one send, or a required one when the
// template has no default. Templates without a location header send as before.

const OFFICE = { latitude: 13.0827, longitude: 80.2707, name: "Kagzso Office", address: "1 Anna Salai, Chennai" };
const TEMPLATES = [
  { id: "t_plain", name: "Plain Intro", providerTemplateName: "plain_intro", variables: [], buttonLabels: [], headerType: null, headerLocation: null },
  { id: "t_nodef", name: "Visit Us", providerTemplateName: "visit_us", variables: [], buttonLabels: [], headerType: "LOCATION", headerLocation: null },
  { id: "t_def", name: "Visit Office", providerTemplateName: "visit_office", variables: [], buttonLabels: [], headerType: "LOCATION", headerLocation: OFFICE },
];
const sends: Record<string, unknown>[] = [];

vi.mock("../src/lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/lib/api")>();
  return {
    ...real,
    api: vi.fn(async (path: string, init: { method?: string; json?: Record<string, unknown> } = {}) => {
      if (path === "/api/branding") return { labels: { appName: "Kagzso" }, customized: [] };
      if (path === "/api/whatsapp/templates") return { items: TEMPLATES };
      if (path.startsWith("/api/whatsapp/templates/verify")) {
        return {
          checkedAt: new Date().toISOString(),
          error: null,
          items: TEMPLATES.map((t) => ({ id: t.id, status: "verified", metaStatus: "APPROVED", reason: "", headerNeedsParameter: t.headerType })),
        };
      }
      if (path === "/api/whatsapp/send" && init.method === "POST") {
        sends.push(init.json!);
        return { batchId: "b1" };
      }
      if (path.startsWith("/api/template-drafts")) return { enabled: false, items: [] };
      throw new Error(`unexpected API call: ${path}`);
    }),
  };
});

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <ConfirmProvider>{ui}</ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  sends.length = 0;
});
afterEach(cleanup);

describe("Send dialog", () => {
  const open = async () => {
    wrap(<SendWhatsApp recipients={[{ id: "c1", phone: "919876500001" }]} source="whatsapp" onClose={() => {}} />);
    await screen.findByRole("option", { name: "Visit Office" }); // verified + loaded
  };
  const pick = (id: string) => fireEvent.change(screen.getByRole("combobox"), { target: { value: id } });
  const start = () => fireEvent.click(screen.getByRole("button", { name: /Start sending/ }));

  it("lists location templates as sendable; a plain template sends exactly as before", async () => {
    await open();
    expect(screen.getByRole("option", { name: "Visit Us" })).toBeTruthy();
    pick("t_plain");
    expect(screen.queryByText("Location (template header)")).toBeNull();
    start();
    await waitFor(() => expect(sends).toHaveLength(1));
    expect(sends[0]).toEqual({ templateId: "t_plain", contactIds: ["c1"], source: "whatsapp", purgeAfter: false });
  });

  it("no default location: the location is required and checked before anything is sent", async () => {
    await open();
    pick("t_nodef");
    expect(screen.getByText(/no default location/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Latitude"), { target: { value: "95" } });
    start();
    expect(await screen.findByText("The latitude must be between -90 and 90")).toBeTruthy();
    expect(screen.getByText("Enter the place name")).toBeTruthy();
    expect(sends).toHaveLength(0);

    fireEvent.change(screen.getByLabelText("Latitude"), { target: { value: "13.0827" } });
    fireEvent.change(screen.getByLabelText("Longitude"), { target: { value: "80.2707" } });
    fireEvent.change(screen.getByLabelText("Place name"), { target: { value: "Kagzso Office" } });
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "1 Anna Salai, Chennai" } });
    start();
    await waitFor(() => expect(sends).toHaveLength(1));
    expect(sends[0]).toMatchObject({ templateId: "t_nodef", headerLocation: OFFICE });
  });

  it("with a default: shows it and sends without a location (the server uses the default)", async () => {
    await open();
    pick("t_def");
    expect(screen.getByText(/Kagzso Office · 13.0827, 80.2707/)).toBeTruthy();
    expect(screen.queryByLabelText("Latitude")).toBeNull();
    start();
    await waitFor(() => expect(sends).toHaveLength(1));
    expect(sends[0]).not.toHaveProperty("headerLocation");
  });

  it("'Use a different location' starts from the default and sends the edited one", async () => {
    await open();
    pick("t_def");
    fireEvent.click(screen.getByLabelText("Use a different location for this send"));
    expect((screen.getByLabelText("Place name") as HTMLInputElement).value).toBe("Kagzso Office");
    fireEvent.change(screen.getByLabelText("Place name"), { target: { value: "Branch" } });
    start();
    await waitFor(() => expect(sends).toHaveLength(1));
    expect(sends[0]).toMatchObject({ headerLocation: { ...OFFICE, name: "Branch" } });
  });
});

describe("Create in Meta form", () => {
  it("offers a Location header: no text or file box, the note, and a map-pin preview", async () => {
    wrap(<CreateInMetaForm onClose={() => {}} />);
    const header = screen.getAllByRole("combobox").find((s) => (s as HTMLSelectElement).value === "NONE")!;
    expect(screen.getByRole("option", { name: "Location" })).toBeTruthy();
    fireEvent.change(header, { target: { value: "LOCATION" } });
    expect(screen.getByText("Location is supplied at send time.")).toBeTruthy();
    expect(document.querySelector('input[type="file"]')).toBeNull();
    expect(screen.queryByPlaceholderText("Kagzso")).toBeNull();
    expect(screen.getByLabelText("Location header")).toBeTruthy();
  });
});
