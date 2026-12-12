import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fake } from "./fakePrismaInterestedLeads.js";

// Interested leads — DELETE (migration 0059, a SOFT delete, ADMIN only) and the Opt-outs tab:
//   - delete hides the lead from Leads, Needs review, All, Shadow decisions and the counters; the row stays (deletedAt),
//     the admins' Deleted tab lists it and Restore brings it back. Editors: 403. Every delete / restore is logged with
//     who, the status at the time and the number masked.
//   - refused with the reason when the lead has any row in this feature's send log.
//   - changes NOTHING else: the opt-out row, the WhatsApp contact and its tags, the AI Call Customer and Do not call.
//   - the engine never re-creates a deleted lead from the same call, and never analyses a deleted lead.
//   - bulk delete: at most 50, one result per id.
//   - the Opt-outs tab: masked list, full number only in the detail, Remove with the same logging — with no lead at all.
// No network.

vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaInterestedLeads.js")).db }));

const realFetch = globalThis.fetch;
const outbound = vi.fn(async () => {
  throw new Error("no network in these tests");
});
let server: Server;
let base = "";
const B = "/api/interested-leads";
const CF = "/api/call-followups";
const NOON_IST = new Date("2026-12-12T12:00:00+05:30");
const MIN = 60_000;
const PHONE = "919876500001";
const EFFECT = "Hides the lead from every list. The opt-out list, the WhatsApp contact and any AI call settings are not changed";

type Who = "ADMIN" | "EDITOR";
let testSeq = 0;
const token = (who: Who) => jwt.sign({ sub: `dl-${who}-${testSeq}`, email: `${who.toLowerCase()}@test`, role: who }, process.env.JWT_ACCESS_SECRET!);
async function call(method: string, path: string, who: Who = "ADMIN", body?: unknown) {
  const h: Record<string, string> = { Authorization: `Bearer ${token(who)}` };
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await realFetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: (await res.json().catch(() => null)) as any };
}

const lead = (o: Record<string, unknown> = {}) =>
  fake.seed("interestedLead", { callLogId: `log-${Math.random()}`, phone: `+${PHONE}`, waPhone: PHONE, customerName: "Ravi Kumar", language: "en", status: "needs_review", ...o });
const events = (type: string) => fake.tables.interestedLeadEvent.filter((e) => e.type === type);
const ids = (items: { id: string }[]) => items.map((x) => x.id);
const row = (id: string) => fake.tables.interestedLead.find((l) => l.id === id)!;

const generate = vi.fn(async () => ({ interested: true, confidence: 0.92, field: null, evidence: "I want it", whatsapp_consent: false, consent_lines: [] }));

let tickFn: (now?: Date) => Promise<unknown>;
let resetEngine: () => void;
async function tick() {
  vi.setSystemTime(new Date(Date.now() + 4 * MIN));
  resetEngine();
  await tickFn(new Date());
}

async function setup() {
  fake.seed("interestedLeadSettings", { id: "default", templateMapConvertedAt: new Date() });
  const settings = {
    confidenceThreshold: 0.85,
    dailyCap: 50,
    gapMinSec: 20,
    gapMaxSec: 60,
    startTime: "09:00",
    endTime: "21:00",
    timezone: "Asia/Kolkata",
    fields: ["Restaurant"],
    templateMap: {},
    optOutPausePct: 3,
    failurePauseCount: 3,
    shadowMinDays: 7,
    shadowMinDecisions: 50,
  };
  expect((await call("PUT", `${B}/settings`, "ADMIN", settings)).status).toBe(200);
  expect((await call("PUT", `${B}/mode`, "ADMIN", { mode: "review_first" })).status).toBe(200);
}

