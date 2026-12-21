import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

// AI Call Customers end to end against an in-memory stand-in for Prisma (no
// MySQL): manual create, bulk import, soft delete, the call webhook setting the
// stage, do-not-call blocking calls, follow-ups created as Pending approval,
// and nothing handed to a sender before an admin approves.

process.env.ENABLE_AI_CALLS = "true";
process.env.VOICE_BACKEND_URL = "http://voice.test";
process.env.VOICE_BACKEND_API_KEY = "k";
process.env.AI_CALL_FOLLOWUP_MAX_RETRIES = "2";

type Row = Record<string, any>;
let seq = 0;
let failCreateIn: string | null = null; // a language whose customer inserts fail (partial-failure tests)
const tables: Record<string, Row[]> = {};
const T = (name: string) => (tables[name] ??= []);

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, cond]) => {
    if (k === "OR") return (cond as Row[]).some((w) => matches(row, w));
    const v = row[k];
    if (cond !== null && typeof cond === "object" && !(cond instanceof Date)) {
      if ("in" in cond) return cond.in.includes(v);
      if ("not" in cond) return cond.not === null ? v != null : v !== cond.not;
      if ("contains" in cond) return String(v ?? "").toLowerCase().includes(String(cond.contains).toLowerCase());
      if ("gte" in cond) return v != null && v >= cond.gte;
      if ("isNot" in cond) return v != null;
      return true;
    }
    return (v ?? null) === cond;
  });
}

const DEFAULTS: Record<string, Row> = {
  // language: the column default (migration 0029): customers saved without one are in the English list.
  aiCallCustomer: { industry: null, stage: "NOT_CALLED", gender: "unspecified", genderSource: null, genderConfidence: null, whatsappOptIn: false, needsReview: false, doNotCall: false, deletedAt: null, lastCallLogId: null, language: "en", noAnswerCount: 0, lastAttemptAt: null, noAnswerLogId: null },
  aiCallFollowup: { status: "PENDING_APPROVAL", attempt: 1, whatsappTemplateId: null, whatsappBatchId: null, aiCallRunId: null, sourceCallLogId: null, decidedAt: null },
};

function model(name: string) {
  const rows = () => T(name);
  // Copies, like Prisma: a returned row must not change when the table does.
  const withIncludes = (r: Row | undefined, args: Row) =>
    r && args?.include?.customer ? { ...r, customer: { ...T("aiCallCustomer").find((c) => c.id === r.customerId) } } : r && { ...r };
  return {
    create: async ({ data }: Row) => {
      // Unique (activePhone, language), like migration 0030: once per language list.
      const lang = (r: Row) => r.language ?? "en";
      if (name === "aiCallCustomer" && data.activePhone && rows().some((r) => r.activePhone === data.activePhone && lang(r) === lang(data))) {
        throw new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "test" });
      }
      if (name === "aiCallCustomer" && failCreateIn && lang(data) === failCreateIn) throw new Error("database unavailable");
      const row = { id: `${name}-${++seq}`, createdAt: new Date(Date.now() + seq), ...DEFAULTS[name], ...data };
      rows().push(row);
      return { ...row };
    },
    createMany: async ({ data }: Row) => {
      for (const d of data) rows().push({ id: `${name}-${++seq}`, createdAt: new Date(Date.now() + seq), ...d });
      return { count: data.length };
    },
    findUnique: async (args: Row) => withIncludes(rows().find((r) => matches(r, args.where)), args),
    findUniqueOrThrow: async (args: Row) => ({ ...rows().find((r) => matches(r, args.where))! }),
    findFirst: async (args: Row) => {
      const hits = rows().filter((r) => matches(r, args?.where));
      if (args?.orderBy?.createdAt === "desc") hits.sort((a, b) => b.createdAt - a.createdAt);
      return hits[0] ? { ...hits[0] } : null;
    },
    findMany: async (args: Row = {}) => rows().filter((r) => matches(r, args.where)).map((r) => withIncludes(r, args)),
    count: async (args: Row = {}) => rows().filter((r) => matches(r, args.where)).length,
    update: async ({ where, data }: Row) => {
      const r = rows().find((x) => matches(x, where))!;
      Object.assign(r, data);
      return { ...r };
    },
    updateMany: async ({ where, data }: Row) => {
      const hits = rows().filter((x) => matches(x, where));
      for (const r of hits) Object.assign(r, data);
      return { count: hits.length };
    },
  };
}

const db = new Proxy({} as Row, { get: (_t, p: string) => model(p) });
vi.mock("../src/prisma.js", () => ({ prisma: db }));

const createWhatsAppSendBatch = vi.fn(async () => "wa-batch-1");
vi.mock("../src/domain/whatsappSend.js", () => ({ createWhatsAppSendBatch }));
vi.mock("../src/domain/whatsappCredentials.js", () => ({
  getWhatsAppCredentialsView: async () => ({ configured: true }),
}));
const enqueueAiCallFollowup = vi.fn(async () => "job-1");
const enqueueAiCallRun = vi.fn(async () => "job-2");
vi.mock("../src/queue/queues.js", () => ({ enqueueAiCallFollowup, enqueueAiCallRun }));

const customers = await import("../src/domain/aiCallCustomers.js");
const followups = await import("../src/domain/aiCallFollowups.js");
const sync = await import("../src/domain/aiCallCustomerSync.js");
const { loadDoNotCallPhones, planAiCallRun, applyVoiceUpdate } = await import("../src/domain/aiCalls.js");

const ADMIN = "admin@test";
const input = (over: Row = {}) => ({
  customerName: "Asha Raman",
  gender: "female",
  phone: "98765 43210",
  businessName: "Raman Textiles",
  followUpDetail: "Wants the price list",
  email: null,
  whatsappOptIn: false,
  ...over,
});

