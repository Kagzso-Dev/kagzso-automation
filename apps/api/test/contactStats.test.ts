import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The Contacts pages' stats bar: GET /api/contacts/stats?channel=…. Prisma is mocked, so each test can see exactly
// which tables a channel's stats read. The real-database check (scripts in the PR notes) covers the SQL itself.

const count = () => vi.fn(async (_args?: unknown) => 0);
const db = {
  contact: { count: count() },
  whatsAppContact: { count: count() },
  aiCallCustomer: { count: count() },
  emailLog: { count: count() },
  whatsAppSend: { count: count() },
  scheduledSendLedger: { count: count() },
  scheduledSendRun: { findMany: vi.fn(async () => []) },
  $queryRaw: vi.fn(async (..._args: unknown[]) => [{ n: 0n }]),
};
vi.mock("../src/prisma.js", () => ({ prisma: db }));
vi.mock("../src/domain/sendSchedule.js", () => ({
  getSendSchedule: vi.fn(async () => null),
  pendingForSchedule: vi.fn(async () => null),
}));

/** Which mocked tables were read (by name). */
function tablesRead(): string[] {
  const read: string[] = [];
  for (const [name, model] of Object.entries(db)) {
    if (typeof model === "function") {
      if (model.mock.calls.length) read.push(name);
    } else {
      for (const fn of Object.values(model)) if (fn.mock.calls.length) read.push(name);
    }
  }
  return read.sort();
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.ENABLE_SEND_SCHEDULE;
  delete process.env.ENABLE_WHATSAPP_SCHEDULE;
  delete process.env.ENABLE_CALL_SCHEDULE;
});

describe("each channel counts only its own table", () => {
  it("email: contacts + email_logs only", async () => {
    db.contact.count.mockResolvedValueOnce(1234);
    const { getContactStats } = await import("../src/domain/contactStats.js");
    const s = await getContactStats("email");
    expect(s.total).toBe(1234);
    expect(tablesRead()).toEqual(["contact", "emailLog", "scheduledSendLedger"]);
    expect(db.scheduledSendLedger.count.mock.calls[0]?.[0]).toMatchObject({ where: { channel: "email" } });
  });

  it("whatsapp: whatsapp_contacts + whatsapp_sends only", async () => {
    db.whatsAppContact.count.mockResolvedValueOnce(702);
    const { getContactStats } = await import("../src/domain/contactStats.js");
    const s = await getContactStats("whatsapp");
    expect(s.total).toBe(702);
    expect(tablesRead()).toEqual(["scheduledSendLedger", "whatsAppContact", "whatsAppSend"]);
    expect(db.scheduledSendLedger.count.mock.calls[0]?.[0]).toMatchObject({ where: { channel: "whatsapp" } });
  });

  it("calls-ta: that language's customers only, deleted ones left out", async () => {
    db.aiCallCustomer.count.mockResolvedValueOnce(57);
    db.$queryRaw.mockResolvedValueOnce([{ n: 4n }]);
    const { getContactStats } = await import("../src/domain/contactStats.js");
    const s = await getContactStats("calls-ta");
    expect(s).toMatchObject({ total: 57, sentToday: 4 });
    expect(tablesRead()).toEqual(["$queryRaw", "aiCallCustomer", "scheduledSendLedger"]);
    expect(db.aiCallCustomer.count).toHaveBeenCalledWith({ where: { deletedAt: null, archivedAt: null, language: "ta" } });
    expect(db.aiCallCustomer.count).toHaveBeenCalledWith({ where: { deletedAt: null, archivedAt: { not: null }, language: "ta" } });
    expect(db.$queryRaw.mock.calls[0]?.slice(1)).toContain("ta"); // the language is a bound value of the join
    expect(db.scheduledSendLedger.count.mock.calls[0]?.[0]).toMatchObject({ where: { channel: "calls-ta" } });
  });

  it("Total is a COUNT(*) of active (non-archived) contacts: no search or status filter reaches it", async () => {
    const { getContactStats } = await import("../src/domain/contactStats.js");
    await getContactStats("email");
    await getContactStats("whatsapp");
    expect(db.contact.count).toHaveBeenCalledWith({ where: { archivedAt: null } });
    expect(db.whatsAppContact.count).toHaveBeenCalledWith({ where: { archivedAt: null } });
  });

  it("archived contacts (0048) are counted apart: Total leaves them out, 'archived' has them", async () => {
    db.contact.count.mockImplementation(async (a?: unknown) => ((a as { where?: { archivedAt?: unknown } } | undefined)?.where?.archivedAt === null ? 40 : 3));
    const { getContactStats } = await import("../src/domain/contactStats.js");
    const s = await getContactStats("email");
    expect(s.total).toBe(40);
    expect(s.archived).toBe(3);
    expect(db.contact.count).toHaveBeenCalledWith({ where: { archivedAt: { not: null } } });
    db.contact.count.mockReset();
    db.contact.count.mockResolvedValue(0);
  });

  it("no schedule: pending and next run say so; switch off: 'off'", async () => {
    const { getContactStats } = await import("../src/domain/contactStats.js");
    expect((await getContactStats("whatsapp")).nextRun.state).toBe("off");
    process.env.ENABLE_WHATSAPP_SCHEDULE = "true";
    const s = await getContactStats("whatsapp");
    expect(s.pending).toBeNull();
    expect(s.nextRun.state).toBe("none");
    expect(s.timezone).toBe("Asia/Kolkata");
  });
});

