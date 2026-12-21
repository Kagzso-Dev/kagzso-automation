// "Already received": what a customer was sent before, on WhatsApp and by email (the API: domain/earlierMessagesCheck.ts).

import { useQuery } from "@tanstack/react-query";
import { api } from "./api";

export interface EarlierMessage {
  channel: "whatsapp" | "email";
  kind: "template" | "inbox_reply";
  /** Null: the template was deleted. */
  template: string | null;
  at: string;
  by: "auto" | "person";
  /** failed = it did not reach the customer (failed or bounced). */
  status: "queued" | "sent" | "delivered" | "read" | "opened" | "clicked" | "failed";
}
export interface EarlierAnswer {
  id: string;
  received: boolean;
  lastAt: string | null;
  /** The same template was already sent: the API refuses this send. */
  blocked: boolean;
  /** Newest first. */
  messages: EarlierMessage[];
}
export type EarlierQuestion =
  /** templateId: what will be sent when it is not the lead's own (WhatsApp: the template copy). */
  | { channel: "whatsapp" | "email"; leads: { leadId: string; templateId?: string | null }[] }
  | { followupId: string }
  | { customerId: string };
/** The badge in a list's row: the last message the customer received, other than the row's own. */
export interface Received {
  at: string;
  channel: "whatsapp" | "email";
}

export const askEarlier = (q: EarlierQuestion) => api<{ items: EarlierAnswer[] }>("/api/earlier-messages", { method: "POST", json: q, notify: false }).then((r) => r.items);

/** For the Call detail's badge. No badge when it can't be read. */
export function useCustomerReceived(customerId: string): Received | null {
  const q = useQuery({ queryKey: ["ai-call-customer", customerId, "earlier"], queryFn: () => askEarlier({ customerId }), retry: false });
  const last = q.data?.[0]?.messages.find((m) => m.status !== "failed");
  return last ? { at: last.at, channel: last.channel } : null;
}
