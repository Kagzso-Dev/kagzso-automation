import { vi } from "vitest";
import { db as automationDb, automation } from "./fakePrismaAutomation.js";

// fakePrismaAutomation.ts plus automation_google_ads_log (migration 0045), without changing that fake:
//   - automationGoogleAdLog: findFirst, findUnique, create, update, findMany (newest first, skip/take), count
//   - gAdsLog.missing = true: every call fails like a database without migration 0045
// Every other model is fakePrismaAutomation's. Not a test file itself. Use it as:
//
//   vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaGoogleAds.js")).db }));

type Row = Record<string, any>;

export const gAdsLog = {
  rows: [] as Row[],
  missing: false,
  touched: 0,
  reset() {
    this.rows = [];
    this.missing = false;
    this.touched = 0;
  },
};

const missingTable = () => Object.assign(new Error("The table `automation_google_ads_log` does not exist in the current database."), { code: "P2021" });
let seq = 0;
const guard = <A extends unknown[], R>(fn: (...a: A) => R) =>
  vi.fn(async (...a: A) => {
    gAdsLog.touched++;
    if (gAdsLog.missing) throw missingTable();
    return fn(...a);
  });

const matches = (r: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => r[k] === v);
const find = (where: Row) => gAdsLog.rows.find((r) => matches(r, where));

const automationGoogleAdLog = {
  findFirst: guard(({ where = {} }: Row = {}) => {
    const hits = gAdsLog.rows.filter((r) => matches(r, where)).sort((a, b) => b.createdAt - a.createdAt);
    return hits[0] ? { ...hits[0] } : null;
  }),
  findUnique: guard(({ where }: Row) => {
    const r = find(where);
    return r ? { ...r } : null;
  }),
  create: guard(({ data }: Row) => {
    if (gAdsLog.rows.some((r) => r.buildId === data.buildId)) throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
    const now = new Date(Date.now() + ++seq);
    const row = {
      id: `g-ad-row-${seq}`,
      campaignId: null,
      campaignName: null,
      budgetId: null,
      adGroupId: null,
      adId: null,
      keywordCount: 0,
      dailyBudget: null,
      currency: null,
      startDate: null,
      endDate: null,
      failedStep: null,
      errorCode: null,
      errorMessage: null,
      publishedById: null,
      publishedByEmail: null,
      publishedAt: null,
      createdAt: now,
      updatedAt: now,
      ...data,
    };
    gAdsLog.rows.push(row);
    return { ...row };
  }),
  update: guard(({ where, data }: Row) => {
    const r = find(where);
    if (!r) throw Object.assign(new Error("Record to update not found."), { code: "P2025" });
    for (const [k, v] of Object.entries(data)) if (v !== undefined) r[k] = v;
    r.updatedAt = new Date();
    return { ...r };
  }),
  findMany: guard(({ where = {}, skip = 0, take = 50 }: Row = {}) =>
    gAdsLog.rows
      .filter((r) => matches(r, where))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(skip, skip + take)
      .map((r) => ({ ...r })),
  ),
  count: guard(({ where = {} }: Row = {}) => gAdsLog.rows.filter((r) => matches(r, where)).length),
};

export const db = new Proxy({} as Row, {
  get: (_t, p) => (p === "automationGoogleAdLog" ? automationGoogleAdLog : (automationDb as Row)[p as string]),
});

export { automation };
