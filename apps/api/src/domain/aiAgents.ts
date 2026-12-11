// AI Agents: storage, knowledge review and publishing (packages/shared/src/aiAgents.ts).
//
// Isolation: every read and write is scoped to one agent id (and an agent to one language). Knowledge items
// are only ever loaded with `agentId`, and only APPROVED items of that agent are compiled into that agent's
// own Call Flow; a run pins the flow version it started with, so a later edit never changes queued calls.

import { createHash } from "node:crypto";
import { Prisma, type AiAgent, type AiAgentKnowledgeItem } from "@prisma/client";
import {
  AI_AGENT_DEFAULTS,
  AI_AGENT_CALL_LINE_KEYS,
  AI_AGENT_CALL_LINE_LABELS,
  AI_AGENT_IDENTITY_TEXT_KEYS,
  AI_KNOWLEDGE_MAX_APPROVED,
  aiAgentCallLineIssue,
  aiAgentCallLinesSupported,
  aiAgentIdentityOpeningSupported,
  aiAgentPureLanguageSupported,
  aiCallLanguage,
  callFlowDefinition,
  type AiAgentCallLines,
  type AiAgentIdentityText,
  type AiAgentConfig,
  type AiAgentView,
  type AiAgentVoiceGender,
  type AiCallLanguage,
  type AiKnowledgeFileView,
  type AiKnowledgeItemView,
  type AiKnowledgeStatus,
  type CallFlowDefinition,
} from "@dispatch/shared";
import { isTamilCallFlowsHidden } from "../config/tamilCallFlows.js";
import { isEnglishCallFlowsHidden } from "../config/englishCallFlows.js";
import { prisma } from "../prisma.js";
import { aiAgentCompilerVersion, compileAgentFlow, type CompileKnowledgeItem } from "./aiAgentCompile.js";
import { consentQuestionForAgent } from "./interestedLeads/consentQuestion.js";
import { itemIssues, type Extraction } from "./aiAgentKnowledge.js";
import { questionStats } from "./aiAgentQuestions.js";
import { agentReplySpeed, saveAgentReplySpeed } from "./aiCallVoiceTuning.js";
import { definitionHash, latestPublished, schemaIssues } from "./callFlows.js";
import { getSetting, setSetting } from "./settings.js";

export class AiAgentError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 404 | 409,
  ) {
    super(message);
    this.name = "AiAgentError";
  }
}

const STATUS_DB: Record<AiKnowledgeStatus, "DRAFT" | "APPROVED" | "REJECTED"> = { draft: "DRAFT", approved: "APPROVED", rejected: "REJECTED" };
const STATUS_VIEW = { DRAFT: "draft", APPROVED: "approved", REJECTED: "rejected" } as const;

/* ------------------------------------------------------------------ agents */
// categoryId, customCategory, industryId, customIndustry and businessName (ai_agents) are retired: an agent's calls use
// each contact's own business. The columns and what agents saved in them stay, never read here and never written, so
// saving an old agent leaves them as they are.
function configFromRow(a: AiAgent): Omit<AiAgentConfig, "voiceSpeed" | "replySpeed"> {
  return {
    name: a.name,
    mode: a.mode === "GUIDED" ? "guided" : "autonomous",
    objective: a.objective ?? "",
    contactName: a.contactName,
    contactGender: (["male", "female", "unspecified"].includes(a.contactGender) ? a.contactGender : "male") as AiAgentConfig["contactGender"],
    contactPhone: a.contactPhone,
    executiveName: a.executiveName,
    companyName: a.companyName,
    callbackNumber: a.callbackNumber,
    personality: a.personality as AiAgentConfig["personality"],
    instructions: a.instructions ?? "",
    targetDurationSec: a.targetDurationSec,
    maxDurationSec: a.maxDurationSec,
    guidedFlowId: a.guidedFlowId,
    voiceId: a.voiceId ?? null,
  };
}

/** An agent's speaking speed lives in Settings, beside its row (no ai_agents column); absent = the default speed. */
const voiceSpeedKey = (agentId: string) => `aiAgentVoiceSpeed:${agentId}`;

/**
 * An agent's identity opening (identityOpening) lives in Settings too; absent = off. Only a language with one
 * (AI_AGENT_IDENTITY_OPENINGS: Tamil) ever has it on.
 */
const identityOpeningKey = (agentId: string) => `aiAgentIdentityOpening:${agentId}`;

