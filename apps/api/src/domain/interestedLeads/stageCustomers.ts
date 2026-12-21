// Interested leads — the Voicecall customers of ANY call stage, for the WhatsApp follow-ups page (migration 0067). A person
// picks a stage, sees its customers with their last finished call, and adds some to the follow-ups ("Add to follow-ups").
//
//   Adding makes a lead from that call and the AI reads it (one request per customer). It is NEVER sent automatically
//   (addedByEmail); every rule of a person's send applies, and only an Interested call can be confirmed by hand.
//   A call nobody spoke on, a hang-up without speaking, a wrong person, Do not call: can't be added, with the reason.
//   The customers and calls themselves are only read.

import { displayIndustry, stageForCallResult, type AiCallStage } from "@dispatch/shared";
import type { AiCallCustomer, AiCallCustomerStage, AiCallLog, Prisma } from "@prisma/client";
import { ADD_LEADS_MAX } from "../../config/interestedLeads.js";
import { whatsappConfig } from "../../config/whatsapp.js";
import { prisma } from "../../prisma.js";
import { listSearchWhere, shownIndustry } from "../listSearch.js";
import { normalizeWhatsAppPhone } from "../whatsappPhone.js";
import { suppressedAmong } from "./contacts.js";
import { deps } from "./deps.js";
import { callLanguage } from "./engine.js";
import { CALL_PROBLEM, callProblem, FINISHED, noResultYet, stageLabel, type CallProblemCode } from "./stages.js";
import { getSettings, InterestedLeadsError, logEvent, modeOf, type Actor } from "./store.js";

/** Why this customer can't be added now. */
export type NotAddable = CallProblemCode | "calling" | "no_call" | "no_result" | "in_followups" | "deleted" | "do_not_contact";
const WHY: Record<NotAddable, string> = {
  ...CALL_PROBLEM,
  calling: "A call is queued or running: wait for its result",
  no_call: "No finished call yet",
  no_result: "The call has no result yet",
  in_followups: "Already in the follow-ups",
  deleted: "This call's follow-up was deleted: restore it on the Deleted tab",
  do_not_contact: "On a do-not-contact or opt-out list",
};

type Log = Pick<AiCallLog, "id" | "runId" | "phone" | "customerName" | "status" | "outcome" | "startedAt" | "endedAt" | "createdAt">;
interface Judged {
  customer: AiCallCustomer;
  call: Log | null;
  callStage: AiCallStage | null;
  leadId: string | null;
  why: NotAddable | null;
}

/** Each customer with their last finished call, and whether it can be added. */
async function judge(customers: AiCallCustomer[]): Promise<Judged[]> {
  if (!customers.length) return [];
  const links = await prisma.aiCallCustomerCall.findMany({ where: { customerId: { in: customers.map((c) => c.id) } }, select: { logId: true, customerId: true } });
  const logs: Log[] = links.length
    ? await prisma.aiCallLog.findMany({
        where: { id: { in: links.map((l) => l.logId) }, status: { in: [...FINISHED] } },
        orderBy: { createdAt: "asc" },
        select: { id: true, runId: true, phone: true, customerName: true, status: true, outcome: true, startedAt: true, endedAt: true, createdAt: true },
      })
    : [];
  const customerOf = new Map(links.map((l) => [l.logId, l.customerId]));
  const last = new Map(logs.map((l) => [customerOf.get(l.id)!, l])); // the newest one wins
  const calls = [...last.values()];
  const leads = new Map(calls.length ? (await prisma.interestedLead.findMany({ where: { callLogId: { in: calls.map((l) => l.id) } }, select: { id: true, callLogId: true, deletedAt: true } })).map((l) => [l.callLogId, l]) : []);
  const waOf = (phone: string) => normalizeWhatsAppPhone(phone, whatsappConfig.defaultCountryCode);
  const [suppressed, dnc] = await Promise.all([suppressedAmong(customers.map((c) => waOf(c.phone))), deps().doNotCallPhones()]);
  return customers.map((customer) => {
    const call = last.get(customer.id) ?? null;
    const callStage = call && !noResultYet(call) ? stageForCallResult(call.status, call.outcome) : null;
    const lead = call ? leads.get(call.id) : undefined;
    const wa = waOf(customer.phone);
    const blocked = customer.doNotCall || callStage === "DO_NOT_CALL" || dnc.has(customer.phone) || (!!wa && (dnc.has(`+${wa}`) || suppressed.has(wa)));
    const why: NotAddable | null = lead
      ? lead.deletedAt
        ? "deleted"
        : "in_followups"
      : blocked
        ? "do_not_contact"
        : customer.stage === "QUEUED" || customer.stage === "CALLING"
          ? "calling"
          : !call
            ? "no_call"
            : !callStage
              ? "no_result"
              : (callProblem(callStage, call.outcome)?.code ?? null);
    return { customer, call, callStage, leadId: lead?.id ?? null, why };
  });
}

