// Keeps a saved AI Call Customer's stage in step with its calls. Called from the
// AI call run path (run start, dial, webhook / poll result, cancel). Every entry
// point is a no-op for calls that aren't linked to a saved customer (calls
// started from an uploaded file), and never throws: a problem here is logged
// and must not disturb the call run itself.
//
// No answer retry (Settings, else AI_CALL_NO_ANSWER_MAX_ATTEMPTS; 0 = off): every result whose stage is No answer (no answer, busy,
// voicemail) is counted once per call; at the limit the customer becomes Not interested ("No answer after N
// attempts"). Shared by every call language: nothing here depends on the language.

import type { AiCallCustomer, AiCallCustomerStage } from "@prisma/client";
import { DEFAULT_AI_CALL_LANGUAGE, displayIndustry, knownBusiness, maskPhone, stageForCallResult, type AiCallLanguage } from "@dispatch/shared";
import { prisma } from "../prisma.js";
import { logger } from "../logger.js";
import { getNoAnswerRetry } from "./aiCallNoAnswerRetry.js";
import { addCustomerEvent, cancelPendingFollowups, createFollowupDrafts } from "./aiCallFollowups.js";
import { archiveCallCustomerForStage } from "./contactArchive.js";

const FINAL = ["COMPLETED", "NO_ANSWER", "BUSY", "FAILED", "CANCELLED"];
/** Stages that are a fact, not an AI suggestion — no review needed. */
const FACT_STAGES: AiCallCustomerStage[] = ["NO_ANSWER", "FAILED", "DO_NOT_CALL"];

async function safely(what: string, logId: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    logger.warn({ logId, err: err instanceof Error ? err.message : String(err) }, `ai call customer sync failed (${what})`);
  }
}

/** After a run is created from saved customers: link each call log and mark the customer Queued. */
export async function linkCustomersToRun(
  runId: string,
  links: { logId: string; customerId: string }[],
  actorEmail: string | null,
): Promise<void> {
  if (links.length === 0) return;
  await prisma.aiCallCustomerCall.createMany({ data: links, skipDuplicates: true });
  for (const l of links) {
    const c = await prisma.aiCallCustomer.findUnique({ where: { id: l.customerId }, select: { stage: true, doNotCall: true } });
    if (!c || c.doNotCall) continue;
    await prisma.aiCallCustomer.update({ where: { id: l.customerId }, data: { stage: "QUEUED", lastCallLogId: l.logId } });
    // The previous stage is kept on the event so a cancelled run can put it back.
    await addCustomerEvent({ customerId: l.customerId, type: "call_queued", stage: c.stage, refId: l.logId, detail: `Run ${runId}`, actorEmail });
  }
}

/** The dialler just handed this call to the voice backend. */
export function markCustomerCalling(logId: string): Promise<void> {
  return safely("calling", logId, async () => {
    const link = await prisma.aiCallCustomerCall.findUnique({ where: { logId } });
    if (!link) return;
    const c = await prisma.aiCallCustomer.findUnique({ where: { id: link.customerId }, select: { doNotCall: true } });
    if (!c || c.doNotCall) return;
    await prisma.aiCallCustomer.update({
      where: { id: link.customerId },
      data: { stage: "CALLING", lastCallLogId: logId, lastCalledAt: new Date(), needsReview: false },
    });
    await addCustomerEvent({ customerId: link.customerId, type: "call_started", stage: "CALLING", refId: logId });
  });
}

/**
 * The saved customer a call is for: its link (calls from the customer list), else the same number in the language's
 * list (AI Agents → Call, a flow's test call), which is what an admin expects from a number that is in the list.
 */
export async function customerOfCall(logId: string, phone: string, language: string): Promise<AiCallCustomer | null> {
  const link = await prisma.aiCallCustomerCall.findUnique({ where: { logId }, include: { customer: true } });
  return link?.customer ?? (await prisma.aiCallCustomer.findFirst({ where: { activePhone: phone, language } }));
}

/**
 * The contact's business (the industry when there is one: shared industry.ts), read when the call is dialled so that a
 * fix made after the run started counts, or null with none on file ("—", "N/A", ...). Never throws: a call without the business just asks for it.
 */
export async function businessForCall(logId: string, phone: string, language: AiCallLanguage): Promise<string | null> {
  try {
    return knownBusiness(displayIndustry(await customerOfCall(logId, phone, language)));
  } catch (err) {
    logger.warn({ logId, err: err instanceof Error ? err.message : String(err) }, "ai call customer business unreadable");
    return null;
  }
}

