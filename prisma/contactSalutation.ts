// Two one-off clean-ups after migration 0062 (Sir / Mam). Both only list what they would do unless --apply; what was
// there before is saved in restore-logs/. Nothing is sent or called.
//
//   npm run contacts:mam:plan        saved contacts, templates and template drafts that still say "Madam" (any spelling)
//   npm run contacts:mam             writes "Mam" there
//   npm run contacts:reguess:plan    Voicecall contacts that are Male only because older versions saved a missing gender as Male
//   npm run contacts:reguess         sets those back to "Not specified", so the worker guesses them from the name
//   npm run contacts:mam -- --undo <file>    puts back what that file holds (skips rows edited since); also for reguess
//
// WhatsApp templates are only listed: Meta sends the approved text word for word, so it must be changed and approved again.
// reguess can't tell a Male picked by a person from the old default: it takes every Male contact created before 0042.

import "dotenv/config";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { normalizeMadamDeep } from "@dispatch/shared";
import { buildDatabaseUrl } from "../scripts/db-url.mjs";

const prisma = new PrismaClient({ datasourceUrl: buildDatabaseUrl() });
const args = process.argv.slice(2);
const apply = args.includes("--apply");
const mode = args[0] === "reguess" ? "reguess" : "mam";
const undoFile = args.includes("--undo") ? args[args.indexOf("--undo") + 1] : undefined;

type Row = Record<string, unknown> & { id: string };
interface Change {
  table: string;
  id: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}

const TABLES: Record<string, string[]> = {
  contact: ["firstName", "lastName"],
  whatsAppContact: ["firstName", "lastName"],
  aiCallCustomer: ["customerName", "followUpDetail"],
  linkedInInboxContact: ["firstName", "lastName"],
  linkedInAssistantContact: ["firstName", "lastName"],
  template: ["subject", "bodyText", "signature", "htmlBody", "textBody", "links", "meeting"],
  templateDraft: ["state"],
  linkedInInboxTemplate: ["body", "connectionNote"],
  linkedInAssistantTemplate: ["note", "followUp1", "followUp2"],
  linkedInAssistantSettings: ["whatsappText"],
};
const model = (table: string) => (prisma as unknown as Record<string, { findMany(a: object): Promise<Row[]>; findUnique(a: object): Promise<Row | null>; update(a: object): Promise<unknown> }>)[table]!;
// Key order in a JSON column may differ from what was written.
const canon = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canon(x)])) : v;
const same = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const pick = (row: Row, fields: string[]) => Object.fromEntries(fields.map((f) => [f, row[f]]));

async function mamChanges(): Promise<Change[]> {
  const out: Change[] = [];
  for (const [table, fields] of Object.entries(TABLES)) {
    const select = Object.fromEntries(["id", ...fields].map((f) => [f, true]));
    for (let after: string | undefined; ; ) {
      const rows = await model(table).findMany({ select, orderBy: { id: "asc" }, take: 1000, ...(after ? { skip: 1, cursor: { id: after } } : {}) });
      for (const r of rows) {
        const changed = fields.filter((f) => !same(r[f], normalizeMadamDeep(r[f])));
        if (changed.length) out.push({ table, id: r.id, before: pick(r, changed), after: normalizeMadamDeep(pick(r, changed)) });
      }
      if (rows.length < 1000) break;
      after = rows.at(-1)!.id;
    }
  }
  return out;
}

async function reguessChanges(): Promise<Change[]> {
  const [m] = await prisma.$queryRaw<{ finished_at: Date | null }[]>`SELECT finished_at FROM _prisma_migrations WHERE migration_name = '0042_contact_gender_unspecified' AND finished_at IS NOT NULL LIMIT 1`;
  if (!m?.finished_at) throw new Error("Migration 0042 was not found in this database: nothing to compare with.");
  console.log(`Older versions saved a missing gender as Male until ${m.finished_at.toISOString()}.`);
  const rows = await prisma.aiCallCustomer.findMany({
    where: { gender: "male", genderSource: "manual", deletedAt: null, createdAt: { lt: m.finished_at } },
    select: { id: true, gender: true, genderSource: true, genderConfidence: true },
  });
  return rows.map(({ id, ...before }) => ({ table: "aiCallCustomer", id, before, after: { gender: "unspecified", genderSource: null, genderConfidence: null } }));
}

async function write(changes: Change[], to: "after" | "before"): Promise<void> {
  const from = to === "after" ? "before" : "after";
  let done = 0;
  for (const c of changes) {
    const now = await model(c.table).findUnique({ where: { id: c.id } });
    if (!now || !same(pick(now, Object.keys(c[from])), c[from])) {
      console.log(`  skipped ${c.table} ${c.id}: gone or edited since`);
      continue;
    }
    await model(c.table).update({ where: { id: c.id }, data: c[to] });
    done++;
  }
  console.log(`${done} of ${changes.length} written.`);
}

async function main() {
  if (undoFile) return write((JSON.parse(readFileSync(undoFile, "utf8")) as { changes: Change[] }).changes, "before");
  console.log(`\n${apply ? "WRITING" : "DRY RUN — nothing is written"}: ${mode}`);
  const changes = mode === "mam" ? await mamChanges() : await reguessChanges();
  const count = new Map<string, number>();
  for (const c of changes) count.set(c.table, (count.get(c.table) ?? 0) + 1);
  for (const [table, n] of count) console.log(`  ${table}: ${n}`); // counts only: no names or numbers on the screen
  if (mode === "mam") {
    const meta = (await prisma.whatsAppTemplate.findMany({ select: { name: true, body: true, buttonLabels: true } })).filter((t) => !same([t.body, t.buttonLabels], normalizeMadamDeep([t.body, t.buttonLabels])));
    if (meta.length) console.log("\nWhatsApp templates that say Madam (not changed here: edit them in WhatsApp Manager and have them approved again):");
    for (const t of meta) console.log(`  - ${t.name}`);
  }
  if (!changes.length) return console.log("\nNothing to do.\n");
  if (!apply) return console.log(`\nTo write them: npm run contacts:${mode}\n`);
  mkdirSync("restore-logs", { recursive: true });
  const file = `restore-logs/contacts-${mode}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  writeFileSync(file, JSON.stringify({ changes }, null, 1)); // before anything is written
  console.log(`\nSaved what was there: ${file}`);
  await write(changes, "after");
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
