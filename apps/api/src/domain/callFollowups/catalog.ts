// Call follow-ups, Phase A (migration 0055) — the catalogue: industries (the ONE list of interest fields, with keywords),
// clients per industry (linked AI agents), listings per client, and template COPIES.
//
//   - A template copy is a snapshot of a WhatsApp template (Meta name, language, body, placeholders, header type,
//     approval when copied) plus what this feature adds: company or industry, client, listing and the placeholder
//     mapping. It never changes the WhatsApp template (whatsapp_templates is only read), and the message text can't be
//     edited: new wording needs a new Meta-approved template.
//   - Deleting: an industry takes its clients and listings with it, a client its listings. Anything a template copy
//     points at can't be deleted until that copy is changed or deleted.
//   - Renaming or deleting an industry keeps Settings' template-per-industry map in step. Existing leads and their
//     "Interested: <name>" tags are never rewritten.
//   - Every change is logged in the Interested leads change log (type industry_changed / catalog_changed).
//
// Nothing here sends anything or touches a call.

import type { FollowUpClient, FollowUpIndustry, FollowUpListing, FollowUpTemplateCopy, Prisma } from "@prisma/client";
import { AI_CALL_LANGUAGES } from "@dispatch/shared";
import { prisma } from "../../prisma.js";
import { getTemplateVerification } from "../whatsappTemplateVerify.js";
import { PENDING_TEMPLATE_RECHECK_MS } from "../../config/interestedLeads.js";
import { getSettings, logEvent, type Actor } from "../interestedLeads/store.js";
import { waDefaultIds } from "./defaults.js";
import {
  approvalOf,
  callLanguageOf,
  cleanKeywords,
  COPY_KINDS,
  defaultPlaceholderMap,
  fillScope,
  industryNameProblem,
  isFollowUpOnlyTemplate,
  LIMITS,
  photoUrlProblem,
  placeholderMapProblems,
  stringList,
  tidy,
  unsafeMappings,
  unsafeMappingText,
  type CopyKind,
} from "./rules.js";

export class CatalogError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CatalogError";
  }
}
const bad = (m: string) => new CatalogError(400, m);
const conflict = (m: string) => new CatalogError(409, m);
const notFound = (what: string) => new CatalogError(404, `${what} not found`);

/* ================================================================== outside world (swappable in tests) */

export interface TemplateCheck {
  /** Meta could be asked. */
  checked: boolean;
  approved: boolean;
  detail: string;
  /** IMAGE | VIDEO | DOCUMENT | LOCATION | TEXT (header with a variable) | null. */
  headerType: string | null;
}
export interface CatalogDeps {
  templateCheck(templateId: string, refresh: boolean): Promise<TemplateCheck>;
}
const defaults: CatalogDeps = {
  async templateCheck(templateId, refresh) {
    try {
      const v = await getTemplateVerification(refresh);
      const item = v.items.find((i) => i.id === templateId);
      if (!item) return { checked: false, approved: false, detail: "template not found", headerType: null };
      return { checked: item.status !== "unchecked", approved: item.status === "verified", detail: item.reason, headerType: item.headerNeedsParameter };
    } catch (err) {
      return { checked: false, approved: false, detail: err instanceof Error ? err.message : "Meta could not be checked", headerType: null };
    }
  },
};
let deps: CatalogDeps = defaults;
/** Meta's verdict on a copy's source template (Phase C's send checks use the same, swappable in tests). */
export const templateCheck = (templateId: string, refresh: boolean) => deps.templateCheck(templateId, refresh);
/** Tests only. */
export function setCatalogDeps(over?: Partial<CatalogDeps>) {
  deps = over ? { ...defaults, ...over } : defaults;
}

/* ================================================================== industries */

/**
 * The industry names: the allowed interest fields of Interested leads (analysis, tag, templates). Sorted by name.
 * Throws like Prisma when the 0055 tables are missing (the caller falls back to the old fields).
 */
export async function industryNames(): Promise<string[]> {
  const rows = await prisma.followUpIndustry.findMany({ orderBy: { name: "asc" }, select: { name: true } });
  return rows.map((r) => r.name);
}

const keywordsOf = (i: Pick<FollowUpIndustry, "keywords">) => stringList(i.keywords);