/** Every write after `from` (fake.writes is "model.op"). */
const writesSince = (from: number) => fake.writes.slice(from);

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOON_IST);
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const engine = await import("../src/domain/interestedLeads/engine.js");
  tickFn = engine.interestedLeadsTick;
  resetEngine = engine.resetEngineState;
  const { setInterestedLeadsDeps } = await import("../src/domain/interestedLeads/deps.js");
  setInterestedLeadsDeps({
    generate,
    templateStatus: async () => ({ approved: true, detail: "APPROVED" }),
    messagingLimitTier: async () => "TIER_250",
    doNotCallPhones: async () => new Set<string>(),
    businessFor: async () => null,
    createSendBatch: async () => {
      throw new Error("nothing is sent in these tests");
    },
    rand: () => 0,
  });
  const { setFollowUpDeps } = await import("../src/domain/callFollowups/deps.js");
  setFollowUpDeps({
    agentForCall: async () => null,
    createBatch: async () => {
      throw new Error("nothing is sent in these tests");
    },
  });
});
afterAll(async () => {
  server?.close();
  vi.useRealTimers();
  (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps();
  (await import("../src/domain/callFollowups/deps.js")).setFollowUpDeps();
});
beforeEach(async () => {
  testSeq++;
  fake.reset();
  (await import("../src/domain/interestedLeads/store.js")).resetStoreState();
  vi.setSystemTime(NOON_IST);
  generate.mockClear();
  outbound.mockClear();
  globalThis.fetch = outbound as unknown as typeof fetch;
});
afterEach(() => {
  expect(outbound).not.toHaveBeenCalled();
  globalThis.fetch = realFetch;
});

/* ================================================================== delete */

describe("delete (admin, soft)", () => {
  it("an admin deletes a lead with no sends: 200, the row stays, hidden from every list and counter, logged with the number masked", async () => {
    await setup();
    const keep = lead({ status: "new", customerName: "Other", waPhone: "919876500002", phone: "+919876500002" });
    const gone = lead({ status: "needs_review" });
    const before = (await call("GET", `${B}/settings`)).data.counts;
    expect(before).toEqual({ needsReview: 1, waiting: 1 });

    const r = await call("POST", `${B}/leads/${gone.id}/delete`);
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ deleted: true, id: gone.id, status: "needs_review", phone: "+91******0001" });
    expect(row(gone.id)).toMatchObject({ deletedByEmail: "admin@test", status: "needs_review" });
    expect(row(gone.id).deletedAt).toBeInstanceOf(Date);
    expect(fake.tables.interestedLead).toHaveLength(2); // never removed

    for (const tab of ["leads", "needs_review", "all"]) {
      const list = (await call("GET", `${B}/leads?tab=${tab}`)).data;
      expect(ids(list.items), tab).not.toContain(gone.id);
    }
    expect((await call("GET", `${B}/leads?tab=all`)).data.total).toBe(1);
    expect((await call("GET", `${B}/settings`)).data.counts).toEqual({ needsReview: 0, waiting: 1 });
    const deleted = (await call("GET", `${B}/leads?tab=deleted`)).data;
    expect(ids(deleted.items)).toEqual([gone.id]);
    expect(deleted.items[0]).toMatchObject({ deletedByEmail: "admin@test", status: "needs_review" });
    expect(ids((await call("GET", `${B}/leads?tab=deleted`)).data.items)).not.toContain(keep.id);

    const [e] = events("lead_deleted");
    expect(e).toMatchObject({ leadId: gone.id, oldValue: "needs_review", newValue: "+91******0001", userEmail: "admin@test" });
    expect(e!.createdAt).toBeInstanceOf(Date);
    expect(e!.detail).toContain("Ravi Kumar · +91******0001 · status needs review");
    expect(JSON.stringify(fake.tables.interestedLeadEvent)).not.toContain(PHONE);
  });

  it("the language filter: a deleted lead is gone from its language's lists and shows on that language's Deleted tab", async () => {
    await setup();
    const ta = lead({ language: "ta" });
    const hi = lead({ language: "hi", waPhone: "919876500003", phone: "+919876500003" });
    expect((await call("POST", `${B}/leads/${ta.id}/delete`)).status).toBe(200);
    expect(ids((await call("GET", `${B}/leads?tab=all&language=ta`)).data.items)).toEqual([]);
    expect(ids((await call("GET", `${B}/leads?tab=deleted&language=ta`)).data.items)).toEqual([ta.id]);
    expect(ids((await call("GET", `${B}/leads?tab=deleted&language=hi`)).data.items)).toEqual([]);
    expect(ids((await call("GET", `${B}/leads?tab=all&language=hi`)).data.items)).toEqual([hi.id]);
  });

  it("editors get 403 for delete, restore, bulk delete, the Deleted tab and the Opt-outs tab; nothing is written", async () => {
    await setup();
    const l = lead();
    const sup = fake.seed("interestedLeadSuppression", { phone: PHONE, reason: "opted_out" });
    const from = fake.writes.length;
    expect((await call("POST", `${B}/leads/${l.id}/delete`, "EDITOR")).status).toBe(403);
    expect((await call("POST", `${B}/leads/bulk-delete`, "EDITOR", { ids: [l.id] })).status).toBe(403);
    row(l.id).deletedAt = new Date();
    expect((await call("POST", `${B}/leads/${l.id}/restore`, "EDITOR")).status).toBe(403);
    expect((await call("GET", `${B}/leads?tab=deleted`, "EDITOR")).status).toBe(403);
    expect((await call("GET", `${B}/opt-outs`, "EDITOR")).status).toBe(403);
    expect((await call("GET", `${B}/opt-outs/${sup.id}`, "EDITOR")).status).toBe(403);
    expect((await call("POST", `${B}/opt-outs/${sup.id}/remove`, "EDITOR")).status).toBe(403);
    expect(writesSince(from)).toEqual([]);
    // editors still see the other tabs (without the deleted lead)
    const all = await call("GET", `${B}/leads?tab=all`, "EDITOR");
    expect(all.status).toBe(200);
    expect(all.data.items).toEqual([]);
  });

  it("a lead with any row in the send log is refused with the reason (every send status)", async () => {
    await setup();
    for (const status of ["queued", "sent", "delivered", "read", "replied", "failed"]) {
      const l = lead({ status: status === "failed" ? "failed" : "sent", callLogId: `log-${status}` });
      fake.seed("interestedLeadSend", { leadId: l.id, attempt: 1, status, templateId: "t1", waPhone: PHONE });
      const r = await call("POST", `${B}/leads/${l.id}/delete`);
      expect(r.status, status).toBe(409);
      expect(r.data.details.code).toBe("has_sends");
      expect(r.data.error).toContain("in the follow-ups send log");
      expect(r.data.error).toContain(`latest: ${status}`);
      expect(r.data.error).toContain("can't be deleted");
      expect(row(l.id).deletedAt).toBeNull();
    }
    expect(events("lead_deleted")).toEqual([]);
  });

  it("deleting changes nothing else: the opt-out row, the WhatsApp contact and its tags, the AI Call Customer and Do not call", async () => {
    await setup();
    const l = lead({ status: "dismissed", callLogId: "log-dnc" });
    const sup = fake.seed("interestedLeadSuppression", { phone: PHONE, reason: "opted_out", leadId: l.id, addedByEmail: null });
    const contact = fake.seed("whatsAppContact", { phone: PHONE, status: "ACTIVE", firstName: "Ravi" });
    const tag = fake.seed("whatsAppContactTag", { contactId: contact.id, phone: PHONE, label: "Interested: Restaurant", leadId: l.id });
    const customer = fake.seed("aiCallCustomer", { phone: `+${PHONE}`, activePhone: `+${PHONE}`, language: "en", stage: "DO_NOT_CALL", doNotCall: true });
    fake.seed("aiCallCustomerCall", { logId: "log-dnc", customerId: customer.id });
    const followup = fake.seed("aiCallFollowup", { customerId: customer.id, channel: "CALL", status: "PENDING_APPROVAL" });
    const snapshot = JSON.stringify({ sup, contact, tag, customer, followup });
    const from = fake.writes.length;

    expect((await call("POST", `${B}/leads/${l.id}/delete`)).status).toBe(200);

    expect(writesSince(from).sort()).toEqual(["interestedLead.updateMany", "interestedLeadEvent.create"].sort());
    expect(JSON.stringify({ sup: fake.tables.interestedLeadSuppression[0], contact: fake.tables.whatsAppContact[0], tag: fake.tables.whatsAppContactTag[0], customer: fake.tables.aiCallCustomer[0], followup: fake.tables.aiCallFollowup[0] })).toBe(snapshot);
    expect(row(l.id).status).toBe("dismissed");
  });

  it("every other action on a deleted lead is refused (409 lead_deleted) on both routers; editors still get 403 first", async () => {
    await setup();
    const l = lead();
    expect((await call("POST", `${B}/leads/${l.id}/delete`)).status).toBe(200);
    const from = fake.writes.length;
    const admin: [string, string][] = [
      ["GET", `${B}/leads/${l.id}/transcript`],
      ["POST", `${B}/leads/${l.id}/send`],
      ["POST", `${B}/leads/${l.id}/dismiss`],
      ["POST", `${B}/leads/${l.id}/approve`],
      ["POST", `${B}/leads/${l.id}/undo-do-not-call`],
      ["POST", `${B}/leads/${l.id}/opt-out`],
      ["POST", `${B}/leads/${l.id}/wrong-lead`],
      ["POST", `${B}/leads/${l.id}/remove-opt-out`],
      ["GET", `${CF}/leads/${l.id}/send-options`],
      ["POST", `${CF}/leads/${l.id}/preview`],
      ["POST", `${CF}/leads/${l.id}/send`],
    ];
    for (const [m, p] of admin) {
      const r = await call(m, p, "ADMIN", m === "POST" ? {} : undefined);
      expect(r.status, p).toBe(409);
      expect(r.data.details.code, p).toBe("lead_deleted");
      expect(r.data.error).toBe("This lead was deleted. An admin can restore it from the Deleted tab.");
    }
    expect((await call("POST", `${B}/leads/${l.id}/send`, "EDITOR", {})).status).toBe(403);
    expect((await call("POST", `${B}/leads/${l.id}/opt-out`, "EDITOR", {})).status).toBe(409); // editors may flag, but not a deleted lead
    expect(writesSince(from)).toEqual([]);
    expect((await call("POST", `${B}/leads/${l.id}/delete`)).data.details.code).toBe("already_deleted");
  });

  it("an unknown lead: 404", async () => {
    await setup();
    expect((await call("POST", `${B}/leads/nope/delete`)).status).toBe(404);
    expect((await call("POST", `${B}/leads/nope/restore`)).status).toBe(404);
  });
});

