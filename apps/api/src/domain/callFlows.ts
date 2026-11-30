// Call Flows: versioning rules and the lookups the AI-call run needs.
//
//   - a flow has at most one DRAFT version; saving edits a published flow → new draft (n+1)
//   - publishing turns the draft into PUBLISHED; PUBLISHED rows are never updated again
//     (every write below is filtered on status DRAFT, so it can't touch them)
//   - a run pins the version it started with (ai_call_run_flows), so later edits never
//     change calls that are already queued

import { createHash } from "node:crypto";
import { Prisma, type CallFlowVersion } from "@prisma/client";
import {
  AI_CALL_LANGUAGE_NAMES,
  aiCallLanguagePath,
  autonomousCallBlockedReason,
  DEFAULT_AI_CALL_LANGUAGE,
  type AiCallLanguage,
  type CallFlowDefinition,
} from "@dispatch/shared";
import { isTamilCallFlowsHidden } from "../config/tamilCallFlows.js";
import { isEnglishCallFlowsHidden } from "../config/englishCallFlows.js";
import { prisma } from "../prisma.js";
import type { PinnedFlow } from "../services/voiceBackend.js";
import { asAiCallLanguage } from "./aiCallLanguages.js";

/** The first schema problems as "field: message; …" - for an error an admin (or a log) can act on. */
export function schemaIssues(error: { issues: { path: (string | number)[]; message: string }[] }, max = 3): string {
  const shown = error.issues.slice(0, max).map((i) => `${i.path.join(".") || "flow"}: ${i.message}`);
  const more = error.issues.length - shown.length;
  return shown.join("; ") + (more > 0 ? `; and ${more} more` : "");
}

export function definitionHash(definition: unknown): string {
  return createHash("sha256").update(JSON.stringify(definition)).digest("hex");
}

export class CallFlowError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 404 | 409,
  ) {
    super(message);
    this.name = "CallFlowError";
  }
}

const asJson = (d: CallFlowDefinition) => d as unknown as Prisma.InputJsonValue;

/** Save the flow's draft: update it if there is one, otherwise create version max+1. */
export async function saveDraft(flowId: string, definition: CallFlowDefinition, byEmail: string | null): Promise<CallFlowVersion> {
  return prisma.$transaction(async (tx) => {
    const draft = await tx.callFlowVersion.findFirst({ where: { flowId, status: "DRAFT" } });
    const data = { definition: asJson(definition), definitionHash: definitionHash(definition), createdByEmail: byEmail };
    if (draft) {
      const { count } = await tx.callFlowVersion.updateMany({ where: { id: draft.id, status: "DRAFT" }, data });
      if (count !== 1) throw new CallFlowError("The draft was published meanwhile — reload and edit again", 409);
      await tx.callFlow.update({ where: { id: flowId }, data: { name: definition.name } });
      return tx.callFlowVersion.findUniqueOrThrow({ where: { id: draft.id } });
    }
    const last = await tx.callFlowVersion.aggregate({ where: { flowId }, _max: { version: true } });
    const created = await tx.callFlowVersion.create({
      data: { flowId, version: (last._max.version ?? 0) + 1, status: "DRAFT", ...data },
    });
    await tx.callFlow.update({ where: { id: flowId }, data: { name: definition.name } });
    return created;
  });
}

/** DRAFT → PUBLISHED. The caller has already validated the definition with the voice backend. */
export async function publishDraft(draftId: string): Promise<CallFlowVersion> {
  const { count } = await prisma.callFlowVersion.updateMany({
    where: { id: draftId, status: "DRAFT" },
    data: { status: "PUBLISHED", publishedAt: new Date() },
  });
  if (count !== 1) throw new CallFlowError("Nothing to publish — the draft is gone or already published", 409);
  return prisma.callFlowVersion.findUniqueOrThrow({ where: { id: draftId } });
}

export function latestPublished(flowId: string) {
  return prisma.callFlowVersion.findFirst({
    where: { flowId, status: "PUBLISHED" },
    orderBy: { version: "desc" },
  });
}