/**
 * The business the AI learned on a call goes into the customer's business name, only when it and the industry are empty: an
 * entry a person made is never replaced. The call's transcript is speech recognition read by a model, so every value
 * saved is on the customer's timeline, where an admin can see it and correct the field. Idempotent. Never throws.
 */
export function saveLearnedBusiness(logId: string, learned: string): Promise<void> {
  return safely("business", logId, async () => {
    const business = knownBusiness(learned);
    if (!business) return;
    const log = await prisma.aiCallLog.findUnique({ where: { id: logId }, select: { phone: true, runId: true } });
    if (!log) return;
    const run = await prisma.aiCallRunFlow.findUnique({
      where: { runId: log.runId },
      select: { flowVersion: { select: { flow: { select: { language: true } } } } },
    });
    const customer = await customerOfCall(logId, log.phone, run?.flowVersion.flow?.language ?? DEFAULT_AI_CALL_LANGUAGE);
    if (!customer || customer.deletedAt || customer.doNotCall || knownBusiness(displayIndustry(customer))) return;
    // Only if the field is still as read: an admin may have filled it in meanwhile.
    const saved = await prisma.aiCallCustomer.updateMany({
      where: { id: customer.id, industry: customer.industry, businessName: customer.businessName },
      data: { businessName: business },
    });
    if (saved.count === 0) return;
    await addCustomerEvent({ customerId: customer.id, type: "business_learned", detail: `Business from the call: ${business}`, refId: logId });
    logger.info({ customerId: customer.id, logId, phone: maskPhone(customer.phone) }, "ai call customer business learned");
  });
}

/**
 * A linked call reached a final status (or its outcome / summary arrived later):
 * store the suggested stage, apply Do not call at once, and create follow-up
 * drafts. Idempotent per (call, stage): repeated callbacks change nothing.
 */
