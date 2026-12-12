import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

// No answer retry (migration 0057), for every call language, against an in-memory stand-in for Prisma (no MySQL):
//   - a no-answer / busy / voicemail result counts once per call; 1st and 2nd stay No answer, the 3rd is Not interested
//     ("No answer after 3 attempts", pending call-again drafts cancelled)
//   - an answered call keeps today's stage logic and restarts the count; an admin's stage change restarts it too
//   - the schedule's pending list ("Pending for this template", scheduled runs) has No answer customers below the limit
//     once the retry gap has passed; Not interested ones never; a paused schedule dials nothing
//   - two callbacks for the same call racing each other count it once

process.env.ENABLE_AI_CALLS = "true";
process.env.VOICE_BACKEND_URL = "http://voice.test";
process.env.VOICE_BACKEND_API_KEY = "k";
process.env.VOICE_BACKEND_URL_TA = "http://voice-ta.test";
process.env.AI_CALL_FOLLOWUP_MAX_RETRIES = "2";
process.env.AI_CALL_NO_ANSWER_MAX_ATTEMPTS = "3";
process.env.AI_CALL_NO_ANSWER_RETRY_GAP_HOURS = "4";
process.env.ENABLE_CALL_SCHEDULE = "true";

type Row = Record<string, any>;
let seq = 0;
/** Runs once just before an updateMany on this table: stands in for another worker writing between a read and a write. */
let beforeUpdateMany: { table: string; run: () => void } | null = null;
const tables: Record<string, Row[]> = {};
const T = (name: string) => (tables[name] ??= []);
const OPS = ["in", "notIn", "not", "contains", "gte", "lte", "lt", "gt", "startsWith", "isNot"];

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, cond]) => {
    if (k === "OR") return (cond as Row[]).some((w) => matches(row, w));
    if (k === "AND") return (cond as Row[]).every((w) => matches(row, w));
    const v = row[k];
    if (cond !== null && typeof cond === "object" && !(cond instanceof Date)) {
      // A compound unique key (channel_templateId_contactId: {...}) is a nested where.
      if (!Object.keys(cond).some((o) => OPS.includes(o))) return matches(row, cond);
      return Object.entries(cond).every(([op, x]: [string, any]) => {
        switch (op) {
          case "in": return x.includes(v);
          case "notIn": return !x.includes(v);
          case "not": return x === null ? v != null : v !== x;
          case "contains": return String(v ?? "").toLowerCase().includes(String(x).toLowerCase());
          case "startsWith": return String(v ?? "").startsWith(x);
          case "gte": return v != null && v >= x;
          case "gt": return v != null && v > x;
          case "lte": return v != null && v <= x;
          case "lt": return v != null && v < x;
          case "isNot": return v != null;
          default: return true;
        }
      });
    }
    return (v ?? null) === cond;
  });
}

const DEFAULTS: Record<string, Row> = {
  // The column defaults (0057: no_answer_count 0, last_attempt_at / no_answer_log_id NULL).
  aiCallCustomer: {
    stage: "NOT_CALLED", gender: "male", whatsappOptIn: false, needsReview: false, doNotCall: false, deletedAt: null,
    archivedAt: null, lastCallLogId: null, language: "en", noAnswerCount: 0, lastAttemptAt: null, noAnswerLogId: null,
  },
  aiCallFollowup: { status: "PENDING_APPROVAL", attempt: 1, whatsappTemplateId: null, whatsappBatchId: null, aiCallRunId: null, sourceCallLogId: null, decidedAt: null },
};
const LEDGER_KEY = (r: Row) => `${r.channel}|${r.templateId}|${r.contactId}`;

