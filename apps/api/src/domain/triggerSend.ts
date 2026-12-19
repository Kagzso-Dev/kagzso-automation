import { joinName, nameFromFull, nameUpdate, normalizeMadamDeep, normalizeMadamIn, readName, type ContactName, type TriggerWebhookInput } from "@dispatch/shared";
import { logger } from "../logger.js";
import { prisma } from "../prisma.js";
import { genderForWrite, knownGuesses } from "./genderGuess.js";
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
  const n = sentName(c);
  return { firstName: normalizeMadamIn(n.firstName), lastName: normalizeMadamIn(n.lastName) };
}
function sentName(c: TriggerWebhookInput["contact"]): ContactName {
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
  const saved = await prisma.contact.findUnique({ where: { email }, select: { firstName: true, lastName: true, gender: true, genderSource: true, genderConfidence: true } });
  // No screen here, so a name that could not be used is logged (never the name or address itself).
  if (input.contact && !name.firstName && !name.lastName) {
    logger.info({ eventKey, reason: "no usable name sent", savedNameKept: !!(saved?.firstName || saved?.lastName) }, "trigger: contact name skipped");
  }
  const customFields = input.contact?.customFields ? normalizeMadamDeep(input.contact.customFields) : undefined;
  const after = { firstName: saved?.firstName, lastName: saved?.lastName, ...nameUpdate(saved, name) };
  const fullName = joinName(after.firstName, after.lastName);
  // Sir / Mam: the saved answer for the name if there is one, else the worker asks (this event never waits for it).
  const gender = genderForWrite({ saved: saved ? { ...saved, name: joinName(saved.firstName, saved.lastName) } : null, name: fullName, known: await knownGuesses([fullName]) });
  const contact = await prisma.contact.upsert({
    where: { email },
    create: { email, ...nameUpdate(null, name), customFields: customFields ?? {}, ...gender },
    update: { ...nameUpdate(saved, name), ...(customFields ? { customFields } : {}), ...gender }, // an empty name never erases a saved one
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