/** A customer that has been called once: linked call log in a final state. */
async function calledCustomer(over: Row = {}, log: Row = {}) {
  const c = await customers.createCustomer(input(over) as any, ADMIN);
  const l = await db.aiCallLog.create({ data: { runId: "run-1", position: 0, phone: c.phone, status: "IN_PROGRESS", outcome: null, startedAt: new Date(), ...log } });
  await sync.linkCustomersToRun("run-1", [{ logId: l.id, customerId: c.id }], ADMIN);
  await sync.markCustomerCalling(l.id);
  return { c, log: l };
}
const cust = (id: string) => T("aiCallCustomer").find((r) => r.id === id)!;
const pending = (customerId: string) =>
  T("aiCallFollowup").filter((f) => f.customerId === customerId && f.status === "PENDING_APPROVAL");

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k];
  failCreateIn = null;
  vi.clearAllMocks();
});

describe("manual create", () => {
  it("stores the number as E.164 and logs a timeline event", async () => {
    const c = await customers.createCustomer(input() as any, ADMIN);
    expect(c).toMatchObject({ phone: "+919876543210", activePhone: "+919876543210", gender: "female", stage: "NOT_CALLED" });
    expect(T("aiCallCustomerEvent").map((e) => e.type)).toEqual(["created"]);
  });

  it("rejects an invalid phone and a duplicate number (in any format)", async () => {
    await expect(customers.createCustomer(input({ phone: "12345" }) as any, ADMIN)).rejects.toMatchObject({ status: 400 });
    await customers.createCustomer(input() as any, ADMIN);
    await expect(customers.createCustomer(input({ phone: "+91 98765 43210" }) as any, ADMIN)).rejects.toMatchObject({ status: 409 });
  });

  it("a number already on the do-not-call list is saved as Do not call", async () => {
    T("contact").push({ phone: "9876543210", status: "UNSUBSCRIBED" });
    const c = await customers.createCustomer(input() as any, ADMIN);
    expect(c).toMatchObject({ stage: "DO_NOT_CALL", doNotCall: true });
  });
});

describe("bulk import", () => {
  it("imports only valid rows and reports skipped / duplicates", async () => {
    await customers.createCustomer(input({ phone: "9000000001" }) as any, ADMIN);
    const res = await customers.importCustomers(
      [
        { customerName: "A", gender: "m", phone: "9876543210", whatsappOptIn: "yes" },
        { customerName: "B", gender: "female", phone: "+91 98765 43210" }, // duplicate in file
        { customerName: "C", gender: "x?", phone: "9123456789" }, // unrecognised gender: imported as Not specified (0042)
        { customerName: "D", phone: "" }, // missing phone
        { customerName: "E", phone: "12" }, // invalid phone
        { customerName: "F", phone: "09000000001" }, // already saved
        { customerName: "G", phone: "8123456789", email: "g@example.com" },
      ],
      ADMIN,
    );
    expect(res).toMatchObject({ imported: 3, skipped: 2, duplicates: 2 });
    expect(res.problems.map((p) => p.row).sort()).toEqual([2, 4, 5, 6]);
    expect(T("aiCallCustomer").find((c) => c.customerName === "C")).toMatchObject({ gender: "unspecified" });
    const a = T("aiCallCustomer").find((c) => c.customerName === "A")!;
    expect(a).toMatchObject({ phone: "+919876543210", gender: "male", whatsappOptIn: true });
  });
});

describe("soft delete", () => {
  it("hides the customer, frees the number, keeps the row and cancels pending follow-ups", async () => {
    const c = await customers.createCustomer(input() as any, ADMIN);
    await followups.createManualFollowup(c.id, { channel: "CALL" }, ADMIN);
    expect(await customers.softDeleteCustomers([c.id], ADMIN)).toBe(1);
    expect(cust(c.id)).toMatchObject({ activePhone: null, phone: "+919876543210" });
    expect(cust(c.id).deletedAt).toBeInstanceOf(Date);
    expect(pending(c.id)).toHaveLength(0);
    expect((await customers.listCustomers({ page: 1, pageSize: 25 })).items).toHaveLength(0);
    // The same number can be added again.
    await expect(customers.createCustomer(input() as any, ADMIN)).resolves.toBeTruthy();
    // Deleting twice is a no-op.
    expect(await customers.softDeleteCustomers([c.id], ADMIN)).toBe(0);
  });
});

describe("call result → stage (webhook / poll)", () => {
  it("Queued → Calling → suggested stage, with a follow-up draft pending approval", async () => {
    const { c, log } = await calledCustomer();
    expect(cust(c.id).stage).toBe("CALLING");
    await applyVoiceUpdate(log.id, { status: "completed", outcome: "interested", summary: "Wants a demo" });
    expect(cust(c.id)).toMatchObject({ stage: "INTERESTED", needsReview: true });
    const drafts = pending(c.id);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ channel: "CALL", status: "PENDING_APPROVAL", sourceCallLogId: log.id });
    // Nothing was handed to any sender.
    expect(createWhatsAppSendBatch).not.toHaveBeenCalled();
    expect(enqueueAiCallFollowup).not.toHaveBeenCalled();
    expect(enqueueAiCallRun).not.toHaveBeenCalled();
  });

  it("a later, refined outcome for the same call replaces the drafts; repeats are no-ops", async () => {
    const { c, log } = await calledCustomer();
    await applyVoiceUpdate(log.id, { status: "completed" }); // outcome not classified yet
    expect(cust(c.id).stage).toBe("FOLLOW_UP_NEEDED");
    await applyVoiceUpdate(log.id, { status: "completed", outcome: "not_interested" });
    expect(cust(c.id).stage).toBe("NOT_INTERESTED");
    expect(pending(c.id)).toHaveLength(0);
    await applyVoiceUpdate(log.id, { status: "completed", outcome: "not_interested" });
    expect(T("aiCallCustomerEvent").filter((e) => e.type === "call_result")).toHaveLength(2);
  });

  it("an admin's review is not overwritten by a late callback", async () => {
    const { c, log } = await calledCustomer();
    await applyVoiceUpdate(log.id, { status: "completed", outcome: "interested" });
    await customers.setCustomerStage(c.id, "REJECTED", ADMIN);
    await applyVoiceUpdate(log.id, { status: "completed", outcome: "callback_requested" });
    expect(cust(c.id).stage).toBe("REJECTED");
  });

  it("WhatsApp draft when the customer opted in", async () => {
    const { c, log } = await calledCustomer({ whatsappOptIn: true });
    await applyVoiceUpdate(log.id, { status: "completed", outcome: "interested" });
    expect(pending(c.id).map((f) => f.channel)).toEqual(["WHATSAPP"]);
  });

  it("No answer: limited call-again retries; Failed / Not interested: none", async () => {
    const { c, log } = await calledCustomer();
    await applyVoiceUpdate(log.id, { status: "no_answer" });
    expect(cust(c.id)).toMatchObject({ stage: "NO_ANSWER", needsReview: false });
    expect(pending(c.id)).toHaveLength(1);
    // Two retries used → no third draft.
    T("aiCallFollowup").push({ id: "f-old", customerId: c.id, channel: "CALL", reason: "No answer", status: "APPROVED", createdAt: new Date() });
    for (const f of pending(c.id)) f.status = "REJECTED";
    const l2 = await db.aiCallLog.create({ data: { runId: "run-2", position: 0, phone: c.phone, status: "IN_PROGRESS", startedAt: new Date() } });
    await sync.linkCustomersToRun("run-2", [{ logId: l2.id, customerId: c.id }], ADMIN);
    await applyVoiceUpdate(l2.id, { status: "busy" });
    expect(pending(c.id)).toHaveLength(0);

    const failed = await calledCustomer({ phone: "9123456780" });
    await applyVoiceUpdate(failed.log.id, { status: "failed" });
    expect(cust(failed.c.id).stage).toBe("FAILED");
    expect(pending(failed.c.id)).toHaveLength(0);
  });

  it("calls started from an uploaded file (no saved customer) are untouched", async () => {
    const l = await db.aiCallLog.create({ data: { runId: "run-x", position: 0, phone: "+919000000000", status: "IN_PROGRESS" } });
    await applyVoiceUpdate(l.id, { status: "completed", outcome: "interested" });
    expect(T("aiCallCustomerEvent")).toHaveLength(0);
  });
});