async function agentIdentityOpening(a: AiAgent): Promise<boolean> {
  if (!aiAgentIdentityOpeningSupported(aiCallLanguage.parse(a.language))) return false;
  return (await getSetting<unknown>(identityOpeningKey(a.id), false)) === true;
}

/** Left out (an older client) = unchanged; off, or a language without one, removes it. */
async function saveIdentityOpening(agentId: string, language: AiCallLanguage, on: boolean | undefined): Promise<void> {
  if (on === undefined) return;
  if (on && aiAgentIdentityOpeningSupported(language)) await setSetting(identityOpeningKey(agentId), true);
  else await prisma.setting.deleteMany({ where: { key: identityOpeningKey(agentId) } });
}

/** Likewise "speak only Tamil" (pureLanguage): in Settings, absent = off, only a language that has it. */
const pureLanguageKey = (agentId: string) => `aiAgentPureLanguage:${agentId}`;

async function agentPureLanguage(a: AiAgent): Promise<boolean> {
  if (!aiAgentPureLanguageSupported(aiCallLanguage.parse(a.language))) return false;
  return (await getSetting<unknown>(pureLanguageKey(a.id), false)) === true;
}

async function savePureLanguage(agentId: string, language: AiCallLanguage, on: boolean | undefined): Promise<void> {
  if (on === undefined) return;
  if (on && aiAgentPureLanguageSupported(language)) await setSetting(pureLanguageKey(agentId), true);
  else await prisma.setting.deleteMany({ where: { key: pureLanguageKey(agentId) } });
}

/**
 * A Tamil or English agent's own fixed lines (callLines): in Settings as { key: text } with only the typed ones; absent = none,
 * so every line is the voice backend's default. Only a language in AI_AGENT_CALL_LINE_LANGUAGES has them.
 */
const callLinesKey = (agentId: string) => `aiAgentCallLines:${agentId}`;

/** Only the non-blank lines, trimmed. */
function typedCallLines(lines: AiAgentCallLines | undefined): AiAgentCallLines {
  const out: AiAgentCallLines = {};
  for (const key of AI_AGENT_CALL_LINE_KEYS) {
    const text = lines?.[key]?.trim();
    if (text) out[key] = text;
  }
  return out;
}

async function agentCallLines(a: AiAgent): Promise<AiAgentCallLines> {
  if (!aiAgentCallLinesSupported(aiCallLanguage.parse(a.language))) return {};
  const saved = await getSetting<unknown>(callLinesKey(a.id), {});
  return typedCallLines(saved && typeof saved === "object" ? (saved as AiAgentCallLines) : {});
}

/**
 * The lines' script, which aiAgentInput can't check (it doesn't know the language): English letters for an English
 * agent (2026-11-30), Tamil script for every other language, exactly as aiAgentInput checked it before.
 */
function checkCallLineScript(language: AiCallLanguage, lines: AiAgentCallLines | undefined): void {
  for (const key of AI_AGENT_CALL_LINE_KEYS) {
    const issue = aiAgentCallLineIssue(lines?.[key] ?? "", language === "en" ? "en" : "ta");
    if (issue) throw new AiAgentError(`${AI_AGENT_CALL_LINE_LABELS[key]}: ${issue}`, 400);
  }
}

/** Left out (an older client) = unchanged; all blank, or a language without them, removes them. */
async function saveCallLines(agentId: string, language: AiCallLanguage, lines: AiAgentCallLines | undefined): Promise<void> {
  if (lines === undefined) return;
  const typed = typedCallLines(lines);
  if (Object.keys(typed).length && aiAgentCallLinesSupported(language)) await setSetting(callLinesKey(agentId), typed);
  else await prisma.setting.deleteMany({ where: { key: callLinesKey(agentId) } });
}

/**
 * The identity opening's typed greeting / question (identityText): in Settings as { key: text } with only the typed
 * ones; absent = none, so the built-in opening. Only a language with an identity opening has them.
 */
const identityTextKey = (agentId: string) => `aiAgentIdentityText:${agentId}`;

function typedIdentityText(text: AiAgentIdentityText | undefined): AiAgentIdentityText {
  const out: AiAgentIdentityText = {};
  for (const key of AI_AGENT_IDENTITY_TEXT_KEYS) {
    const t = text?.[key]?.trim();
    if (t) out[key] = t;
  }
  return out;
}