async function othersKeywords(exceptId: string | null): Promise<Record<string, string[]>> {
  const all = await prisma.followUpIndustry.findMany({ where: exceptId ? { id: { not: exceptId } } : {}, select: { name: true, keywords: true } });
  return Object.fromEntries(all.map((i) => [i.name, keywordsOf(i)]));
}

export async function createIndustry(body: { name: string; keywords?: string[] }, actor: Actor) {
  const all = await prisma.followUpIndustry.findMany({ select: { name: true } });
  if (all.length >= LIMITS.industries) throw bad(`At most ${LIMITS.industries} industries.`);
  const problem = industryNameProblem(body.name, all.map((i) => i.name));
  if (problem) throw bad(problem);
  const k = cleanKeywords(body.keywords ?? [], await othersKeywords(null));
  if (k.problem) throw bad(k.problem);
  const name = tidy(body.name);
  const row = await prisma.followUpIndustry.create({ data: { name, keywords: k.keywords, createdByEmail: actor.email } }).catch(uniqueToConflict(`"${name}" already exists.`));
  await logEvent({ type: "industry_changed", newValue: `+ ${name}`.slice(0, 64), detail: k.keywords.length ? `keywords: ${k.keywords.join(", ")}`.slice(0, 500) : null, actor });
  return row;
}

export async function updateIndustry(id: string, body: { name?: string; keywords?: string[]; autoSend?: boolean; emailAutoSend?: boolean }, actor: Actor) {
  const before = await prisma.followUpIndustry.findUnique({ where: { id } });
  if (!before) throw notFound("Industry");
  const data: Prisma.FollowUpIndustryUpdateInput = {};
  let name = before.name;
  if (body.name !== undefined && tidy(body.name) !== before.name) {
    const others = await prisma.followUpIndustry.findMany({ where: { id: { not: id } }, select: { name: true } });
    const problem = industryNameProblem(body.name, others.map((i) => i.name));
    if (problem) throw bad(problem);
    name = tidy(body.name);
    data.name = name;
  }
  let keywords = keywordsOf(before);
  if (body.keywords !== undefined) {
    const k = cleanKeywords(body.keywords, await othersKeywords(id));
    if (k.problem) throw bad(k.problem);
    keywords = k.keywords;
    data.keywords = k.keywords;
  }
  // 0061: Full auto's switch for this industry (default off). Logged on its own line.
  const autoChanged = body.autoSend !== undefined && body.autoSend !== before.autoSend;
  if (autoChanged) data.autoSend = body.autoSend;
  // 0063: the same switch for automatic email, on its own.
  const emailChanged = body.emailAutoSend !== undefined && body.emailAutoSend !== before.emailAutoSend;
  if (emailChanged) data.emailAutoSend = body.emailAutoSend;
  if (!Object.keys(data).length) return before;
  const row = await prisma.followUpIndustry.update({ where: { id }, data }).catch(uniqueToConflict(`"${name}" already exists.`));
  if (autoChanged)
    await logEvent({
      type: "industry_changed",
      oldValue: `${name}: auto ${before.autoSend ? "on" : "off"}`.slice(0, 64),
      newValue: `${name}: auto ${body.autoSend ? "on" : "off"}`.slice(0, 64),
      detail: `Full auto ${body.autoSend ? "may now send" : "no longer sends"} ${name} leads`.slice(0, 500),
      actor,
    });
  if (emailChanged)
    await logEvent({
      type: "industry_changed",
      oldValue: `${name}: auto email ${before.emailAutoSend ? "on" : "off"}`.slice(0, 64),
      newValue: `${name}: auto email ${body.emailAutoSend ? "on" : "off"}`.slice(0, 64),
      detail: `Automatic email ${body.emailAutoSend ? "may now send" : "no longer sends"} ${name} leads`.slice(0, 500),
      actor,
    });
  if ((autoChanged || emailChanged) && body.name === undefined && body.keywords === undefined) return row;
  if (name !== before.name) await renameInTemplateMap(before.name, name);
  await logEvent({
    type: "industry_changed",
    oldValue: before.name.slice(0, 64),
    newValue: name.slice(0, 64),
    detail: `${name !== before.name ? `renamed ${before.name} → ${name}` : name}${body.keywords !== undefined ? `; keywords: ${keywords.join(", ") || "none"}` : ""}`.slice(0, 500),
    actor,
  });
  return row;
}