describe("the contact's business on a call", () => {
  const events = () => T("aiCallCustomerEvent").filter((e) => e.type === "business_learned");

  it("read when the call is dialled, through its link: placeholders count as none", async () => {
    const { c, log } = await calledCustomer();
    expect(await sync.businessForCall(log.id, c.phone, "en")).toBe("Raman Textiles");
    cust(c.id).businessName = "Fixed After The Run Started";
    expect(await sync.businessForCall(log.id, c.phone, "en")).toBe("Fixed After The Run Started");
    for (const none of ["—", "  ", "N/A", null]) {
      cust(c.id).businessName = none;
      expect(await sync.businessForCall(log.id, c.phone, "en")).toBeNull();
    }
  });

  it("a call without a link (AI Agents → Call): the same number in that language's list, never another list's", async () => {
    await customers.createCustomer(input({ businessName: "Tamil List Hospital" }) as any, ADMIN, "ta");
    expect(await sync.businessForCall("no-link", "+919876543210", "ta")).toBe("Tamil List Hospital");
    expect(await sync.businessForCall("no-link", "+919876543210", "en")).toBeNull();
    expect(await sync.businessForCall("no-link", "+919800000000", "ta")).toBeNull();
  });

  it("what the AI learned fills an empty field, shows on the timeline and is not applied twice", async () => {
    for (const empty of [null, "—", "N/A"]) {
      for (const k of ["aiCallCustomer", "aiCallCustomerEvent"]) delete tables[k];
      const { c, log } = await calledCustomer({ businessName: empty });
      await applyVoiceUpdate(log.id, { status: "completed", outcome: "interested", learnedBusiness: "Textile mill" });
      await applyVoiceUpdate(log.id, { status: "completed", outcome: "interested", learnedBusiness: "Textile mill" });
      expect(cust(c.id).businessName).toBe("Textile mill");
      expect(events()).toHaveLength(1);
      expect(events()[0]).toMatchObject({ customerId: c.id, refId: log.id, detail: "Business from the call: Textile mill" });
    }
  });

  it("nothing is learned when the contact has an industry", async () => {
    const { c, log } = await calledCustomer({ industry: "Hospital", businessName: null });
    await sync.saveLearnedBusiness(log.id, "Textile mill");
    expect(cust(c.id)).toMatchObject({ industry: "Hospital", businessName: null });
    expect(await sync.businessForCall(log.id, c.phone, "en")).toBe("Hospital");
  });

  it("an entry a person made is never replaced", async () => {
    const { c, log } = await calledCustomer({ businessName: "Raman Textiles" });
    await applyVoiceUpdate(log.id, { status: "completed", outcome: "interested", learnedBusiness: "Bakery" });
    expect(cust(c.id).businessName).toBe("Raman Textiles");
    expect(events()).toHaveLength(0);
  });

  it("never a placeholder, and never onto a do-not-call or removed customer", async () => {
    const { c, log } = await calledCustomer({ businessName: null });
    await applyVoiceUpdate(log.id, { status: "completed", learnedBusiness: "unknown" });
    expect(cust(c.id).businessName).toBeNull();
    for (const stop of [{ doNotCall: true }, { deletedAt: new Date() }]) {
      Object.assign(cust(c.id), { doNotCall: false, deletedAt: null }, stop);
      await sync.saveLearnedBusiness(log.id, "Textile mill");
      expect(cust(c.id).businessName).toBeNull();
    }
    expect(events()).toHaveLength(0);
  });

  it("a call without a link fills that language's row only, through the run's flow", async () => {
    const en = await customers.createCustomer(input({ businessName: null }) as any, ADMIN);
    const ta = await customers.createCustomer(input({ businessName: "—" }) as any, ADMIN, "ta");
    const log = await db.aiCallLog.create({ data: { runId: "run-ta", position: 0, phone: en.phone, status: "COMPLETED" } });
    await db.aiCallRunFlow.create({ data: { runId: "run-ta", flowVersion: { flow: { language: "ta" } } } });
    await sync.saveLearnedBusiness(log.id, "Hospital");
    expect(cust(ta.id).businessName).toBe("Hospital");
    expect(cust(en.id).businessName).toBeNull();
  });
});

