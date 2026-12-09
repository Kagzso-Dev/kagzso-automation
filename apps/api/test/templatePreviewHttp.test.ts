import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// POST /api/templates/:id/preview with the real renderer: every built-in variable, adjacent variables, undeclared
// ones, empty lists, Letter and Meeting. The Template table is a fake (one row at a time).

const h = vi.hoisted(() => ({ tpl: null as Record<string, unknown> | null }));
vi.mock("../src/prisma.js", () => ({ prisma: { template: { findUnique: async () => h.tpl } } }));

let server: Server;
let base = "";
beforeAll(async () => {
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const token = jwt.sign({ sub: "u", email: "a@test", role: "EDITOR" }, process.env.JWT_ACCESS_SECRET!);
const preview = (variables: Record<string, string>, auth = true) =>
  fetch(`${base}/api/templates/t1/preview`, {
    method: "POST",
    headers: { ...(auth ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
    body: JSON.stringify({ variables }),
  });
const sample = (names: string[]) => Object.fromEntries(names.map((v) => [v, `«${v}»`]));

const BODY = "<p>{{first_name}}{{last_name}} {{email}} {{status}} {{unsubscribe_url}} {{image}} {{video_link}} [{{undeclared}}]</p>";
const row = (over: Record<string, unknown>) => ({
  id: "t1", name: "Kagzso_Introduction", kind: "LETTER", subject: "Hi {{first_name}}", htmlBody: BODY, textBody: null,
  links: [{ label: "Visit", url: "https://kagzso.test" }], meeting: null, imageUrl: null, videoUrl: null,
  images: ["https://img.test/a.png"], videos: [{ url: "https://video.test/v" }],
  variables: ["first_name", "last_name", "email", "status"], ...over,
});

describe("preview route", () => {
  it("Letter: every built-in variable, adjacent ones and an undeclared one render", async () => {
    h.tpl = row({});
    const r = await preview(sample(["first_name", "last_name", "email", "status"]));
    expect(r.status).toBe(200);
    const out = (await r.json()) as { subject: string; html: string; text: string };
    expect(out.subject).toBe("Hi «first_name»");
    expect(out.html).toContain("«first_name»«last_name» «email» «status»");
    expect(out.html).toContain("/api/unsubscribe/preview");
    expect(out.html).toContain('src="https://img.test/a.png"');
    expect(out.html).toContain("https://video.test/v");
    expect(out.html).toContain("[]"); // undeclared → empty, no error
    expect(out.html).not.toMatch(/\{\{|\}\}/);
  });

  it("Meeting: renders the meeting card too", async () => {
    h.tpl = row({ kind: "MEETING", meeting: { title: "Intro call with {{first_name}}", startAt: "2026-12-15T10:00", endAt: "2026-12-15T10:30", timezone: "Asia/Kolkata" } });
    const r = await preview(sample(["first_name", "last_name", "email", "status"]));
    expect(r.status).toBe(200);
    expect(((await r.json()) as { html: string }).html).toContain("Intro call with «first_name»");
  });

  it("old rows with null lists and no declared variables still render", async () => {
    h.tpl = row({ links: null, images: null, videos: null, variables: null, htmlBody: "<p>x {{first_name}}</p>" });
    const r = await preview({});
    expect(r.status).toBe(200);
    expect(((await r.json()) as { html: string }).html).toContain("<p>x </p>");
  });

  it("a declared variable with no value is a clear 400, not a crash", async () => {
    h.tpl = row({ variables: ["first_name", "company"], htmlBody: "<p>{{company}}</p>" });
    const r = await preview(sample(["first_name"]));
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toContain('"company"');
  });

  it("unknown template is 404; no sign-in is 401", async () => {
    h.tpl = null;
    expect((await preview({})).status).toBe(404);
    expect((await preview({}, false)).status).toBe(401);
  });
});