function model(name: string) {
  const rows = () => T(name);
  const withIncludes = (r: Row | undefined, args: Row) =>
    r && args?.include?.customer ? { ...r, customer: { ...T("aiCallCustomer").find((c) => c.id === r.customerId) } } : r && { ...r };
  const stamp = (data: Row) => ({ id: `${name}-${++seq}`, createdAt: new Date(Date.now() + seq), updatedAt: new Date(), ...DEFAULTS[name], ...data });
  return {
    create: async ({ data }: Row) => {
      const lang = (r: Row) => r.language ?? "en";
      if (name === "aiCallCustomer" && data.activePhone && rows().some((r) => r.activePhone === data.activePhone && lang(r) === lang(data))) {
        throw new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "test" });
      }
      const row = stamp(data);
      rows().push(row);
      return { ...row };
    },
    createMany: async ({ data, skipDuplicates }: Row) => {
      let count = 0;
      for (const d of data) {
        if (skipDuplicates && name === "scheduledSendLedger" && rows().some((r) => LEDGER_KEY(r) === LEDGER_KEY(d))) continue;
        if (skipDuplicates && name === "aiCallCustomerCall" && rows().some((r) => r.logId === d.logId)) continue;
        rows().push(stamp(d));
        count++;
      }
      return { count };
    },
    findUnique: async (args: Row) => withIncludes(rows().find((r) => matches(r, args.where)), args),
    findUniqueOrThrow: async (args: Row) => ({ ...rows().find((r) => matches(r, args.where))! }),
    findFirst: async (args: Row) => {
      const hits = rows().filter((r) => matches(r, args?.where));
      if (args?.orderBy?.createdAt === "desc") hits.sort((a, b) => b.createdAt - a.createdAt);
      if (args?.orderBy?.position === "asc") hits.sort((a, b) => a.position - b.position);
      return hits[0] ? { ...hits[0] } : null;
    },
    findMany: async (args: Row = {}) => rows().filter((r) => matches(r, args.where)).map((r) => withIncludes(r, args)),
    count: async (args: Row = {}) => rows().filter((r) => matches(r, args.where)).length,
    update: async ({ where, data }: Row) => {
      const r = rows().find((x) => matches(x, where))!;
      Object.assign(r, data, { updatedAt: new Date() });
      return { ...r };
    },
    updateMany: async ({ where, data }: Row) => {
      if (beforeUpdateMany?.table === name) {
        const h = beforeUpdateMany;
        beforeUpdateMany = null;
        h.run();
      }
      const hits = rows().filter((x) => matches(x, where));
      for (const r of hits) Object.assign(r, data, { updatedAt: new Date() });
      return { count: hits.length };
    },
    upsert: async ({ where, create, update }: Row) => {
      const r = rows().find((x) => matches(x, where));
      if (r) return Object.assign(r, update);
      const row = stamp(create);
      rows().push(row);
      return { ...row };
    },
    deleteMany: async ({ where }: Row) => {
      const keep = rows().filter((x) => !matches(x, where));
      const count = rows().length - keep.length;
      tables[name] = keep;
      return { count };
    },
    groupBy: async () => [],
  };
}

const db = new Proxy({} as Row, {
  get: (_t, p: string) => {
    if (p === "$transaction") return async (ops: Promise<unknown>[]) => Promise.all(ops);
    if (p === "$queryRaw") return async () => [];
    return model(p);
  },
});
vi.mock("../src/prisma.js", () => ({ prisma: db }));
vi.mock("../src/domain/whatsappSend.js", () => ({ createWhatsAppSendBatch: vi.fn(async () => "wa-batch-1") }));
vi.mock("../src/domain/whatsappCredentials.js", () => ({ getWhatsAppCredentialsView: async () => ({ configured: true }) }));
vi.mock("../src/queue/queues.js", () => ({ enqueueAiCallFollowup: vi.fn(async () => "job-1"), enqueueAiCallRun: vi.fn(async () => "job-2") }));

const customers = await import("../src/domain/aiCallCustomers.js");
const sync = await import("../src/domain/aiCallCustomerSync.js");
const { applyVoiceUpdate } = await import("../src/domain/aiCalls.js");
const { aiCallsConfig } = await import("../src/config/aiCalls.js");
const { callScheduleAdapter, scheduledCallStep, SCHEDULE_CREATOR } = await import("../src/domain/sendScheduleCalls.js");
const { stageLabelWithAttempts, noAnswerLimitNote } = await import("@dispatch/shared");
const setting = await import("../src/domain/aiCallNoAnswerRetry.js");

const ADMIN = "admin@test";
const HOUR = 3_600_000;
const cust = (id: string) => T("aiCallCustomer").find((r) => r.id === id)!;
const pendingDrafts = (customerId: string) => T("aiCallFollowup").filter((f) => f.customerId === customerId && f.status === "PENDING_APPROVAL");
const events = (customerId: string, type: string) => T("aiCallCustomerEvent").filter((e) => e.customerId === customerId && e.type === type);