describe("GET /api/contacts/stats", () => {
  let server: Server;
  let base = "";
  const token = jwt.sign({ sub: "u-admin", email: "admin@test", role: "ADMIN" }, process.env.JWT_ACCESS_SECRET!);
  const get = (q: string, auth = true) =>
    fetch(`${base}/api/contacts/stats${q}`, { headers: auth ? { Authorization: `Bearer ${token}` } : {} });

  beforeAll(async () => {
    process.env.ENABLE_AI_CALLS = "true";
    const { createApp } = await import("../src/http/app.js");
    server = createApp().listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("requires sign-in", async () => {
    expect((await get("?channel=whatsapp", false)).status).toBe(401);
  });

  it.each(["", "?channel=", "?channel=linkedin", "?channel=WHATSAPP", "?channel=calls-xx", "?channel=calls-", "?channel=contacts"])(
    "invalid channel %s → 400, no database read",
    async (q) => {
      const res = await get(q);
      expect(res.status).toBe(400);
      expect(tablesRead()).toEqual([]);
    },
  );

  it.each([
    ["email", "contact"],
    ["whatsapp", "whatsAppContact"],
    ["calls-en", "aiCallCustomer"],
  ])("channel=%s → 200 from its own table (%s)", async (channel, table) => {
    const res = await get(`?channel=${channel}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { channel: string; total: number };
    expect(body.channel).toBe(channel);
    expect(tablesRead()).toContain(table);
    for (const other of ["contact", "whatsAppContact", "aiCallCustomer"].filter((t) => t !== table)) {
      expect(tablesRead()).not.toContain(other);
    }
  });

  it("a search or status in the URL is ignored: same Total", async () => {
    db.whatsAppContact.count.mockResolvedValue(702);
    const a = (await (await get("?channel=whatsapp")).json()) as { total: number };
    const b = (await (await get("?channel=whatsapp&search=abc&status=BLOCKED")).json()) as { total: number };
    expect(a.total).toBe(702);
    expect(b.total).toBe(702);
    expect(db.whatsAppContact.count).toHaveBeenCalledWith({ where: { archivedAt: null } });
    db.whatsAppContact.count.mockResolvedValue(0);
  });

  it("/stats is not swallowed by GET /api/contacts/:id", async () => {
    const res = await get("?channel=email");
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty("total");
  });
});