describe("confirmed Interested: no automatic follow-ups", () => {
  it("a suggested Interested (from the call) keeps its pending follow-up", async () => {
    const { c, log } = await calledCustomer();
    await applyVoiceUpdate(log.id, { status: "completed", outcome: "interested" });
    expect(cust(c.id)).toMatchObject({ stage: "INTERESTED", needsReview: true });
    expect(pending(c.id)).toHaveLength(1);
  });

  it("confirming Interested cancels only the pending drafts (kept, reason 'interested'); the customer stays listed", async () => {
    const { c, log } = await calledCustomer();
    await applyVoiceUpdate(log.id, { status: "completed", outcome: "interested" });
    const [draft] = pending(c.id);
    T("aiCallFollowup").push({ id: "f-approved", customerId: c.id, channel: "CALL", status: "APPROVED", createdAt: new Date() });
    const before = { ...cust(c.id) };

    await customers.setCustomerStage(c.id, "INTERESTED", ADMIN);

    expect(pending(c.id)).toHaveLength(0);
    expect(T("aiCallFollowup").find((f) => f.id === draft!.id)).toMatchObject({ status: "CANCELLED", error: "positive_review" });
    expect(T("aiCallFollowup").find((f) => f.id === "f-approved")!.status).toBe("APPROVED"); // already handed over: untouched
    expect(T("aiCallFollowup")).toHaveLength(2); // nothing deleted
    expect(cust(c.id)).toMatchObject({ ...before, stage: "INTERESTED", needsReview: false });
    const listed = (await customers.listCustomers({ page: 1, pageSize: 25 })).items.map((x: Row) => x.id);
    expect(listed).toContain(c.id);
    expect((await customers.callableCustomers()).map((x: Row) => x.id)).toContain(c.id); // still selectable for "Call selected"
  });

  it("no new automatic follow-ups while confirmed Interested", async () => {
    const { c } = await calledCustomer();
    await customers.setCustomerStage(c.id, "INTERESTED", ADMIN);
    expect(await followups.createFollowupDrafts(cust(c.id) as any, "INTERESTED")).toEqual([]);
    expect(pending(c.id)).toHaveLength(0);
  });

  it("back to Follow-up needed: queued again normally; old cancelled drafts are not revived", async () => {
    const { c, log } = await calledCustomer();
    await applyVoiceUpdate(log.id, { status: "completed", outcome: "interested" });
    await customers.setCustomerStage(c.id, "INTERESTED", ADMIN);
    const cancelled = T("aiCallFollowup").filter((f) => f.status === "CANCELLED").map((f) => f.id);

    await customers.setCustomerStage(c.id, "FOLLOW_UP_NEEDED", ADMIN);

    const now = pending(c.id);
    expect(now).toHaveLength(1);
    expect(cancelled).not.toContain(now[0]!.id);
    expect(T("aiCallFollowup").filter((f) => cancelled.includes(f.id)).every((f) => f.status === "CANCELLED")).toBe(true);
  });
});

describe("confirmed Approved: same as confirmed Interested", () => {
  it("Approve on a suggested Interested (e.g. Suganya) cancels its pending draft; the customer stays listed, unchanged otherwise", async () => {
    const { c, log } = await calledCustomer();
    await applyVoiceUpdate(log.id, { status: "completed", outcome: "interested" });
    const [draft] = pending(c.id);
    const before = { ...cust(c.id) };

    await customers.setCustomerStage(c.id, "APPROVED", ADMIN);

    expect(pending(c.id)).toHaveLength(0);
    expect(T("aiCallFollowup").find((f) => f.id === draft!.id)).toMatchObject({ status: "CANCELLED", error: "positive_review" });
    expect(cust(c.id)).toMatchObject({ ...before, stage: "APPROVED", needsReview: false });
    expect((await customers.listCustomers({ page: 1, pageSize: 25 })).items.map((x: Row) => x.id)).toContain(c.id);
    expect((await customers.callableCustomers()).map((x: Row) => x.id)).toContain(c.id);
    expect(await followups.createFollowupDrafts(cust(c.id) as any, "APPROVED")).toEqual([]);
  });

  it("Approved back to Follow-up needed: queued again normally; cancelled drafts stay cancelled", async () => {
    const { c, log } = await calledCustomer();
    await applyVoiceUpdate(log.id, { status: "completed", outcome: "interested" });
    await customers.setCustomerStage(c.id, "APPROVED", ADMIN);
    const cancelled = T("aiCallFollowup").filter((f) => f.status === "CANCELLED").map((f) => f.id);

    await customers.setCustomerStage(c.id, "FOLLOW_UP_NEEDED", ADMIN);

    expect(pending(c.id)).toHaveLength(1);
    expect(cancelled).not.toContain(pending(c.id)[0]!.id);
  });

  it("other stages keep their behaviour: Callback requested still creates a call-again draft", async () => {
    const { c } = await calledCustomer();
    await customers.setCustomerStage(c.id, "CALLBACK_REQUESTED", ADMIN);
    expect(pending(c.id).map((f) => f.channel)).toEqual(["CALL"]);
  });
});

describe("do not call", () => {
  it("is applied immediately from the call, permanently, and blocks future calls", async () => {
    const { c, log } = await calledCustomer();
    await followups.createManualFollowup(c.id, { channel: "CALL" }, ADMIN);
    await applyVoiceUpdate(log.id, { status: "completed", outcome: "do_not_call" });
    expect(cust(c.id)).toMatchObject({ stage: "DO_NOT_CALL", doNotCall: true, needsReview: false });
    expect(pending(c.id)).toHaveLength(0);
    await expect(customers.setCustomerStage(c.id, "INTERESTED", ADMIN)).rejects.toMatchObject({ status: 409 });
    await expect(customers.updateCustomer(c.id, input({ phone: "9111111111" }) as any, ADMIN)).rejects.toMatchObject({ status: 409 });

    // Still blocked after a soft delete, and the planner skips the number.
    await customers.softDeleteCustomers([c.id], ADMIN);
    const dnc = await loadDoNotCallPhones("91");
    expect(dnc.has("+919876543210")).toBe(true);
    const plan = planAiCallRun({ rows: [{ phone: "9876543210" }], mode: "all", randomCount: 1, selectedIndexes: [], maxCalls: 5 }, { doNotCall: dnc, hardCap: 10 });
    expect(plan.targets).toHaveLength(0);
    expect(plan.skipped.doNotCall).toBe(1);
  });

  it("an admin can mark Do not call; it can't be undone", async () => {
    const c = await customers.createCustomer(input() as any, ADMIN);
    await customers.setCustomerStage(c.id, "DO_NOT_CALL", ADMIN);
    expect(cust(c.id).doNotCall).toBe(true);
    await expect(customers.setCustomerStage(c.id, "NOT_CALLED", ADMIN)).rejects.toMatchObject({ status: 409 });
  });
});

