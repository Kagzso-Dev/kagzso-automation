import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fakePrismaInterestedLeads.js";

// "Already received": what a customer was sent before, on both channels, matched by phone and by email address; and that
// it only reads. No network, no MySQL. The numbers are not real.

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaInterestedLeads.js")).db }));

let server: Server;
let base = "";
let seq = 0;
const API = "/api/earlier-messages";
const call = async (body: unknown, role: "ADMIN" | "EDITOR" | null = "ADMIN") => {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (role) headers.Authorization = `Bearer ${jwt.sign({ sub: `em-${role}-${seq}`, email: `${role.toLowerCase()}@test`, role }, process.env.JWT_ACCESS_SECRET!)}`;
  const r = await fetch(base + API, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: r.status, data: (await r.json()) as any };
};
/** The answer for one WhatsApp (or email) lead. */
const ask = async (leadId: string, channel = "whatsapp", templateId?: string) => (await call({ channel, leads: [{ leadId, templateId }] })).data.items[0];

beforeAll(async () => {
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  (await import("../src/domain/emailFollowups/deps.js")).setEmailFollowupDeps({
    customerFor: async (lead) => ({ email: fake.tables.aiCallCustomer.find((c) => c.phone === lead.phone)?.email ?? null, doNotCall: false, businessName: null }),
    isSuppressed: async () => false,
    domainAllowed: async () => true,
  });
});
afterAll(async () => {
  server?.close();
  (await import("../src/domain/emailFollowups/deps.js")).setEmailFollowupDeps();
});

const DAY = (n: number) => new Date(`2026-12-${String(n).padStart(2, "0")}T06:00:00Z`);
const DIGITS = "919876500001";
beforeEach(() => {
  seq++;
  fake.reset();
  fake.seed("interestedLeadSettings", { id: "default", templateMapConvertedAt: new Date() });
  for (const [id, name] of [["wt-menu", "Menu"], ["wt-other", "Other"]]) fake.seed("whatsAppTemplate", { id, name });
  for (const [id, name] of [["et-menu", "Menu mail"], ["et-news", "News"]]) fake.seed("template", { id, name });
  fake.seed("followUpTemplateCopy", { id: "copy-menu", sourceTemplateId: "wt-menu", name: "Menu", kind: "industry" });
});
afterEach(() => expect(fake.writes).toEqual([])); // it only reads

function lead(o: Record<string, unknown> = {}) {
  const l = fake.seed("interestedLead", { callLogId: `log-${fake.tables.interestedLead.length}`, phone: `+${DIGITS}`, waPhone: DIGITS, callDate: DAY(20), status: "new", interested: true, copyId: "copy-menu", ...o });
  return l.id as string;
}
const customer = (o: Record<string, unknown> = {}) => fake.seed("aiCallCustomer", { phone: `+${DIGITS}`, email: null, ...o });
const wa = (o: Record<string, unknown> = {}) => fake.seed("whatsAppSend", { phone: DIGITS, batchId: "wb-1", templateId: "wt-other", status: "DELIVERED", sentAt: DAY(10), ...o });
/** One email of a bulk send: its item, and the log it is linked to. */
function email(o: { to?: string; status?: string; log?: string | null; batchId?: string; templateId?: string; at?: Date; key?: string } = {}) {
  const to = o.to ?? "c1@example.com";
  const contactId = (fake.tables.contact.find((c) => c.email === to) ?? fake.seed("contact", { email: to })).id;
  const batchId = o.batchId ?? "eb-1";
  const templateId = o.templateId ?? "et-news";
  if (!fake.tables.manualSendBatch.some((b) => b.id === batchId)) fake.seed("manualSendBatch", { id: batchId, templateId });
  const at = o.at ?? DAY(12);
  const log = o.log === null ? null : fake.seed("emailLog", { contactId, status: o.log ?? "DELIVERED", idempotencyKey: `${o.key ?? "manual"}:${templateId}:${contactId}:1`, sentAt: at });
  return fake.seed("manualSendBatchItem", { batchId, contactId, email: to, status: o.status ?? "SENT", sentAt: at, emailLogId: log?.id ?? null });
}