/**
 * The version a new run should pin: the latest published one of a live (not archived) flow.
 * With `language`, the flow must be in it (a run calls with one language's voice backend).
 */
export async function versionForNewRun(flowId: string, language?: AiCallLanguage): Promise<CallFlowVersion> {
  const flow = await prisma.callFlow.findUnique({ where: { id: flowId }, select: { archivedAt: true, language: true } });
  if (!flow || flow.archivedAt) throw new CallFlowError("Call flow not found", 404);
  const own = asAiCallLanguage(flow.language);
  if (language && own !== language) {
    throw new CallFlowError(
      `This is a ${AI_CALL_LANGUAGE_NAMES[own]} call flow — start it from ${aiCallLanguagePath(own, "/ai-call-customers")}, ` +
        `or pick a ${AI_CALL_LANGUAGE_NAMES[language]} flow`,
      400,
    );
  }
  const version = await latestPublished(flowId);
  if (!version) throw new CallFlowError("This call flow has no published version yet — publish it first", 400);
  // Autonomous AI Agent calls paused in this language (AI_AGENT_AUTONOMOUS_CALLS_BLOCKED): no new run uses it.
  const blocked = autonomousCallBlockedReason(own, version.definition);
  if (blocked) throw new CallFlowError(blocked, 409);
  return version;
}

/** The flow pinned to a run, in the shape the voice backend expects, with its language (null = default agent, English). */
export async function pinnedFlowForRun(runId: string): Promise<(PinnedFlow & { language: AiCallLanguage }) | null> {
  const link = await prisma.aiCallRunFlow.findUnique({
    where: { runId },
    include: { flowVersion: { include: { flow: { select: { language: true } } } } },
  });
  if (!link) return null;
  const v = link.flowVersion;
  return {
    flowId: v.flowId,
    version: v.version,
    draft: v.status === "DRAFT",
    definition: v.definition,
    language: asAiCallLanguage(v.flow?.language),
  };
}

/**
 * The flow a "call again" follow-up uses for a customer of another language than English (English
 * keeps the default agent, as before): the flow of the customer's last call in that language while
 * it is still published, else that language's most recently published flow. Null = none published.
 */
export async function flowVersionForCallAgain(customerId: string, language: AiCallLanguage): Promise<CallFlowVersion | null> {
  const links = await prisma.aiCallCustomerCall.findMany({ where: { customerId }, select: { logId: true } });
  const logs = links.length
    ? await prisma.aiCallLog.findMany({
        where: { id: { in: links.map((l) => l.logId) } },
        orderBy: { createdAt: "desc" },
        select: { run: { select: { flow: { select: { flowVersion: { select: { flowId: true } } } } } } },
      })
    : [];
  for (const l of logs) {
    const flowId = l.run.flow?.flowVersion.flowId;
    if (!flowId) continue;
    try {
      return await versionForNewRun(flowId, language);
    } catch (err) {
      if (!(err instanceof CallFlowError)) throw err;
    }
  }
  // That language's newest published flow - never an Autonomous AI Agent flow whose calls are paused.
  const newest = await prisma.callFlowVersion.findMany({
    where: { status: "PUBLISHED", flow: { language, archivedAt: null } },
    orderBy: { publishedAt: "desc" },
    take: 50,
  });
  return newest.find((v) => !autonomousCallBlockedReason(language, v.definition)) ?? null;
}

/**
 * English "call again": the published version of the AI Agent whose call created the follow-up (`sourceCallLogId`),
 * when that call was an active Autonomous agent's; null otherwise - a follow-up from a Nila call, an ordinary Call Flow
 * or a manual one calls with the default agent exactly as before. Only English uses it: every other language already
 * calls again with the customer's last flow (flowVersionForCallAgain).
 */