describe("follow-up approval (Send Queue)", () => {
  it("nothing is sent until approved; reject sends nothing", async () => {
    const c = await customers.createCustomer(input({ whatsappOptIn: true }) as any, ADMIN);
    const f = await followups.createManualFollowup(c.id, { channel: "WHATSAPP" }, ADMIN);
    expect(f.status).toBe("PENDING_APPROVAL");
    await followups.rejectFollowup(f.id, ADMIN);
    expect(T("aiCallFollowup")[0].status).toBe("REJECTED");
    expect(createWhatsAppSendBatch).not.toHaveBeenCalled();
    await expect(followups.approveFollowup(f.id, ADMIN)).rejects.toMatchObject({ status: 409 });
  });

  it("WhatsApp: needs a template, then hands over to the existing batch sender once", async () => {
    T("whatsAppTemplate").push({ id: "tpl-1", providerTemplateName: "kagzso_follow_up" });
    const c = await customers.createCustomer(input({ whatsappOptIn: true }) as any, ADMIN);
    const f = await followups.createManualFollowup(c.id, { channel: "WHATSAPP" }, ADMIN);
    await expect(followups.approveFollowup(f.id, ADMIN)).rejects.toMatchObject({ status: 400 });
    expect(createWhatsAppSendBatch).not.toHaveBeenCalled();

    await followups.editFollowup(f.id, { whatsappTemplateId: "tpl-1" }, ADMIN);
    const done = await followups.approveFollowup(f.id, ADMIN);
    expect(done).toMatchObject({ status: "APPROVED", whatsappBatchId: "wa-batch-1", decidedByEmail: ADMIN });
    expect(createWhatsAppSendBatch).toHaveBeenCalledTimes(1);
    expect(createWhatsAppSendBatch).toHaveBeenCalledWith({
      templateId: "tpl-1",
      recipients: [{ phone: "+919876543210", firstName: "Asha", lastName: "Raman", industry: null, businessName: "Raman Textiles" }],
    });
    await expect(followups.approveFollowup(f.id, ADMIN)).rejects.toMatchObject({ status: 409 });
    expect(createWhatsAppSendBatch).toHaveBeenCalledTimes(1);
  });

  it.each(["QUEUED", "SENDING", "SENT", "DELIVERED", "READ"])("WhatsApp: a template this number already received (%s) is refused, and the follow-up keeps waiting", async (status) => {
    T("whatsAppTemplate").push({ id: "tpl-1", providerTemplateName: "a" }, { id: "tpl-2", providerTemplateName: "b" });
    T("whatsAppSend").push({ id: "s1", phone: "919876543210", templateId: "tpl-1", status });
    const c = await customers.createCustomer(input({ whatsappOptIn: true }) as any, ADMIN);
    const f = await followups.createManualFollowup(c.id, { channel: "WHATSAPP" }, ADMIN);
    await followups.editFollowup(f.id, { whatsappTemplateId: "tpl-1" }, ADMIN);
    await expect(followups.approveFollowup(f.id, ADMIN)).rejects.toMatchObject({ status: 409, message: "Already received this template" });
    expect(pending(c.id)).toHaveLength(1);
    expect(createWhatsAppSendBatch).not.toHaveBeenCalled();
    // Another template may still go.
    await followups.editFollowup(f.id, { whatsappTemplateId: "tpl-2" }, ADMIN);
    expect((await followups.approveFollowup(f.id, ADMIN)).status).toBe("APPROVED");
  });

  it.each(["FAILED", "SKIPPED", "CANCELLED"])("WhatsApp: the same template that was not received (%s) can be approved", async (status) => {
    T("whatsAppTemplate").push({ id: "tpl-1", providerTemplateName: "a" });
    T("whatsAppSend").push({ id: "s1", phone: "919876543210", templateId: "tpl-1", status });
    const c = await customers.createCustomer(input({ whatsappOptIn: true }) as any, ADMIN);
    const f = await followups.createManualFollowup(c.id, { channel: "WHATSAPP" }, ADMIN);
    await followups.editFollowup(f.id, { whatsappTemplateId: "tpl-1" }, ADMIN);
    expect((await followups.approveFollowup(f.id, ADMIN)).status).toBe("APPROVED");
    expect(createWhatsAppSendBatch).toHaveBeenCalledTimes(1);
  });

  it("WhatsApp follow-ups need opt-in", async () => {
    const c = await customers.createCustomer(input({ whatsappOptIn: false }) as any, ADMIN);
    await expect(followups.createManualFollowup(c.id, { channel: "WHATSAPP" }, ADMIN)).rejects.toMatchObject({ status: 400 });
  });

  it("Call again: approval schedules it at the chosen time (no call before that)", async () => {
    const c = await customers.createCustomer(input() as any, ADMIN);
    const when = new Date(Date.now() + 2 * 3600_000);
    const f = await followups.createManualFollowup(c.id, { channel: "CALL", scheduledAt: when }, ADMIN);
    expect(enqueueAiCallFollowup).not.toHaveBeenCalled();
    await followups.approveFollowup(f.id, ADMIN);
    expect(enqueueAiCallFollowup).toHaveBeenCalledWith({ followupId: f.id }, when);
    expect(enqueueAiCallRun).not.toHaveBeenCalled();
  });

  it("can't approve for a do-not-call or deleted customer", async () => {
    const c = await customers.createCustomer(input() as any, ADMIN);
    const f = await followups.createManualFollowup(c.id, { channel: "CALL" }, ADMIN);
    cust(c.id).doNotCall = true;
    await expect(followups.approveFollowup(f.id, ADMIN)).rejects.toMatchObject({ status: 409 });
    expect(enqueueAiCallFollowup).not.toHaveBeenCalled();
  });
});

