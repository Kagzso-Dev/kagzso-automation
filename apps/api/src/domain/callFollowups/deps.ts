// Call follow-ups (Phase C) — what reaches outside the feature's own tables while matching and sending: the AI agent
// that made a call, and the separate sender (sender.ts). Swappable in tests (setFollowUpDeps).

import { prisma } from "../../prisma.js";
import { createFollowUpBatch, type FollowUpMessage } from "./sender.js";

export interface FollowUpDeps {
  /** The AI agent that made this call (its run → pinned Call Flow → the agent compiled into / calling with it), or null. */
  agentForCall(callLogId: string): Promise<string | null>;
  /** Queue one message on the existing WhatsApp queue; returns the batch id. */
  createBatch(m: FollowUpMessage): Promise<string>;
}

const defaults: FollowUpDeps = {
  async agentForCall(callLogId) {
    const log = await prisma.aiCallLog.findUnique({ where: { id: callLogId }, select: { runId: true } });
    if (!log?.runId) return null;
    const pinned = await prisma.aiCallRunFlow.findUnique({ where: { runId: log.runId }, select: { flowVersion: { select: { flowId: true } } } });
    const flowId = pinned?.flowVersion?.flowId;
    if (!flowId) return null;
    const agent = await prisma.aiAgent.findFirst({ where: { OR: [{ callFlowId: flowId }, { guidedFlowId: flowId }] }, select: { id: true } });
    return agent?.id ?? null;
  },
  createBatch: createFollowUpBatch,
};

let current: FollowUpDeps = defaults;
export const followUpDeps = (): FollowUpDeps => current;

/** Tests only: replace some collaborators; no argument restores the real ones. */
export function setFollowUpDeps(over?: Partial<FollowUpDeps>): void {
  current = over ? { ...defaults, ...over } : defaults;
}