export async function agentVersionForCallAgain(sourceCallLogId: string | null | undefined): Promise<CallFlowVersion | null> {
  if (!sourceCallLogId) return null;
  const log = await prisma.aiCallLog.findUnique({
    where: { id: sourceCallLogId },
    select: { run: { select: { flow: { select: { flowVersion: { select: { flowId: true } } } } } } },
  });
  const flowId = log?.run.flow?.flowVersion.flowId;
  if (!flowId) return null;
  const agent = await prisma.aiAgent.findFirst({
    where: { callFlowId: flowId, mode: "AUTONOMOUS", archivedAt: null, language: DEFAULT_AI_CALL_LANGUAGE },
    select: { id: true },
  });
  if (!agent) return null;
  try {
    return await versionForNewRun(flowId, DEFAULT_AI_CALL_LANGUAGE);
  } catch (err) {
    if (err instanceof CallFlowError) return null; // unpublished or removed since: the default agent, as before
    throw err;
  }
}

/** Languages whose "call again" from an AI Agent's call uses that agent only (2026-11-28: Tamil). */
export const CALL_AGAIN_AGENT_ONLY_LANGUAGES: readonly AiCallLanguage[] = ["ta"];

/**
 * "Call again" in a CALL_AGAIN_AGENT_ONLY_LANGUAGES language when the follow-up came from an AI Agent's call (its run
 * used a flow an AI Agent of that language generated):
 *   null                      not an AI Agent's call (a manual follow-up, a Guided agent's or an ordinary Call Flow's
 *                             call): the caller picks the flow exactly as before (flowVersionForCallAgain);
 *   { version }               the agent's current published version - the only flow this follow-up may call with;
 *   { version: null, reason } it was, but the agent can't call now (removed, switched to Guided, unpublished): the
 *                             follow-up fails with `reason`. Never another flow in its place.
 */
export async function agentCallAgainTarget(
  sourceCallLogId: string | null | undefined,
  language: AiCallLanguage,
): Promise<{ version: CallFlowVersion } | { version: null; reason: string } | null> {
  if (!sourceCallLogId || !CALL_AGAIN_AGENT_ONLY_LANGUAGES.includes(language)) return null;
  const log = await prisma.aiCallLog.findUnique({
    where: { id: sourceCallLogId },
    select: { run: { select: { flow: { select: { flowVersion: { select: { flowId: true } } } } } } },
  });
  const flowId = log?.run.flow?.flowVersion.flowId;
  if (!flowId) return null;
  // Whatever the agent's state now: a removed or switched agent's follow-up must fail, not fall back.
  const agent = await prisma.aiAgent.findFirst({
    where: { callFlowId: flowId, language },
    select: { name: true, mode: true, archivedAt: true },
  });
  if (!agent) return null;
  const who = `The AI agent "${agent.name}" whose call created this follow-up`;
  const again = "No other call flow is used in its place.";
  if (agent.archivedAt) return { version: null, reason: `${who} was removed. ${again}` };
  if (agent.mode !== "AUTONOMOUS") return { version: null, reason: `${who} is no longer Autonomous. ${again}` };
  try {
    return { version: await versionForNewRun(flowId, language) };
  } catch (err) {
    if (!(err instanceof CallFlowError)) throw err;
    return { version: null, reason: `${who} has no published version — publish it again, then approve a new follow-up. ${again}` };
  }
}

/**
 * HIDE_TAMIL_CALL_FLOWS on, a Tamil call: why `flowId` can't be used (it isn't a live Autonomous AI Agent's flow - an
 * ordinary Call Flow, a Guided agent's flow, a removed agent's), or null. Off, or any other language: always null,
 * exactly as before.
 */
export async function tamilAgentOnlyReason(flowId: string | null | undefined, language: AiCallLanguage): Promise<string | null> {
  // HIDE_ENGLISH_CALL_FLOWS (2026-11-30): the same rule for an English call.
  const english = language === "en" && isEnglishCallFlowsHidden();
  if (!english && (language !== "ta" || !isTamilCallFlowsHidden())) return null;
  const agent = flowId
    ? await prisma.aiAgent.findFirst({ where: { callFlowId: flowId, language, archivedAt: null, mode: "AUTONOMOUS" }, select: { id: true } })
    : null;
  if (agent) return null;
  return english
    ? "English calls use a published Autonomous AI Agent only (HIDE_ENGLISH_CALL_FLOWS) — pick one of the AI Agents. " +
        "Call Flows and Guided agents are not used."
    : "Tamil calls use a published Autonomous AI Agent only (HIDE_TAMIL_CALL_FLOWS) — pick one of the AI Agents. " +
        "Call Flows and Guided agents are not used.";
}