/* ================================================================== the engine */

describe("the engine and a deleted lead", () => {
  function seedLog(phone = `+${PHONE}`) {
    return fake.seed("aiCallLog", {
      runId: "run-en",
      position: 1,
      phone,
      customerName: "Ravi Kumar",
      status: "COMPLETED",
      outcome: "interested",
      providerCallId: "plivo-1",
      transcript: "Agent: Hello.\nCustomer: I want it",
      startedAt: new Date(Date.now() - 2 * MIN),
      endedAt: new Date(Date.now() + MIN),
    });
  }
  const rewindScan = () => {
    const s = fake.tables.interestedLeadSettings[0]!;
    s.scanFrom = new Date(NOON_IST.getTime() - 60 * MIN);
    s.scanCursor = new Date(NOON_IST.getTime() - 60 * MIN);
  };

  it("a deleted (analysed) lead's call is never re-created on the next scans", async () => {
    await setup();
    const log = seedLog();
    await tick();
    expect(fake.tables.interestedLead).toHaveLength(1);
    expect(generate).toHaveBeenCalledTimes(1);
    const l = fake.tables.interestedLead[0]!;
    expect(l.callLogId).toBe(log.id);
    expect((await call("POST", `${B}/leads/${l.id}/delete`)).status).toBe(200);

    for (let i = 0; i < 3; i++) {
      rewindScan(); // the scan reads the same call again
      await tick();
    }
    expect(fake.tables.interestedLead).toHaveLength(1);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(row(l.id).deletedAt).toBeInstanceOf(Date);
  });

  it("a lead deleted while 'analysing' is never analysed and never re-created; restored, it is analysed on the next tick", async () => {
    await setup();
    const log = seedLog();
    const l = lead({ callLogId: log.id, status: "analysing" });
    expect((await call("POST", `${B}/leads/${l.id}/delete`)).status).toBe(200);
    const shadowBefore = fake.tables.interestedLeadShadow.length;
    for (let i = 0; i < 3; i++) {
      rewindScan();
      await tick();
    }
    expect(generate).not.toHaveBeenCalled();
    expect(fake.tables.interestedLead).toHaveLength(1);
    expect(row(l.id)).toMatchObject({ status: "analysing" });
    expect(fake.tables.interestedLeadShadow).toHaveLength(shadowBefore);

    const r = await call("POST", `${B}/leads/${l.id}/restore`);
    expect(r.status).toBe(200);
    await tick();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(row(l.id).status).not.toBe("analysing");
    expect(fake.tables.interestedLead).toHaveLength(1);
  });
});

