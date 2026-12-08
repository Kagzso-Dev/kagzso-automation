// Meta Ads → Insights (ENABLE_META_INSIGHTS): "WhatsApp conversations from this ad". READ-ONLY.
//
// When someone taps a Click-to-WhatsApp ad and messages us, Meta puts the ad on that first message:
//   message.referral = { source_type: "ad", source_id: "<ad id>", ctwa_clid, source_url, headline, … }
// The webhook already stores every inbound message object as-is in whatsapp_inbound_messages.raw, so this only
// READS that column. The webhook, its storage and every WhatsApp table are untouched; nothing is written.
//
// Counts only (distinct senders per ad); no names or numbers leave this file — those stay in the WhatsApp Inbox.

import { prisma } from "../../prisma.js";
import { logger } from "../../logger.js";

export interface AdLeadCount {
  adId: string;
  /** Distinct WhatsApp senders whose message came from this ad, in the window. */
  conversations: number;
  firstAt: string | null;
  lastAt: string | null;
}

export interface AdLeads {
  available: boolean;
  /** Why the count isn't available (never a raw database error). */
  note: string | null;
  ads: AdLeadCount[];
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : typeof v === "string" && v ? new Date(v).toISOString() : null);

/** Distinct WhatsApp senders per ad id, from messages Meta tagged with an ad referral, sent in [from, to). */
export async function whatsappLeadsByAd(from: Date, to: Date): Promise<AdLeads> {
  try {
    const rows = await prisma.$queryRaw<{ adId: string | null; conversations: bigint | number; firstAt: Date | string | null; lastAt: Date | string | null }[]>`
      SELECT JSON_UNQUOTE(JSON_EXTRACT(m.raw, '$.referral.source_id')) AS adId,
             COUNT(DISTINCT m.phone) AS conversations,
             MIN(m.sentAt) AS firstAt,
             MAX(m.sentAt) AS lastAt
      FROM whatsapp_inbound_messages m
      WHERE m.sentAt >= ${from} AND m.sentAt < ${to}
        AND JSON_UNQUOTE(JSON_EXTRACT(m.raw, '$.referral.source_type')) = 'ad'
        AND JSON_EXTRACT(m.raw, '$.referral.source_id') IS NOT NULL
      GROUP BY adId`;
    const ads = (rows ?? [])
      .filter((r) => typeof r.adId === "string" && /^\d{1,30}$/.test(r.adId))
      .map((r) => ({ adId: r.adId!, conversations: Number(r.conversations), firstAt: iso(r.firstAt), lastAt: iso(r.lastAt) }))
      .sort((a, b) => b.conversations - a.conversations);
    return { available: true, note: null, ads };
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    logger.warn({ code }, "meta insights: WhatsApp referral count failed");
    return { available: false, note: "WhatsApp conversations couldn't be counted right now.", ads: [] };
  }
}