export async function deleteIndustry(id: string, actor: Actor) {
  const ind = await prisma.followUpIndustry.findUnique({ where: { id } });
  if (!ind) throw notFound("Industry");
  const copy = await prisma.followUpTemplateCopy.findFirst({ where: { industryId: id }, select: { name: true } });
  if (copy) throw conflict(`Template copy “${copy.name}” uses ${ind.name}: change or delete that copy first.`);
  const clients = await prisma.followUpClient.findMany({ where: { industryId: id }, select: { id: true } });
  const clientIds = clients.map((c) => c.id);
  if (clientIds.length) {
    const used = await prisma.followUpTemplateCopy.findFirst({ where: { clientId: { in: clientIds } }, select: { name: true } });
    if (used) throw conflict(`Template copy “${used.name}” uses one of its clients: change or delete that copy first.`);
  }
  const listings = clientIds.length ? (await prisma.followUpListing.deleteMany({ where: { clientId: { in: clientIds } } })).count : 0;
  if (clientIds.length) await prisma.followUpClient.deleteMany({ where: { industryId: id } });
  await prisma.followUpEmailTemplate.deleteMany({ where: { industryId: id } }); // 0063: only the links; the email templates stay
  await prisma.followUpIndustry.delete({ where: { id } });
  await renameInTemplateMap(ind.name, null);
  await logEvent({ type: "industry_changed", oldValue: `- ${ind.name}`.slice(0, 64), detail: `deleted with ${clientIds.length} client(s) and ${listings} listing(s)`, actor });
  return { clients: clientIds.length, listings };
}

/** Keep Settings → Interested leads' template-per-industry map in step with a rename (or a delete: `to` null). */
async function renameInTemplateMap(from: string, to: string | null) {
  const s = await prisma.interestedLeadSettings.findUnique({ where: { id: "default" }, select: { templateMap: true } });
  const map = s?.templateMap && typeof s.templateMap === "object" && !Array.isArray(s.templateMap) ? { ...(s.templateMap as Record<string, unknown>) } : null;
  if (!map) return;
  const k = Object.keys(map).find((x) => x.trim().toLowerCase() === from.trim().toLowerCase());
  if (!k) return;
  const value = map[k];
  delete map[k];
  if (to) map[to] = value;
  await prisma.interestedLeadSettings.update({ where: { id: "default" }, data: { templateMap: map as Prisma.InputJsonValue } });
}

/* ================================================================== clients */

async function agentIdsChecked(ids: readonly string[] | undefined): Promise<string[]> {
  const list = [...new Set((ids ?? []).filter((x) => typeof x === "string" && x.trim()))];
  if (list.length > LIMITS.agentsPerClient) throw bad(`At most ${LIMITS.agentsPerClient} AI agents per client.`);
  if (!list.length) return [];
  const found = await prisma.aiAgent.findMany({ where: { id: { in: list } }, select: { id: true } });
  if (found.length !== list.length) throw bad("An AI agent picked for this client no longer exists. Reload and pick again.");
  return list;
}

export async function createClient(body: { industryId: string; name: string; agentIds?: string[] }, actor: Actor) {
  const ind = await prisma.followUpIndustry.findUnique({ where: { id: body.industryId }, select: { name: true } });
  if (!ind) throw notFound("Industry");
  const name = tidy(body.name);
  if (!name || name.length > LIMITS.clientName) throw bad(`A client's name needs 1–${LIMITS.clientName} characters.`);
  const agentIds = await agentIdsChecked(body.agentIds);
  const row = await prisma.followUpClient.create({ data: { industryId: body.industryId, name, agentIds } }).catch(uniqueToConflict(`${ind.name} already has a client “${name}”.`));
  await logEvent({ type: "catalog_changed", newValue: "client added", detail: `${ind.name} → ${name}`.slice(0, 500), actor });
  return row;
}

export async function updateClient(id: string, body: { name?: string; agentIds?: string[] }, actor: Actor) {
  const before = await prisma.followUpClient.findUnique({ where: { id } });
  if (!before) throw notFound("Client");
  const data: Prisma.FollowUpClientUpdateInput = {};
  if (body.name !== undefined) {
    const name = tidy(body.name);
    if (!name || name.length > LIMITS.clientName) throw bad(`A client's name needs 1–${LIMITS.clientName} characters.`);
    data.name = name;
  }
  if (body.agentIds !== undefined) data.agentIds = await agentIdsChecked(body.agentIds);
  const row = await prisma.followUpClient.update({ where: { id }, data }).catch(uniqueToConflict("This industry already has a client with that name."));
  await logEvent({ type: "catalog_changed", newValue: "client changed", detail: row.name.slice(0, 500), actor });
  return row;
}