export function syncCustomerFromLog(logId: string): Promise<void> {
  return safely("result", logId, async () => {
    const link = await prisma.aiCallCustomerCall.findUnique({ where: { logId } });
    if (!link) return;
    const log = await prisma.aiCallLog.findUnique({
      where: { id: logId },
      select: { status: true, outcome: true, summary: true, error: true, durationSec: true, startedAt: true },
    });
    if (!log || !FINAL.includes(log.status)) return;
    const customer = await prisma.aiCallCustomer.findUnique({ where: { id: link.customerId } });
    if (!customer) return;

    // Cancelled before it was ever dialled: put the stage back to what it was.
    if (log.status === "CANCELLED" && !log.startedAt) {
      if (customer.stage === "QUEUED" && customer.lastCallLogId === logId) {
        const queued = await prisma.aiCallCustomerEvent.findFirst({
          where: { customerId: customer.id, type: "call_queued", refId: logId },
          orderBy: { createdAt: "desc" },
        });
        const back = queued?.stage ?? "NOT_CALLED";
        await prisma.aiCallCustomer.update({ where: { id: customer.id }, data: { stage: back } });
        await addCustomerEvent({ customerId: customer.id, type: "call_cancelled", stage: back, refId: logId });
      }
      return;
    }

    const stage = stageForCallResult(log.status, log.outcome);
    const prev = await prisma.aiCallCustomerEvent.findFirst({
      where: { customerId: customer.id, type: "call_result", refId: logId },
      orderBy: { createdAt: "desc" },
    });
    if (prev && prev.stage === stage) return; // already applied

    const detail = [
      `Call ${log.status.toLowerCase().replace(/_/g, " ")}`,
      log.outcome ? `outcome: ${log.outcome.replace(/_/g, " ")}` : null,
      log.durationSec != null ? `${log.durationSec}s` : null,
      log.summary ? `— ${log.summary}` : log.error ? `— ${log.error}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    await addCustomerEvent({ customerId: customer.id, type: "call_result", stage, detail, refId: logId });

    if (stage === "DO_NOT_CALL") {
      // Applied immediately and permanently, whatever was reviewed before.
      await prisma.aiCallCustomer.update({
        where: { id: customer.id },
        data: { stage: "DO_NOT_CALL", doNotCall: true, needsReview: false },
      });
      await addCustomerEvent({ customerId: customer.id, type: "do_not_call", stage: "DO_NOT_CALL", detail: "Customer asked not to be called", refId: logId });
      await cancelPendingFollowups(customer.id, "customer asked not to be called");
      logger.info({ customerId: customer.id, logId, phone: maskPhone(customer.phone) }, "ai call customer marked do-not-call");
      return;
    }
    if (customer.doNotCall) return;
    // A newer call exists, or an admin already reviewed this one: keep their stage.
    if (customer.lastCallLogId && customer.lastCallLogId !== logId) return;
    if (prev && !customer.needsReview && customer.stage !== "CALLING") return;

    const retry = await getNoAnswerRetry(); // Settings → No answer retry, else .env
    let updated: AiCallCustomer;
    if (retry.enabled && stage === "NO_ANSWER") {
      // No answer retry: count it and set the stage in one update (No answer below the limit, Not interested at it).
      const counted = await countNoAnswer(customer.id, logId, retry.maxAttempts);
      if (!counted) return; // already counted: a repeated callback, or another worker got here first
      updated = counted;
      await afterNoAnswerCounted(counted, logId, retry.maxAttempts);
    } else {
      // An answered call with a classified result restarts the no-answer count; its stage is set exactly as before.
      const answered =
        retry.enabled && customer.noAnswerCount > 0 && log.status === "COMPLETED" && !!log.outcome && stage !== "FAILED";
      updated = await prisma.aiCallCustomer.update({
        where: { id: customer.id },
        data: { stage, needsReview: !FACT_STAGES.includes(stage), lastCallLogId: logId, ...(answered ? { noAnswerCount: 0 } : {}) },
      });
    }
    const finalStage = updated.stage;
    // A refined result for the same call replaces the drafts the earlier one created.
    await prisma.aiCallFollowup.updateMany({
      where: { customerId: customer.id, status: "PENDING_APPROVAL", sourceCallLogId: logId },
      data: { status: "CANCELLED", error: "Replaced by a newer call result" },
    });
    await createFollowupDrafts(updated, finalStage, { sourceCallLogId: logId });
    // "Remove contact after Interested / Not interested" (this language's switch, default off). Other results stay in
    // the list so the next run retries them.
    const archived = await archiveCallCustomerForStage(
      { id: customer.id, language: customer.language, archivedAt: customer.archivedAt },
      finalStage,
      logId,
    );
    if (archived === "archived") {
      await addCustomerEvent({ customerId: customer.id, type: "archived", stage: finalStage, detail: "Removed from the list after the call result", refId: logId });
    } else if (archived === "restored") {
      await addCustomerEvent({ customerId: customer.id, type: "restored", stage: finalStage, detail: "Back in the list: the call result changed", refId: logId });
    }
  });
}

/* ------------------------------------------------------------------ no answer retry */

/**
 * Count one no-answer for this call and set the stage, in ONE conditional update (compare-and-set on the count and
 * the last counted call): of two callbacks / workers racing on the same result exactly one counts it, and the stage
 * can never disagree with the count. Below the limit: No answer; at it: Not interested. Returns the updated customer,
 * or null when this call was already counted (or the customer became do-not-call meanwhile).
 */
async function countNoAnswer(customerId: string, logId: string, maxAttempts: number): Promise<AiCallCustomer | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const cur = await prisma.aiCallCustomer.findUnique({
      where: { id: customerId },
      select: { noAnswerCount: true, noAnswerLogId: true, doNotCall: true },
    });
    if (!cur || cur.doNotCall || cur.noAnswerLogId === logId) return null;
    const count = cur.noAnswerCount + 1;
    const { count: changed } = await prisma.aiCallCustomer.updateMany({
      where: { id: customerId, noAnswerCount: cur.noAnswerCount, noAnswerLogId: cur.noAnswerLogId, doNotCall: false },
      data: {
        noAnswerCount: count,
        noAnswerLogId: logId,
        lastAttemptAt: new Date(),
        stage: count >= maxAttempts ? "NOT_INTERESTED" : "NO_ANSWER",
        needsReview: false,
        lastCallLogId: logId,
      },
    });
    if (changed === 1) return prisma.aiCallCustomer.findUnique({ where: { id: customerId } });
    // Someone else changed the row between the read and the write: read again.
  }
  logger.warn({ customerId, logId }, "ai call customer: no-answer not counted (the row kept changing)");
  return null;
}

/**
 * After a counted no-answer. At the limit: the reason on the timeline and the pending call-again drafts cancelled (the
 * schedule never picks Not interested). Below it nothing more: the schedule picks the customer after the retry gap.
 */
async function afterNoAnswerCounted(c: AiCallCustomer, logId: string, maxAttempts: number): Promise<void> {
  if (c.stage !== "NOT_INTERESTED") return;
  const reason = `No answer after ${maxAttempts} attempts`;
  await addCustomerEvent({ customerId: c.id, type: "no_answer_limit", stage: "NOT_INTERESTED", detail: reason, refId: logId });
  await cancelPendingFollowups(c.id, reason.toLowerCase());
  logger.info({ customerId: c.id, logId, phone: maskPhone(c.phone), attempts: c.noAnswerCount }, "ai call customer moved to not interested after no answers");
}
