import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fakePrismaInterestedLeads.js";

// Interested leads — two additive changes:
//   A. INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES (default off): an OPT-OUT (only that reason) also sets the number's
//      WhatsApp contact to UNSUBSCRIBED when it is ACTIVE or PAUSED; BLOCKED / UNSUBSCRIBED stay, no contact is ever
//      created, "Wrong lead" and "Do not contact" never do it. Unsubscribed contacts are on the AI-call do-not-call list.
//   B. "Remove from opt-out list" (admins only): deletes the one row, restores nothing, logs who / when with the
//      number masked, and leaves a contact the opt-out unsubscribed as it is (with a note to change it by hand).
// No network.

// The AI-call do-not-call list also reads email contacts: an empty table here.
vi.mock("../src/prisma.js", async () => {
  const { db } = await import("./fakePrismaInterestedLeads.js");
  return { prisma: { ...db, contact: { findMany: async () => [] } } };
});

const realFetch = globalThis.fetch;
const outbound = vi.fn(async () => {
  throw new Error("no network in these tests");
});
let server: Server;
let base = "";
const IL = "/api/interested-leads";
const NOON_IST = new Date("2026-12-12T12:00:00+05:30");
const PHONE = "919876500001";
const SWITCH = "INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES";

type Who = "ADMIN" | "EDITOR";
const token = (who: Who) => jwt.sign({ sub: `ou-${who}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);
async function call(method: string, path: string, who: Who = "ADMIN", body?: unknown) {
  const h: Record<string, string> = { Authorization: `Bearer ${token(who)}` };
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await realFetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: (await res.json().catch(() => null)) as any };
}

const contact = (status: string | null) => (status ? fake.seed("whatsAppContact", { phone: PHONE, status, firstName: "Ravi" }) : null);
const lead = (o: Record<string, unknown> = {}) => fake.seed("interestedLead", { phone: `+${PHONE}`, waPhone: PHONE, customerName: "Ravi Kumar", language: "ta", status: "new", ...o });
const statusOf = () => fake.tables.whatsAppContact.find((c) => c.phone === PHONE)?.status;
const events = (type: string) => fake.tables.interestedLeadEvent.filter((e) => e.type === type);
const contacts = () => import("../src/domain/interestedLeads/contacts.js");
const actor = { id: "u1", email: "admin@test" };

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOON_IST);
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server?.close();
  vi.useRealTimers();
});
beforeEach(async () => {
  fake.reset();
  (await import("../src/domain/interestedLeads/store.js")).resetStoreState();
  vi.setSystemTime(NOON_IST);
  delete process.env[SWITCH];
  outbound.mockClear();
  globalThis.fetch = outbound as unknown as typeof fetch;
});
afterEach(() => {
  delete process.env[SWITCH];
  expect(outbound).not.toHaveBeenCalled();
  globalThis.fetch = realFetch;
});

/* ================================================================== A. Stop → Unsubscribed */

describe("opt-out → WhatsApp contact Unsubscribed (INTERESTED_LEADS_OPTOUT_UNSUBSCRIBES)", () => {
  it("switch off (default): the opt-out list only — the contact is not changed, nothing else written", async () => {
    contact("ACTIVE");
    const r = await (await contacts()).suppressNumber({ phone: PHONE, reason: "opted_out", leadId: null, actor: null });
    expect(r.added).toBe(true);
    expect(statusOf()).toBe("ACTIVE");
    expect(fake.writes.filter((w) => w.startsWith("whatsAppContact."))).toEqual([]);
    expect(events("contact_unsubscribed")).toEqual([]);
    // "off" spellings
    for (const v of ["", "false", "0", "no", "maybe"]) {
      process.env[SWITCH] = v;
      await (await contacts()).suppressNumber({ phone: PHONE, reason: "opted_out", actor: null });
      expect(statusOf(), v).toBe("ACTIVE");
    }
  });

  it("switch on: ACTIVE and PAUSED → UNSUBSCRIBED (logged, number masked); BLOCKED and UNSUBSCRIBED stay; a missing contact is never created", async () => {
    process.env[SWITCH] = "true";
    const { suppressNumber } = await contacts();
    for (const before of ["ACTIVE", "PAUSED"]) {
      fake.reset();
      contact(before);
      await suppressNumber({ phone: PHONE, reason: "opted_out", leadId: "lead-1", actor: null });
      expect(statusOf(), before).toBe("UNSUBSCRIBED");
      const row = fake.tables.interestedLeadSuppression[0]!;
      expect(events("contact_unsubscribed")).toEqual([
        expect.objectContaining({ leadId: "lead-1", oldValue: before, newValue: "UNSUBSCRIBED", detail: expect.stringContaining(`opt-out row ${row.id}`) }),
      ]);
      expect(events("contact_unsubscribed")[0]!.detail).toContain("91******0001");
      expect(events("contact_unsubscribed")[0]!.detail).not.toContain(PHONE);
    }
    for (const before of ["BLOCKED", "UNSUBSCRIBED"]) {
      fake.reset();
      contact(before);
      await suppressNumber({ phone: PHONE, reason: "opted_out", actor: null });
      expect(statusOf(), before).toBe(before);
      expect(events("contact_unsubscribed")).toEqual([]);
    }
    fake.reset();
    await suppressNumber({ phone: PHONE, reason: "opted_out", actor: null });
    expect(fake.tables.whatsAppContact).toEqual([]);
    expect(fake.writes.filter((w) => w.startsWith("whatsAppContact."))).toEqual([]);
    expect(fake.tables.interestedLeadSuppression).toHaveLength(1); // the opt-out itself is saved as before
  });

  it("switch on: 'Wrong lead' and 'Do not contact' never unsubscribe; 'Add to opt-out' with Opted out does", async () => {
    process.env[SWITCH] = "true";
    contact("ACTIVE");
    const wrong = lead();
    expect((await call("POST", `${IL}/leads/${wrong.id}/wrong-lead`, "EDITOR", { note: "not interested" })).status).toBe(200);
    expect(statusOf()).toBe("ACTIVE");
    expect(fake.tables.interestedLeadSuppression[0]).toMatchObject({ reason: "wrong_lead" });

    fake.reset();
    contact("ACTIVE");
    const dnc = lead();
    expect((await call("POST", `${IL}/leads/${dnc.id}/opt-out`, "EDITOR", { reason: "do_not_contact" })).status).toBe(200);
    expect(statusOf()).toBe("ACTIVE");

    fake.reset();
    contact("ACTIVE");
    const out = lead();
    expect((await call("POST", `${IL}/leads/${out.id}/opt-out`, "EDITOR", { reason: "opted_out" })).status).toBe(200);
    expect(statusOf()).toBe("UNSUBSCRIBED");
  });

  it("switch on: a 'Stop / நிறுத்து' button tap after the follow-up → opt-out list AND contact Unsubscribed (the worker's check)", async () => {
    process.env[SWITCH] = "true";
    contact("ACTIVE");
    fake.seed("interestedLeadSettings", { id: "default", mode: "review_first", templateMapConvertedAt: new Date() });
    const sentAt = new Date(NOON_IST.getTime() - 60 * 60_000);
    const ws = fake.seed("whatsAppSend", { phone: PHONE, status: "DELIVERED", sentAt, deliveredAt: sentAt });
    const l = lead({ status: "sent", sentAt, result: "delivered" });
    fake.seed("interestedLeadSend", { leadId: l.id, attempt: 1, via: "manual", status: "delivered", whatsappSendId: ws.id, sentAt, deliveredAt: sentAt });
    fake.seed("whatsAppInboundMessage", { phone: PHONE, sentAt: new Date(sentAt.getTime() + 5 * 60_000), messageType: "button", body: "Stop / நிறுத்து", replyPayload: "Stop / நிறுத்து" });
    const engine = await import("../src/domain/interestedLeads/engine.js");
    engine.resetEngineState();
    await engine.interestedLeadsTick(new Date());
    expect(fake.tables.interestedLeadSuppression).toEqual([expect.objectContaining({ phone: PHONE, reason: "opted_out", addedByEmail: null })]);
    expect(statusOf()).toBe("UNSUBSCRIBED");
    expect(fake.tables.interestedLead.find((x) => x.id === l.id)).toMatchObject({ result: "opted_out" });
  });

  it("the existing AI-call do-not-call list: an unsubscribed contact is on it (switch on); with the switch off it is not", async () => {
    const { loadDoNotCallPhones } = await import("../src/domain/aiCalls.js");
    contact("ACTIVE");
    await (await contacts()).suppressNumber({ phone: PHONE, reason: "opted_out", actor: null });
    expect((await loadDoNotCallPhones("91")).has(`+${PHONE}`)).toBe(false);

    fake.reset();
    process.env[SWITCH] = "on";
    contact("ACTIVE");
    await (await contacts()).suppressNumber({ phone: PHONE, reason: "opted_out", actor: null });
    expect((await loadDoNotCallPhones("91")).has(`+${PHONE}`)).toBe(true);
  });

  it("the page's config says whether the switch is on (for the Add to opt-out text)", async () => {
    expect((await call("GET", `${IL}/config`)).data.optOutUnsubscribes).toBe(false);
    process.env[SWITCH] = "true";
    expect((await call("GET", `${IL}/config`)).data.optOutUnsubscribes).toBe(true);
  });
});

/* ================================================================== B. Remove from opt-out list */

describe("Remove from opt-out list (admins only)", () => {
  it("admin: the one row removed, nothing restored, logged with who and the masked number", async () => {
    const l = lead();
    expect((await call("POST", `${IL}/leads/${l.id}/opt-out`, "EDITOR", { reason: "opted_out" })).status).toBe(200);
    const other = fake.seed("interestedLeadSuppression", { phone: "919876500099", reason: "do_not_contact" });
    expect(fake.tables.interestedLead.find((x) => x.id === l.id)!.status).toBe("dismissed");

    const r = await call("POST", `${IL}/leads/${l.id}/remove-opt-out`, "ADMIN");
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toEqual({ removed: true, phone: "91******0001", reason: "opted_out", contactNote: null });
    expect(fake.tables.interestedLeadSuppression.map((s) => s.id)).toEqual([other.id]); // only this number's row
    // Nothing restored: the lead stays dismissed, no tag, nothing queued.
    expect(fake.tables.interestedLead.find((x) => x.id === l.id)!.status).toBe("dismissed");
    expect(fake.tables.whatsAppContactTag).toEqual([]);
    expect(fake.tables.whatsAppSend).toEqual([]);
    const ev = events("unsuppressed");
    expect(ev).toEqual([expect.objectContaining({ leadId: l.id, oldValue: "opted_out", newValue: "91******0001", userEmail: "admin@test" })]);
    expect(ev[0]!.detail).toContain("removed from the opt-out list (was Opted out); nothing restored");
    expect(JSON.stringify(ev)).not.toContain(PHONE);
    expect(ev[0]!.createdAt).toBeInstanceOf(Date);
  });

  it("editor: refused (403), the row stays; not on the list: 404", async () => {
    const l = lead();
    await (await contacts()).suppressNumber({ phone: PHONE, reason: "opted_out", leadId: l.id, actor });
    const r = await call("POST", `${IL}/leads/${l.id}/remove-opt-out`, "EDITOR");
    expect(r.status).toBe(403);
    expect(fake.tables.interestedLeadSuppression).toHaveLength(1);
    expect(events("unsuppressed")).toEqual([]);

    const clean = fake.seed("interestedLead", { phone: "+919876500002", waPhone: "919876500002", status: "new" });
    expect((await call("POST", `${IL}/leads/${clean.id}/remove-opt-out`, "ADMIN")).status).toBe(404);
  });

  it("a contact the opt-out set to Unsubscribed stays Unsubscribed, with a note; one unsubscribed by hand gets no note", async () => {
    process.env[SWITCH] = "true";
    contact("ACTIVE");
    const l = lead();
    await (await contacts()).suppressNumber({ phone: PHONE, reason: "opted_out", leadId: l.id, actor: null });
    expect(statusOf()).toBe("UNSUBSCRIBED");
    const r = await call("POST", `${IL}/leads/${l.id}/remove-opt-out`, "ADMIN");
    expect(r.status).toBe(200);
    expect(r.data.contactNote).toMatch(/stays Unsubscribed.*set it back by hand in WhatsApp Contacts/);
    expect(statusOf()).toBe("UNSUBSCRIBED");
    expect(events("unsuppressed")[0]!.detail).toContain("the WhatsApp contact stays Unsubscribed");

    // Unsubscribed by hand (no opt-out event for this row): no note.
    fake.reset();
    contact("UNSUBSCRIBED");
    const m = lead();
    await (await contacts()).suppressNumber({ phone: PHONE, reason: "do_not_contact", leadId: m.id, actor });
    const r2 = await call("POST", `${IL}/leads/${m.id}/remove-opt-out`, "ADMIN");
    expect(r2.data.contactNote).toBeNull();
    expect(statusOf()).toBe("UNSUBSCRIBED");
  });
});