export async function deleteClient(id: string, actor: Actor) {
  const c = await prisma.followUpClient.findUnique({ where: { id } });
  if (!c) throw notFound("Client");
  const used = await prisma.followUpTemplateCopy.findFirst({ where: { clientId: id }, select: { name: true } });
  if (used) throw conflict(`Template copy “${used.name}” uses ${c.name}: change or delete that copy first.`);
  const listings = (await prisma.followUpListing.deleteMany({ where: { clientId: id } })).count;
  await prisma.followUpClient.delete({ where: { id } });
  await logEvent({ type: "catalog_changed", newValue: "client deleted", detail: `${c.name} with ${listings} listing(s)`, actor });
  return { listings };
}

/* ================================================================== listings */

export interface ListingInput {
  title?: string;
  area?: string | null;
  location?: string | null;
  price?: string | null;
  details?: string | null;
  photoUrls?: string[];
  active?: boolean;
}

function listingData(b: ListingInput, creating: boolean): Prisma.FollowUpListingUncheckedUpdateInput {
  const d: Prisma.FollowUpListingUncheckedUpdateInput = {};
  if (creating || b.title !== undefined) {
    const t = tidy(b.title);
    if (!t || t.length > LIMITS.listingTitle) throw bad(`A listing's title needs 1–${LIMITS.listingTitle} characters.`);
    d.title = t;
  }
  const opt = (v: string | null | undefined, max: number, label: string) => {
    const t = (v ?? "").trim();
    if (t.length > max) throw bad(`${label} can have at most ${max} characters.`);
    return t || null;
  };
  if (b.area !== undefined) d.area = opt(b.area, LIMITS.listingArea, "Area");
  if (b.location !== undefined) d.location = opt(b.location, LIMITS.listingLocation, "Location");
  if (b.price !== undefined) d.price = opt(b.price, LIMITS.listingPrice, "Price");
  if (b.details !== undefined) d.details = opt(b.details, LIMITS.listingDetails, "Details");
  if (b.photoUrls !== undefined) {
    const urls = b.photoUrls.map((u) => u.trim()).filter(Boolean);
    if (urls.length > LIMITS.photosPerListing) throw bad(`At most ${LIMITS.photosPerListing} photo links.`);
    for (const u of urls) {
      const p = photoUrlProblem(u);
      if (p) throw bad(p);
    }
    d.photoUrls = urls;
  }
  if (b.active !== undefined) d.active = !!b.active;
  return d;
}

export async function createListing(clientId: string, body: ListingInput, actor: Actor) {
  const c = await prisma.followUpClient.findUnique({ where: { id: clientId }, select: { name: true } });
  if (!c) throw notFound("Client");
  const data = listingData(body, true) as Prisma.FollowUpListingUncheckedCreateInput;
  const row = await prisma.followUpListing.create({ data: { ...data, clientId } });
  await logEvent({ type: "catalog_changed", newValue: "listing added", detail: `${c.name} → ${row.title}`.slice(0, 500), actor });
  return row;
}

export async function updateListing(id: string, body: ListingInput, actor: Actor) {
  const before = await prisma.followUpListing.findUnique({ where: { id } });
  if (!before) throw notFound("Listing");
  const row = await prisma.followUpListing.update({ where: { id }, data: listingData(body, false) });
  await logEvent({ type: "catalog_changed", newValue: "listing changed", detail: row.title.slice(0, 500), actor });
  return row;
}

export async function deleteListing(id: string, actor: Actor) {
  const l = await prisma.followUpListing.findUnique({ where: { id } });
  if (!l) throw notFound("Listing");
  const used = await prisma.followUpTemplateCopy.findFirst({ where: { listingId: id }, select: { name: true } });
  if (used) throw conflict(`Template copy “${used.name}” uses this listing: change or delete that copy first.`);
  await prisma.followUpListing.delete({ where: { id } });
  await logEvent({ type: "catalog_changed", newValue: "listing deleted", detail: l.title.slice(0, 500), actor });
}