let phoneSeq = 0;
async function newCustomer(language: "en" | "ta", over: Row = {}) {
  const phone = `98765${String(10000 + ++phoneSeq).slice(-5)}`;
  return customers.createCustomer({ customerName: "Asha", gender: "female", phone, businessName: null, followUpDetail: null, email: null, whatsappOptIn: false, ...over } as any, ADMIN, language);
}

/** One call to this customer (its own run), linked and dialled, then the voice backend's result. */
async function callWith(customerId: string, update: Row) {
  const c = cust(customerId);
  const runId = `run-${++seq}`;
  const l = await db.aiCallLog.create({ data: { runId, position: 0, phone: c.phone, status: "IN_PROGRESS", outcome: null, startedAt: new Date() } });
  await sync.linkCustomersToRun(runId, [{ logId: l.id, customerId }], ADMIN);
  await sync.markCustomerCalling(l.id);
  await applyVoiceUpdate(l.id, update as any);
  return l;
}

const pendingFor = (channel: string) => callScheduleAdapter.pendingLeft({ channel, templateId: "flow-1", listId: null });

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k];
  (aiCallsConfig as any).noAnswerMaxAttempts = 3;
  (aiCallsConfig as any).noAnswerRetryGapHours = 4;
  beforeUpdateMany = null;
});

describe.each([
  ["English", "en"],
  ["Tamil", "ta"],
] as const)("%s list: the same rules (one shared code path)", (_name, language) => {
  const channel = `calls-${language}`;

  it("1st and 2nd no-answer: No answer (1/3), (2/3) with the time; still pending after the gap", async () => {
    const c = await newCustomer(language);
    await callWith(c.id, { status: "no_answer" });
    expect(cust(c.id)).toMatchObject({ stage: "NO_ANSWER", noAnswerCount: 1, needsReview: false });
    expect(cust(c.id).lastAttemptAt).toBeInstanceOf(Date);
    expect(stageLabelWithAttempts("NO_ANSWER", cust(c.id).noAnswerCount, 3)).toBe("No answer (1/3)");

    await callWith(c.id, { status: "busy" });
    expect(cust(c.id)).toMatchObject({ stage: "NO_ANSWER", noAnswerCount: 2 });
    expect(stageLabelWithAttempts("NO_ANSWER", 2, 3)).toBe("No answer (2/3)");

    // Inside the 4 h gap: not pending; after it: pending like a new customer.
    expect(await pendingFor(channel)).toBe(0);
    cust(c.id).lastAttemptAt = new Date(Date.now() - 4 * HOUR - 1000);
    expect(await pendingFor(channel)).toBe(1);
  });

  it("3rd no-answer: Not interested with the reason, pending drafts cancelled, never pending again", async () => {
    const c = await newCustomer(language);
    await callWith(c.id, { status: "no_answer" });
    await callWith(c.id, { status: "no_answer" });
    expect(pendingDrafts(c.id).length).toBeGreaterThan(0); // the existing call-again drafts (admin approval)
    await callWith(c.id, { status: "completed", outcome: "voicemail" }); // voicemail, no conversation
    expect(cust(c.id)).toMatchObject({ stage: "NOT_INTERESTED", noAnswerCount: 3, needsReview: false });
    expect(events(c.id, "no_answer_limit")).toEqual([expect.objectContaining({ stage: "NOT_INTERESTED", detail: "No answer after 3 attempts" })]);
    expect(pendingDrafts(c.id)).toHaveLength(0);
    expect(noAnswerLimitNote("NOT_INTERESTED", 3, 3)).toBe("No answer ×3");
    cust(c.id).lastAttemptAt = new Date(Date.now() - 48 * HOUR);
    expect(await pendingFor(channel)).toBe(0);
  });

  it("answered after 1 no-answer: today's stage logic, and the count starts again", async () => {
    const c = await newCustomer(language);
    await callWith(c.id, { status: "no_answer" });
    expect(cust(c.id).noAnswerCount).toBe(1);
    const l = await callWith(c.id, { status: "completed" }); // hung up, not classified yet: count kept
    expect(cust(c.id)).toMatchObject({ stage: "FOLLOW_UP_NEEDED", noAnswerCount: 1 });
    await applyVoiceUpdate(l.id, { status: "completed", outcome: "interested" } as any);
    expect(cust(c.id)).toMatchObject({ stage: "INTERESTED", needsReview: true, noAnswerCount: 0 });
    expect(noAnswerLimitNote("INTERESTED", 0, 3)).toBeNull();
  });

  it("an admin's stage change restarts the count: Not interested → Not called is pending again", async () => {
    const c = await newCustomer(language);
    for (let i = 0; i < 3; i++) await callWith(c.id, { status: "no_answer" });
    expect(cust(c.id).stage).toBe("NOT_INTERESTED");
    await customers.setCustomerStage(c.id, "NOT_CALLED", ADMIN);
    expect(cust(c.id)).toMatchObject({ stage: "NOT_CALLED", noAnswerCount: 0 });
    expect(await pendingFor(channel)).toBe(1);
  });
});

