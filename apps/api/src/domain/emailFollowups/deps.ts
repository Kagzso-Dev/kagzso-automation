// Email follow-ups — what reaches outside their own tables: the customer's saved address, the existing suppression and
// domain rules, the email Contact, and the EXISTING bulk-send queue (manualSend.ts). Swappable in tests.

import { joinName, nameFromFull, normalizeMadamIn } from "@dispatch/shared";
import type { InterestedLead } from "@prisma/client";
import { prisma } from "../../prisma.js";
import { customerOfCall } from "../aiCallCustomerSync.js";
import { isEmailDomainAllowed } from "../allowedDomains.js";
import { genderForWrite, knownGuesses, voicecallPickedGender } from "../genderGuess.js";
import { createManualSendBatch } from "../manualSend.js";
import { isSuppressed } from "../suppression.js";

export interface SavedCustomer {
  email: string | null;
  doNotCall: boolean;
  businessName: string | null;
}

export interface EmailFollowupDeps {
  /** The Voicecall contact this call was to: the only place a follow-up's address comes from (or a person types it). */
  customerFor(lead: InterestedLead): Promise<SavedCustomer | null>;
  isSuppressed(contactId: string): Promise<boolean>;
  domainAllowed(email: string): Promise<boolean>;
  /** The email Contact with this address, created when there is none (an existing one is never changed). */
  contactFor(lead: InterestedLead, email: string, businessName: string | null): Promise<string>;
  /** Hand these contacts to the existing email bulk-send queue; returns the batch id. */
  createBatch(templateId: string, contactIds: string[]): Promise<string>;
}

const defaults: EmailFollowupDeps = {
  async customerFor(lead) {
    const c = await customerOfCall(lead.callLogId, lead.phone, lead.language);
    return c ? { email: c.email, doNotCall: c.doNotCall, businessName: c.businessName } : null;
  },
  isSuppressed,
  domainAllowed: isEmailDomainAllowed,
  async contactFor(lead, email, businessName) {
    const existing = await prisma.contact.findUnique({ where: { email }, select: { id: true } });
    if (existing) return existing.id;
    const { firstName, lastName } = nameFromFull(normalizeMadamIn(lead.customerName));
    const name = joinName(firstName, lastName);
    const gender = genderForWrite({ name, picked: await voicecallPickedGender(lead.phone, lead.language), known: await knownGuesses([name]) });
    try {
      return (await prisma.contact.create({ data: { email, firstName, lastName, phone: lead.phone, businessName, customFields: {}, ...gender }, select: { id: true } })).id;
    } catch (err) {
      if ((err as { code?: string })?.code !== "P2002") throw err;
      return (await prisma.contact.findUniqueOrThrow({ where: { email }, select: { id: true } })).id; // added meanwhile
    }
  },
  createBatch: (templateId, contactIds) => createManualSendBatch(templateId, contactIds),
};

let current: EmailFollowupDeps = defaults;
export const emailDeps = (): EmailFollowupDeps => current;

/** Tests only: replace some collaborators; no argument restores the real ones. */
export function setEmailFollowupDeps(over?: Partial<EmailFollowupDeps>): void {
  current = over ? { ...defaults, ...over } : defaults;
}