/* ================================================================== template copies */

export interface CopyInput {
  name?: string;
  kind?: CopyKind;
  industryId?: string | null;
  clientId?: string | null;
  listingId?: string | null;
  language?: string;
  placeholderMap?: Record<string, string>;
}

/** Check the copy's scope: company = no industry/client/listing; industry = an industry, and its own client / listing. */
async function scopeChecked(kind: CopyKind, industryId: string | null, clientId: string | null, listingId: string | null) {
  if (kind === "company") {
    if (industryId || clientId || listingId) throw bad("A company template is for any business: it has no industry, client or listing.");
    return;
  }
  if (!industryId) throw bad("Pick the industry of an industry template.");
  if (!(await prisma.followUpIndustry.findUnique({ where: { id: industryId }, select: { id: true } }))) throw notFound("Industry");
  if (listingId && !clientId) throw bad("Pick the listing's client first.");
  if (clientId) {
    const c = await prisma.followUpClient.findUnique({ where: { id: clientId }, select: { industryId: true } });
    if (!c) throw notFound("Client");
    if (c.industryId !== industryId) throw bad("That client belongs to another industry.");
  }
  if (listingId) {
    const l = await prisma.followUpListing.findUnique({ where: { id: listingId }, select: { clientId: true } });
    if (!l) throw notFound("Listing");
    if (l.clientId !== clientId) throw bad("That listing belongs to another client.");
  }
}

function languageChecked(language: string | undefined | null): string {
  const l = (language ?? "").trim().toLowerCase();
  if (!(AI_CALL_LANGUAGES as readonly string[]).includes(l)) throw bad("Pick the call language this template is for.");
  return l;
}

/** Only placeholders the template has and known sources; missing ones are allowed while editing (shown as "Not ready"). */
function mapChecked(placeholders: string[], map: Record<string, string>, has: { industry: boolean; client: boolean; listing: boolean }) {
  const clean = Object.fromEntries(Object.entries(map).filter(([, v]) => typeof v === "string" && v));
  const hard = placeholderMapProblems(placeholders, clean, has).filter((p) => !p.startsWith("Choose what fills"));
  if (hard.length) throw bad(hard[0]);
  return clean;
}

export async function createCopy(body: CopyInput & { sourceTemplateId: string }, actor: Actor) {
  const t = await prisma.whatsAppTemplate.findUnique({ where: { id: body.sourceTemplateId } });
  if (!t) throw notFound("WhatsApp template");
  if (!t.providerTemplateName) throw bad("That WhatsApp template has no Meta template name, so it can't be sent. Set it in WhatsApp Templates first.");
  const kind = body.kind ?? "company";
  if (!(COPY_KINDS as readonly string[]).includes(kind)) throw bad("A copy is a company or an industry template.");
  const industryId = body.industryId ?? null;
  const clientId = body.clientId ?? null;
  const listingId = body.listingId ?? null;
  await scopeChecked(kind, industryId, clientId, listingId);
  const language = languageChecked(body.language ?? callLanguageOf(t.languageCode));
  const placeholders = stringList(t.variables);
  const has = fillScope({ kind, industryId, clientId, listingId });
  // Picked values win; a placeholder left out gets the default by its name ("first_name" → contact.first_name).
  const placeholderMap = { ...defaultPlaceholderMap(placeholders), ...(body.placeholderMap ? mapChecked(placeholders, body.placeholderMap, has) : {}) };
  const check = await deps.templateCheck(t.id, false);
  const approval = approvalOf(check);
  const name = tidy(body.name) || t.name;
  if (name.length > LIMITS.copyName) throw bad(`A copy's name can have at most ${LIMITS.copyName} characters.`);
  const row = await prisma.followUpTemplateCopy.create({
    data: {
      name,
      kind,
      industryId,
      clientId,
      listingId,
      language,
      sourceTemplateId: t.id,
      metaTemplateName: t.providerTemplateName,
      metaLanguageCode: t.languageCode,
      body: t.body,
      placeholders,
      headerType: check.headerType,
      approvalAtCopy: approval,
      approvalStatus: approval,
      approvalDetail: check.detail.slice(0, 300) || null,
      approvalCheckedAt: new Date(),
      placeholderMap,
      createdByEmail: actor.email,
    },
  });
  await logEvent({ type: "catalog_changed", newValue: "template copied", detail: `${t.name} → copy “${name}” (${kind}, ${language}); ${approval}`.slice(0, 500), actor });
  return row;
}

