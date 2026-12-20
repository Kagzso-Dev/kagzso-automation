// Run the tests that need a real database (apps/api/test/*.db.test.ts: the stop request of Interested leads, restored
// contacts first) on a THROWAWAY MySQL database, then drop it. For a developer machine with a local MySQL; never point it at production.
//
//   node apps/api/scripts/il-e2e-throwaway-db.mjs        (from the repo root)
//
// It reads the DB_* connection values from the repo-root .env (the same as scripts/prisma.mjs), creates a new database
// named il_e2e_<random> from prisma/schema.prisma (prisma db push), runs those files one after the other against it, and drops the
// database whatever the result. The connection URL is never printed.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { config as loadEnv } from "dotenv";
import { buildDatabaseUrl } from "../../../scripts/db-url.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
loadEnv({ path: path.join(root, ".env") });
delete process.env.DATABASE_URL; // always a new database from the DB_* values, never an existing URL

const name = `il_e2e_${randomBytes(4).toString("hex")}`;
const url = buildDatabaseUrl({ ...process.env, DB_NAME: name });
const bin = (tool) => path.join(root, "node_modules", ".bin", process.platform === "win32" ? `${tool}.cmd` : tool);
const prismaBin = bin("prisma");
const schema = path.join(root, "prisma", "schema.prisma");

function run(cmd, args, opts = {}) {
  const r = spawnSync(`"${cmd}"`, args.map((a) => `"${a}"`), { stdio: "inherit", shell: true, ...opts });
  return r.status ?? 1;
}

console.log(`Throwaway database: ${name}`);
let status = 1;
try {
  status = run(prismaBin, ["db", "push", "--skip-generate", "--schema", schema], { env: { ...process.env, DATABASE_URL: url } });
  if (status !== 0) throw new Error("prisma db push failed");
  status = run(bin("vitest"), ["run", ".db.test.ts", "--no-file-parallelism"], {
    cwd: path.join(root, "apps", "api"),
    env: { ...process.env, IL_E2E_DATABASE_URL: url },
  });
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
} finally {
  const dropped = spawnSync(`"${prismaBin}"`, ["db", "execute", "--stdin", "--schema", `"${schema}"`], {
    input: `DROP DATABASE IF EXISTS \`${name}\`;`,
    stdio: ["pipe", "inherit", "inherit"],
    shell: true,
    env: { ...process.env, DATABASE_URL: url },
  });
  console.log(dropped.status === 0 ? `Dropped ${name}.` : `Could not drop ${name}: drop it by hand.`);
}
process.exit(status);
