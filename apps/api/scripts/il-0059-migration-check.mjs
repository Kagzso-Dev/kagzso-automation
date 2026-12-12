// Migration 0059 (interested_leads soft delete) — up, down and up again on a THROWAWAY MySQL database, then drop it.
// For a developer machine with a local MySQL; never point it at production.
//
//   node apps/api/scripts/il-0059-migration-check.mjs        (from the repo root)
//
// It reads the DB_* connection values from the repo-root .env, creates il_mig_<random> from prisma/schema.prisma
// WITHOUT the two 0059 columns (the database as it is before 0059), then:
//   1. runs 0059's migration.sql      → the database must match prisma/schema.prisma exactly (prisma migrate diff)
//   2. runs 0059's down.sql           → it must match the schema before 0059 exactly
//   3. runs migration.sql again       → it must match prisma/schema.prisma again
// A row saved before step 1 must come through every step (deletedAt NULL after an up). The database is dropped
// whatever the result. The connection URL is never printed.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { config as loadEnv } from "dotenv";
import { buildDatabaseUrl } from "../../../scripts/db-url.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
loadEnv({ path: path.join(root, ".env") });
delete process.env.DATABASE_URL;

const name = `il_mig_${randomBytes(4).toString("hex")}`;
const url = buildDatabaseUrl({ ...process.env, DB_NAME: name });
const env = { ...process.env, DATABASE_URL: url };
const prismaBin = path.join(root, "node_modules", ".bin", process.platform === "win32" ? "prisma.cmd" : "prisma");
const schema = path.join(root, "prisma", "schema.prisma");
const dir = path.join(root, "prisma", "migrations", "0059_interested_leads_soft_delete");

// The schema before 0059: the InterestedLead model without its two 0059 lines (and their comment).
const now = readFileSync(schema, "utf8");
const start = now.indexOf("model InterestedLead {");
const end = now.indexOf("\n}", start);
const model = now.slice(start, end);
const before = model.split(/\r?\n/).filter((l) => !/^\s*(deletedAt|deletedByEmail)\s/.test(l) && !/\/\/ 0059: SOFT delete/.test(l));
if (before.length !== model.split(/\r?\n/).length - 3) {
  console.error("Could not find the three 0059 lines in model InterestedLead.");
  process.exit(1);
}
const tmp = mkdtempSync(path.join(tmpdir(), "il-mig-"));
const beforeSchema = path.join(tmp, "schema.before.prisma");
writeFileSync(beforeSchema, now.slice(0, start) + before.join("\n") + now.slice(end));

const q = (a) => `"${a}"`;
function prisma(args, input) {
  const r = spawnSync(q(prismaBin), args.map(q), { input, stdio: [input === undefined ? "inherit" : "pipe", "pipe", "pipe"], shell: true, env, encoding: "utf8" });
  return { status: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.replaceAll(url, "<url>") };
}
const sql = (text) => prisma(["db", "execute", "--stdin", "--schema", schema], text);
/** Fails (a NULL into a NOT NULL column, strict mode) unless exactly one interested_leads row matches `where`. */
const expectOneLead = (where) =>
  sql(
    "SET SESSION sql_mode = 'STRICT_ALL_TABLES'; DROP TABLE IF EXISTS `_il_mig_check`; CREATE TABLE `_il_mig_check` (`ok` TINYINT NOT NULL); " +
      `INSERT INTO \`_il_mig_check\` (\`ok\`) SELECT IF(COUNT(*) = 1, 1, NULL) FROM \`interested_leads\` WHERE ${where}; ` +
      "DROP TABLE `_il_mig_check`;",
  );
const sqlFile = (file) => prisma(["db", "execute", "--file", path.join(dir, file), "--schema", schema]);
/** 0 = the database matches the schema file exactly. */
const diff = (file) => prisma(["migrate", "diff", "--from-url", url, "--to-schema-datamodel", file, "--exit-code"]);

function step(label, r, ok = 0) {
  const pass = r.status === ok;
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}`);
  if (!pass) console.log(r.out.trim().split("\n").slice(-15).join("\n"));
  if (!pass) throw new Error(label);
}

console.log(`Throwaway database: ${name}`);
let failed = false;
try {
  step("create the database as it is before 0059 (db push)", prisma(["db", "push", "--skip-generate", "--schema", beforeSchema]));
  step("before 0059: the database matches the schema without the 0059 columns", diff(beforeSchema));
  step("before 0059: the diff sees the two missing columns (prisma migrate diff exit code 2)", diff(schema), 2);
  step(
    "save a lead before 0059",
    sql("INSERT INTO `interested_leads` (`id`,`callLogId`,`phone`,`language`,`callDate`,`status`,`updatedAt`) VALUES ('mig-lead-1','mig-log-1','+919876500001','en',NOW(3),'new',NOW(3));"),
  );
  step("up: migration.sql runs", sqlFile("migration.sql"));
  step("after up: the database matches prisma/schema.prisma exactly", diff(schema));
  step("after up: the saved lead has deletedAt NULL", expectOneLead("`id`='mig-lead-1' AND `deletedAt` IS NULL AND `deletedByEmail` IS NULL"));
  step("a deleted lead can be saved", sql("UPDATE `interested_leads` SET `deletedAt`=NOW(3), `deletedByEmail`='admin@test' WHERE `id`='mig-lead-1';"));
  step("the check itself fails when no row matches", expectOneLead("`id`='no-such-lead'"), 1);
  step("(the check's table removed)", sql("DROP TABLE IF EXISTS `_il_mig_check`;"));
  step("down: down.sql runs", sqlFile("down.sql"));
  step("after down: the database matches the schema before 0059 exactly", diff(beforeSchema));
  step("after down: the lead is still there", expectOneLead("`id`='mig-lead-1'"));
  step("up again: migration.sql runs", sqlFile("migration.sql"));
  step("after up again: the database matches prisma/schema.prisma exactly", diff(schema));
  step("after up again: the lead is back with deletedAt NULL", expectOneLead("`id`='mig-lead-1' AND `deletedAt` IS NULL"));
} catch {
  failed = true;
} finally {
  const dropped = sql(`DROP DATABASE IF EXISTS \`${name}\`;`);
  console.log(dropped.status === 0 ? `Dropped ${name}.` : `Could not drop ${name}: drop it by hand.`);
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
