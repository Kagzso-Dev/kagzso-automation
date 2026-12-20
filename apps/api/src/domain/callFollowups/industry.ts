// Follow-ups by industry (migration 0063) — the ONE place that decides whether a call's industry is clear, and writes the
// AI comment a person reads. Used by WhatsApp and Email alike. Pure functions, unit-tested.
//
// An industry is CONFIRMED by the AI only when the customer's own words on the call point to it: the business they named,
// or the AI's pick from the industry list, with the AI sure enough (INDUSTRY_MIN_CONFIDENCE). Anything else — nothing
// said, only the saved contact's business name, only the product asked about, two industries that don't agree, a low or
// missing confidence, or a business that is none of the industries — is UNCLEAR: Manual Check, never sent automatically.

import { INDUSTRY_MIN_CONFIDENCE } from "../../config/interestedLeads.js";
import { conflictText, industryFromText, type IndustryLite, type matchIndustry } from "./rules.js";

export interface IndustryVerdict {
  confirmed: boolean;
  /** Shown in the Comments column and the Manual Check panel. */
  aiComment: string;
}

export const COMMENT_MAX = 500;
const CHECK = "Please check the audio.";
const percent = (n: number) => `${Math.round(n * 100)}%`;

export function judgeIndustry(
  i: { match: Pick<ReturnType<typeof matchIndustry>, "industry" | "conflict">; stated?: string | null; topic?: string | null; aiField?: string | null; industryConfidence: number | null },
  industries: readonly IndustryLite[],
): IndustryVerdict {
  const no = (text: string): IndustryVerdict => ({ confirmed: false, aiComment: `${text} ${CHECK}`.slice(0, COMMENT_MAX) });
  const stated = (i.stated ?? "").trim();
  const topic = (i.topic ?? "").trim();
  const { industry, conflict } = i.match;
  if (conflict) return no(`Industry is unclear/wrong. ${conflictText(conflict)}.`);

  const fromStated = industryFromText(stated, industries);
  const fromAi = i.aiField ? (industries.find((x) => x.name.trim().toLowerCase() === i.aiField!.trim().toLowerCase()) ?? null) : null;
  if (fromStated && fromAi && fromStated.id !== fromAi.id)
    return no(`Industry is unclear/wrong. The customer is talking about ${stated} kind of business, but wants ${fromAi.name}.`);

  const said = fromStated ?? fromAi;
  if (!said) {
    if (stated) return no(`Industry is unclear/wrong. The customer is talking about ${stated} kind of business, which is not one of your industries.`);
    const saved = industry ? ` ${topic ? "It" : "The saved contact"} suggests ${industry.name}.` : "";
    return no(topic ? `Industry is unclear. The customer asked about ${topic}, but did not say what kind of business they run.${saved}` : `Industry is unclear. The customer did not say what kind of business they run.${saved}`);
  }
  if (industry && industry.id !== said.id) return no(`Industry is unclear/wrong. The customer is talking about ${stated || said.name} kind of business, but the saved contact looks like ${industry.name}.`);
  if (!industry) return no(`Industry is unclear. The customer is talking about ${stated || said.name} kind of business.`);
  if (i.industryConfidence === null || i.industryConfidence < INDUSTRY_MIN_CONFIDENCE)
    return no(`Industry is unclear. It sounds like ${stated || said.name} kind of business${i.industryConfidence === null ? "" : ` (only ${percent(i.industryConfidence)} sure)`}.`);
  return { confirmed: true, aiComment: `Industry: ${industry.name} (${percent(i.industryConfidence)} sure). ${stated ? `The customer said their business is ${stated}.` : "The customer's words on the call match it."}`.slice(0, COMMENT_MAX) };
}

/** Manual Check: the AI could not tell the industry and no person has chosen it yet. */
export const isManualCheck = (l: { industryConfirmed: boolean | null }): boolean => l.industryConfirmed === false;