describe("counting is safe", () => {
  it("a repeated callback for the same call counts once", async () => {
    const c = await newCustomer("en");
    const l = await callWith(c.id, { status: "no_answer" });
    await applyVoiceUpdate(l.id, { status: "no_answer", outcome: "no_answer" } as any);
    await sync.syncCustomerFromLog(l.id);
    expect(cust(c.id).noAnswerCount).toBe(1);
  });

  it("two workers syncing the same result at once count it once (compare-and-set)", async () => {
    const c = await newCustomer("en");
    const runId = "run-race";
    const l = await db.aiCallLog.create({ data: { runId, position: 0, phone: c.phone, status: "IN_PROGRESS", startedAt: new Date() } });
    await sync.linkCustomersToRun(runId, [{ logId: l.id, customerId: c.id }], ADMIN);
    await sync.markCustomerCalling(l.id);
    T("aiCallLog").find((r) => r.id === l.id)!.status = "NO_ANSWER";
    await Promise.all([sync.syncCustomerFromLog(l.id), sync.syncCustomerFromLog(l.id), sync.syncCustomerFromLog(l.id)]);
    expect(cust(c.id)).toMatchObject({ stage: "NO_ANSWER", noAnswerCount: 1, noAnswerLogId: l.id });
  });

  it("another write between the read and the update is never lost: the update re-reads and counts on top", async () => {
    const c = await newCustomer("en");
    await callWith(c.id, { status: "no_answer" }); // count 1
    // While the next result is being counted, another worker counts a no-answer first (1 → 2).
    beforeUpdateMany = { table: "aiCallCustomer", run: () => Object.assign(cust(c.id), { noAnswerCount: 2, noAnswerLogId: "other-call" }) };
    await callWith(c.id, { status: "no_answer" });
    expect(cust(c.id)).toMatchObject({ noAnswerCount: 3, stage: "NOT_INTERESTED" }); // not a lost update (2)
  });

  it("a failed call (our side or the line) is not a no-answer: stage Failed, count unchanged", async () => {
    const c = await newCustomer("en");
    await callWith(c.id, { status: "failed" });
    expect(cust(c.id)).toMatchObject({ stage: "FAILED", noAnswerCount: 0 });
  });

  it("do-not-call still wins at once", async () => {
    const c = await newCustomer("en");
    await callWith(c.id, { status: "no_answer" });
    await callWith(c.id, { status: "completed", outcome: "do_not_call" });
    expect(cust(c.id)).toMatchObject({ stage: "DO_NOT_CALL", doNotCall: true });
  });
});