describe("what the popup is told", () => {
  it("no earlier message: nothing to warn about", async () => {
    const id = lead();
    customer({ email: "c1@example.com" });
    wa({ phone: "919999999999" });
    email({ to: "someone@example.com" });
    expect(await ask(id)).toEqual({ id, received: false, lastAt: null, blocked: false, messages: [] });
  });

  it("an earlier WhatsApp: template, date, who sent it and its status, newest first; no phone or address in the answer", async () => {
    const id = lead();
    fake.seed("interestedLeadSend", { leadId: "other", batchId: "wb-auto", via: "auto", templateId: "wt-other" });
    fake.seed("scheduledSendRun", { batchId: "wb-schedule", channel: "whatsapp" });
    wa({ batchId: "wb-auto", status: "READ", sentAt: DAY(11) });
    wa({ batchId: "wb-schedule", status: "SENT", sentAt: DAY(9) });
    wa({ batchId: "wb-hand", sentAt: DAY(10) });
    wa({ batchId: null, templateId: null, sentAt: DAY(8) });
    for (const status of ["SKIPPED", "CANCELLED"]) wa({ status }); // never sent
    const r = await ask(id);
    expect(r).toMatchObject({ received: true, lastAt: DAY(11).toISOString(), blocked: false });
    expect(r.messages).toEqual([
      { channel: "whatsapp", kind: "template", template: "Other", at: DAY(11).toISOString(), by: "auto", status: "read" },
      { channel: "whatsapp", kind: "template", template: "Other", at: DAY(10).toISOString(), by: "person", status: "delivered" },
      { channel: "whatsapp", kind: "template", template: "Other", at: DAY(9).toISOString(), by: "auto", status: "sent" },
      { channel: "whatsapp", kind: "inbox_reply", template: null, at: DAY(8).toISOString(), by: "person", status: "delivered" },
    ]);
    expect(JSON.stringify(r)).not.toContain("98765");
  });

  it("an earlier email is found for a WhatsApp send too; in the batch and in the log it is one email", async () => {
    const id = lead();
    customer({ email: " C1@Example.com " });
    email({ log: "OPENED" });
    const r = await ask(id);
    expect(r).toMatchObject({ received: true, blocked: false });
    expect(r.messages).toEqual([{ channel: "email", kind: "template", template: "News", at: DAY(12).toISOString(), by: "person", status: "opened" }]);
    expect(JSON.stringify(r)).not.toMatch(/example/i);
  });

  it("emails from everywhere: campaign, trigger, schedule, waiting, and one whose contact was deleted", async () => {
    const id = lead();
    const to = "c1@example.com";
    customer({ email: to });
    const contactId = fake.seed("contact", { email: "c1@example.com" }).id;
    fake.seed("campaign", { id: "camp", templateId: "et-news", scheduleType: "RECURRING" });
    fake.seed("trigger", { id: "trig", templateId: "et-menu" });
    fake.seed("emailLog", { contactId, status: "CLICKED", campaignId: "camp", idempotencyKey: "campaign:camp:x:1", sentAt: DAY(1) });
    fake.seed("emailLog", { contactId, status: "SENT", triggerId: "trig", idempotencyKey: "trigger:trig:x:1", sentAt: DAY(2) });
    email({ batchId: "eb-s", key: "sched", at: DAY(3) });
    // Being sent right now: the item is not linked to its log yet, and it is still one email.
    fake.seed("manualSendBatch", { id: "eb-now", templateId: "et-menu" });
    fake.seed("manualSendBatchItem", { batchId: "eb-now", contactId, email: to, status: "SENDING", createdAt: DAY(4) });
    fake.seed("emailLog", { contactId, status: "QUEUED", idempotencyKey: `manual:et-menu:${contactId}:9`, createdAt: DAY(5) });
    fake.seed("manualSendBatch", { id: "eb-old", templateId: null, deletedTemplateName: "Old mail" });
    fake.seed("manualSendBatchItem", { batchId: "eb-old", contactId: "gone", email: to, status: "SENT", sentAt: new Date("2026-11-30T06:00:00Z"), emailLogId: "gone" });
    const list = (await ask(id)).messages.map((m: any) => [m.template, m.by, m.status]);
    expect(list).toEqual([
      ["Menu mail", "person", "queued"],
      ["News", "auto", "delivered"],
      ["Menu mail", "auto", "sent"],
      ["News", "auto", "clicked"],
      ["Old mail", "person", "sent"],
    ]);
  });

  it("failed, bounced and undelivered messages are listed as failed and do not count as received; skipped ones are left out", async () => {
    const id = lead();
    customer({ email: "c1@example.com" });
    wa({ status: "FAILED", templateId: "wt-menu", sentAt: null, failedAt: DAY(10) });
    email({ log: "BOUNCED" });
    email({ batchId: "eb-2", status: "FAILED", log: "FAILED" });
    email({ batchId: "eb-3", status: "SKIPPED", log: "FAILED" }); // "suppressed": no email went out
    const r = await ask(id);
    expect(r).toMatchObject({ received: false, lastAt: null, blocked: false }); // the same template failed: it may be sent again
    expect(r.messages.map((m: any) => m.status)).toEqual(["failed", "failed", "failed"]);
  });
});