async function agentIdentityText(a: AiAgent): Promise<AiAgentIdentityText> {
  if (!aiAgentIdentityOpeningSupported(aiCallLanguage.parse(a.language))) return {};
  const saved = await getSetting<unknown>(identityTextKey(a.id), {});
  return typedIdentityText(saved && typeof saved === "object" ? (saved as AiAgentIdentityText) : {});
}

/** Left out (an older client) = unchanged; both blank, or a language without an identity opening, removes them. */
async function saveIdentityText(agentId: string, language: AiCallLanguage, text: AiAgentIdentityText | undefined): Promise<void> {
  if (text === undefined) return;
  const typed = typedIdentityText(text);
  if (Object.keys(typed).length && aiAgentIdentityOpeningSupported(language)) await setSetting(identityTextKey(agentId), typed);
  else await prisma.setting.deleteMany({ where: { key: identityTextKey(agentId) } });
}

async function agentConfig(a: AiAgent): Promise<AiAgentConfig> {
  return {
    ...configFromRow(a),
    voiceSpeed: await getSetting(voiceSpeedKey(a.id), AI_AGENT_DEFAULTS.voiceSpeed),
    replySpeed: await agentReplySpeed(a.id, a.language),
    identityOpening: await agentIdentityOpening(a),
    pureLanguage: await agentPureLanguage(a),
    callLines: await agentCallLines(a),
    identityText: await agentIdentityText(a),
  };
}

/** The AI's voice as the agent's voice backend lists it (resolved by the caller from GET /api/flows/builtin). */
export interface AgentVoice {
  voiceId: string;
  /** null only for a Bulbul v4 Flash voice, which Sarvam lists without a gender. */
  voiceGender: AiAgentVoiceGender | null;
  voiceDisplayName: string;
  voiceLanguage: AiCallLanguage;
}
/** Looks a voice id up in the language's voice backend; throws when it isn't offered (with a gender). */
export type AgentVoiceLookup = (language: AiCallLanguage, voiceId: string) => Promise<AgentVoice>;

const NO_VOICE = { voiceId: null, voiceGender: null, voiceDisplayName: null, voiceLanguage: null } as const;

/**
 * The voice columns to write: unchanged (undefined) when voiceId was left out or didn't change, cleared for null,
 * else looked up in the voice backend.
 */
async function voiceData(
  wanted: string | null | undefined,
  before: string | null,
  language: AiCallLanguage,
  lookup: AgentVoiceLookup,
): Promise<AgentVoice | typeof NO_VOICE | undefined> {
  if (wanted === undefined || wanted === before) return undefined;
  return wanted ? lookup(language, wanted) : NO_VOICE;
}

function rowData(c: AiAgentConfig) {
  return {
    name: c.name,
    mode: c.mode === "guided" ? ("GUIDED" as const) : ("AUTONOMOUS" as const),
    objective: c.objective || null,
    contactName: c.contactName || null,
    contactGender: c.contactGender,
    contactPhone: c.contactPhone || null,
    executiveName: c.executiveName,
    companyName: c.companyName,
    callbackNumber: c.callbackNumber || null,
    personality: c.personality,
    instructions: c.instructions || null,
    targetDurationSec: c.targetDurationSec,
    maxDurationSec: c.maxDurationSec,
    guidedFlowId: c.mode === "guided" ? (c.guidedFlowId ?? null) : null,
  };
}

/** A guided agent's flow is a published flow of the agent's language. */
async function checkRefs(c: AiAgentConfig, language: AiCallLanguage): Promise<void> {
  if (c.mode === "guided" && c.guidedFlowId) {
    const flow = await prisma.callFlow.findUnique({ where: { id: c.guidedFlowId } });
    if (!flow || flow.archivedAt || flow.language !== language) throw new AiAgentError("Pick a Call Flow of this language", 400);
    if (!(await latestPublished(flow.id))) throw new AiAgentError("That Call Flow has no published version yet", 400);
  }
}

export async function getAgentRow(id: string): Promise<AiAgent> {
  const a = await prisma.aiAgent.findUnique({ where: { id } });
  if (!a || a.archivedAt) throw new AiAgentError("AI agent not found", 404);
  return a;
}