export async function updateCopy(id: string, body: CopyInput, actor: Actor) {
  const before = await prisma.followUpTemplateCopy.findUnique({ where: { id } });
  if (!before) throw notFound("Template copy");
  const kind = (body.kind ?? before.kind) as CopyKind;
  if (!(COPY_KINDS as readonly string[]).includes(kind)) throw bad("A copy is a company or an industry template.");
  const industryId = body.industryId !== undefined ? body.industryId : before.industryId;
  const clientId = body.clientId !== undefined ? body.clientId : before.clientId;
  const listingId = body.listingId !== undefined ? body.listingId : before.listingId;
  await scopeChecked(kind, industryId, clientId, listingId);
  const data: Prisma.FollowUpTemplateCopyUpdateInput = { kind, industryId, clientId, listingId };
  if (body.name !== undefined) {
    const name = tidy(body.name);
    if (!name || name.length > LIMITS.copyName) throw bad(`A copy's name needs 1–${LIMITS.copyName} characters.`);
    data.name = name;
  }
  if (body.language !== undefined) data.language = languageChecked(body.language);
  if (before.kind === "company" && (kind !== "company" || (data.language && data.language !== before.language))) {
    await assertNotDefault(before.id);
    await assertNotLastGeneric(before.language);
  }
  const has = fillScope({ kind, industryId, clientId, listingId });
  const map = body.placeholderMap ?? (before.placeholderMap as Record<string, string> | null) ?? {};
  data.placeholderMap = mapChecked(stringList(before.placeholders), map, has);
  const row = await prisma.followUpTemplateCopy.update({ where: { id }, data });
  await logEvent({ type: "catalog_changed", newValue: "template copy changed", detail: row.name.slice(0, 500), actor });
  return row;
}

/** 0065: the default message of a language can't be deleted or turned into another kind while it is picked. */
async function assertNotDefault(id: string) {
  if (Object.values(waDefaultIds(await getSettings())).includes(id)) throw conflict("This is the default message for this language: choose another default message first, then change or delete this one.");
}

/** 0063: Generic is the fallback of every industry: a language's last one can only be replaced, not removed. */
async function assertNotLastGeneric(language: string) {
  if ((await prisma.followUpTemplateCopy.count({ where: { kind: "company", language } })) <= 1)
    throw conflict("This is the only Generic template for this language, the fallback when an industry has no template. Add another Generic template first, then change or delete this one.");
}

export async function deleteCopy(id: string, actor: Actor) {
  const c = await prisma.followUpTemplateCopy.findUnique({ where: { id } });
  if (!c) throw notFound("Template copy");
  if (c.kind === "company") {
    await assertNotDefault(c.id);
    await assertNotLastGeneric(c.language);
  }
  await prisma.followUpTemplateCopy.delete({ where: { id } });
  await logEvent({ type: "catalog_changed", newValue: "template copy deleted", detail: `${c.name} (the WhatsApp template is unchanged)`.slice(0, 500), actor });
}

/** "Re-check status": ask Meta again (fresh), and update the copy's approval and header type. */
export async function recheckCopy(id: string, actor: Actor) {
  const c = await prisma.followUpTemplateCopy.findUnique({ where: { id } });
  if (!c) throw notFound("Template copy");
  const check = await deps.templateCheck(c.sourceTemplateId, true);
  const approval = approvalOf(check);
  const row = await prisma.followUpTemplateCopy.update({
    where: { id },
    data: { approvalStatus: approval, approvalDetail: check.detail.slice(0, 300) || null, approvalCheckedAt: new Date(), headerType: check.headerType },
  });
  if (approval !== c.approvalStatus) await logEvent({ type: "catalog_changed", oldValue: c.approvalStatus, newValue: approval, detail: `re-checked “${c.name}”: ${check.detail}`.slice(0, 500), actor });
  return copyView(row, await sourcesById([row.sourceTemplateId]));
}

let pendingCheckedAt = 0;
/** Tests only. */
export const resetPendingCopies = () => void (pendingCheckedAt = 0);

/**
 * 0063: a template waiting for Meta's approval shows up by itself. Every PENDING_TEMPLATE_RECHECK_MS the copies that are
 * not approved yet are asked about again (Meta once for all of them; not at all when there are none).
 */
