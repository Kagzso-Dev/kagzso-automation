import { nameFromFull, nameUpdate, readName, type ContactName, type TriggerWebhookInput } from "@dispatch/shared";
import { logger } from "../logger.js";
import { prisma } from "../prisma.js";
import { evaluateConditions } from "./conditions.js";
import { queueJobId, triggerKey } from "./idempotency.js";
import { isSuppressed } from "./suppression.js";
import { enqueueSend, type SendEmailJob } from "../queue/queues.js";
import type { TriggerCondition } from "@dispatch/shared";

export type TriggerResult =
  | { status: "queued"; emailLogId?: string; idempotencyKey: string }
  | { status: "skipped"; reason: string };

/** firstName / lastName when sent, else the full name (name, fullName, customerName, contactName). */
function webhookName(c: TriggerWebhookInput["contact"]): ContactName {
  const split = readName({ f: c?.firstName, l: c?.lastName }, { name: "f", last_name: "l" });
  if (split.firstName || split.lastName) return split;
  return nameFromFull(c?.name || c?.fullName || c?.customerName || c?.contactName);
}

export async function fireTrigger(
  eventKey: string,
  input: TriggerWebhookInput,
): Promise<TriggerResult> {
  const trigger = await prisma.trigger.findUnique({ where: { eventKey } });
  if (!trigger || !trigger.active) return { status: "skipped", reason: "no active trigger" };

  const conditions = (
    Array.isArray(trigger.conditions) ? trigger.conditions : []
  ) as TriggerCondition[];
  if (!evaluateConditions(conditions, input.payload)) {
    return { status: "skipped", reason: "conditions not met" };
  }

  const email = input.contactEmail.toLowerCase();
  const name = webhookName(input.contact);
  const saved = await prisma.contact.findUnique({ where: { email }, select: { firstName: true, lastName: true } });
  // No screen here, so a name that could not be used is logged (never the name or address itself).
  if (input.contact && !name.firstName && !name.lastName) {
    logger.info({ eventKey, reason: "no usable name sent", savedNameKept: !!(saved?.firstName || saved?.lastName) }, "trigger: contact name skipped");
  }
  const customFields = input.contact?.customFields;
  const contact = await prisma.contact.upsert({
    where: { email },
    create: { email, ...nameUpdate(null, name), customFields: customFields ?? {} },
    update: { ...nameUpdate(saved, name), ...(customFields ? { customFields } : {}) }, // an empty name never erases a saved one
  });

  if (await isSuppressed(contact.id)) {
    logger.info({ eventKey, contactId: contact.id }, "trigger skipped: suppressed");
    return { status: "skipped", reason: "suppressed" };
  }

  const idempotencyKey = triggerKey(trigger.id, contact.id, {
    dedupeKey: input.dedupeKey,
    payload: input.payload,
  });

  const source: SendEmailJob["source"] = {
    type: "trigger",
    triggerId: trigger.id,
    payload: input.payload as Record<string, unknown>,
  };
  await enqueueSend(
    { idempotencyKey, contactId: contact.id, source },
    { dedupeKey: queueJobId(idempotencyKey) },
  );

  return { status: "queued", idempotencyKey };
}
