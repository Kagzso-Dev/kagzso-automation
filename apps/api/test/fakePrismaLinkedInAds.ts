import { vi } from "vitest";
import { db as automationDb, automation } from "./fakePrismaAutomation.js";

// fakePrismaAutomation.ts plus automation_linkedin_ads_log (migration 0044), without changing that fake:
//   - automationLinkedInAdLog: findFirst, findUnique, create, update, findMany (newest first, skip/take), count
//   - liAdsLog.missing = true: every call fails like a database without migration 0044
// Every other model is fakePrismaAutomation's. Not a test file itself. Use it as:
//
//   vi.mock("../src/prisma.js", async () => ({ prisma: (await import("./fakePrismaLinkedInAds.js")).db }));

type Row = Record<string, any>;

export const liAdsLog = {
  rows: [] as Row[],
  missing: false,
  touched: 0,
  reset() {
    this.rows = [];
    this.missing = false;
    this.touched = 0;
  },
};

const missingTable = () => Object.assign(new Error("The table `automation_linkedin_ads_log` does not exist in the current database."), { code: "P2021" });
let seq = 0;
const guard = <A extends unknown[], R>(fn: (...a: A) => R) =>
  vi.fn(async (...a: A) => {
    liAdsLog.touched++;
    if (liAdsLog.missing) throw missingTable();
    return fn(...a);
  });

const matches = (r: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => r[k] === v);
const find = (where: Row) => liAdsLog.rows.find((r) => matches(r, where));

const automationLinkedInAdLog = {
  findFirst: guard(({ where = {} }: Row = {}) => {
    const hits = liAdsLog.rows.filter((r) => matches(r, where)).sort((a, b) => b.createdAt - a.createdAt);
    return hits[0] ? { ...hits[0] } : null;
  }),
  findUnique: guard(({ where }: Row) => {
    const r = find(where);
    return r ? { ...r } : null;
  }),
  create: guard(({ data }: Row) => {
    if (liAdsLog.rows.some((r) => r.buildId === data.buildId)) throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
    const now = new Date(Date.now() + ++seq);
    const row = {
      id: `li-ad-row-${seq}`,
      objective: null,
      campaignGroupId: null,
      campaignGroupName: null,
      groupCreatedHere: false,
      campaignId: null,
      campaignName: null,
      campaignCreatedHere: false,
      postUrn: null,
      postCreatedHere: false,
      mediaUrn: null,
      format: null,
      creativeId: null,
      dailyBudget: null,
      currency: null,
      endsAt: null,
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
    liAdsLog.rows.push(row);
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
    liAdsLog.rows
      .filter((r) => matches(r, where))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(skip, skip + take)
      .map((r) => ({ ...r })),
  ),
  count: guard(({ where = {} }: Row = {}) => liAdsLog.rows.filter((r) => matches(r, where)).length),
};

export const db = new Proxy({} as Row, {
  get: (_t, p) => (p === "automationLinkedInAdLog" ? automationLinkedInAdLog : (automationDb as Row)[p as string]),
});

export { automation };