/* ================================================================== restore */

describe("restore (admin)", () => {
  it("brings the lead back as it was; logged", async () => {
    await setup();
    const l = lead({ status: "needs_review" });
    await call("POST", `${B}/leads/${l.id}/delete`);
    const r = await call("POST", `${B}/leads/${l.id}/restore`);
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ restored: true, warning: null, onOptOutList: false });
    expect(r.data.lead).toMatchObject({ id: l.id, status: "needs_review", deletedAt: null });
    expect(row(l.id)).toMatchObject({ deletedAt: null, deletedByEmail: null, status: "needs_review" });
    expect(ids((await call("GET", `${B}/leads?tab=needs_review`)).data.items)).toEqual([l.id]);
    expect((await call("GET", `${B}/leads?tab=deleted`)).data.items).toEqual([]);
    expect(events("lead_restored")).toEqual([expect.objectContaining({ leadId: l.id, oldValue: "needs_review", newValue: "+91******0001", userEmail: "admin@test" })]);
    expect(events("lead_restored")[0]!.detail).toContain("deleted by admin@test");
    expect((await call("POST", `${B}/leads/${l.id}/restore`)).data.details.code).toBe("not_deleted");
  });

  it("a number on the opt-out list: restored with a warning that it stays Dismissed; logged as usual", async () => {
    await setup();
    const l = lead({ status: "new" });
    await call("POST", `${B}/leads/${l.id}/delete`);
    // opted out while deleted: the opt-out still closes the deleted lead (applySuppression)
    const { suppressNumber } = await import("../src/domain/interestedLeads/contacts.js");
    await suppressNumber({ phone: PHONE, reason: "opted_out", actor: null });
    expect(row(l.id).status).toBe("dismissed");

    const r = await call("POST", `${B}/leads/${l.id}/restore`);
    expect(r.status).toBe(200);
    expect(r.data.onOptOutList).toBe(true);
    expect(r.data.warning).toBe(
      "This number is on the opt-out list (Opted out), so the lead stays Dismissed and nothing can be sent to it until the number is removed from the Opt-outs tab. Removing the number does not reopen the lead by itself.",
    );
    expect(row(l.id)).toMatchObject({ deletedAt: null, status: "dismissed" });
    expect(fake.tables.interestedLeadSuppression).toHaveLength(1); // still listed
    expect(events("lead_restored")).toHaveLength(1);
    expect(events("lead_restored")[0]!.detail).toContain("the number is on the opt-out list");
  });
});

