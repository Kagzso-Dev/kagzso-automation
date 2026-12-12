// Interested leads — ONE-TIME clean-up: remove numbers from the opt-out list that a person added when the call only
// showed a plain "no" to WhatsApp. Logic and checks: src/domain/interestedLeads/plainNoCleanup.ts.
//
// Usage (from the repo root, on the server: cd /opt/kagzso-automation first):
//   npx tsx apps/api/scripts/il-remove-plain-no-optouts.ts
//       DRY RUN (default, read only): lists every Opted out row — number masked — with whether it qualifies, why not,
//       and the stop-style words found in the customer's lines of the call (leave those rows out).
//   npx tsx apps/api/scripts/il-remove-plain-no-optouts.ts --apply --as admin@example.com --ids <rowId>,<rowId>
//       Removes ONLY those rows, each checked again right before, through the app's "Remove from opt-out list" (logged
//       with that admin's email, number masked). --as must be an existing ADMIN user. Nothing is restored.
//
// Never prints a full phone number, a secret or a database URL.

import { prisma } from "../src/prisma.js";
import { applyOptOutCleanup, listOptOutCandidates } from "../src/domain/interestedLeads/plainNoCleanup.js";

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}

const yesNo = (v: boolean | null) => (v === null ? "-" : v ? "yes" : "no");

async function main() {
  const apply = process.argv.includes("--apply");
  if (!apply) {
    const rows = await listOptOutCandidates();
    console.log(`DRY RUN — ${rows.length} Opted out row(s). Nothing is changed.\n`);
    console.table(
      rows.map((r) => ({
        rowId: r.rowId,
        number: r.phone,
        added: r.addedAt.toISOString().slice(0, 16).replace("T", " "),
        by: r.addedBy,
        consent: yesNo(r.consent),
        saidNo: yesNo(r.declined),
        stopOnCall: r.stopOnCall ? "yes" : "no",
        optOutAfterMsg: r.optOutAfterSend,
        stopReplies: r.stopReplies,
        transcriptStopWords: r.transcriptStopWords.join(", ") || "-",
        qualifies: r.eligible ? "YES" : "no",
        whyNot: r.why ?? "",
      })),
    );
    const ok = rows.filter((r) => r.eligible);
    console.log(`\n${ok.length} row(s) qualify. Leave out any with transcript stop words you don't want removed, then run:`);
    console.log(`  npx tsx apps/api/scripts/il-remove-plain-no-optouts.ts --apply --as <your admin email> --ids ${ok.map((r) => r.rowId).join(",") || "<rowId>,<rowId>"}`);
    return;
  }

  const email = (arg("--as") ?? "").trim().toLowerCase();
  const ids = (arg("--ids") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!email || !ids.length) throw new Error("--apply needs --as <admin email> and --ids <rowId>,<rowId>");
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, email: true, role: true } });
  if (!user || user.role !== "ADMIN") throw new Error("--as must be the email of an existing ADMIN user");
  const results = await applyOptOutCleanup(ids, { id: user.id, email: user.email });
  console.table(results.map((r) => ({ rowId: r.rowId, number: r.phone ?? "-", result: r.result, why: r.why ?? "" })));
  console.log(`\n${results.filter((r) => r.result === "removed").length} removed, ${results.filter((r) => r.result === "skipped").length} skipped.`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