describe("pending for the schedule", () => {
  it("counts Not called + No answer below the limit after the gap; this language only; never Not interested", async () => {
    const old = new Date(Date.now() - 5 * HOUR);
    await newCustomer("en"); // Not called
    const due = await newCustomer("en");
    Object.assign(cust(due.id), { stage: "NO_ANSWER", noAnswerCount: 2, lastAttemptAt: old });
    const tooSoon = await newCustomer("en");
    Object.assign(cust(tooSoon.id), { stage: "NO_ANSWER", noAnswerCount: 1, lastAttemptAt: new Date(Date.now() - HOUR) });
    const migrated = await newCustomer("en"); // a No answer from before 0057 with no lastCalledAt: count 1, no time
    Object.assign(cust(migrated.id), { stage: "NO_ANSWER", noAnswerCount: 1, lastAttemptAt: null });
    const done = await newCustomer("en");
    Object.assign(cust(done.id), { stage: "NOT_INTERESTED", noAnswerCount: 3, lastAttemptAt: old });
    const tamil = await newCustomer("ta");
    Object.assign(cust(tamil.id), { stage: "NO_ANSWER", noAnswerCount: 1, lastAttemptAt: old });

    expect(await pendingFor("calls-en")).toBe(3);
    expect(await pendingFor("calls-ta")).toBe(1);
  });

  it("the gap and the limit come from the config; 0 attempts = off (only Not called, as before)", async () => {
    const c = await newCustomer("en");
    Object.assign(cust(c.id), { stage: "NO_ANSWER", noAnswerCount: 1, lastAttemptAt: new Date(Date.now() - 2 * HOUR) });
    expect(await pendingFor("calls-en")).toBe(0);
    (aiCallsConfig as any).noAnswerRetryGapHours = 1;
    expect(await pendingFor("calls-en")).toBe(1);
    (aiCallsConfig as any).noAnswerMaxAttempts = 0;
    expect(await pendingFor("calls-en")).toBe(0);
    const l = await callWith((await newCustomer("en")).id, { status: "no_answer" });
    const link = T("aiCallCustomerCall").find((r) => r.logId === l.id)!;
    expect(cust(link.customerId)).toMatchObject({ stage: "NO_ANSWER", noAnswerCount: 0 }); // nothing counted
  });

  it("the unanswered call's own 'sent' ledger row doesn't block the retry; a newer send does", async () => {
    const c = await newCustomer("en");
    const lastAttemptAt = new Date(Date.now() - 5 * HOUR);
    Object.assign(cust(c.id), { stage: "NO_ANSWER", noAnswerCount: 1, lastAttemptAt });
    T("scheduledSendLedger").push({ channel: "calls-en", templateId: "flow-1", contactId: c.id, status: "sent", sentAt: new Date(lastAttemptAt.getTime() - 60_000), updatedAt: lastAttemptAt });
    expect(await pendingFor("calls-en")).toBe(1);
    T("scheduledSendLedger")[0]!.sentAt = new Date(lastAttemptAt.getTime() + 60_000);
    expect(await pendingFor("calls-en")).toBe(0);
  });
});

describe("the scheduled run, before each call", () => {
  async function scheduledSetup(opts: { enabled: boolean; ledgerSentAt?: Date }) {
    T("setting").push({
      key: "sendSchedule.calls-en",
      value: { cron: "0 9 * * *", timezone: "Asia/Kolkata", enabled: opts.enabled, savedAt: new Date(Date.now() - 48 * HOUR).toISOString(), gapSeconds: 60, templateId: "flow-1" },
    });
    T("scheduledSendRun").push({ id: "sr1", channel: "calls-en", templateId: "flow-1", status: "running", windowEndAt: new Date(Date.now() + HOUR), startedAt: new Date(), batchId: "cr1", stopReason: null, note: null });
    const run = { id: "cr1", status: "RUNNING", createdById: `${SCHEDULE_CREATOR}sr1` };
    T("aiCallRun").push(run);
    const c = await newCustomer("en");
    const lastAttemptAt = new Date(Date.now() - 5 * HOUR);
    Object.assign(cust(c.id), { stage: "NO_ANSWER", noAnswerCount: 1, lastAttemptAt });
    if (opts.ledgerSentAt) {
      T("scheduledSendLedger").push({ channel: "calls-en", templateId: "flow-1", contactId: c.id, runId: "sr-old", status: "sent", sentAt: opts.ledgerSentAt, updatedAt: opts.ledgerSentAt });
    }
    const l = await db.aiCallLog.create({ data: { runId: "cr1", position: 0, phone: c.phone, status: "QUEUED" } });
    await sync.linkCustomersToRun("cr1", [{ logId: l.id, customerId: c.id }], ADMIN);
    return { run, c, l, lastAttemptAt };
  }

  it("re-claims the ledger row of the unanswered call and dials", async () => {
    const { run, c } = await scheduledSetup({ enabled: true, ledgerSentAt: new Date(Date.now() - 6 * HOUR) });
    await expect(scheduledCallStep(run as any)).resolves.toEqual({ handled: false });
    expect(T("scheduledSendLedger").find((r) => r.contactId === c.id)).toMatchObject({ status: "sending", runId: "sr1" });
  });

  it("a paused schedule dials nothing: the call is cancelled and the customer stays No answer (1/3)", async () => {
    const { run, c, l } = await scheduledSetup({ enabled: false });
    const out = (await scheduledCallStep(run as any)) as Row;
    expect(out.handled).toBe(true);
    expect(T("aiCallLog").find((r) => r.id === l.id)!.status).toBe("CANCELLED");
    expect(cust(c.id)).toMatchObject({ stage: "NO_ANSWER", noAnswerCount: 1 });
  });
});