/** `stage`: the customer's stage now, or ARCHIVED (the Voicecall page's "Call completed" list). */
export async function listStageCustomers(q: { stage: string; language?: string; search?: string; page: number; pageSize: number }) {
  const search = listSearchWhere<Prisma.AiCallCustomerWhereInput>(q.search, { text: ["customerName", shownIndustry()], phone: ["phone"] });
  const where: Prisma.AiCallCustomerWhereInput = {
    deletedAt: null,
    ...(q.stage === "ARCHIVED" ? { archivedAt: { not: null } } : { archivedAt: null, stage: q.stage as AiCallCustomerStage }),
    ...(q.language ? { language: q.language } : {}),
    ...(search ? { AND: [search] } : {}),
  };
  const [total, customers] = await Promise.all([
    prisma.aiCallCustomer.count({ where }),
    prisma.aiCallCustomer.findMany({ where, orderBy: [{ lastCalledAt: "desc" }, { id: "desc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  return {
    total,
    items: (await judge(customers)).map((j) => ({
      id: j.customer.id,
      customerName: j.customer.customerName,
      phone: j.customer.phone,
      businessName: displayIndustry(j.customer),
      language: j.customer.language,
      stage: j.customer.stage,
      callStage: j.callStage,
      callDate: j.call ? (j.call.startedAt ?? j.call.endedAt ?? j.call.createdAt) : null,
      /** null = it can be added. */
      why: j.why,
    })),
  };
}

export interface AddResult {
  added: number;
  refused: number;
  /** One per added customer: the AI reads the call. */
  aiRequests: number;
  results: { id: string; ok: boolean; error?: string; code?: string }[];
}

/** Add these customers' last calls to the follow-ups. `dryRun`: only count (what the confirmation shows). Sends nothing. */
export async function addStageCustomers(ids: string[], actor: Actor, dryRun = false, now = new Date()): Promise<AddResult> {
  const unique = [...new Set(ids)];
  if (!unique.length) throw new InterestedLeadsError(400, "Pick at least one customer.");
  if (unique.length > ADD_LEADS_MAX) throw new InterestedLeadsError(400, `At most ${ADD_LEADS_MAX} customers at a time.`, { max: ADD_LEADS_MAX });
  if (modeOf(await getSettings()) === "off") throw new InterestedLeadsError(409, "Interested leads is Off: choose Review first in Settings to add customers.");
  const customers = await prisma.aiCallCustomer.findMany({ where: { id: { in: unique }, deletedAt: null } });
  const judged = new Map((await judge(customers)).map((j) => [j.customer.id, j]));
  const results: AddResult["results"] = [];
  for (const id of unique) {
    const j = judged.get(id);
    if (!j) results.push({ id, ok: false, error: "Customer not found", code: "not_found" });
    else if (j.why) results.push({ id, ok: false, error: WHY[j.why], code: j.why });
    else results.push(dryRun ? { id, ok: true } : await addOne(j, actor, now));
  }
  const added = results.filter((r) => r.ok).length;
  if (added && !dryRun) await logEvent({ type: "added_by_hand", newValue: `${added} customer(s)`, detail: `Added to the follow-ups: ${added} of ${unique.length} picked customer(s); ${added} AI request(s). Never sent automatically`, actor });
  return { added, refused: results.length - added, aiRequests: added, results };
}

async function addOne(j: Judged, actor: Actor, now: Date): Promise<AddResult["results"][number]> {
  const call = j.call!;
  const id = j.customer.id;
  try {
    const lead = await prisma.interestedLead.create({
      data: {
        callLogId: call.id,
        phone: call.phone,
        waPhone: normalizeWhatsAppPhone(call.phone, whatsappConfig.defaultCountryCode),
        customerName: (call.customerName ?? j.customer.customerName)?.slice(0, 160) ?? null,
        language: await callLanguage(call.runId),
        callDate: call.startedAt ?? call.endedAt ?? now,
        callOutcome: call.outcome,
        stage: j.callStage,
        addedByEmail: actor.email,
        status: "analysing",
      },
    });
    await logEvent({ type: "lead_added", leadId: lead.id, newValue: j.callStage, detail: `Added by ${actor.email} from ${stageLabel(j.callStage!)}`, actor });
    return { id, ok: true };
  } catch (err) {
    if ((err as { code?: string })?.code === "P2002") return { id, ok: false, error: WHY.in_followups, code: "in_followups" };
    throw err;
  }
}