describe("gender: Male, Female or Not specified - never a silent Male (0042)", () => {
  it("saves Not specified when the gender is missing, blank, unknown or anything else", async () => {
    for (const [i, gender] of [undefined, null, "", "unknown", "other"].entries()) {
      const c = await customers.createCustomer(input({ phone: `900000010${i}`, gender }) as any, ADMIN);
      expect(c.gender).toBe("unspecified");
    }
    const f = await customers.createCustomer(input({ phone: "9000000200", gender: "F" }) as any, ADMIN);
    expect(f.gender).toBe("female");
  });
});

describe("several language lists", () => {
  const ofLanguage = (language: string) => T("aiCallCustomer").filter((r) => (r.language ?? "en") === language && !r.deletedAt);

  it("the same number can be in two language lists; inside one list a duplicate is still refused, naming that list", async () => {
    const en = await customers.createCustomer(input() as any, ADMIN);
    const ta = await customers.createCustomer(input() as any, ADMIN, "ta");
    expect([en.language, ta.language, en.phone === ta.phone]).toEqual(["en", "ta", true]);
    await expect(customers.createCustomer(input({ phone: "+91 98765 43210" }) as any, ADMIN, "ta")).rejects.toMatchObject({
      status: 409,
      message: "A customer with this phone number already exists in the Tamil list",
    });
    await expect(customers.createCustomer(input() as any, ADMIN)).rejects.toMatchObject({
      status: 409,
      message: "A customer with this phone number already exists in the English list",
    });
  });

  it("do-not-call set in one list blocks calls from every list, and every list shows where it was set", async () => {
    const en = await customers.createCustomer(input() as any, ADMIN);
    const ta = await customers.createCustomer(input() as any, ADMIN, "ta");
    await customers.setCustomerStage(ta.id, "DO_NOT_CALL", ADMIN);
    expect(cust(en.id).doNotCall).toBe(false); // the English row's own data is not edited

    const dnc = await loadDoNotCallPhones("91");
    const plan = planAiCallRun({ rows: [{ phone: en.phone }], mode: "all", randomCount: 1, selectedIndexes: [], maxCalls: 5 }, { doNotCall: dnc, hardCap: 10 });
    expect([plan.targets.length, plan.skipped.doNotCall]).toEqual([0, 1]);

    const english = await customers.listCustomers({ language: "en", page: 1, pageSize: 25 });
    expect(english.items[0]).toMatchObject({ id: en.id, doNotCallSetIn: "ta" });
    const tamil = await customers.listCustomers({ language: "ta", page: 1, pageSize: 25 });
    expect(tamil.items[0]).toMatchObject({ id: ta.id, doNotCall: true, doNotCallSetIn: null }); // its own badge says so
  });

  it("add to several languages reports added / already there / failed per list; a failure doesn't undo the others", async () => {
    await customers.createCustomer(input() as any, ADMIN, "ta");
    failCreateIn = "kn";
    const results = await customers.addCustomerToLanguages(input() as any, ADMIN, ["en", "ta", "kn"]);
    expect(results.map((r) => [r.language, r.status])).toEqual([
      ["en", "added"],
      ["ta", "exists"],
      ["kn", "failed"],
    ]);
    expect(results[1]!.message).toBe("A customer with this phone number already exists in the Tamil list");
    expect(ofLanguage("en")).toHaveLength(1); // kept although Kannada failed
    expect(ofLanguage("kn")).toHaveLength(0);
    await expect(customers.addCustomerToLanguages(input({ phone: "123" }) as any, ADMIN, ["en", "hi"])).rejects.toMatchObject({ status: 400 });
    expect(ofLanguage("hi")).toHaveLength(0); // a bad row touches no list
  });

  it("copy: the preview counts, then the copy skips numbers already in a list and do-not-call numbers; sources are untouched", async () => {
    const a = await customers.createCustomer(input({ customerName: "A", phone: "9000000301", whatsappOptIn: true }) as any, ADMIN);
    const b = await customers.createCustomer(input({ customerName: "B", phone: "9000000302" }) as any, ADMIN);
    T("contact").push({ phone: "9000000303", status: "UNSUBSCRIBED" });
    const c = await customers.createCustomer(input({ customerName: "C", phone: "9000000303" }) as any, ADMIN); // saved as Do not call
    await customers.createCustomer(input({ customerName: "B in Tamil", phone: "9000000302" }) as any, ADMIN, "ta");
    T("aiCallCustomerCall").push({ logId: "log-a", customerId: a.id }); // A has a call: never copied
    const before = JSON.stringify(T("aiCallCustomer"));
    const sources = () => JSON.stringify([a.id, b.id, c.id].map((id) => cust(id)));
    const sourcesBefore = sources();

    const preview = await customers.copyCustomersToLanguages([a.id, b.id, c.id], ["ta", "hi"], ADMIN, true);
    expect(preview.results).toEqual([
      { language: "ta", added: 1, exists: 1, doNotCall: 1, failed: 0 },
      { language: "hi", added: 2, exists: 0, doNotCall: 1, failed: 0 },
    ]);
    expect(JSON.stringify(T("aiCallCustomer"))).toBe(before); // the preview saves nothing

    const done = await customers.copyCustomersToLanguages([a.id, b.id, c.id], ["ta", "hi"], ADMIN, false);
    expect(done.results).toEqual(preview.results);
    expect(ofLanguage("ta").map((r) => r.customerName).sort()).toEqual(["A", "B in Tamil"]);
    expect(ofLanguage("hi").map((r) => r.customerName).sort()).toEqual(["A", "B"]);
    const aHindi = ofLanguage("hi").find((r) => r.customerName === "A")!;
    expect(aHindi).toMatchObject({ phone: "+919000000301", whatsappOptIn: true, stage: "NOT_CALLED", lastCallLogId: null, doNotCall: false });
    expect(T("aiCallCustomerCall").filter((l) => l.customerId === aHindi.id)).toEqual([]); // no call history copied
    expect(sources()).toBe(sourcesBefore); // the copied customers are not changed
    expect(T("aiCallCustomerEvent").filter((e) => e.detail === "Copied from the English list")).toHaveLength(3);
  });

  it("a language switched off in Settings can't receive customers (add, copy, import)", async () => {
    T("setting").push({ key: "aiCallLanguagesDisabled", value: ["hi"] });
    const a = await customers.createCustomer(input() as any, ADMIN);
    const off = { status: 400, message: "Hindi is switched off (Settings → AI call languages)" };
    await expect(customers.addCustomerToLanguages(input({ phone: "9000000401" }) as any, ADMIN, ["en", "hi"])).rejects.toMatchObject(off);
    await expect(customers.copyCustomersToLanguages([a.id], ["hi"], ADMIN, true)).rejects.toMatchObject(off);
    await expect(customers.importCustomersToLanguages([{ phone: "9000000402" }], ADMIN, ["en", "hi"])).rejects.toMatchObject(off);
    expect(ofLanguage("hi")).toHaveLength(0);
    expect(ofLanguage("en")).toHaveLength(1); // a refused request adds to no list at all
  });

  it("import into several lists: a summary per list, duplicates counted only inside each list", async () => {
    await customers.createCustomer(input({ phone: "9000000501" }) as any, ADMIN, "ta");
    const results = await customers.importCustomersToLanguages(
      [{ customerName: "X", phone: "9000000501" }, { customerName: "Y", phone: "9000000502" }],
      ADMIN,
      ["en", "ta"],
    );
    expect(results.map((r) => [r.language, r.imported, r.duplicates, r.failed])).toEqual([
      ["en", 2, 0, false],
      ["ta", 1, 1, false],
    ]);
  });

  it("one list, as before: a number already saved in that list is a duplicate on import", async () => {
    await customers.createCustomer(input({ phone: "9000000601" }) as any, ADMIN, "ta");
    const res = await customers.importCustomers([{ phone: "9000000601" }, { phone: "9000000602" }], ADMIN, "ta");
    expect(res).toMatchObject({ imported: 1, duplicates: 1 });
    expect(res.problems).toEqual([{ row: 1, errors: ["Number already saved"] }]);
  });
});