/* ================================================================== bulk */

describe("bulk delete (admin)", () => {
  it("deletes each id on its own, one result per id (a lead with sends refused, an unknown id not found)", async () => {
    await setup();
    const a = lead({ callLogId: "a" });
    const b = lead({ callLogId: "b", status: "new" });
    const sent = lead({ callLogId: "c", status: "sent" });
    fake.seed("interestedLeadSend", { leadId: sent.id, attempt: 1, status: "delivered", templateId: "t1", waPhone: PHONE });
    const r = await call("POST", `${B}/leads/bulk-delete`, "ADMIN", { ids: [a.id, b.id, sent.id, "nope", a.id] });
    expect(r.status).toBe(200);
    expect(r.data.deleted).toBe(2);
    expect(r.data.refused).toBe(2);
    expect(r.data.results).toEqual([
      { id: a.id, ok: true },
      { id: b.id, ok: true },
      expect.objectContaining({ id: sent.id, ok: false, code: "has_sends" }),
      expect.objectContaining({ id: "nope", ok: false, code: "not_found" }),
    ]);
    expect(events("lead_deleted")).toHaveLength(2);
  });

  it("refuses more than 50 ids (nothing deleted) and an empty list; 50 is fine", async () => {
    await setup();
    const many = Array.from({ length: 51 }, (_, i) => lead({ callLogId: `m${i}`, waPhone: `91987650${String(1000 + i)}`, phone: `+91987650${1000 + i}` }));
    const over = await call("POST", `${B}/leads/bulk-delete`, "ADMIN", { ids: many.map((l) => l.id) });
    expect(over.status).toBe(400);
    expect(over.data.error).toBe("At most 50 leads can be deleted at a time.");
    expect(fake.tables.interestedLead.filter((l) => l.deletedAt)).toEqual([]);
    expect((await call("POST", `${B}/leads/bulk-delete`, "ADMIN", { ids: [] })).status).toBe(400);
    const ok = await call("POST", `${B}/leads/bulk-delete`, "ADMIN", { ids: many.slice(0, 50).map((l) => l.id) });
    expect(ok.status).toBe(200);
    expect(ok.data.deleted).toBe(50);
    const { bulkDeleteLeads, BULK_DELETE_MAX } = await import("../src/domain/interestedLeads/deleteLeads.js");
    expect(BULK_DELETE_MAX).toBe(50);
    await expect(bulkDeleteLeads(many.map((l) => l.id), { id: "u", email: "admin@test" })).rejects.toThrow("At most 50");
  });
});

