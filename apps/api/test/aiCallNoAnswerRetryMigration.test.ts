import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Migration 0057_ai_call_no_answer_retry: additive and reversible.
//   up   = three new columns on ai_call_customers with safe defaults, and ONE backfill that touches only the rows whose
//          stage is NO_ANSWER (no_answer_count = 1, last_attempt_at = lastCalledAt); no DROP / RENAME / DELETE
//   down = drops exactly those three columns
//   the Prisma schema maps the same three columns

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (p: string) => readFile(root + p, "utf8");
const statements = (sql: string) =>
  sql
    .split("\n")
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim().replace(/\s+/g, " "))
    .filter(Boolean);
const DIR = "prisma/migrations/0057_ai_call_no_answer_retry";

describe("migration 0057_ai_call_no_answer_retry", () => {
  it("up adds the columns with defaults and backfills only No answer customers", async () => {
    const up = statements(await read(`${DIR}/migration.sql`));
    expect(up).toHaveLength(2);
    expect(up[0]).toBe(
      "ALTER TABLE `ai_call_customers` ADD COLUMN `no_answer_count` INTEGER NOT NULL DEFAULT 0, " +
        "ADD COLUMN `last_attempt_at` DATETIME(3) NULL, ADD COLUMN `no_answer_log_id` VARCHAR(191) NULL",
    );
    expect(up[1]).toBe(
      "UPDATE `ai_call_customers` SET `no_answer_count` = 1, `last_attempt_at` = `lastCalledAt` WHERE `stage` = 'NO_ANSWER'",
    );
    for (const s of up) expect(s).not.toMatch(/\bDROP\b|\bRENAME\b|\bTRUNCATE\b|\bDELETE\b/i);
  });

  it("down drops exactly those three columns", async () => {
    const down = statements(await read(`${DIR}/down.sql`));
    expect(down).toEqual([
      "ALTER TABLE `ai_call_customers` DROP COLUMN `no_answer_count`, DROP COLUMN `last_attempt_at`, DROP COLUMN `no_answer_log_id`",
    ]);
  });

  it("the Prisma schema maps the same columns", async () => {
    const schema = await read("prisma/schema.prisma");
    expect(schema).toMatch(/noAnswerCount\s+Int\s+@default\(0\)\s+@map\("no_answer_count"\)/);
    expect(schema).toMatch(/lastAttemptAt\s+DateTime\?\s+@map\("last_attempt_at"\)/);
    expect(schema).toMatch(/noAnswerLogId\s+String\?\s+@db\.VarChar\(191\)\s+@map\("no_answer_log_id"\)/);
  });
});