describe("archived customers: restore, and the duplicate check per language list", () => {
  /** A customer archived by "Remove contact after Interested" (0048): stage untouched, number kept. */
  async function archivedCustomer(language: "en" | "ta" = "en") {
    const c = await customers.createCustomer(input() as any, ADMIN, language);
    Object.assign(cust(c.id), { stage: "INTERESTED", archivedAt: new Date(), archiveReason: "interested" });
    return c;
  }

  it("adding an archived number to the same list: 409 with ARCHIVED_DUPLICATE details naming the customer and list", async () => {
    const c = await archivedCustomer();
    const err = await customers.createCustomer(input({ phone: "+91 98765 43210" }) as any, ADMIN).catch((e) => e);
    expect(err).toMatchObject({ status: 409, details: { code: "ARCHIVED_DUPLICATE", customerId: c.id, language: "en" } });
  });

  it("an active duplicate keeps the plain error, without restore details", async () => {
    await customers.createCustomer(input() as any, ADMIN);
    const err = await customers.createCustomer(input() as any, ADMIN).catch((e) => e);
    expect(err).toMatchObject({ status: 409, message: "A customer with this phone number already exists in the English list" });
    expect(err.details).toBeUndefined();
  });

  it("archived in English blocks only English: the same number goes into Tamil", async () => {
    const en = await archivedCustomer("en");
    const ta = await customers.createCustomer(input() as any, ADMIN, "ta");
    expect([ta.language, ta.phone]).toEqual(["ta", en.phone]);
  });

  it("add to several languages: the archived list says so (with its id), the other ticked lists are added", async () => {
    const en = await archivedCustomer("en");
    const results = await customers.addCustomerToLanguages(input() as any, ADMIN, ["en", "ta"]);
    expect(results).toMatchObject([
      { language: "en", status: "exists", archivedCustomerId: en.id },
      { language: "ta", status: "added" },
    ]);
  });

  it("restore brings it back in the stage it had, logs it once, and repeating it changes nothing", async () => {
    const c = await archivedCustomer();
    expect(await customers.restoreCustomers([c.id], ADMIN)).toEqual([c.id]);
    expect(cust(c.id)).toMatchObject({ archivedAt: null, archiveReason: null, stage: "INTERESTED" });
    const listed = await customers.listCustomers({ language: "en", page: 1, pageSize: 25 });
    expect(listed.items.map((i) => i.id)).toEqual([c.id]);

    expect(await customers.restoreCustomers([c.id], ADMIN)).toEqual([]); // not archived any more: a no-op
    expect(T("aiCallCustomerEvent").filter((e) => e.type === "restored")).toHaveLength(1);
  });

  it("restore selected: only archived, not-deleted customers come back (ids repeated once)", async () => {
    const a = await archivedCustomer();
    const b = await customers.createCustomer(input({ phone: "9000000701" }) as any, ADMIN);
    Object.assign(cust(b.id), { archivedAt: new Date(), archiveReason: "sent" });
    const live = await customers.createCustomer(input({ phone: "9000000702" }) as any, ADMIN);
    const gone = await customers.createCustomer(input({ phone: "9000000703" }) as any, ADMIN);
    Object.assign(cust(gone.id), { archivedAt: new Date(), deletedAt: new Date() });

    expect(await customers.restoreCustomers([a.id, b.id, a.id, live.id, gone.id, "missing"], ADMIN)).toEqual([a.id, b.id]);
    expect(cust(gone.id).archivedAt).not.toBeNull();
  });

  it("after a restore the number is a normal duplicate again (no restore offered)", async () => {
    const c = await archivedCustomer();
    await customers.restoreCustomers([c.id], ADMIN);
    const err = await customers.createCustomer(input() as any, ADMIN).catch((e) => e);
    expect(err).toMatchObject({ status: 409, message: "A customer with this phone number already exists in the English list" });
    expect(err.details).toBeUndefined();
  });
});