/** What an admin types to remove a live (published) flow. */
export const REMOVE_LIVE_CONFIRM = "DELETE";

/**
 * Remove a flow from "Your call flows", in one transaction. A live (published) flow
 * needs `confirm: "DELETE"`. A flow a running call run uses is refused. A flow whose
 * versions were used by a run (e.g. a test call) is only hidden (archivedAt): it can no
 * longer be picked for a new run (versionForNewRun refuses it) and run history keeps
 * its pinned version untouched. Anything else is deleted together with its versions.
 */
export async function removeFlow(flowId: string, opts: { confirm?: string } = {}): Promise<"deleted" | "archived"> {
  return prisma.$transaction(async (tx) => {
    const flow = await tx.callFlow.findUnique({
      where: { id: flowId },
      include: { versions: { select: { id: true, version: true, status: true, _count: { select: { runs: true } } } } },
    });
    if (!flow || flow.archivedAt) throw new CallFlowError("Call flow not found", 404);
    const live = flow.versions.filter((v) => v.status === "PUBLISHED").sort((a, b) => b.version - a.version)[0];
    if (live && opts.confirm !== REMOVE_LIVE_CONFIRM) {
      throw new CallFlowError(`"${flow.name}" is live (v${live.version}). Type ${REMOVE_LIVE_CONFIRM} to confirm removing it.`, 400);
    }
    const running = await tx.aiCallRunFlow.count({
      where: { flowVersionId: { in: flow.versions.map((v) => v.id) }, run: { status: "RUNNING" } },
    });
    if (running > 0) throw new CallFlowError("A call run is using this flow right now. Try again when it finishes.", 409);
    if (flow.versions.some((v) => v._count.runs > 0)) {
      await tx.callFlow.update({ where: { id: flowId }, data: { archivedAt: new Date() } });
      return "archived";
    }
    await tx.callFlowVersion.deleteMany({ where: { flowId } });
    await tx.callFlow.delete({ where: { id: flowId } });
    return "deleted";
  });
}

/**
 * Permanently delete one version of a flow, in one transaction. Never the live version
 * (the newest PUBLISHED one), never the flow's only version, and never a version a call
 * run used (ai_call_run_flows pins it, so the run's history keeps it). Only that one row
 * is deleted: the flow and its other versions are untouched.
 */
export async function deleteVersion(flowId: string, version: number): Promise<void> {
  return prisma.$transaction(async (tx) => {
    const flow = await tx.callFlow.findUnique({
      where: { id: flowId },
      include: { versions: { select: { id: true, version: true, status: true, _count: { select: { runs: true } } } } },
    });
    if (!flow || flow.archivedAt) throw new CallFlowError("Call flow not found", 404);
    const target = flow.versions.find((v) => v.version === version);
    if (!target) throw new CallFlowError("Version not found", 404);
    const live = flow.versions.filter((v) => v.status === "PUBLISHED").sort((a, b) => b.version - a.version)[0];
    if (live?.id === target.id) throw new CallFlowError(`v${version} is the live version. Publish a newer version first.`, 409);
    if (flow.versions.length === 1) throw new CallFlowError("This is the flow's only version. Remove the flow instead.", 409);
    if (target._count.runs > 0) {
      throw new CallFlowError(`v${version} was used by a call run (or a test call), so call history keeps it. It can't be deleted.`, 409);
    }
    // Filtered on flowId and "no runs" again, so a run pinned meanwhile is never orphaned.
    const { count } = await tx.callFlowVersion.deleteMany({ where: { id: target.id, flowId, runs: { none: {} } } });
    if (count !== 1) throw new CallFlowError(`v${version} was just used by a call run, so it can't be deleted.`, 409);
  });
}