async function view(a: AiAgent): Promise<AiAgentView> {
  const [counts, files] = await Promise.all([
    prisma.aiAgentKnowledgeItem.groupBy({ by: ["status"], where: { agentId: a.id }, _count: { _all: true } }),
    prisma.aiAgentKnowledgeFile.count({ where: { agentId: a.id, status: { not: "REPLACED" } } }),
  ]);
  const n = (s: "DRAFT" | "APPROVED" | "REJECTED") => counts.find((c) => c.status === s)?._count._all ?? 0;
  const flowId = a.mode === "GUIDED" ? a.guidedFlowId : a.callFlowId;
  const live = flowId ? await latestPublished(flowId) : null;
  let unpublished = false;
  if (a.mode === "AUTONOMOUS") {
    // Without calling the voice backend: the inputs a publish compiles from, against those of the last publish.
    unpublished = !a.publishedHash || a.publishedHash !== (await agentInputsHash(a));
  }
  return {
    ...(await agentConfig(a)),
    id: a.id,
    language: aiCallLanguage.parse(a.language),
    callFlowId: flowId,
    liveVersion: live?.version ?? null,
    unpublishedChanges: unpublished,
    knowledge: { draft: n("DRAFT"), approved: n("APPROVED"), rejected: n("REJECTED"), files },
    voiceGender: a.voiceGender === "female" || a.voiceGender === "male" ? a.voiceGender : null,
    voiceDisplayName: a.voiceDisplayName ?? null,
    voiceLanguage: a.voiceLanguage ? aiCallLanguage.parse(a.voiceLanguage) : null,
    createdByEmail: a.createdByEmail,
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  };
}

/**
 * HIDE_TAMIL_CALL_FLOWS on: no Tamil agent becomes Guided (a new one, or an Autonomous one switched). An agent that is
 * Guided already stays Guided when saved: nothing is converted without the admin. Off / other languages: as before.
 */
function noNewGuided(language: AiCallLanguage, mode: AiAgentConfig["mode"], before: AiAgent["mode"] | null): void {
  if (language === "ta" && mode === "guided" && before !== "GUIDED" && isTamilCallFlowsHidden()) {
    throw new AiAgentError("Guided mode is hidden for Tamil agents (HIDE_TAMIL_CALL_FLOWS) — use Autonomous", 400);
  }
  // HIDE_ENGLISH_CALL_FLOWS (2026-11-30): the same for English agents.
  if (language === "en" && mode === "guided" && before !== "GUIDED" && isEnglishCallFlowsHidden()) {
    throw new AiAgentError("Guided mode is hidden for English agents (HIDE_ENGLISH_CALL_FLOWS) — use Autonomous", 400);
  }
}

export async function listAgents(language: AiCallLanguage): Promise<AiAgentView[]> {
  const rows = await prisma.aiAgent.findMany({ where: { language, archivedAt: null }, orderBy: { updatedAt: "desc" } });
  return Promise.all(rows.map(view));
}

export async function getAgent(id: string): Promise<AiAgentView> {
  return view(await getAgentRow(id));
}

export async function createAgent(
  language: AiCallLanguage,
  c: AiAgentConfig,
  user: { id: string; email: string },
  lookupVoice: AgentVoiceLookup,
): Promise<AiAgentView> {
  await checkRefs(c, language);
  noNewGuided(language, c.mode, null);
  checkCallLineScript(language, c.callLines);
  const voice = await voiceData(c.voiceId, null, language, lookupVoice);
  const a = await prisma.aiAgent.create({ data: { ...rowData(c), ...voice, language, createdById: user.id, createdByEmail: user.email } });
  await setSetting(voiceSpeedKey(a.id), c.voiceSpeed);
  await saveAgentReplySpeed(a.id, language, c.replySpeed);
  await saveIdentityOpening(a.id, language, c.identityOpening);
  await savePureLanguage(a.id, language, c.pureLanguage);
  await saveCallLines(a.id, language, c.callLines);
  await saveIdentityText(a.id, language, c.identityText);
  return view(a);
}

export async function updateAgent(id: string, c: AiAgentConfig, lookupVoice: AgentVoiceLookup): Promise<AiAgentView> {
  const before = await getAgentRow(id);
  const language = aiCallLanguage.parse(before.language);
  await checkRefs(c, language);
  noNewGuided(language, c.mode, before.mode);
  checkCallLineScript(language, c.callLines);
  // The backend is asked only when the voice changed: saving other settings never needs it.
  const voice = await voiceData(c.voiceId, before.voiceId ?? null, language, lookupVoice);
  const a = await prisma.aiAgent.update({ where: { id }, data: { ...rowData(c), ...voice } });
  await setSetting(voiceSpeedKey(a.id), c.voiceSpeed);
  await saveAgentReplySpeed(a.id, language, c.replySpeed);
  await saveIdentityOpening(a.id, language, c.identityOpening);
  await savePureLanguage(a.id, language, c.pureLanguage);
  await saveCallLines(a.id, language, c.callLines);
  await saveIdentityText(a.id, language, c.identityText);
  return view(a);
}