export async function refreshPendingCopies(now: Date): Promise<number> {
  if (now.getTime() - pendingCheckedAt < PENDING_TEMPLATE_RECHECK_MS) return 0;
  pendingCheckedAt = now.getTime();
  const pending = await prisma.followUpTemplateCopy.findMany({ where: { approvalStatus: { not: "approved" } } });
  let approved = 0;
  for (const [i, c] of pending.entries()) {
    const check = await deps.templateCheck(c.sourceTemplateId, i === 0);
    if (!check.checked) break; // Meta can't be asked now: next time
    const approval = approvalOf(check);
    if (approval === c.approvalStatus) continue;
    await prisma.followUpTemplateCopy.update({ where: { id: c.id }, data: { approvalStatus: approval, approvalDetail: check.detail.slice(0, 300) || null, approvalCheckedAt: now, headerType: check.headerType } });
    if (approval !== "approved") continue;
    approved++;
    await logEvent({ type: "catalog_changed", oldValue: c.approvalStatus, newValue: approval, detail: `Meta approved “${c.name}” (checked automatically)`.slice(0, 500) });
  }
  return approved;
}

/* ================================================================== views */

export type Source = { id: string; name: string; body: string; variables: unknown; providerTemplateName: string | null; languageCode: string };
export async function sourcesById(ids: string[]): Promise<Map<string, Source>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const rows = await prisma.whatsAppTemplate.findMany({ where: { id: { in: unique } }, select: { id: true, name: true, body: true, variables: true, providerTemplateName: true, languageCode: true } });
  return new Map(rows.map((r) => [r.id, r]));
}

/** "same" | "changed" | "deleted": the WhatsApp template the copy was taken from, compared with the copy. */
export function sourceStateOf(c: FollowUpTemplateCopy, sources: Map<string, Source>): "same" | "changed" | "deleted" {
  const src = sources.get(c.sourceTemplateId);
  if (!src) return "deleted";
  const same =
    src.body === c.body &&
    JSON.stringify(stringList(src.variables)) === JSON.stringify(stringList(c.placeholders)) &&
    src.providerTemplateName === c.metaTemplateName &&
    src.languageCode === c.metaLanguageCode;
  return same ? "same" : "changed";
}

/**
 * Why this copy can't be sent at all, whatever the lead (Phase C), or null: its WhatsApp template was deleted or changed
 * since it was copied (the queue sends the template as it is NOW), or its header needs a parameter the send path can't
 * fill. Approval and the placeholders are checked per send.
 */
export function copyUnusable(c: FollowUpTemplateCopy, sources: Map<string, Source>): string | null {
  const state = sourceStateOf(c, sources);
  if (state === "deleted") return `The WhatsApp template “${c.name}” was copied from was deleted.`;
  if (state === "changed") return `The WhatsApp template changed since “${c.name}” was copied: copy it again.`;
  if (c.headerType) return `“${c.name}” has a ${c.headerType === "TEXT" ? "header variable" : `${c.headerType} header`}, which the WhatsApp send path can't fill.`;
  return null;
}