/* ================================================================== Shadow, the FP rate */

describe("Shadow decisions and the measured rates", () => {
  it("a deleted lead's decision leaves the Shadow list and summary; the readiness count still includes it", async () => {
    await setup();
    const s = fake.tables.interestedLeadSettings[0]!;
    s.shadowStartedAt = new Date(NOON_IST.getTime() - 60 * MIN);
    const a = lead({ callLogId: "sa", status: "new" });
    const b = lead({ callLogId: "sb", status: "dismissed", waPhone: "919876500009", phone: "+919876500009" });
    for (const l of [a, b]) fake.seed("interestedLeadShadow", { leadId: l.id, decision: "would_send", reason: "ok", language: "en", decidedAt: new Date(NOON_IST.getTime() - 10 * MIN) });
    expect((await call("GET", `${B}/shadow`)).data.total).toBe(2);
    await call("POST", `${B}/leads/${b.id}/delete`);
    const shadow = (await call("GET", `${B}/shadow`)).data;
    expect(shadow.total).toBe(1);
    expect(shadow.items.map((r: any) => r.leadId)).toEqual([a.id]);
    expect(shadow.summary.total).toBe(1);
    expect(shadow.summary.progress.decisions).toBe(2); // readiness: unchanged (approved default 1)
    expect((await call("GET", `${B}/settings`)).data.shadow.decisions).toBe(2);
  });

  it("the false-positive counts leave deleted leads out; the opt-out rate is unchanged", async () => {
    await setup();
    const at = new Date(NOON_IST.getTime() - 60 * MIN);
    lead({ callLogId: "q1", status: "new", qualifiedBy: "ai", qualifiedAt: at });
    const wrong = lead({ callLogId: "q2", status: "dismissed", qualifiedBy: "ai", qualifiedAt: at, wrongLeadAt: at, waPhone: "919876500005", phone: "+919876500005" });
    const before = (await call("GET", `${B}/settings`)).data;
    expect(before.falsePositive).toMatchObject({ qualified: 2, wrongLead: 1, wrongLeadAll: 1 });
    await call("POST", `${B}/leads/${wrong.id}/delete`);
    const after = (await call("GET", `${B}/settings`)).data;
    expect(after.falsePositive).toMatchObject({ qualified: 1, wrongLead: 0, wrongLeadAll: 0 });
    expect(after.optOut).toEqual(before.optOut);
    expect(after.suppressed).toEqual(before.suppressed);
  });

  it("the page header's hasLeads ignores deleted leads", async () => {
    await setup();
    const l = lead();
    expect((await call("GET", `${B}/config`)).data.hasLeads).toBe(true);
    await call("POST", `${B}/leads/${l.id}/delete`);
    expect((await call("GET", `${B}/config`)).data.hasLeads).toBe(false);
  });
});

/* ================================================================== the Opt-outs tab */