describe("do not call: an admin allows calls again", () => {
  const PHONE = "+919876543210";
  const plan = async () =>
    planAiCallRun({ rows: [{ phone: PHONE }], mode: "all", randomCount: 1, selectedIndexes: [], maxCalls: 5 }, { doNotCall: await loadDoNotCallPhones("91"), hardCap: 10 });
  /** A call on which the person asked not to be called (ended `minutesAgo` ago). */
  const dncCall = (minutesAgo: number) =>
    db.aiCallLog.create({ data: { runId: "run-x", position: 0, phone: PHONE, status: "COMPLETED", outcome: "do_not_call", endedAt: new Date(Date.now() - minutesAgo * 60_000) } });

  it("clears Do not call, sets Not called, logs who/why, and the number can be called again", async () => {
    const c = await customers.createCustomer(input() as any, ADMIN);
    await customers.setCustomerStage(c.id, "DO_NOT_CALL", ADMIN);
    expect((await plan()).skipped.doNotCall).toBe(1); // still blocked before removal

    const after = await customers.removeDoNotCall(c.id, "Customer rang back and asked for a call", "boss@test");
    expect(after).toMatchObject({ doNotCall: false, stage: "NOT_CALLED" });
    const ev = T("aiCallCustomerEvent").find((e) => e.type === "do_not_call_removed")!;
    expect(ev).toMatchObject({ customerId: c.id, actorEmail: "boss@test", stage: "NOT_CALLED" });
    expect(ev.detail).toBe("Removed from do-not-call by boss@test. Reason: Customer rang back and asked for a call. The customer has consented to be called again.");
    expect((await plan()).targets).toHaveLength(1);
  });

  it("an older 'do not call' call outcome stops counting; a new one after the removal blocks again", async () => {
    await dncCall(60);
    const c = await customers.createCustomer(input() as any, ADMIN);
    expect(c.doNotCall).toBe(true); // "Added — number is already on the do-not-call list"
    await customers.removeDoNotCall(c.id, "Consent given by phone", ADMIN);
    expect((await plan()).targets).toHaveLength(1);

    // Re-adding the number (another list) is not blocked again by the old call.
    expect((await customers.createCustomer(input() as any, ADMIN, "ta")).doNotCall).toBe(false);

    await dncCall(-1); // asked again on a later call
    expect((await plan()).skipped.doNotCall).toBe(1);
  });

  it("a call still being wrapped up (no end time) is never lifted", async () => {
    await db.aiCallLog.create({ data: { runId: "run-y", position: 0, phone: PHONE, status: "IN_PROGRESS", outcome: "do_not_call", endedAt: null } });
    const c = await customers.createCustomer(input() as any, ADMIN);
    await customers.removeDoNotCall(c.id, "Consent given by phone", ADMIN);
    expect((await plan()).skipped.doNotCall).toBe(1);
  });

  it("number-wide: the same number's Do not call in other lists is lifted too, each with a timeline entry", async () => {
    const en = await customers.createCustomer(input() as any, ADMIN);
    const ta = await customers.createCustomer(input() as any, ADMIN, "ta");
    await customers.setCustomerStage(ta.id, "DO_NOT_CALL", ADMIN);
    Object.assign(cust(en.id), { doNotCall: true, stage: "DO_NOT_CALL" });
    await customers.removeDoNotCall(en.id, "Consent given by phone", ADMIN);
    expect([cust(en.id).doNotCall, cust(ta.id).doNotCall, cust(ta.id).stage]).toEqual([false, false, "NOT_CALLED"]);
    expect(T("aiCallCustomerEvent").filter((e) => e.type === "do_not_call_removed").map((e) => e.customerId).sort()).toEqual([en.id, ta.id].sort());
    expect((await plan()).targets).toHaveLength(1);
  });

  it("refused while the number is opted out by WhatsApp or email: nothing changes", async () => {
    T("whatsAppContact").push({ phone: "919876543210", status: "BLOCKED" });
    const c = await customers.createCustomer(input() as any, ADMIN);
    await expect(customers.removeDoNotCall(c.id, "Consent given by phone", ADMIN)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("a WhatsApp contact marked Blocked"),
    });
    T("contact").push({ phone: "9876543210", status: "UNSUBSCRIBED" });
    await expect(customers.removeDoNotCall(c.id, "Consent given by phone", ADMIN)).rejects.toMatchObject({
      message: expect.stringContaining("an email contact marked Unsubscribed"),
    });
    expect(cust(c.id)).toMatchObject({ doNotCall: true, stage: "DO_NOT_CALL" });
    expect(T("aiCallCustomerEvent").some((e) => e.type === "do_not_call_removed")).toBe(false);
  });

  it("refused for a customer not on the list, and for a deleted one", async () => {
    const c = await customers.createCustomer(input() as any, ADMIN);
    await expect(customers.removeDoNotCall(c.id, "Consent given by phone", ADMIN)).rejects.toMatchObject({ status: 409 });
    await customers.softDeleteCustomers([c.id], ADMIN);
    await expect(customers.removeDoNotCall(c.id, "Consent given by phone", ADMIN)).rejects.toMatchObject({ status: 404 });
  });
});

describe("the Timeline shows what automatic WhatsApp and email did", () => {
  it("reads the results of the customer's own calls, newest first, and writes nothing", async () => {
    const { c, log } = await calledCustomer();
    const lead = await db.interestedLead.create({ data: { callLogId: log.id, field: "Doctor" } });
    await db.interestedLead.create({ data: { callLogId: "someone-else", field: "Hotel" } });
    await db.interestedLeadSend.create({ data: { id: "send-1", leadId: lead.id, status: "sent", copyId: null, sentAt: new Date(Date.now() + 60_000) } });
    await db.interestedLeadAuto.create({ data: { leadId: lead.id, state: "sent", sendId: "send-1", testMode: false, claimedAt: new Date() } });
    const before = T("aiCallCustomerEvent").length;
    const d = await customers.customerDetail(c.id);
    expect(d.timeline[0]).toMatchObject({ type: "auto_whatsapp_sent", detail: "Doctor template" });
    expect(d.timeline.filter((t) => t.type.startsWith("auto_"))).toHaveLength(1);
    expect(T("aiCallCustomerEvent")).toHaveLength(before);
  });
});
