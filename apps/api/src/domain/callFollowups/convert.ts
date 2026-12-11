// Call follow-ups (Phase C) — Settings' template-per-industry map, converted ONCE into template copies.
//
// Since Phase C the copies are the only source of templates; the map is read only (store.saveSettings ignores it).
// Each entry "industry → language → WhatsApp template" becomes an industry copy named "<template> (from Settings)"
// with the default placeholder mapping, unless that industry already has a copy of that template in that language.
// An entry whose industry or template no longer exists is skipped (and logged). The claim (templateMapConvertedAt) is
// taken first, so two workers never convert twice; the map itself is never changed. Runs from the Interested leads
// tick and when the template copies are listed; never throws.

import { logger } from "../../logger.js";
import { prisma } from "../../prisma.js";
import { getSettings, logEvent, templateMapOf } from "../interestedLeads/store.js";
import { createCopy } from "./catalog.js";

const SYSTEM = { id: "", email: "system (template map conversion)" };

export async function convertTemplateMapOnce(): Promise<{ created: number; skipped: number } | null> {
  try {
    const s = await getSettings();
    if (s.templateMapConvertedAt) return null;
    const { count } = await prisma.interestedLeadSettings.updateMany({ where: { id: "default", templateMapConvertedAt: null }, data: { templateMapConvertedAt: new Date() } });
    if (!count) return null;
    const map = templateMapOf(s);
    const industries = await prisma.followUpIndustry.findMany({ select: { id: true, name: true } });
    const byName = new Map(industries.map((i) => [i.name.trim().toLowerCase(), i]));
    let created = 0;
    const skipped: string[] = [];
    for (const [field, byLang] of Object.entries(map)) {
      const ind = byName.get(field.trim().toLowerCase());
      for (const [language, templateId] of Object.entries(byLang)) {
        if (!ind) {
          skipped.push(`${field}/${language}: no industry`);
          continue;
        }
        const exists = await prisma.followUpTemplateCopy.findFirst({ where: { kind: "industry", industryId: ind.id, language, sourceTemplateId: templateId, clientId: null, listingId: null }, select: { id: true } });
        if (exists) {
          skipped.push(`${field}/${language}: copy exists`);
          continue;
        }
        const t = await prisma.whatsAppTemplate.findUnique({ where: { id: templateId }, select: { name: true } });
        if (!t) {
          skipped.push(`${field}/${language}: template deleted`);
          continue;
        }
        try {
          await createCopy({ sourceTemplateId: templateId, kind: "industry", industryId: ind.id, language, name: `${t.name} (from Settings)`.slice(0, 120) }, SYSTEM);
          created++;
        } catch (err) {
          skipped.push(`${field}/${language}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    await logEvent({
      type: "setting_changed",
      oldValue: "templates",
      newValue: "template copies",
      detail: `Settings' template map converted into ${created} template cop${created === 1 ? "y" : "ies"}${skipped.length ? `; skipped ${skipped.join("; ")}` : ""}`.slice(0, 500),
    });
    return { created, skipped: skipped.length };
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "call follow-ups: converting the template map failed");
    return null;
  }
}