/** Hidden from the list; its generated flow stays (as an ordinary flow) and so does every call's history. */
export async function archiveAgent(id: string): Promise<void> {
  await getAgentRow(id);
  await prisma.aiAgent.update({ where: { id }, data: { archivedAt: new Date() } });
}

/* ------------------------------------------------------------------ knowledge */
function itemView(i: AiAgentKnowledgeItem): AiKnowledgeItemView {
  return {
    id: i.id,
    fileId: i.fileId,
    kind: i.kind === "qa" ? "qa" : "fact",
    topic: i.topic,
    text: i.text,
    questions: Array.isArray(i.questions) ? (i.questions as string[]) : [],
    always: i.always,
    status: STATUS_VIEW[i.status],
    issues: Array.isArray(i.issues) ? (i.issues as string[]) : [],
    source: i.source,
    industryHint: i.industryHint,
  };
}

export async function listKnowledge(agentId: string): Promise<{ files: AiKnowledgeFileView[]; items: AiKnowledgeItemView[] }> {
  await getAgentRow(agentId);
  const [files, items, calls] = await Promise.all([
    prisma.aiAgentKnowledgeFile.findMany({ where: { agentId }, orderBy: { createdAt: "desc" } }),
    prisma.aiAgentKnowledgeItem.findMany({ where: { agentId }, orderBy: [{ fileId: "asc" }, { createdAt: "asc" }] }),
    questionStats(agentId), // how often customers asked each Q&A on calls (domain/aiAgentQuestions)
  ]);
  return {
    files: files.map((f) => ({
      id: f.id,
      fileName: f.fileName,
      format: f.format as AiKnowledgeFileView["format"],
      sizeBytes: f.sizeBytes,
      status: f.status === "FAILED" ? "failed" : f.status === "REPLACED" ? "replaced" : "extracted",
      error: f.error,
      itemCount: f.itemCount,
      uploadedByEmail: f.uploadedByEmail,
      createdAt: f.createdAt.toISOString(),
    })),
    items: items.map((i) => (calls[i.id] ? { ...itemView(i), calls: calls[i.id] } : itemView(i))),
  };
}

export interface StoredFile {
  fileName: string;
  format: string;
  buffer: Buffer;
}

/**
 * Save an uploaded file's extraction (or its failure). `replacesFileId` (a file of the same agent): the old file
 * is marked replaced and its items removed (approved ones too: the new file's items start as drafts again).
 */
export async function addKnowledgeFile(
  agentId: string,
  file: StoredFile,
  result: { extraction: Extraction } | { error: string },
  byEmail: string,
  replacesFileId?: string | null,
): Promise<AiKnowledgeFileView> {
  await getAgentRow(agentId);
  if (replacesFileId) {
    const old = await prisma.aiAgentKnowledgeFile.findUnique({ where: { id: replacesFileId } });
    if (!old || old.agentId !== agentId) throw new AiAgentError("The file to replace is not one of this agent's", 404);
  }
  const sha256 = createHash("sha256").update(file.buffer).digest("hex");
  const created = await prisma.$transaction(async (tx) => {
    const f = await tx.aiAgentKnowledgeFile.create({
      data: {
        agentId,
        fileName: file.fileName.slice(0, 200),
        format: file.format,
        sizeBytes: file.buffer.length,
        sha256,
        status: "error" in result ? "FAILED" : "EXTRACTED",
        error: "error" in result ? result.error.slice(0, 2000) : result.extraction.notes.join("\n") || null,
        itemCount: "error" in result ? 0 : result.extraction.items.length,
        uploadedByEmail: byEmail,
      },
    });
    if (!("error" in result) && result.extraction.items.length) {
      await tx.aiAgentKnowledgeItem.createMany({
        data: result.extraction.items.map((i) => ({
          agentId,
          fileId: f.id,
          kind: i.kind,
          topic: i.topic.slice(0, 40),
          text: i.text,
          questions: i.questions as unknown as Prisma.InputJsonValue,
          issues: i.issues as unknown as Prisma.InputJsonValue,
          source: i.source,
          industryHint: i.industryHint,
        })),
      });
    }
    if (replacesFileId && !("error" in result)) {
      await tx.aiAgentKnowledgeItem.deleteMany({ where: { agentId, fileId: replacesFileId } });
      await tx.aiAgentKnowledgeFile.update({ where: { id: replacesFileId }, data: { status: "REPLACED", replacedById: f.id } });
    }
    return f;
  });
  return (await listKnowledge(agentId)).files.find((f) => f.id === created.id)!;
}

