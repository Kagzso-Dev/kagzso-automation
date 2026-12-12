import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// END TO END on a THROWAWAY MySQL database — a verified stop request on a call, with the real Prisma client, the real
// worker tick, the real do-not-call list and the real "Call again" job; only the AI's answer is faked.
//
//   switch on:  lead flagged (stop request + its line), opt-out row, Do not call set on the AI Call Customer, "Call
//               again" refused, the number on the do-not-call list; then the admin undo restores the stage.
//   switch off: the same call writes nothing outside the lead (no opt-out row, the customer untouched).
//
// Skipped unless IL_E2E_DATABASE_URL is set, and refused unless its database name starts with "il_e2e_". Run it with
// apps/api/scripts/il-e2e-throwaway-db.mjs, which creates the database from prisma/schema.prisma, runs this file and
// drops the database again.

const URL = process.env.IL_E2E_DATABASE_URL ?? "";
const DB_NAME = /\/([^/?]+)(\?|$)/.exec(URL.replace(/^mysql:\/\/[^@]*@/, "mysql://x@"))?.[1] ?? "";
const SWITCH = "INTERESTED_LEADS_STOP_AUTO_OPTOUT";
const MIN = 60_000;
const STOP_LINE = "Customer: please don't call or message me again";

describe.skipIf(!URL)("E2E (throwaway database): stop request → opt-out row, Do not call, undo", () => {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  let prisma: any;
  let tick: (now?: Date) => Promise<unknown>;
  let resetEngine: () => void;
  let loadDoNotCallPhones: (cc: string) => Promise<Set<string>>;
  let processAiCallFollowup: (p: Record<string, unknown>) => Promise<unknown>;
  let server: Server;
  let base = "";
  let runId = "";
  let seq = 0;

  const token = () => jwt.sign({ sub: "e2e-admin", email: "admin@e2e.test", role: "ADMIN" }, process.env.JWT_ACCESS_SECRET!);

  beforeAll(async () => {
    if (!DB_NAME.startsWith("il_e2e_")) throw new Error("IL_E2E_DATABASE_URL must name a throwaway database (il_e2e_…)");
    process.env.DATABASE_URL = URL;
    ({ prisma } = await import("../src/prisma.js"));
    const engine = await import("../src/domain/interestedLeads/engine.js");
    tick = engine.interestedLeadsTick;
    resetEngine = engine.resetEngineState;
    ({ loadDoNotCallPhones } = await import("../src/domain/aiCalls.js"));
    ({ processAiCallFollowup } = await import("../src/queue/aiCallFollowup.js"));
    const { setInterestedLeadsDeps } = await import("../src/domain/interestedLeads/deps.js");
    setInterestedLeadsDeps({
      generate: async () => ({
        interested: true,
        whatsapp_consent: false,
        confidence: 0.9,
        field: null,
        evidence: "interested",
        consent_lines: [],
        stop_request: true,
        stop_lines: [STOP_LINE],
      }),
      createSendBatch: async () => {
        throw new Error("nothing is sent in this test");
      },
    });
    const { createApp } = await import("../src/http/app.js");
    server = createApp().listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const hourAgo = new Date(Date.now() - 60 * MIN);
    await prisma.interestedLeadSettings.upsert({
      where: { id: "default" },
      create: { id: "default", mode: "review_first", scanFrom: hourAgo, scanCursor: hourAgo, templateMapConvertedAt: new Date() },
      update: { mode: "review_first", scanFrom: hourAgo, scanCursor: hourAgo, templateMapConvertedAt: new Date() },
    });
    runId = (await prisma.aiCallRun.create({ data: { mode: "SELECTED", gapSeconds: 0, maxCalls: 2, total: 2 } })).id;
  });

  afterAll(async () => {
    delete process.env[SWITCH];
    server?.close();
    (await import("../src/domain/interestedLeads/deps.js")).setInterestedLeadsDeps();
    await prisma?.$disconnect();
  });

  /** One finished call (settled), its saved AI Call Customer (stage Interested) and an approved "Call again". */
  async function finishedCall(phone: string) {
    seq++;
    const ended = new Date(Date.now() - (4 - seq * 0.5) * MIN);
    const log = await prisma.aiCallLog.create({
      data: {
        runId,
        position: seq,
        phone,
        customerName: `E2E ${seq}`,
        status: "COMPLETED",
        outcome: "interested",
        transcript: ["Agent: May I send the details on WhatsApp?", STOP_LINE].join("\n"),
        startedAt: new Date(ended.getTime() - MIN),
        endedAt: ended,
      },
    });
    const customer = await prisma.aiCallCustomer.create({ data: { phone, activePhone: phone, language: "en", stage: "INTERESTED", customerName: `E2E ${seq}` } });
    await prisma.aiCallCustomerCall.create({ data: { logId: log.id, customerId: customer.id } });
    const callAgain = await prisma.aiCallFollowup.create({ data: { customerId: customer.id, channel: "CALL", status: "APPROVED", scheduledAt: new Date() } });
    return { log, customer, callAgain };
  }

  async function runTick() {
    resetEngine();
    await tick(new Date());
  }

  it("switch on: flagged, opt-out row, Do not call, 'Call again' refused, on the do-not-call list; the admin undo restores the stage", async () => {
    process.env[SWITCH] = "true";
    const phone = "+919876509001";
    const { log, customer, callAgain } = await finishedCall(phone);
    await runTick();

    const lead = await prisma.interestedLead.findUnique({ where: { callLogId: log.id } });
    expect(lead).toMatchObject({ stopRequested: true, stopLine: STOP_LINE, waPhone: "919876509001" });
    const events = await prisma.interestedLeadEvent.findMany({ where: { leadId: lead.id }, orderBy: { createdAt: "asc" } });
    expect(events.find((e: any) => e.type === "stop_request")).toMatchObject({ newValue: "opted_out" });
    expect(events.find((e: any) => e.type === "do_not_call_set")).toMatchObject({ oldValue: "INTERESTED", newValue: customer.id });

    expect(await prisma.interestedLeadSuppression.findUnique({ where: { phone: "919876509001" } })).toMatchObject({ reason: "opted_out", leadId: lead.id, addedByEmail: null });
    expect(await prisma.aiCallCustomer.findUnique({ where: { id: customer.id } })).toMatchObject({ doNotCall: true, stage: "DO_NOT_CALL" });
    expect(await prisma.aiCallCustomerEvent.findFirst({ where: { customerId: customer.id, type: "do_not_call" } })).toMatchObject({ refId: lead.id, actorEmail: null });

    // The do-not-call list (every language list) and "Call again".
    expect((await loadDoNotCallPhones("91")).has(phone)).toBe(true);
    expect(await processAiCallFollowup({ followupId: callAgain.id })).toEqual({ cancelled: "Number is on the do-not-call list" });
    expect(await prisma.aiCallFollowup.findUnique({ where: { id: callAgain.id } })).toMatchObject({ status: "CANCELLED", aiCallRunId: null });

    // The admin undo.
    const res = await fetch(`${base}/api/interested-leads/leads/${lead.id}/undo-do-not-call`, { method: "POST", headers: { Authorization: `Bearer ${token()}` } });
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body).toEqual({ restoredStage: "INTERESTED", stillOnDoNotCallList: false });
    expect(await prisma.aiCallCustomer.findUnique({ where: { id: customer.id } })).toMatchObject({ doNotCall: false, stage: "INTERESTED" });
    expect((await loadDoNotCallPhones("91")).has(phone)).toBe(false);
    expect(await prisma.interestedLeadEvent.findFirst({ where: { leadId: lead.id, type: "do_not_call_undone" } })).toMatchObject({ userEmail: "admin@e2e.test", newValue: "INTERESTED" });
    expect(await prisma.aiCallCustomerEvent.findFirst({ where: { customerId: customer.id, type: "stage_changed" } })).toMatchObject({ actorEmail: "admin@e2e.test", stage: "INTERESTED" });
  });

  it("switch off: the same call writes nothing outside the lead", async () => {
    delete process.env[SWITCH];
    const phone = "+919876509002";
    const { log, customer, callAgain } = await finishedCall(phone);
    const before = await prisma.aiCallCustomer.findUnique({ where: { id: customer.id } });
    await runTick();

    const lead = await prisma.interestedLead.findUnique({ where: { callLogId: log.id } });
    expect(lead).toMatchObject({ status: "needs_review", stopRequested: true, stopLine: STOP_LINE });
    expect(lead.reason).toBe(`Asked not to be contacted on the call: “${STOP_LINE}”. Confirm it with “Add to opt-out”.`);
    expect(await prisma.interestedLeadEvent.findMany({ where: { leadId: lead.id, type: { in: ["do_not_call_set", "do_not_call_skipped"] } } })).toEqual([]);
    expect(await prisma.interestedLeadSuppression.findUnique({ where: { phone: "919876509002" } })).toBeNull();
    expect(await prisma.aiCallCustomer.findUnique({ where: { id: customer.id } })).toEqual(before);
    expect(await prisma.aiCallCustomerEvent.count({ where: { customerId: customer.id } })).toBe(0);
    expect(await prisma.aiCallFollowup.findUnique({ where: { id: callAgain.id } })).toMatchObject({ status: "APPROVED" });
    expect((await loadDoNotCallPhones("91")).has(phone)).toBe(false);
  });
});
