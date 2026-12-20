import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// Restored contacts come first (migration 0064) on a THROWAWAY MySQL, through the real HTTP routes and the real Prisma
// client, for every screen with a restore: Email Contacts, WhatsApp Contacts, Voicecall Contact, a list's members and the
// WhatsApp / Email follow-ups. Nothing is sent or called.
//
// Skipped unless IL_E2E_DATABASE_URL is set, and refused unless its database name starts with "il_e2e_". Run it with
// apps/api/scripts/il-e2e-throwaway-db.mjs.

const URL = process.env.IL_E2E_DATABASE_URL ?? "";
const DB_NAME = /\/([^/?]+)(\?|$)/.exec(URL.replace(/^mysql:\/\/[^@]*@/, "mysql://x@"))?.[1] ?? "";

describe.skipIf(!URL)("restored first (throwaway database)", () => {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  let prisma: any;
  let server: Server;
  let base = "";

  beforeAll(async () => {
    if (!DB_NAME.startsWith("il_e2e_")) throw new Error("IL_E2E_DATABASE_URL must name a throwaway database (il_e2e_…)");
    process.env.DATABASE_URL = URL;
    ({ prisma } = await import("../src/prisma.js"));
    const { createApp } = await import("../src/http/app.js");
    server = createApp().listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);
  afterAll(async () => {
    server?.close();
    await prisma?.$disconnect();
  });
  beforeEach(async () => {
    for (const m of ["listMembership", "list", "whatsAppContactTag", "whatsAppSend", "whatsAppSendBatch", "contact", "whatsAppContact", "aiCallCustomerEvent", "aiCallCustomer", "interestedLeadEmail", "interestedLead"]) await prisma[m].deleteMany();
  });

  let who = 0; // a new person per call: the API limits how much one may ask per minute
  async function call(method: string, path: string, body?: unknown) {
    const token = jwt.sign({ sub: `e2e-${++who}`, email: "admin@e2e.test", role: "ADMIN" }, process.env.JWT_ACCESS_SECRET!);
    const res = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: (await res.json().catch(() => null)) as any };
  }
  const ids = (r: { data: any }) => r.data.items.map((i: any) => i.id);
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n));
  const digits = (n: number) => `9198765${String(n).padStart(5, "0")}`;
  const ARCHIVED = { archivedAt: day(100), archiveReason: "sent" };

  /** The three contact pages: the same checks on each. Contact n is called "Person n" and was added on day n. */
  const SCREENS = [
    {
      name: "Email Contacts",
      model: "contact",
      list: "/api/contacts",
      data: (n: number) => ({ email: `p${n}@example.com`, firstName: "Person", lastName: String(n), phone: `+${digits(n)}`, gender: "female", genderSource: "manual", customFields: { city: "Salem" } }),
      add: (n: number) => ({ email: `P${n}@example.com`, firstName: "Again" }),
      archivedView: "status=ARCHIVED",
    },
    {
      name: "WhatsApp Contacts",
      model: "whatsAppContact",
      list: "/api/whatsapp/contacts",
      data: (n: number) => ({ phone: digits(n), firstName: "Person", lastName: String(n), gender: "female", genderSource: "manual" }),
      add: (n: number) => ({ phone: `+91 ${digits(n).slice(2)}`, firstName: "Again" }),
      archivedView: "status=ARCHIVED",
    },
    {
      name: "Voicecall Contact",
      model: "aiCallCustomer",
      list: "/api/ai-call-customers",
      data: (n: number) => ({ phone: `+${digits(n)}`, activePhone: `+${digits(n)}`, customerName: `Person ${n}`, gender: "female", genderSource: "manual", stage: "INTERESTED" }),
      add: (n: number) => ({ phone: digits(n).slice(2), customerName: "Again", gender: "unspecified" }),
      archivedView: "stage=ARCHIVED",
    },
  ];

  describe.each(SCREENS)("$name", (s) => {
    const create = (n: number, over: object = {}) => prisma[s.model].create({ data: { ...s.data(n), createdAt: day(n), ...over } });
    const many = async (count: number, over: (n: number) => object = () => ({})) => {
      const rows = [];
      for (let n = 0; n < count; n++) rows.push(await create(n, over(n)));
      return rows;
    };
    const list = (query = "") => call("GET", `${s.list}?pageSize=25${query}`);
    const restore = (id: string) => call("POST", `${s.list}/${id}/restore`);

    it("one restore: first on page 1 of 2, every contact once, and only restoredAt is new", async () => {
      const rows = await many(30, (n) => (n === 0 ? ARCHIVED : {}));
      expect(ids(await list())).not.toContain(rows[0].id);
      expect((await restore(rows[0].id)).data).toEqual({ restored: true });

      const [one, two] = [await list(), await list("&page=2")];
      expect(ids(one)[0]).toBe(rows[0].id);
      expect([...ids(one), ...ids(two)]).toEqual([rows[0].id, ...rows.slice(1).reverse().map((r: any) => r.id)]);
      expect([one.data.total, two.data.total]).toEqual([30, 30]);

      const after = await prisma[s.model].findUnique({ where: { id: rows[0].id } });
      const { updatedAt: _a, archivedAt: _b, archiveReason: _c, restoredAt: _d, ...kept } = rows[0];
      expect(after).toMatchObject({ ...kept, archivedAt: null, archiveReason: null });
      expect(after.restoredAt).toBeInstanceOf(Date);
    });

    it("the last restored is first; restoring again changes nothing; a contact added later is above", async () => {
      const rows = await many(4, (n) => (n < 2 ? ARCHIVED : {}));
      await restore(rows[1].id);
      await new Promise((r) => setTimeout(r, 5));
      await restore(rows[0].id);
      const order = [rows[0].id, rows[1].id, rows[3].id, rows[2].id];
      expect(ids(await list())).toEqual(order);
      expect((await restore(rows[1].id)).data).toEqual({ restored: false });
      expect(ids(await list())).toEqual(order);
      const added = await create(50, { createdAt: new Date() });
      expect(ids(await list())).toEqual([added.id, ...order]);
    });

    it("after a search in Restore: found by the same search, by name and by phone, first among the matches", async () => {
      const rows = await many(12, (n) => (n === 1 ? ARCHIVED : {}));
      expect(ids(await list(`&${s.archivedView}&search=${encodeURIComponent("person 1")}`))).toEqual([rows[1].id]);
      await restore(rows[1].id);
      expect(ids(await list(`&search=${encodeURIComponent("person 1")}`))).toEqual([rows[1].id, rows[11].id, rows[10].id]);
      for (const typed of ["98765 00001", "+91 98765 00001"]) expect(ids(await list(`&search=${encodeURIComponent(typed)}`))).toEqual([rows[1].id]);
    });

    it("never a duplicate: adding its number (or email) again is refused, before and after the restore", async () => {
      const [a] = await many(2, (n) => (n === 0 ? ARCHIVED : {}));
      for (const step of ["archived", "restored"]) {
        if (step === "restored") await restore(a.id);
        expect((await call("POST", s.list, s.add(0))).status, step).toBe(409);
        expect(await prisma[s.model].count()).toBe(2);
      }
      const after = await prisma[s.model].findUnique({ where: { id: a.id } });
      expect(after).toMatchObject(s.data(0)); // the saved name and gender, not "Again"
    });

    it("the Restore filter has its own order (date added): an earlier restore does not move a contact there", async () => {
      const rows = await many(3, (n) => ({ ...ARCHIVED, ...(n === 0 ? { restoredAt: day(90) } : {}) }));
      expect(ids(await list(`&${s.archivedView}`))).toEqual([rows[2].id, rows[1].id, rows[0].id]);
    });
  });

  it("Voicecall, Restore selected: all on top in the order they had, whatever order they were ticked in", async () => {
    const rows = [];
    for (let n = 0; n < 30; n++) rows.push(await prisma.aiCallCustomer.create({ data: { ...SCREENS[2]!.data(n), createdAt: day(n), ...(n < 3 ? ARCHIVED : {}) } }));
    const r = await call("POST", "/api/ai-call-customers/restore", { ids: [rows[1].id, rows[0].id, rows[2].id] });
    expect(r.data).toEqual({ restored: 3 });
    expect(ids(await call("GET", "/api/ai-call-customers?pageSize=25")).slice(0, 4)).toEqual([rows[2].id, rows[1].id, rows[0].id, rows[29].id]);
    expect(await prisma.aiCallCustomerEvent.count({ where: { type: "restored" } })).toBe(3); // the timeline
    // The AI call dialog's saved customers too.
    const { callableCustomers } = await import("../src/domain/aiCallCustomers.js");
    expect((await callableCustomers("en")).slice(0, 4).map((c) => c.id)).toEqual([rows[2].id, rows[1].id, rows[0].id, rows[29].id]);
  });

  it("opt-outs lifted by hand: Allow calls again, and a WhatsApp contact set back to Active (not a Resume)", async () => {
    const [a, b] = [await prisma.aiCallCustomer.create({ data: { ...SCREENS[2]!.data(0), createdAt: day(0), stage: "DO_NOT_CALL", doNotCall: true } }), await prisma.aiCallCustomer.create({ data: { ...SCREENS[2]!.data(1), createdAt: day(1) } })];
    expect((await call("POST", `/api/ai-call-customers/${a.id}/do-not-call/remove`, { reason: "asked to be called", consent: true })).status).toBe(200);
    expect(ids(await call("GET", "/api/ai-call-customers"))).toEqual([a.id, b.id]);

    const wa = [];
    for (const [n, status] of ["UNSUBSCRIBED", "PAUSED", "ACTIVE"].entries()) wa.push(await prisma.whatsAppContact.create({ data: { ...SCREENS[1]!.data(n), createdAt: day(n), status } }));
    for (const c of wa.slice(0, 2)) expect((await call("PUT", `/api/whatsapp/contacts/${c.id}`, { status: "ACTIVE" })).status).toBe(200);
    expect(ids(await call("GET", "/api/whatsapp/contacts"))).toEqual([wa[0].id, wa[2].id, wa[1].id]);
  });

  it("put back by a background event (a bounced email, a WhatsApp Meta could not deliver): first as well", async () => {
    const mail = [await prisma.contact.create({ data: { ...SCREENS[0]!.data(0), createdAt: day(0), ...ARCHIVED } }), await prisma.contact.create({ data: { ...SCREENS[0]!.data(1), createdAt: day(1) } })];
    await (await import("../src/domain/suppression.js")).suppressForBounce(mail[0].id, true);
    expect(ids(await call("GET", "/api/contacts"))).toEqual([mail[0].id, mail[1].id]);

    const wa = [await prisma.whatsAppContact.create({ data: { ...SCREENS[1]!.data(0), createdAt: day(0), ...ARCHIVED } }), await prisma.whatsAppContact.create({ data: { ...SCREENS[1]!.data(1), createdAt: day(1) } })];
    await (await import("../src/domain/contactArchive.js")).unarchiveWhatsAppAfterFailure(wa[0].id, day(99));
    expect(ids(await call("GET", "/api/whatsapp/contacts"))).toEqual([wa[0].id, wa[1].id]);
  });

  it("a list's members, and a WhatsApp contact's tags: kept, the restored contact first", async () => {
    const list = await prisma.list.create({ data: { name: "Salem" } });
    const rows = [];
    for (let n = 0; n < 3; n++) {
      const c = await prisma.contact.create({ data: { ...SCREENS[0]!.data(n), createdAt: day(n), ...(n === 0 ? ARCHIVED : {}) } });
      await prisma.listMembership.create({ data: { listId: list.id, contactId: c.id, addedAt: day(10 + n) } });
      rows.push(c);
    }
    await call("POST", `/api/contacts/${rows[0].id}/restore`);
    expect(ids(await call("GET", `/api/lists/${list.id}/members`))).toEqual([rows[0].id, rows[2].id, rows[1].id]);

    const w = await prisma.whatsAppContact.create({ data: { ...SCREENS[1]!.data(0), ...ARCHIVED } });
    await prisma.whatsAppContactTag.create({ data: { contactId: w.id, phone: w.phone, label: "Interested: Salon", kind: "interested" } });
    await call("POST", `/api/whatsapp/contacts/${w.id}/restore`);
    expect((await call("GET", "/api/whatsapp/contacts")).data.items[0].tags).toHaveLength(1);
  });

  it("follow-ups: a lead restored from Deleted is first on its WhatsApp tab and on the Email follow-ups", async () => {
    const leads = [];
    for (let n = 0; n < 3; n++) {
      const lead = await prisma.interestedLead.create({
        data: { callLogId: `log-${n}`, customerName: `Person ${n}`, phone: `+${digits(n)}`, waPhone: digits(n), language: "en", callDate: day(n), status: "new", interested: true, createdAt: day(n), ...(n === 0 ? { deletedAt: day(50), deletedByEmail: "x@e2e.test" } : {}) },
      });
      await prisma.interestedLeadEmail.create({ data: { leadId: lead.id, status: "new", createdAt: day(n) } });
      leads.push(lead);
    }
    const { listLeads } = await import("../src/domain/interestedLeads/store.js");
    const { listEmails } = await import("../src/domain/emailFollowups/service.js");
    const { restoreLead } = await import("../src/domain/interestedLeads/deleteLeads.js");
    await restoreLead(leads[0].id, { id: "e2e", email: "admin@e2e.test" } as any);
    const order = [leads[0].id, leads[2].id, leads[1].id];
    expect((await listLeads({ tab: "leads", page: 1, pageSize: 2 })).items.map((l) => l.id)).toEqual(order.slice(0, 2));
    expect((await listLeads({ tab: "leads", page: 2, pageSize: 2 })).items.map((l) => l.id)).toEqual(order.slice(2));
    expect((await listEmails({ tab: "all", page: 1, pageSize: 2 })).items.map((e) => e.lead.id)).toEqual(order.slice(0, 2));
    expect((await listEmails({ tab: "all", page: 2, pageSize: 2 })).items.map((e) => e.lead.id)).toEqual(order.slice(2));
  });
});
