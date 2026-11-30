import { useQuery } from "@tanstack/react-query";
import type { AiAgentInstructionsLimit, AiCallColumnMapping, AiCallLanguageInfo } from "@dispatch/shared";
import { api } from "./api";

export interface AiCallsConfig {
  /** ENABLE_AI_CALLS on the API — the button is hidden when false. */
  enabled: boolean;
  /** Voice backend URL + key are set. */
  configured: boolean;
  /** Signed-in user is an ADMIN or EDITOR. */
  canStart: boolean;
  maxPerRun: number;
  minGapSec: number;
  defaultGapSec: number;
  defaultCountryCode: string;
  /** ENABLE_CALL_FLOW_EDITOR (with ENABLE_AI_CALLS): Call Flows page + flow picker. */
  flowEditor: boolean;
  /** HIDE_TAMIL_CALL_FLOWS: Tamil pages hide Voice Call Flows, Guided mode and the flow picker (absent on an older API). */
  hideTamilCallFlows?: boolean;
  /** HIDE_ENGLISH_CALL_FLOWS: the same for the English pages (absent on an older API). */
  hideEnglishCallFlows?: boolean;
  /** Masked AI_CALL_FLOW_TEST_NUMBERS (admins and editors), e.g. "+91******3210". */
  testCallNumbers: string[];
  /** The AI call languages with pages: English always, others once set up and switched on (absent on an older API). */
  languages?: AiCallLanguageInfo[];
  /** Settings → AI agent instructions length (absent on an older API: AI_AGENT_INSTRUCTIONS_MAX). */
  aiAgentInstructions?: AiAgentInstructionsLimit;
}

/**
 * This language's Voice Call Flows are hidden (its calls use AI Agents only): HIDE_TAMIL_CALL_FLOWS for Tamil,
 * HIDE_ENGLISH_CALL_FLOWS for English (2026-11-30); never for another language.
 */
export function callFlowsHidden(language: string | null | undefined, config: Pick<AiCallsConfig, "hideTamilCallFlows" | "hideEnglishCallFlows"> | null | undefined): boolean {
  if (language === "ta") return !!config?.hideTamilCallFlows;
  if (language === "en") return !!config?.hideEnglishCallFlows;
  return false;
}

/** Feature flag + limits — gates the "AI Call" button on the Contacts page. */
export function useAiCallsConfig() {
  return useQuery({
    queryKey: ["ai-calls-config"],
    queryFn: () => api<AiCallsConfig>("/api/ai-calls/config"),
    staleTime: 60_000,
  });
}

export interface AiCallSheet {
  headers: string[];
  rows: Record<string, string>[];
  mapping: AiCallColumnMapping;
  truncated: boolean;
}

export interface AiCallPlanSummary {
  toCall: number;
  skipped: { invalid: number; duplicates: number; doNotCall: number; capped: number };
  invalidRows: { rowIndex: number; errors: string[] }[];
  hardCap: number;
}

export type AiCallStatus =
  | "QUEUED"
  | "DIALING"
  | "RINGING"
  | "IN_PROGRESS"
  | "COMPLETED"
  | "NO_ANSWER"
  | "BUSY"
  | "FAILED"
  | "CANCELLED";

export interface AiCallLog {
  id: string;
  position: number;
  customerName: string | null;
  gender: string | null;
  followUpDetail: string | null;
  phone: string;
  status: AiCallStatus;
  outcome: string | null;
  error: string | null;
  summary: string | null;
  transcript: string | null;
  durationSec: number | null;
  startedAt: string | null;
  endedAt: string | null;
}

export interface AiCallRun {
  id: string;
  mode: "RANDOM" | "SELECTED" | "ALL";
  status: "RUNNING" | "DONE" | "CANCELLED";
  gapSeconds: number;
  total: number;
  nextCallAt: string | null;
  createdAt: string;
  logs: AiCallLog[];
}