/** Remove a file and its items (approved ones too). */
export async function deleteKnowledgeFile(agentId: string, fileId: string): Promise<void> {
  const f = await prisma.aiAgentKnowledgeFile.findUnique({ where: { id: fileId } });
  if (!f || f.agentId !== agentId) throw new AiAgentError("File not found", 404);
  await prisma.$transaction([
    prisma.aiAgentKnowledgeItem.deleteMany({ where: { agentId, fileId } }),
    prisma.aiAgentKnowledgeFile.delete({ where: { id: fileId } }),
  ]);
}

async function ownItem(agentId: string, itemId: string): Promise<AiAgentKnowledgeItem> {
  const i = await prisma.aiAgentKnowledgeItem.findUnique({ where: { id: itemId } });
  if (!i || i.agentId !== agentId) throw new AiAgentError("Knowledge item not found", 404);
  return i;
}

/** Add one item by hand (Draft). */
export async function addKnowledgeItem(
  agentId: string,
  input: { kind: "fact" | "qa"; topic: string; text: string; questions: string[]; always: boolean },
): Promise<AiKnowledgeItemView> {
  await getAgentRow(agentId);
  const issues = itemIssues(input);
  const created = await prisma.aiAgentKnowledgeItem.create({
    data: {
      agentId,
      kind: input.kind,
      topic: input.topic,
      text: input.text,
      questions: input.questions as unknown as Prisma.InputJsonValue,
      always: input.kind === "fact" && input.always,
      issues: issues as unknown as Prisma.InputJsonValue,
      source: "added by hand",
    },
  });
  return itemView(created);
}

/** Edit an item: its issues are checked again, and an approved item goes back to Draft (approve it again). */
export async function updateKnowledgeItem(
  agentId: string,
  itemId: string,
  patch: { kind?: "fact" | "qa"; topic?: string; text?: string; questions?: string[]; always?: boolean },
): Promise<AiKnowledgeItemView> {
  const i = await ownItem(agentId, itemId);
  const next = {
    kind: patch.kind ?? (i.kind === "qa" ? "qa" : "fact"),
    topic: patch.topic ?? i.topic,
    text: patch.text ?? i.text,
    questions: patch.questions ?? (Array.isArray(i.questions) ? (i.questions as string[]) : []),
  } as const;
  const always = (patch.always ?? i.always) && next.kind === "fact";
  const contentChanged = patch.kind !== undefined || patch.topic !== undefined || patch.text !== undefined || patch.questions !== undefined;
  const updated = await prisma.aiAgentKnowledgeItem.update({
    where: { id: i.id },
    data: {
      ...next,
      questions: next.questions as unknown as Prisma.InputJsonValue,
      always,
      issues: itemIssues(next) as unknown as Prisma.InputJsonValue,
      ...(contentChanged && i.status === "APPROVED" ? { status: "DRAFT", decidedAt: null, decidedByEmail: null } : {}),
    },
  });
  return itemView(updated);
}

export async function deleteKnowledgeItem(agentId: string, itemId: string): Promise<void> {
  const i = await ownItem(agentId, itemId);
  await prisma.aiAgentKnowledgeItem.delete({ where: { id: i.id } });
}

/** Approve / reject / back to draft. Items with issues can't be approved; at most 120 approved per agent. */
export async function decideKnowledge(
  agentId: string,
  ids: string[],
  status: AiKnowledgeStatus,
  byEmail: string,
): Promise<{ updated: number; refused: { id: string; reason: string }[] }> {
  await getAgentRow(agentId);
  const items = await prisma.aiAgentKnowledgeItem.findMany({ where: { id: { in: ids }, agentId } });
  const refused: { id: string; reason: string }[] = ids
    .filter((id) => !items.some((i) => i.id === id))
    .map((id) => ({ id, reason: "not one of this agent's items" }));
  let ok = items;
  if (status === "approved") {
    ok = items.filter((i) => {
      const issues = Array.isArray(i.issues) ? (i.issues as string[]) : [];
      if (issues.length) refused.push({ id: i.id, reason: `fix first: ${issues.join("; ")}` });
      return issues.length === 0;
    });
    const already = await prisma.aiAgentKnowledgeItem.count({ where: { agentId, status: "APPROVED", id: { notIn: ok.map((i) => i.id) } } });
    const room = Math.max(0, AI_KNOWLEDGE_MAX_APPROVED - already);
    if (ok.length > room) {
      for (const i of ok.slice(room)) refused.push({ id: i.id, reason: `at most ${AI_KNOWLEDGE_MAX_APPROVED} approved items per agent` });
      ok = ok.slice(0, room);
    }
  }
  if (ok.length) {
    await prisma.aiAgentKnowledgeItem.updateMany({
      where: { agentId, id: { in: ok.map((i) => i.id) } },
      data: { status: STATUS_DB[status], decidedByEmail: status === "draft" ? null : byEmail, decidedAt: status === "draft" ? null : new Date() },
    });
  }
  return { updated: ok.length, refused };
}

