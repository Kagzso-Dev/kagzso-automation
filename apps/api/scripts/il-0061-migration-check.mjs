// Migration 0061 (interested leads Full auto) — up, down and up again on a THROWAWAY MySQL database, then drop it.
// For a developer machine with a local MySQL; never point it at production.
//
//   node apps/api/scripts/il-0061-migration-check.mjs        (from the repo root)
//
// It reads the DB_* connection values from the repo-root .env, creates il_mig_<random> from prisma/schema.prisma
// WITHOUT what 0061 adds (the database as it is before 0061: every schema line marked "// 0061" and the
// InterestedLeadAuto model left out), then:
//   1. runs 0061's migration.sql      → the database must match prisma/schema.prisma exactly (prisma migrate diff)
//   2. runs 0061's down.sql           → it must match the schema before 0061 exactly
//   3. runs migration.sql again       → it must match prisma/schema.prisma again
// A settings row and an industry saved before step 1 must come through every step, and get the safe defaults after an
// up: test mode ON, auto daily cap 20, not paused, the industry's auto-send OFF, the mode unchanged. The database is
// dropped whatever the result. The connection URL is never printed.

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
const dir = path.join(root, "prisma", "migrations", "0061_interested_leads_full_auto");

// The schema before 0061: without the lines marked "// 0061" and without model InterestedLeadAuto.
const now = readFileSync(schema, "utf8");
const start = now.indexOf("model InterestedLeadAuto {");
const end = now.indexOf("\n}", start);
if (start < 0 || end < 0) {
  console.error("Could not find model InterestedLeadAuto.");
  process.exit(1);
}
const withoutModel = now.slice(0, start) + now.slice(end + 2);
const lines = withoutModel.split(/\r?\n/);
const marked = lines.filter((l) => /\/\/ 0061/.test(l)).length;
if (marked !== 9) {
  console.error(`Expected 9 schema lines marked "// 0061" (8 settings columns + industries.autoSend), found ${marked}.`);
  process.exit(1);
}
const tmp = mkdtempSync(path.join(tmpdir(), "il-mig-"));
const beforeSchema = path.join(tmp, "schema.before.prisma");
writeFileSync(beforeSchema, lines.filter((l) => !/\/\/ 0061/.test(l)).join("\n"));

const q = (a) => `"${a}"`;
function prisma(args, input) {
  const r = spawnSync(q(prismaBin), args.map(q), { input, stdio: [input === undefined ? "inherit" : "pipe", "pipe", "pipe"], shell: true, env, encoding: "utf8" });
  return { status: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.replaceAll(url, "<url>") };
}
const sql = (text) => prisma(["db", "execute", "--stdin", "--schema", schema], text);
/** Fails (a NULL into a NOT NULL column, strict mode) unless exactly one row of `table` matches `where`. */
const expectOne = (table, where) =>
  sql(
    "SET SESSION sql_mode = 'STRICT_ALL_TABLES'; DROP TABLE IF EXISTS `_il_mig_check`; CREATE TABLE `_il_mig_check` (`ok` TINYINT NOT NULL); " +
      `INSERT INTO \`_il_mig_check\` (\`ok\`) SELECT IF(COUNT(*) = 1, 1, NULL) FROM \`${table}\` WHERE ${where}; ` +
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

const SAFE_DEFAULTS =
  "`id`='default' AND `mode`='review_first' AND `testMode`=1 AND `autoDailyCap`=20 AND `pausedAt` IS NULL AND `testAllowlist` IS NULL AND `autoFromAt` IS NULL AND `nextAutoSendAt` IS NULL";

console.log(`Throwaway database: ${name}`);
let failed = false;
try {
  step("create the database as it is before 0061 (db push)", prisma(["db", "push", "--skip-generate", "--schema", beforeSchema]));
  step("before 0061: the database matches the schema without 0061", diff(beforeSchema));
  step("before 0061: the diff sees what 0061 adds (prisma migrate diff exit code 2)", diff(schema), 2);
  step("save a settings row (Review first) and an industry before 0061", sql(
    "INSERT INTO `interested_leads_settings` (`id`,`mode`,`updatedAt`) VALUES ('default','review_first',NOW(3)); " +
      "INSERT INTO `followup_industries` (`id`,`name`,`createdAt`,`updatedAt`) VALUES ('mig-ind-1','Restaurant',NOW(3),NOW(3));",
  ));
  step("up: migration.sql runs", sqlFile("migration.sql"));
  step("after up: the database matches prisma/schema.prisma exactly", diff(schema));
  step("after up: settings keep their mode and get the safe defaults (test mode on, cap 20, not paused)", expectOne("interested_leads_settings", SAFE_DEFAULTS));
  step("after up: the industry's auto-send is OFF", expectOne("followup_industries", "`id`='mig-ind-1' AND `autoSend`=0"));
  step("a Full auto row can be saved", sql(
    "INSERT INTO `interested_leads_auto` (`id`,`leadId`,`callLogId`,`state`,`language`,`threshold`,`testMode`) VALUES ('mig-auto-1','mig-lead-1','mig-log-1','test_skipped','en',0.85,1);",
  ));
  step("a second claim on the same lead is refused (unique leadId)", sql(
    "INSERT INTO `interested_leads_auto` (`id`,`leadId`,`callLogId`,`state`,`language`,`threshold`,`testMode`) VALUES ('mig-auto-2','mig-lead-1','mig-log-2','claimed','en',0.85,1);",
  ), 1);
  step("the check itself fails when no row matches", expectOne("interested_leads_settings", "`id`='no-such-row'"), 1);
  step("(the check's table removed)", sql("DROP TABLE IF EXISTS `_il_mig_check`;"));
  step("down: down.sql runs", sqlFile("down.sql"));
  step("after down: the database matches the schema before 0061 exactly", diff(beforeSchema));
  step("after down: the settings row and the industry are still there", expectOne("interested_leads_settings", "`id`='default' AND `mode`='review_first'"));
  step("after down: the industry is still there", expectOne("followup_industries", "`id`='mig-ind-1'"));
  step("up again: migration.sql runs", sqlFile("migration.sql"));
  step("after up again: the database matches prisma/schema.prisma exactly", diff(schema));
  step("after up again: the safe defaults again", expectOne("interested_leads_settings", SAFE_DEFAULTS));
  step("after up again: the industry's auto-send is OFF", expectOne("followup_industries", "`id`='mig-ind-1' AND `autoSend`=0"));
} catch {
  failed = true;
} finally {
  const dropped = sql(`DROP DATABASE IF EXISTS \`${name}\`;`);
  console.log(dropped.status === 0 ? `Dropped ${name}.` : `Could not drop ${name}: drop it by hand.`);
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