/** A copy for the page: plus whether it is ready to use, and whether the WhatsApp template changed since it was copied. */
export function copyView(c: FollowUpTemplateCopy, sources: Map<string, Source>) {
  const placeholders = stringList(c.placeholders);
  const map = (c.placeholderMap && typeof c.placeholderMap === "object" ? c.placeholderMap : {}) as Record<string, string>;
  const problems = placeholderMapProblems(placeholders, map, fillScope(c));
  const src = sources.get(c.sourceTemplateId);
  const unsafe = unsafeMappings(placeholders, map, isFollowUpOnlyTemplate({ metaTemplateName: c.metaTemplateName, displayName: src?.name }));
  if (unsafe.length) problems.push(unsafeMappingText(unsafe));
  if (c.headerType && c.headerType !== "TEXT") problems.push(`The template has a ${c.headerType} header, which the WhatsApp send path can't fill: it can't be sent.`);
  else if (c.headerType === "TEXT") problems.push("The template's header has a variable, which the WhatsApp send path can't fill: it can't be sent.");
  if (c.approvalStatus !== "approved") problems.push(c.approvalStatus === "unchecked" ? "Approval not checked yet: use Re-check status." : "Not approved in Meta.");
  const sourceState = sourceStateOf(c, sources);
  if (sourceState === "deleted") problems.push("The WhatsApp template it was copied from was deleted.");
  if (sourceState === "changed") problems.push("The WhatsApp template changed since it was copied: copy it again.");
  return {
    id: c.id,
    name: c.name,
    kind: c.kind,
    industryId: c.industryId,
    clientId: c.clientId,
    listingId: c.listingId,
    language: c.language,
    sourceTemplateId: c.sourceTemplateId,
    sourceTemplateName: src?.name ?? null,
    sourceState,
    metaTemplateName: c.metaTemplateName,
    metaLanguageCode: c.metaLanguageCode,
    body: c.body,
    placeholders,
    placeholderMap: map,
    headerType: c.headerType,
    approvalAtCopy: c.approvalAtCopy,
    approvalStatus: c.approvalStatus,
    approvalDetail: c.approvalDetail,
    approvalCheckedAt: c.approvalCheckedAt,
    ready: problems.length === 0,
    problems,
    createdByEmail: c.createdByEmail,
    updatedAt: c.updatedAt,
  };
}

export async function listCopies(language?: string) {
  const rows = await prisma.followUpTemplateCopy.findMany({ where: language ? { language } : {}, orderBy: [{ kind: "asc" }, { name: "asc" }] });
  const sources = await sourcesById(rows.map((r) => r.sourceTemplateId));
  return rows.map((r) => copyView(r, sources));
}

const listingView = (l: FollowUpListing) => ({ ...l, photoUrls: stringList(l.photoUrls) });

/** The tree: Industry → Clients → Listings, with counts (and the copies per industry). Company copies counted apart. */
export async function catalogTree() {
  const [industries, clients, listings, copies, agents] = await Promise.all([
    prisma.followUpIndustry.findMany({ orderBy: { name: "asc" } }),
    prisma.followUpClient.findMany({ orderBy: { name: "asc" } }),
    prisma.followUpListing.findMany({ orderBy: [{ active: "desc" }, { title: "asc" }] }),
    prisma.followUpTemplateCopy.findMany({ select: { kind: true, industryId: true } }),
    prisma.aiAgent.findMany({ select: { id: true, name: true, language: true }, orderBy: { name: "asc" } }),
  ]);
  const agentById = new Map(agents.map((a) => [a.id, a]));
  const clientView = (c: FollowUpClient) => {
    const own = listings.filter((l) => l.clientId === c.id);
    return {
      id: c.id,
      industryId: c.industryId,
      name: c.name,
      agentIds: stringList(c.agentIds),
      agents: stringList(c.agentIds).map((id) => agentById.get(id) ?? { id, name: "(deleted agent)", language: "" }),
      counts: { listings: own.length, activeListings: own.filter((l) => l.active).length },
      listings: own.map(listingView),
    };
  };
  return {
    industries: industries.map((i) => {
      const cs = clients.filter((c) => c.industryId === i.id).map(clientView);
      return {
        id: i.id,
        name: i.name,
        keywords: keywordsOf(i),
        autoSend: i.autoSend === true, // 0061: Full auto may send this industry's leads (default off)
        emailAutoSend: i.emailAutoSend === true, // 0063: the same for automatic email
        counts: { clients: cs.length, listings: cs.reduce((n, c) => n + c.counts.listings, 0), templates: copies.filter((t) => t.kind === "industry" && t.industryId === i.id).length },
        clients: cs,
      };
    }),
    companyTemplates: copies.filter((t) => t.kind === "company").length,
    agents,
  };
}

/** WhatsApp templates that can be copied (they have a Meta name). Read only. */
export async function copyableTemplates() {
  const rows = await prisma.whatsAppTemplate.findMany({
    where: { providerTemplateName: { not: null } },
    orderBy: { name: "asc" },
    select: { id: true, name: true, languageCode: true, providerTemplateName: true, variables: true },
  });
  return rows.map((r) => ({ ...r, variables: stringList(r.variables), callLanguage: callLanguageOf(r.languageCode) }));
}

/* ================================================================== helpers */

const uniqueToConflict =
  (msg: string) =>
  (err: unknown): never => {
    if ((err as { code?: string })?.code === "P2002") throw conflict(msg);
    throw err;
  };