/* ------------------------------------------------------------------ compile + publish */
async function approvedKnowledge(agentId: string): Promise<CompileKnowledgeItem[]> {
  const rows = await prisma.aiAgentKnowledgeItem.findMany({
    where: { agentId, status: "APPROVED" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind === "qa" ? "qa" : "fact",
    topic: r.topic,
    text: r.text,
    questions: Array.isArray(r.questions) ? (r.questions as string[]) : [],
    always: r.always,
  }));
}

/**
 * True when the flow's latest published version is an AI Agent's with the identity opening (autonomous.fixed_greeting,
 * compiled only from identityOpening). Its Voicecall Contacts calls send a "Not specified" gender as unknown (the
 * opening then says Sir by its own rule, or no title on a TAMIL_AGENT_ONLY backend) instead of the Male default; every other flow calls exactly as before.
 */
export async function flowHasIdentityOpening(flowId: string | null | undefined): Promise<boolean> {
  if (!flowId) return false;
  const live = await latestPublished(flowId);
  const autonomous = (live?.definition as { autonomous?: { fixed_greeting?: unknown } } | null | undefined)?.autonomous;
  return autonomous?.fixed_greeting === true;
}

/** Hash of everything a publish compiles from (compiler, settings, approved knowledge): differs = unpublished changes. */
export async function agentInputsHash(a: AiAgent): Promise<string> {
  const knowledge = await approvedKnowledge(a.id);
  // No voice picked: hashed exactly as before that setting existed. The reply speed is read when a call is dialled, not
  // published, so it stays out: hashing it would show every published agent as changed.
  // Likewise the identity opening: off, an agent is hashed exactly as before it existed. And the call lines: none typed,
  // hashed as before they existed. The identity opening's typed text: only when typed and the opening is on (it is
  // compiled only then).
  const { voiceId, replySpeed: _dialTimeOnly, identityOpening, pureLanguage, callLines, identityText, ...config } = await agentConfig(a);
  // Interested leads' WhatsApp consent question: only while INTERESTED_LEADS_CONSENT_QUESTION lists the language and
  // the mode is not Off.
  const whatsappConsentQuestion = await consentQuestionForAgent(a.language);
  return definitionHash({
    // A language's own compiler revision (Tamil) changes only that language's hash: English agents stay published.
    compiler: aiAgentCompilerVersion(a.language),
    config: {
      ...config,
      ...(voiceId ? { voiceId } : {}),
      ...(identityOpening ? { identityOpening } : {}),
      ...(pureLanguage ? { pureLanguage } : {}),
      ...(callLines && Object.keys(callLines).length ? { callLines } : {}),
      ...(identityOpening && identityText && Object.keys(identityText).length ? { identityText } : {}),
      ...(whatsappConsentQuestion ? { whatsappConsentQuestion } : {}),
    },
    knowledge: knowledge.map((k) => [k.kind, k.topic, k.text, k.questions, k.always]),
  });
}

/** The agent compiled with the language's built-in executive flow (from its voice backend). */
export async function compileAgent(a: AiAgent, builtinExecutive: unknown): Promise<CallFlowDefinition> {
  const language = aiCallLanguage.parse(a.language);
  const base = callFlowDefinition.safeParse({ ...(builtinExecutive as object), language });
  if (!base.success) {
    throw new AiAgentError(`The voice backend's built-in Business executive flow failed validation (${schemaIssues(base.error)})`, 409);
  }
  const compiled = compileAgentFlow({
    language,
    agent: await agentConfig(a),
    knowledge: await approvedKnowledge(a.id),
    base: base.data,
    voice: a.voiceId ? { id: a.voiceId, gender: a.voiceGender === "female" || a.voiceGender === "male" ? a.voiceGender : null } : null,
    whatsappConsentQuestion: await consentQuestionForAgent(language),
  });
  const checked = callFlowDefinition.safeParse(compiled);
  if (!checked.success) {
    const msg = checked.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new AiAgentError(`The compiled flow is not valid: ${msg}`, 400);
  }
  return checked.data;
}