describe("Settings → No answer retry (overrides .env, applies at once)", () => {
  it("nothing saved = the .env values; saved values win, with no restart", async () => {
    expect(await setting.getNoAnswerRetry()).toMatchObject({ maxAttempts: 3, gapHours: 4, source: "env", enabled: true });
    await setting.setNoAnswerRetry({ maxAttempts: 5, gapHours: 1 }, ADMIN);
    expect(await setting.getNoAnswerRetry()).toMatchObject({ maxAttempts: 5, gapHours: 1, gapMs: HOUR, source: "settings" });
    // The call-result handler and the schedule read it on the next use.
    const c = await newCustomer("ta");
    for (let i = 0; i < 3; i++) await callWith(c.id, { status: "no_answer" });
    expect(cust(c.id)).toMatchObject({ stage: "NO_ANSWER", noAnswerCount: 3 }); // 3 < 5: still retried
    cust(c.id).lastAttemptAt = new Date(Date.now() - 2 * HOUR);
    expect(await pendingFor("calls-ta")).toBe(1); // 1 h gap
    expect((await customers.listCustomers({ language: "ta", page: 1, pageSize: 25 })).noAnswerMax).toBe(5);
  });

  it("0 attempts in Settings = off, even when .env says 3; nobody is moved", async () => {
    const c = await newCustomer("en");
    Object.assign(cust(c.id), { stage: "NO_ANSWER", noAnswerCount: 2, lastAttemptAt: new Date(Date.now() - 9 * HOUR) });
    const out = await setting.setNoAnswerRetry({ maxAttempts: 0, gapHours: 4 }, ADMIN);
    expect(out).toMatchObject({ maxAttempts: 0, moved: 0 });
    expect(cust(c.id).stage).toBe("NO_ANSWER");
    expect(await pendingFor("calls-en")).toBe(0);
    const l = await callWith((await newCustomer("en")).id, { status: "no_answer" });
    expect(cust(T("aiCallCustomerCall").find((r) => r.logId === l.id)!.customerId).noAnswerCount).toBe(0);
  });

  it("lowering the limit closes the No answer customers already at or past it (and only them)", async () => {
    const two = await newCustomer("en");
    Object.assign(cust(two.id), { stage: "NO_ANSWER", noAnswerCount: 2 });
    const one = await newCustomer("ta");
    Object.assign(cust(one.id), { stage: "NO_ANSWER", noAnswerCount: 1 });
    const answered = await newCustomer("en");
    Object.assign(cust(answered.id), { stage: "INTERESTED", noAnswerCount: 2 });
    expect((await setting.getNoAnswerRetryView()).noAnswerByCount).toEqual({ "1": 1, "2": 1 });

    const out = await setting.setNoAnswerRetry({ maxAttempts: 2, gapHours: 4 }, ADMIN);
    expect(out.moved).toBe(1);
    expect(cust(two.id)).toMatchObject({ stage: "NOT_INTERESTED", needsReview: false });
    expect(events(two.id, "no_answer_limit")[0]).toMatchObject({ detail: "No answer after 2 attempts (limit changed in Settings)", actorEmail: ADMIN });
    expect(cust(one.id).stage).toBe("NO_ANSWER");
    expect(cust(answered.id).stage).toBe("INTERESTED");
    // Raising it again moves nobody back (an admin changes the stage for that).
    expect((await setting.setNoAnswerRetry({ maxAttempts: 4, gapHours: 4 }, ADMIN)).moved).toBe(0);
  });

  it("'Use .env values' removes the saved values", async () => {
    await setting.setNoAnswerRetry({ maxAttempts: 6, gapHours: 2 }, ADMIN);
    const out = await setting.resetNoAnswerRetry(ADMIN);
    expect(out).toMatchObject({ maxAttempts: 3, gapHours: 4, source: "env", env: { maxAttempts: 3, gapHours: 4 } });
  });

  it("a stored value that is unreadable or out of shape falls back to .env", async () => {
    T("setting").push({ key: setting.NO_ANSWER_RETRY_KEY, value: { maxAttempts: "lots" } });
    expect(await setting.getNoAnswerRetry()).toMatchObject({ maxAttempts: 3, source: "env" });
  });
});