describe("the same template is blocked, by the same rule as the send", () => {
  it("WhatsApp: the lead's template, or the one picked in the dialog", async () => {
    const id = lead();
    fake.seed("followUpTemplateCopy", { id: "copy-other", sourceTemplateId: "wt-other", name: "Other", kind: "company" });
    wa({ templateId: "wt-menu" });
    expect(await ask(id)).toMatchObject({ received: true, blocked: true });
    expect(await ask(id, "whatsapp", "copy-other")).toMatchObject({ received: true, blocked: false });
  });

  it("email: a bulk or single send blocks; a scheduled one with the same template is only listed", async () => {
    const id = lead({ industryConfirmed: true });
    customer({ email: "c1@example.com" });
    fake.seed("followUpEmailTemplate", { industryId: "", language: "en", templateId: "et-menu", approvedAt: new Date(Date.now() + 60_000) });
    email({ templateId: "et-menu", key: "sched" });
    expect(await ask(id, "email")).toMatchObject({ received: true, blocked: false });
    email({ templateId: "et-menu", batchId: "eb-2" });
    expect(await ask(id, "email")).toMatchObject({ received: true, blocked: true });
    expect((await ask(id, "whatsapp")).blocked).toBe(false); // the email template is not the WhatsApp one
  });

  it("Send Queue: the follow-up's own template", async () => {
    const c = customer();
    const f = fake.seed("aiCallFollowup", { customerId: c.id, channel: "WHATSAPP", whatsappTemplateId: "wt-menu" });
    wa({ templateId: "wt-other" });
    expect((await call({ followupId: f.id }, "EDITOR")).data.items).toMatchObject([{ id: f.id, received: true, blocked: false }]);
    wa({ templateId: "wt-menu" });
    expect((await call({ followupId: f.id }, "EDITOR")).data.items).toMatchObject([{ id: f.id, received: true, blocked: true }]);
  });
});

describe("who is the same customer", () => {
  it.each([DIGITS, `+${DIGITS}`])("a message saved to %s is found for the lead's number", async (phone) => {
    const id = lead();
    wa({ phone });
    expect(await ask(id)).toMatchObject({ received: true });
  });

  it.each(["9876500001", DIGITS, `+${DIGITS}`])("the email contact saved with %s is the same customer", async (phone) => {
    const id = lead();
    fake.seed("contact", { email: "c1@example.com", phone });
    email();
    expect(await ask(id)).toMatchObject({ received: true, messages: [{ channel: "email" }] });
  });

  it("the address typed on another call's follow-up counts; a landline still finds its emails", async () => {
    const id = lead();
    const other = lead();
    fake.seed("interestedLeadEmail", { leadId: other, email: "c1@example.com" });
    email();
    expect(await ask(id)).toMatchObject({ received: true });
    const landline = lead({ phone: "+914412345678", waPhone: null });
    customer({ phone: "+914412345678", email: "c1@example.com" });
    expect(await ask(landline)).toMatchObject({ received: true, messages: [{ channel: "email" }] });
  });

  it("a selection with a mix: one answer per lead, in the order asked, each with its own messages", async () => {
    const got = lead();
    const fresh = lead({ phone: "+919876500002", waPhone: "919876500002" });
    const failed = lead({ phone: "+919876500003", waPhone: "919876500003" });
    const same = lead({ phone: "+919876500004", waPhone: "919876500004" });
    wa();
    wa({ phone: "919876500003", status: "FAILED" });
    wa({ phone: "919876500004", templateId: "wt-menu" });
    const { data } = await call({ channel: "whatsapp", leads: [got, fresh, failed, same, "unknown"].map((leadId) => ({ leadId })) });
    expect(data.items.map((i: any) => [i.id, i.received, i.blocked, i.messages.length])).toEqual([
      [got, true, false, 1],
      [fresh, false, false, 0],
      [failed, false, false, 1],
      [same, true, true, 1],
    ]);
  });
});

describe("the route", () => {
  it("needs a sign-in; the Call detail badge is for admins; a wrong question is refused", async () => {
    const c = customer();
    wa();
    expect((await call({ customerId: c.id }, null)).status).toBe(401);
    expect((await call({ customerId: c.id }, "EDITOR")).status).toBe(403);
    expect((await call({ customerId: c.id })).data.items).toMatchObject([{ id: c.id, received: true, lastAt: DAY(10).toISOString() }]);
    expect((await call({ customerId: "gone" })).data.items).toEqual([]);
    expect((await call({ channel: "whatsapp", leads: [] })).status).toBe(400);
    expect((await call({ channel: "sms", leads: [{ leadId: "x" }] })).status).toBe(400);
  });
});