/**
 * Save the compiled definition as the agent's flow draft (creating the flow on first publish, or again when an
 * admin removed it from Voice Call Flows) and return the draft. The caller validates it with the voice backend
 * and then publishes it (domain/callFlows publishDraft) - the same path as the Call Flows page.
 */
export async function saveAgentDraft(a: AiAgent, definition: CallFlowDefinition, byEmail: string): Promise<{ flowId: string; draftId: string }> {
  return prisma.$transaction(async (tx) => {
    let flowId = a.callFlowId;
    if (flowId) {
      const flow = await tx.callFlow.findUnique({ where: { id: flowId } });
      if (!flow || flow.archivedAt) flowId = null;
    }
    const data = {
      definition: definition as unknown as Prisma.InputJsonValue,
      definitionHash: definitionHash(definition),
      createdByEmail: byEmail,
    };
    if (!flowId) {
      const flow = await tx.callFlow.create({
        data: {
          name: definition.name,
          description: `AI Agent "${a.name}" (generated - edit the agent, not this flow)`,
          base: "executive",
          language: a.language,
          createdByEmail: byEmail,
          versions: { create: { version: 1, status: "DRAFT", ...data } },
        },
        include: { versions: true },
      });
      await tx.aiAgent.update({ where: { id: a.id }, data: { callFlowId: flow.id } });
      return { flowId: flow.id, draftId: flow.versions[0]!.id };
    }
    const draft = await tx.callFlowVersion.findFirst({ where: { flowId, status: "DRAFT" } });
    if (draft) {
      await tx.callFlowVersion.update({ where: { id: draft.id }, data });
      await tx.callFlow.update({ where: { id: flowId }, data: { name: definition.name } });
      return { flowId, draftId: draft.id };
    }
    const last = await tx.callFlowVersion.aggregate({ where: { flowId }, _max: { version: true } });
    const created = await tx.callFlowVersion.create({ data: { flowId, version: (last._max.version ?? 0) + 1, status: "DRAFT", ...data } });
    await tx.callFlow.update({ where: { id: flowId }, data: { name: definition.name } });
    return { flowId, draftId: created.id };
  });
}

/**
 * An open draft on the agent's generated flow. The agent's own publish saves and publishes in one go and removes
 * its draft when publishing fails (discardAgentDraft), so an open draft was made some other way (by hand before
 * generated flows became read-only in Voice Call Flows): publishing would replace it, so the admin is asked first.
 */
export async function openDraftOf(a: AiAgent): Promise<{ version: number; createdByEmail: string | null; updatedAt: Date } | null> {
  if (!a.callFlowId) return null;
  return prisma.callFlowVersion.findFirst({
    where: { flowId: a.callFlowId, status: "DRAFT" },
    select: { version: true, createdByEmail: true, updatedAt: true },
  });
}

/** The agent's publish failed after its draft was saved: remove that draft (it is rebuilt from the agent anytime). */
export async function discardAgentDraft(draftId: string): Promise<void> {
  await prisma.callFlowVersion.deleteMany({ where: { id: draftId, status: "DRAFT", runs: { none: {} } } });
}

export async function markPublished(a: AiAgent): Promise<void> {
  await prisma.aiAgent.update({ where: { id: a.id }, data: { publishedHash: await agentInputsHash(a) } });
}

/** The (not archived) AI Agent whose generated flow this is, or null: such a flow changes only on that agent's publish. */
export async function managingAgent(flowId: string): Promise<{ id: string; name: string } | null> {
  return prisma.aiAgent.findFirst({ where: { callFlowId: flowId, archivedAt: null }, select: { id: true, name: true } });
}

/** The published flow an agent calls with (autonomous: its own; guided: the picked one). */
export async function callFlowIdFor(a: AiAgent): Promise<string> {
  const flowId = a.mode === "GUIDED" ? a.guidedFlowId : a.callFlowId;
  if (!flowId || !(await latestPublished(flowId))) {
    throw new AiAgentError(a.mode === "GUIDED" ? "The agent's Call Flow has no published version" : "Publish the agent first", 409);
  }
  return flowId;
}

