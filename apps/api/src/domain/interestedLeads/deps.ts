// Interested leads — everything that reaches outside its own tables: the AI, Meta (template approval, messaging limit),
// the do-not-call lists, the saved customer's business name and the EXISTING WhatsApp send path. Kept in one object so
// tests can swap them (setInterestedLeadsDeps); production uses the defaults below.
//
// Sending goes only through domain/whatsappSend.ts createWhatsAppSendBatch → the whatsapp-bulk-send queue worker, the
// same path as WhatsApp Contacts' bulk send: its checks (contact status, empty variables, Meta 131049 cooldown, hard
// stop) all still apply, and it never retries a failed message.

import type { AiCallLanguage } from "@dispatch/shared";
import { dataQualityConfig } from "../../config/dataQuality.js";
import { ANALYSIS_MAX_TOKENS } from "../../config/interestedLeads.js";
import { whatsappConfig } from "../../config/whatsapp.js";
import { generateJson } from "../../services/dataQualityAi.js";
import { getMessagingLimitTier, getPhoneNumberInfo } from "../../services/whatsapp.js";
import { loadDoNotCallPhones } from "../aiCalls.js";
import { businessForCall } from "../aiCallCustomerSync.js";
import { getTemplateVerification } from "../whatsappTemplateVerify.js";
import { createWhatsAppSendBatch, type WhatsAppRecipient } from "../whatsappSend.js";

export interface InterestedLeadsDeps {
  /** One AI answer as parsed JSON (throws when the AI is not set up / unreachable / not JSON). */
  generate(prompt: string): Promise<unknown>;
  /** Meta's verdict on a registered template: "verified" = APPROVED for that name + language. */
  templateStatus(templateId: string): Promise<{ approved: boolean; detail: string }>;
  /** Meta's messaging limit tier (e.g. "TIER_250"); throws when it can't be read. */
  messagingLimitTier(): Promise<string | null>;
  /**
   * Phase D: the sending number's quality rating as Meta reports it now (GREEN, YELLOW, RED, UNKNOWN…), read with the
   * EXISTING phone-number call (services/whatsapp.ts getPhoneNumberInfo, unchanged); null when Meta gives none. Throws
   * when it can't be read. Full auto pauses on YELLOW or RED and waits (sends nothing) when it can't be read.
   */
  qualityRating(): Promise<string | null>;
  /** Every E.164 number on the existing do-not-call / unsubscribe lists (calls, email and WhatsApp contacts). */
  doNotCallPhones(): Promise<Set<string>>;
  /** The saved customer's business name for {{business_name}}, or null. */
  businessFor(callLogId: string, phone: string, language: string): Promise<string | null>;
  /** Hand one message to the existing WhatsApp queue; returns the batch id. */
  createSendBatch(templateId: string, recipient: WhatsAppRecipient): Promise<string>;
  rand(): number;
}

const defaults: InterestedLeadsDeps = {
  generate: (prompt) => generateJson(prompt, dataQualityConfig.ai, { maxTokens: ANALYSIS_MAX_TOKENS }),
  async templateStatus(templateId) {
    const v = await getTemplateVerification();
    const item = v.items.find((i) => i.id === templateId);
    if (!item) return { approved: false, detail: "template not found" };
    return { approved: item.status === "verified" && !item.headerNeedsParameter, detail: item.headerNeedsParameter ? `header needs ${item.headerNeedsParameter}` : item.reason };
  },
  messagingLimitTier: () => getMessagingLimitTier(),
  qualityRating: async () => (await getPhoneNumberInfo()).qualityRating ?? null,
  doNotCallPhones: () => loadDoNotCallPhones(whatsappConfig.defaultCountryCode || "91"),
  businessFor: (callLogId, phone, language) => businessForCall(callLogId, phone, language as AiCallLanguage),
  createSendBatch: (templateId, recipient) => createWhatsAppSendBatch({ templateId, recipients: [recipient] }),
  rand: Math.random,
};

let current: InterestedLeadsDeps = defaults;

export const deps = (): InterestedLeadsDeps => current;

/** Tests only: replace some collaborators; call with no argument to restore the real ones. */
export function setInterestedLeadsDeps(over?: Partial<InterestedLeadsDeps>): void {
  current = over ? { ...defaults, ...over } : defaults;
}