describe("the Opt-outs tab (admin)", () => {
  it("lists the opt-out rows newest first, number masked; reason, who (null = automatic) and when", async () => {
    await setup();
    fake.seed("interestedLeadSuppression", { phone: PHONE, reason: "opted_out", addedByEmail: null, addedAt: new Date(NOON_IST.getTime() - 2 * MIN) });
    fake.seed("interestedLeadSuppression", { phone: "919876500002", reason: "wrong_lead", addedByEmail: "editor@test", addedAt: new Date(NOON_IST.getTime() - MIN) });
    const r = await call("GET", `${B}/opt-outs`);
    expect(r.status).toBe(200);
    expect(r.data.total).toBe(2);
    expect(r.data.items).toEqual([
      expect.objectContaining({ phone: "91******0002", reason: "wrong_lead", reasonLabel: "Wrong lead", addedByEmail: "editor@test", automatic: false }),
      expect.objectContaining({ phone: "91******0001", reason: "opted_out", reasonLabel: "Opted out", addedByEmail: null, automatic: true }),
    ]);
    expect(JSON.stringify(r.data)).not.toContain("9876500001");
    expect((await call("GET", `${B}/opt-outs?reason=wrong_lead`)).data.total).toBe(1);
    expect((await call("GET", `${B}/opt-outs?reason=bogus`)).status).toBe(400);
  });

  it("the detail shows the full number", async () => {
    await setup();
    const sup = fake.seed("interestedLeadSuppression", { phone: PHONE, reason: "do_not_contact", addedByEmail: "admin@test", note: "asked by email" });
    const r = await call("GET", `${B}/opt-outs/${sup.id}`);
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ phone: `+${PHONE}`, maskedPhone: "91******0001", reasonLabel: "Do not contact", note: "asked by email", leads: 0 });
    expect((await call("GET", `${B}/opt-outs/nope`)).status).toBe(404);
  });

  it("Remove works with NO lead rows for the number: the row goes, logged like the lead's Remove (number masked), nothing restored", async () => {
    await setup();
    const sup = fake.seed("interestedLeadSuppression", { phone: PHONE, reason: "opted_out", addedByEmail: null });
    expect(fake.tables.interestedLead).toEqual([]);
    const r = await call("POST", `${B}/opt-outs/${sup.id}/remove`);
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ removed: true, phone: "91******0001", reason: "opted_out", contactNote: null });
    expect(fake.tables.interestedLeadSuppression).toEqual([]);
    expect(events("unsuppressed")).toEqual([
      expect.objectContaining({ leadId: null, oldValue: "opted_out", newValue: "91******0001", userEmail: "admin@test", detail: "91******0001 removed from the opt-out list (was Opted out); nothing restored" }),
    ]);
    expect((await call("POST", `${B}/opt-outs/${sup.id}/remove`)).status).toBe(404);
  });

  it("Remove of a row added from a (now deleted) lead: logged against that lead; the lead stays deleted and dismissed", async () => {
    await setup();
    const l = lead({ status: "new" });
    await call("POST", `${B}/leads/${l.id}/opt-out`, "ADMIN", {});
    await call("POST", `${B}/leads/${l.id}/delete`);
    const sup = fake.tables.interestedLeadSuppression[0]!;
    const r = await call("POST", `${B}/opt-outs/${sup.id}/remove`);
    expect(r.status).toBe(200);
    expect(events("unsuppressed")).toEqual([expect.objectContaining({ leadId: l.id, newValue: "91******0001" })]);
    expect(row(l.id).deletedAt).toBeInstanceOf(Date);
    expect(row(l.id).status).toBe("dismissed");
  });

  it("the lead's own Remove from opt-out still answers as before", async () => {
    await setup();
    const l = lead({ status: "new" });
    await call("POST", `${B}/leads/${l.id}/opt-out`, "ADMIN", {});
    const r = await call("POST", `${B}/leads/${l.id}/remove-opt-out`);
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ removed: true, phone: "91******0001", reason: "opted_out" });
    expect(events("unsuppressed")).toEqual([expect.objectContaining({ leadId: l.id })]);
  });
});

describe("the dialog text", () => {
  it("the effect text matches the confirmation dialog", async () => {
    const { DELETE_EFFECT_TEXT } = await import("../src/domain/interestedLeads/deleteLeads.js");
    expect(DELETE_EFFECT_TEXT).toBe(EFFECT);
  });
});
