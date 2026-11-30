import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { voiceTuningPreset } from "@dispatch/shared";

// AI Agents over HTTP: roles, language scoping, knowledge upload / review, isolation between agents,
// compile + publish through the (fake) voice backend, and calling through the normal AI call run (stubbed:
// no queue, no Redis, no phone call). In-memory Prisma: no database.

const root = new URL("../../../", import.meta.url);
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, root)), "utf8");
// The built-in flows exactly as each language's voice backend serves them (unset optional settings as null),
// from the voice backend's contract test (tests/test_flow_catalog_contract.py).
const CATALOGS: Record<string, { language: string; flows: Record<string, Record<string, unknown>> }> = Object.fromEntries(
  ["en", "ta", "hi", "kn"].map((l) => [l, JSON.parse(read(`kagzso-voice-backend-english/tests/fixtures/catalog/${l}.json`))]),
);

/* ------------------------------------------------------------------ in-memory Prisma */
type Row = Record<string, unknown> & { id: string };
const tables: Record<string, Row[]> = {};
let seq = 0;
const T = (name: string) => (tables[name] ??= []);

function matches(row: Row, where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(([k, cond]) => {
    if (cond === undefined) return true;
    const v = row[k];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      const c = cond as { in?: unknown[]; notIn?: unknown[]; not?: unknown };
      if (c.in) return c.in.includes(v);
      if (c.notIn) return !c.notIn.includes(v);
      if ("not" in c) return v !== c.not;
      return true;
    }
    return v === cond;
  });
}

function model(name: string, defaults: () => Record<string, unknown> = () => ({})) {
  const rows = () => T(name);
  const create = ({ data }: { data: Record<string, unknown> }) => {
    const r = { id: `${name}_${++seq}`, createdAt: new Date(Date.now() + seq), updatedAt: new Date(), ...defaults(), ...data } as Row;
    rows().push(r);
    return r;
  };
  return {
    create: async (a: { data: Record<string, unknown> }) => create(a),
    createMany: async ({ data }: { data: Record<string, unknown>[] }) => {
      data.forEach((d) => create({ data: d }));
      return { count: data.length };
    },
    findUnique: async ({ where }: { where: Record<string, unknown> }) => rows().find((r) => matches(r, where)) ?? null,
    findUniqueOrThrow: async ({ where }: { where: Record<string, unknown> }) => rows().find((r) => matches(r, where))!,
    findFirst: async ({ where }: { where?: Record<string, unknown> } = {}) => {
      const found = rows().filter((r) => matches(r, where));
      return found.sort((a, b) => Number(b.version ?? 0) - Number(a.version ?? 0))[0] ?? null;
    },
    findMany: async ({ where }: { where?: Record<string, unknown> } = {}) => rows().filter((r) => matches(r, where)),
    count: async ({ where }: { where?: Record<string, unknown> } = {}) => rows().filter((r) => matches(r, where)).length,
    update: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const r = rows().find((x) => matches(x, where))!;
      Object.assign(r, data, { updatedAt: new Date() });
      return r;
    },
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hit = rows().filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    },
    delete: async ({ where }: { where: Record<string, unknown> }) => {
      const i = rows().findIndex((r) => matches(r, where));
      return rows().splice(i, 1)[0];
    },
    deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
      const keep = rows().filter((r) => !matches(r, where));
      const count = rows().length - keep.length;
      tables[name] = keep;
      return { count };
    },
    aggregate: async ({ where }: { where: Record<string, unknown> }) => ({
      _max: { version: Math.max(0, ...rows().filter((r) => matches(r, where)).map((r) => Number(r.version))) || null },
    }),
    groupBy: async ({ where }: { where: Record<string, unknown> }) => {
      const counts = new Map<unknown, number>();
      rows().filter((r) => matches(r, where)).forEach((r) => counts.set(r.status, (counts.get(r.status) ?? 0) + 1));
      return [...counts].map(([status, n]) => ({ status, _count: { _all: n } }));
    },
  };
}

const callFlow = model("callFlow", () => ({ archivedAt: null }));
const callFlowVersion = model("callFlowVersion", () => ({ publishedAt: null }));
const db = {
  aiAgent: model("aiAgent", () => ({ archivedAt: null, callFlowId: null, publishedHash: null })),
  aiAgentKnowledgeFile: model("aiAgentKnowledgeFile"),
  aiAgentKnowledgeItem: model("aiAgentKnowledgeItem", () => ({ status: "DRAFT", always: false, decidedAt: null, decidedByEmail: null })),
  aiIndustry: model("aiIndustry", () => ({ archivedAt: null })),
  aiCallCustomer: model("aiCallCustomer", () => ({ deletedAt: null })),
  setting: {
    ...model("setting"),
    upsert: async ({ where, create, update }: { where: { key: string }; create: { key: string; value: unknown }; update: { value: unknown } }) => {
      const hit = T("setting").find((s) => s.key === where.key);
      if (hit) return Object.assign(hit, update);
      T("setting").push(create as unknown as Row);
      return create;
    },
  },
  aiBusinessCategory: {
    ...model("aiBusinessCategory", () => ({ archivedAt: null })),
    findMany: async () => T("aiBusinessCategory").map((c) => ({ ...c, industries: T("aiIndustry").filter((i) => i.categoryId === c.id) })),
  },
  callFlow: {
    ...callFlow,
    // The agent's first publish creates the flow with its draft v1 (nested create).
    create: async ({ data }: { data: Record<string, unknown> & { versions: { create: Record<string, unknown> } } }) => {
      const { versions, ...flow } = data;
      const f = await callFlow.create({ data: flow });
      const v = await callFlowVersion.create({ data: { ...versions.create, flowId: f.id } });
      return { ...f, versions: [v] };
    },
    // The Voice Call Flows list includes each flow's versions.
    findMany: async ({ where }: { where?: Record<string, unknown> } = {}) =>
      T("callFlow")
        .filter((r) => matches(r, where))
        .map((f) => ({ ...f, versions: T("callFlowVersion").filter((v) => v.flowId === f.id) })),
  },
  callFlowVersion,
};
vi.mock("../src/prisma.js", () => ({
  prisma: {
    ...db,
    $transaction: (arg: unknown) => (typeof arg === "function" ? (arg as (t: typeof db) => unknown)(db) : Promise.all(arg as Promise<unknown>[])),
  },
}));

// The normal AI call run is stubbed: the test checks what the agent asks it for.
const runCalls: unknown[][] = [];
vi.mock("../src/http/routes/aiCalls.js", async (orig) => ({
  ...(await orig<typeof import("../src/http/routes/aiCalls.js")>()),
  planAndStartAiCallRun: vi.fn(async (...args: unknown[]) => {
    runCalls.push(args);
    return { status: 200, json: { dryRun: true, toCall: 1, skipped: {}, invalidRows: [] } };
  }),
}));

/* ------------------------------------------------------------------ fake voice backend + app */
// The voices each fake backend offers (GET /api/flows/builtin → voices), as app/core/voices.py lists them. Tamil
// as configured: the four female voices, Shubh (male, from Sarvam's docs) and an untagged voice (no gender).
const FEMALE = ["roopa", "ritu", "simran", "ishita"].map((id) => ({ id, name: id[0]!.toUpperCase() + id.slice(1), gender: "female" }));
// Tamil cloned voices first (SARVAM_TTS_VOICE_TA_FEMALE / _MALE_1 / _MALE_2).
const TA_F = "svc-00000000-0000-4000-8000-0000000000a1";
const TA_M1 = "svc-00000000-0000-4000-8000-0000000000b1";
const TA_M2 = "svc-00000000-0000-4000-8000-0000000000b2";
const CLONES = [
  { id: TA_F, name: "Cloned female", gender: "female", cloned: true },
  { id: TA_M1, name: "Cloned male 1", gender: "male", cloned: true },
  { id: TA_M2, name: "Cloned male 2", gender: "male", cloned: true },
];
const FAKE_VOICES: Record<string, { id: string; name: string; gender?: string; language: string }[]> = {
  en: FEMALE.map((v) => ({ ...v, language: "English (India)" })),
  ta: [
    ...CLONES,
    ...FEMALE,
    { id: "shubh", name: "Shubh", gender: "male" },
    { id: "priya", name: "Priya" },
    { id: "vijay_ta_narration", name: "Vijay (Narration)", model: "bulbul:v4-flash", style: "narration" }, // Sarvam: no gender
  ].map((v) => ({ ...v, language: "Tamil (India)" })),
};
let server: Server;
let voice: Server;
let base = "";
const previews: Record<string, unknown>[] = [];
// The rate limits are per user: tests that make many requests act as an admin of their own (adminSub).
let adminSub = "u-ADMIN";
const token = (role: "ADMIN" | "EDITOR") =>
  jwt.sign({ sub: role === "ADMIN" ? adminSub : `u-${role}`, email: `${role.toLowerCase()}@test`, role }, process.env.JWT_ACCESS_SECRET!);
const req = (method: string, path: string, body?: unknown, role: "ADMIN" | "EDITOR" = "ADMIN") =>
  fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token(role)}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const upload = (agentId: string, files: { name: string; text: string | Uint8Array }[], extra: Record<string, string> = {}) => {
  const form = new FormData();
  for (const f of files) form.append("files", new Blob([f.text]), f.name);
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  return fetch(`${base}/api/ai-agents/${agentId}/knowledge/files`, { method: "POST", headers: { Authorization: `Bearer ${token("ADMIN")}` }, body: form });
};

beforeAll(async () => {
  voice = createServer((r, res) => {
    let raw = "";
    r.on("data", (c) => (raw += c));
    r.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      // One fake backend for every language: Tamil / Hindi / Kannada are served under /ta, /hi, /kn.
      const [, lang = "en", path = r.url] = r.url!.match(/^\/(ta|hi|kn)(\/.*)$/) ?? [];
      if (path === "/api/flows/builtin") {
        res.end(JSON.stringify({ ...CATALOGS[lang], voices: FAKE_VOICES[lang] ?? FAKE_VOICES.en, locked_blocks: {}, variables: [], groups: [] }));
      } else if (path === "/api/flows/preview") {
        const body = JSON.parse(raw);
        previews.push({ ...body, backend: lang });
        const bad = JSON.stringify(body.flow).includes("REJECT-ME");
        res.end(JSON.stringify(bad ? { valid: false, errors: ["training.knowledge.0.text: Value error, not allowed"] } : { valid: true, errors: [], greeting: "Hello" }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
  }).listen(0);
  process.env.ENABLE_AI_CALLS = "true";
  process.env.ENABLE_CALL_FLOW_EDITOR = "true";
  process.env.VOICE_BACKEND_URL = `http://127.0.0.1:${(voice.address() as AddressInfo).port}`;
  process.env.VOICE_BACKEND_API_KEY = "voice-key-0123456789";
  for (const l of ["ta", "hi", "kn"]) process.env[`VOICE_BACKEND_URL_${l.toUpperCase()}`] = `${process.env.VOICE_BACKEND_URL}/${l}`;
  const { createApp } = await import("../src/http/app.js");
  server = createApp().listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await new Promise<void>((r) => voice.close(() => r()));
});

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k];
  previews.length = 0;
  runCalls.length = 0;
  T("aiBusinessCategory").push({ id: "cat_h", name: "Healthcare", archivedAt: null });
  T("aiIndustry").push({ id: "ind_h", categoryId: "cat_h", name: "Hospital", discoveryTopics: "Billing\nAppointments", archivedAt: null });
});

const AGENT = {
  name: "ABC Hospital - Thaara",
  objective: "Introduce AI and automation for hospitals.",
  contactName: "Ragul",
  contactGender: "male",
  contactPhone: "+919876543210",
  instructions: "Do not talk about pricing.",
};
async function createAgent(language = "en", agent: Record<string, unknown> = AGENT) {
  const r = await req("POST", "/api/ai-agents", { language, agent });
  expect(r.status).toBe(201);
  return (await r.json()) as { id: string; [k: string]: unknown };
}
const CSV = "Topic,Answer,Question\nBilling,Kagzso automates billing follow-ups.,\nIntegration,It works alongside your software.,Will it replace our software?\nPricing,It costs Rs 25000 per month.,\n";

/* ------------------------------------------------------------------ tests */
describe("agents", () => {
  it("admins create with the defaults; editors can read but not create", async () => {
    const a = await createAgent();
    expect(a).toMatchObject({ language: "en", mode: "autonomous", executiveName: "Thaara", companyName: "Kagzso Technology Services", targetDurationSec: 60, maxDurationSec: 105, unpublishedChanges: true });
    expect((await req("POST", "/api/ai-agents", { language: "en", agent: AGENT }, "EDITOR")).status).toBe(403);
    expect((await req("GET", `/api/ai-agents/${a.id}`, undefined, "EDITOR")).status).toBe(200);
  });

  it("only admins change anything or read the knowledge; editors are stopped at the role gate", async () => {
    const a = await createAgent();
    await upload(a.id, [{ name: "k.csv", text: CSV }]);
    const item = T("aiAgentKnowledgeItem")[0]!.id;
    const file = T("aiAgentKnowledgeFile")[0]!.id;
    const before = JSON.stringify(tables);
    const editorCalls: [string, string, unknown?][] = [
      ["GET", `/api/ai-agents/${a.id}/knowledge`],
      ["PUT", `/api/ai-agents/${a.id}`, { agent: AGENT }],
      ["DELETE", `/api/ai-agents/${a.id}`],
      ["DELETE", `/api/ai-agents/${a.id}/knowledge/files/${file}`],
      ["POST", `/api/ai-agents/${a.id}/knowledge/items`, { kind: "fact", topic: "X", text: "Y", questions: [], always: false }],
      ["PATCH", `/api/ai-agents/${a.id}/knowledge/items/${item}`, { text: "changed" }],
      ["DELETE", `/api/ai-agents/${a.id}/knowledge/items/${item}`],
      ["POST", `/api/ai-agents/${a.id}/knowledge/decide`, { ids: [item], status: "approved" }],
      ["POST", `/api/ai-agents/${a.id}/preview`, {}],
      ["POST", `/api/ai-agents/${a.id}/knowledge-test`, { message: "hi" }],
      ["POST", `/api/ai-agents/${a.id}/publish`, {}],
      ["POST", "/api/ai-agents/library/categories", { name: "X" }],
    ];
    for (const [method, path, body] of editorCalls) {
      expect((await req(method, path, body, "EDITOR")).status, `${method} ${path}`).toBe(403);
    }
    expect(JSON.stringify(tables)).toBe(before);
  });

  it("each language section lists only its own agents (one shared industry library)", async () => {
    const en = await createAgent("en");
    const ta = await createAgent("ta", { ...AGENT, name: "Tamil agent" });
    const list = async (l: string) => ((await (await req("GET", `/api/ai-agents?language=${l}`)).json()) as { id: string }[]).map((x) => x.id);
    expect(await list("en")).toEqual([en.id]);
    expect(await list("ta")).toEqual([ta.id]);
    const lib = (await (await req("GET", "/api/ai-agents/library")).json()) as { name: string; industries: { name: string }[] }[];
    expect(lib[0]).toMatchObject({ name: "Healthcare", industries: [{ name: "Hospital" }] });
  });

  it("validates: a guided agent without a flow, an unknown language", async () => {
    expect((await req("POST", "/api/ai-agents", { language: "en", agent: { name: "g", mode: "guided" } })).status).toBe(400);
    expect((await req("POST", "/api/ai-agents", { language: "xx", agent: AGENT })).status).toBe(400);
  });
});

describe("the retired agent-level business fields", () => {
  const OLD = { categoryId: "cat_h", customCategory: null, industryId: "ind_h", customIndustry: null, businessName: "ABC Mills" };
  const row = (id: string) => T("aiAgent").find((x) => x.id === id)!;
  let n = 0;
  beforeEach(() => void (adminSub = `u-admin-business-${++n}`));
  afterAll(() => void (adminSub = "u-ADMIN"));

  it("what a tab left open still sends is accepted and never stored, unknown ids included", async () => {
    const a = await createAgent("en", { ...AGENT, categoryId: "no_such_category", customIndustry: "Textile mill", businessName: "ABC Mills" });
    for (const k of ["categoryId", "customCategory", "industryId", "customIndustry", "businessName"]) expect(row(a.id)).not.toHaveProperty(k);
  });

  it("saving an old agent keeps what it saved: the form sends none of them and the columns are never written", async () => {
    const a = await createAgent();
    Object.assign(row(a.id), OLD);
    const r = await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, name: "Renamed" } });
    expect(r.status).toBe(200);
    expect(row(a.id)).toMatchObject({ ...OLD, name: "Renamed" });
  });

  it("an old agent with an archived industry still loads, saves and publishes, with no trace of them in its flow", async () => {
    const a = await createAgent();
    Object.assign(row(a.id), OLD);
    T("aiIndustry")[0]!.archivedAt = new Date();
    expect((await req("GET", `/api/ai-agents/${a.id}`)).status).toBe(200);
    expect((await req("GET", "/api/ai-agents?language=en")).status).toBe(200);
    expect((await req("PUT", `/api/ai-agents/${a.id}`, { agent: AGENT })).status).toBe(200);
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    const sent = previews.at(-1)!.flow as { autonomous: { contact_business: boolean } };
    expect(sent.autonomous.contact_business).toBe(true);
    expect(JSON.stringify(sent)).not.toMatch(/ABC Mills|Billing\\nAppointments|\* Appointments/);
  });

  it("they play no part in unpublished changes: changing a saved one is not a change to publish", async () => {
    const a = await createAgent();
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    Object.assign(row(a.id), { ...OLD, businessName: "Somewhere Else" });
    expect(await (await req("GET", `/api/ai-agents/${a.id}`)).json()).toMatchObject({ unpublishedChanges: false });
  });

  it("the preview shows a sample contact's business; none, or a placeholder, shows the prompt without one", async () => {
    const a = await createAgent();
    const sample = async (customerBusiness?: string) => {
      expect((await req("POST", `/api/ai-agents/${a.id}/preview`, { customerBusiness })).status).toBe(200);
      return previews.at(-1)!.sample as Record<string, unknown>;
    };
    expect((await sample(" Sri Lakshmi Textiles ")).customer_business).toBe("Sri Lakshmi Textiles");
    expect(await sample("—")).not.toHaveProperty("customer_business");
    expect(await sample()).not.toHaveProperty("customer_business");
  });
});

describe("knowledge", () => {
  it("upload → Draft items with issues; only clean items can be approved", async () => {
    const a = await createAgent();
    const up = await upload(a.id, [{ name: "kagzso.csv", text: CSV }, { name: "notes.doc", text: "x" }]);
    expect(up.status).toBe(201);
    const { files } = (await up.json()) as { files: { fileName: string; itemCount?: number; error?: string }[] };
    expect(files[0]).toMatchObject({ fileName: "kagzso.csv", itemCount: 3 });
    expect(files[1]!.error).toMatch(/Unsupported/);
    const k = (await (await req("GET", `/api/ai-agents/${a.id}/knowledge`)).json()) as { items: { id: string; topic: string; status: string; issues: string[] }[] };
    expect(k.items.map((i) => [i.topic, i.status, i.issues.length > 0])).toEqual([
      ["Billing", "draft", false],
      ["Integration", "draft", false],
      ["Pricing", "draft", true],
    ]);
    const res = await req("POST", `/api/ai-agents/${a.id}/knowledge/decide`, { ids: k.items.map((i) => i.id), status: "approved" });
    const out = (await res.json()) as { updated: number; refused: { reason: string }[] };
    expect(out.updated).toBe(2);
    expect(out.refused[0]!.reason).toMatch(/price/);
  });

  it("editing an approved item puts it back to Draft and re-checks it", async () => {
    const a = await createAgent();
    await upload(a.id, [{ name: "k.csv", text: CSV }]);
    const id = T("aiAgentKnowledgeItem")[0]!.id;
    await req("POST", `/api/ai-agents/${a.id}/knowledge/decide`, { ids: [id], status: "approved" });
    const r = await req("PATCH", `/api/ai-agents/${a.id}/knowledge/items/${id}`, { text: "Call 98765 43210 for details." });
    expect(await r.json()).toMatchObject({ status: "draft", issues: [expect.stringMatching(/phone number/)] });
  });

  it("isolation: one agent's items can't be read, changed or approved through another agent", async () => {
    const a = await createAgent();
    const b = await createAgent("en", { ...AGENT, name: "Other business" });
    await upload(a.id, [{ name: "k.csv", text: CSV }]);
    const itemOfA = T("aiAgentKnowledgeItem")[0]!.id;
    expect((await req("PATCH", `/api/ai-agents/${b.id}/knowledge/items/${itemOfA}`, { text: "x" })).status).toBe(404);
    expect((await req("DELETE", `/api/ai-agents/${b.id}/knowledge/items/${itemOfA}`)).status).toBe(404);
    const d = (await (await req("POST", `/api/ai-agents/${b.id}/knowledge/decide`, { ids: [itemOfA], status: "approved" })).json()) as { updated: number };
    expect(d.updated).toBe(0);
    expect(((await (await req("GET", `/api/ai-agents/${b.id}/knowledge`)).json()) as { items: unknown[] }).items).toEqual([]);
  });

  it("replacing a file removes its old items (approved ones too) and marks it replaced", async () => {
    const a = await createAgent();
    await upload(a.id, [{ name: "k.csv", text: CSV }]);
    const fileId = T("aiAgentKnowledgeFile")[0]!.id;
    await req("POST", `/api/ai-agents/${a.id}/knowledge/decide`, { ids: [T("aiAgentKnowledgeItem")[0]!.id], status: "approved" });
    await upload(a.id, [{ name: "k2.csv", text: "Topic,Answer\nAppointments,Patients get reminders.\n" }], { replacesFileId: fileId });
    const k = (await (await req("GET", `/api/ai-agents/${a.id}/knowledge`)).json()) as { files: { status: string }[]; items: { topic: string; status: string }[] };
    expect(k.items).toEqual([expect.objectContaining({ topic: "Appointments", status: "draft" })]);
    expect(k.files.map((f) => f.status).sort()).toEqual(["extracted", "replaced"]);
  });

  it("a scanned (image-only) PDF is refused with a clear message, and never replaces good knowledge", async () => {
    const scanned = new Uint8Array(readFileSync(new URL("./fixtures/knowledge/scanned.pdf", import.meta.url)));
    const a = await createAgent();
    await upload(a.id, [{ name: "k.csv", text: CSV }]);
    const fileId = T("aiAgentKnowledgeFile")[0]!.id;
    const itemId = T("aiAgentKnowledgeItem")[0]!.id;
    await req("POST", `/api/ai-agents/${a.id}/knowledge/decide`, { ids: [itemId], status: "approved" });
    const r = await upload(a.id, [{ name: "letter.pdf", text: scanned }], { replacesFileId: fileId });
    const saved = ((await r.json()) as { files: { status: string; error: string; itemCount: number }[] }).files[0]!;
    expect(saved.status).toBe("failed");
    expect(saved.error).toMatch(/no selectable text.*scanned or image-only.*not supported/);
    expect(saved.itemCount).toBe(0);
    const k = (await (await req("GET", `/api/ai-agents/${a.id}/knowledge`)).json()) as { files: { id: string; status: string }[]; items: { id: string; status: string }[] };
    expect(k.files.find((f) => f.id === fileId)?.status).toBe("extracted"); // the old file stays
    expect(k.items.find((i) => i.id === itemId)?.status).toBe("approved"); // and its approved items
  });

  it("upload limits answer with a readable 400 (not a server error)", async () => {
    const a = await createAgent();
    const big = await upload(a.id, [{ name: "big.txt", text: new Uint8Array(10 * 1024 * 1024 + 1) }]);
    expect(big.status).toBe(400);
    expect(((await big.json()) as { error: string }).error).toBe("Each file must be 10 MB or smaller");
    const many = await upload(a.id, Array.from({ length: 11 }, (_, i) => ({ name: `f${i}.txt`, text: "Billing: Kagzso automates billing." })));
    expect(many.status).toBe(400);
    expect(((await many.json()) as { error: string }).error).toMatch(/At most 10 files per upload/);
    expect(T("aiAgentKnowledgeFile")).toEqual([]);
  });

  it("a real text PDF upload becomes draft items with page sources", async () => {
    const pdf = new Uint8Array(readFileSync(new URL("./fixtures/knowledge/multipage.pdf", import.meta.url)));
    const a = await createAgent();
    const saved = ((await (await upload(a.id, [{ name: "guide.pdf", text: pdf }])).json()) as { files: { status: string; itemCount: number }[] }).files[0]!;
    expect(saved).toMatchObject({ status: "extracted", itemCount: 3 });
    const k = (await (await req("GET", `/api/ai-agents/${a.id}/knowledge`)).json()) as { items: { topic: string; status: string; source: string }[] };
    expect(k.items.map((i) => [i.topic, i.source, i.status])).toEqual([
      ["Section 1", "page 1", "draft"], ["Section 2", "page 2", "draft"], ["Section 3", "page 3", "draft"],
    ]);
  });
});

describe("publish and call", () => {
  it("publish: compiled with only this agent's APPROVED knowledge, checked by the voice backend, then live", async () => {
    const a = await createAgent();
    const other = await createAgent("en", { ...AGENT, name: "Other" });
    await upload(a.id, [{ name: "k.csv", text: CSV }]);
    await upload(other.id, [{ name: "o.csv", text: "Topic,Answer\nSecret,Other customer's private note.\n" }]);
    await req("POST", `/api/ai-agents/${other.id}/knowledge/decide`, { ids: T("aiAgentKnowledgeItem").filter((i) => i.agentId === other.id).map((i) => i.id), status: "approved" });
    const billing = T("aiAgentKnowledgeItem").find((i) => i.topic === "Billing")!;
    await req("POST", `/api/ai-agents/${a.id}/knowledge/decide`, { ids: [billing.id], status: "approved" });

    const r = await req("POST", `/api/ai-agents/${a.id}/publish`);
    expect(r.status).toBe(200);
    const out = (await r.json()) as { flowId: string; version: number; agent: { unpublishedChanges: boolean; liveVersion: number } };
    expect(out.version).toBe(1);
    expect(out.agent).toMatchObject({ unpublishedChanges: false, liveVersion: 1 });
    const sent = JSON.stringify(previews.at(-1)!.flow);
    expect(sent).toContain("Kagzso automates billing follow-ups.");
    expect(sent).not.toContain("It works alongside"); // a draft item
    expect(sent).not.toContain("private note"); // another agent's knowledge
    expect(sent).toContain('"autonomous"');
    const flow = T("callFlow").find((f) => f.id === out.flowId)!;
    expect(flow).toMatchObject({ base: "executive", language: "en" });

    // A change to the settings shows as unpublished; publishing again makes v2 of the same flow.
    await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, instructions: "Never discuss competitors." } });
    expect(((await (await req("GET", `/api/ai-agents/${a.id}`)).json()) as { unpublishedChanges: boolean }).unpublishedChanges).toBe(true);
    const again = (await (await req("POST", `/api/ai-agents/${a.id}/publish`)).json()) as { flowId: string; version: number };
    expect(again).toMatchObject({ flowId: out.flowId, version: 2 });
  });

  it("a flow the voice backend rejects is not published", async () => {
    const a = await createAgent("en", { ...AGENT, instructions: "REJECT-ME" });
    const r = await req("POST", `/api/ai-agents/${a.id}/publish`);
    expect(r.status).toBe(400);
    expect(T("callFlowVersion").some((v) => v.status === "PUBLISHED")).toBe(false);
  });

  it("call: needs a published agent; then one row through the normal run, neutral for Not specified", async () => {
    const a = await createAgent("en", { ...AGENT, contactGender: "unspecified" });
    expect((await req("POST", `/api/ai-agents/${a.id}/call`, { dryRun: true }, "EDITOR")).status).toBe(409);
    const { flowId } = (await (await req("POST", `/api/ai-agents/${a.id}/publish`)).json()) as { flowId: string };
    const r = await req("POST", `/api/ai-agents/${a.id}/call`, { dryRun: true }, "EDITOR");
    expect(r.status).toBe(200);
    const [input, user, , opts] = runCalls[0] as [Record<string, unknown>, { email: string }, unknown, { neutralGenderRows: Set<number> }];
    expect(input).toMatchObject({ flowId, language: "en", maxCalls: 1, dryRun: true, rows: [{ phone: "+919876543210", customerName: "Ragul", gender: null }] });
    expect(user.email).toBe("editor@test");
    expect([...opts.neutralGenderRows]).toEqual([0]);
    // Another number and gender for this call only.
    await req("POST", `/api/ai-agents/${a.id}/call`, { phone: "+919811122233", customerName: "Priya", gender: "female", dryRun: true });
    expect(runCalls[1]![0]).toMatchObject({ rows: [{ phone: "+919811122233", customerName: "Priya", gender: "female" }] });
    expect(runCalls[1]![3]).toBeUndefined();
  });

  it("preview: rendered by the voice backend with the agent's contact as the sample", async () => {
    const a = await createAgent("en", { ...AGENT, contactGender: "unspecified" });
    const r = await req("POST", `/api/ai-agents/${a.id}/preview`, {});
    expect(r.status).toBe(200);
    expect(previews.at(-1)!.sample).toEqual({ customer_name: "Ragul", gender: "unknown" });
  });

  it("guided agents call with their picked Call Flow and have nothing to compile", async () => {
    T("callFlow").push({ id: "nila_copy", name: "Nila", base: "nila", language: "en", archivedAt: null });
    T("callFlowVersion").push({ id: "v_n1", flowId: "nila_copy", version: 1, status: "PUBLISHED", definition: {} });
    const g = await createAgent("en", { name: "Guided", mode: "guided", guidedFlowId: "nila_copy", contactPhone: "+919876543210" });
    expect((await req("POST", `/api/ai-agents/${g.id}/publish`)).status).toBe(400);
    await req("POST", `/api/ai-agents/${g.id}/call`, { dryRun: true });
    expect(runCalls[0]![0]).toMatchObject({ flowId: "nila_copy" });
    // A flow of another language can't be picked.
    T("callFlow").push({ id: "ta_flow", name: "Tamil", base: "nila", language: "ta", archivedAt: null });
    expect((await req("POST", "/api/ai-agents", { language: "en", agent: { name: "x", mode: "guided", guidedFlowId: "ta_flow" } })).status).toBe(400);
  });
});

describe("the generated Call Flow is managed by its agent", () => {
  async function published() {
    const a = await createAgent();
    const r = await req("POST", `/api/ai-agents/${a.id}/publish`);
    expect(r.status).toBe(200);
    const { flowId } = (await r.json()) as { flowId: string };
    return { a, flowId };
  }
  const snapshot = () => JSON.stringify([T("callFlow"), T("callFlowVersion")]);

  it("Voice Call Flows can't change it: every write is refused with the reason, nothing changes", async () => {
    const { a, flowId } = await published();
    const definition = T("callFlowVersion").find((v) => v.flowId === flowId)!.definition;
    const before = snapshot();
    const writes: [string, string, unknown?][] = [
      ["PUT", `/api/call-flows/${flowId}/draft`, { definition }],
      ["DELETE", `/api/call-flows/${flowId}/draft`],
      ["POST", `/api/call-flows/${flowId}/publish`],
      ["POST", `/api/call-flows/${flowId}/versions/1/restore`],
      ["DELETE", `/api/call-flows/${flowId}/versions/1`],
      ["POST", `/api/call-flows/${flowId}/archive`],
      ["DELETE", `/api/call-flows/${flowId}`, { confirm: "DELETE" }],
    ];
    for (const [method, path, body] of writes) {
      const r = await req(method, path, body);
      expect(r.status, `${method} ${path}`).toBe(409);
      expect(((await r.json()) as { error: string }).error).toMatch(/generated by the AI Agent "ABC Hospital - Thaara".*Copy this flow/);
    }
    expect(snapshot()).toBe(before);
    // Viewing works and says who manages it (the list too).
    const detail = (await (await req("GET", `/api/call-flows/${flowId}`)).json()) as { managedBy: unknown };
    expect(detail.managedBy).toEqual({ agentId: a.id, agentName: "ABC Hospital - Thaara" });
    const list = (await (await req("GET", "/api/call-flows")).json()) as { items: { id: string; managedBy: unknown }[] };
    // The list also says whether the agent is Autonomous now (the Tamil agent picker, HIDE_TAMIL_CALL_FLOWS).
    expect(list.items.find((f) => f.id === flowId)?.managedBy).toEqual({ agentId: a.id, agentName: "ABC Hospital - Thaara", autonomous: true });
  });

  it("an ordinary flow is not managed; an archived agent's flow becomes an ordinary flow again", async () => {
    const { a, flowId } = await published();
    T("callFlow").push({ id: "plain", name: "Plain", base: "executive", language: "en", archivedAt: null, updatedAt: new Date() });
    expect(((await (await req("GET", "/api/call-flows/plain")).json()) as { managedBy: unknown }).managedBy).toBeNull();
    expect((await req("DELETE", `/api/ai-agents/${a.id}`)).status).toBeLessThan(300);
    expect(((await (await req("GET", `/api/call-flows/${flowId}`)).json()) as { managedBy: unknown }).managedBy).toBeNull();
    expect((await req("POST", `/api/call-flows/${flowId}/archive`)).status).toBe(200);
  });

  it("publishing never silently replaces a draft left on the flow: it asks, then replaces only when confirmed", async () => {
    const { a, flowId } = await published();
    const live = T("callFlowVersion").find((v) => v.flowId === flowId)!;
    // A hand edit saved before generated flows were read-only.
    T("callFlowVersion").push({ ...live, id: "hand", version: 2, status: "DRAFT", publishedAt: null, createdByEmail: "ops@test", definition: { hand: true } });
    const before = snapshot();
    const r = await req("POST", `/api/ai-agents/${a.id}/publish`, {});
    expect(r.status).toBe(409);
    const body = (await r.json()) as { error: string; code: string; details: { draftConflict: { version: number; by: string } } };
    expect(body.code).toBe("draft_conflict");
    expect(body.details.draftConflict).toMatchObject({ version: 2, by: "ops@test" });
    expect(body.error).toMatch(/unpublished draft \(v2, saved by ops@test\).*Copy the flow/);
    expect(snapshot()).toBe(before); // nothing replaced
    const ok = await req("POST", `/api/ai-agents/${a.id}/publish`, { replaceDraft: true });
    expect(ok.status).toBe(200);
    expect(T("callFlowVersion").find((v) => v.id === "hand")!.definition).not.toEqual({ hand: true });
  });

  it("the agent's own publishes never ask (no draft is left behind)", async () => {
    const { a } = await published();
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`, {})).status).toBe(200);
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
  });
});

describe("Voice speed (Settings → AI Voice): each agent's own, followed by its calls", () => {
  let n = 0;
  beforeEach(() => void (adminSub = `u-admin-speed-${++n}`));
  afterAll(() => void (adminSub = "u-ADMIN"));
  const made = async (speed?: number) =>
    (await createAgent("en", { ...AGENT, ...(speed === undefined ? {} : { voiceSpeed: speed }) })) as unknown as { id: string; voiceSpeed: number };
  const get = async (id: string) => (await (await req("GET", `/api/ai-agents/${id}`)).json()) as { voiceSpeed: number; unpublishedChanges: boolean };
  const lastPublished = () => (previews.at(-1)!.flow as { autonomous: { voice_pace: number } }).autonomous.voice_pace;

  it("a new agent starts at the default speed, and a picked speed is kept and shown again", async () => {
    expect((await made()).voiceSpeed).toBe(0.9);
    const a = await made(1.1);
    expect(a.voiceSpeed).toBe(1.1);
    expect((await get(a.id)).voiceSpeed).toBe(1.1);
    expect((await (await req("GET", "/api/ai-agents?language=en")).json() as { id: string; voiceSpeed: number }[]).find((x) => x.id === a.id)?.voiceSpeed).toBe(1.1);
  });

  it("no ai_agents column: the row stays as it was and the speed sits in Settings, one per agent", async () => {
    const a = await made(1.2);
    const other = await made(0.8);
    expect(T("aiAgent").find((r) => r.id === a.id)).not.toHaveProperty("voiceSpeed");
    expect(T("setting").find((s) => s.key === `aiAgentVoiceSpeed:${a.id}`)?.value).toBe(1.2);
    expect((await get(other.id)).voiceSpeed).toBe(0.8);
  });

  it("a new speed reaches calls with the next publish, and shows as unpublished until then", async () => {
    const a = await made(1.1);
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    expect(lastPublished()).toBe(1.1);
    expect((await get(a.id)).unpublishedChanges).toBe(false);
    await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, voiceSpeed: 0.8 } });
    expect(await get(a.id)).toMatchObject({ voiceSpeed: 0.8, unpublishedChanges: true });
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    expect(lastPublished()).toBe(0.8);
    expect((await get(a.id)).unpublishedChanges).toBe(false);
  });

  it("an agent saved before this setting existed reads as the default speed", async () => {
    const a = await made(1.2);
    tables.setting = T("setting").filter((s) => s.key !== `aiAgentVoiceSpeed:${a.id}`);
    expect((await get(a.id)).voiceSpeed).toBe(0.9);
  });

  it("a typed speed is kept and reaches calls exactly, the limits included", async () => {
    for (const speed of [0.5, 1.37, 2]) {
      const a = await made(speed);
      expect((await get(a.id)).voiceSpeed).toBe(speed);
      expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
      expect(lastPublished()).toBe(speed);
    }
  });

  it("refuses a speed outside the limits, and the saved one stays", async () => {
    for (const bad of [0.4, 2.1]) {
      expect((await req("POST", "/api/ai-agents", { language: "en", agent: { ...AGENT, voiceSpeed: bad } })).status).toBe(400);
    }
    const a = await made(1.1);
    expect((await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, voiceSpeed: 3 } })).status).toBe(400);
    expect((await get(a.id)).voiceSpeed).toBe(1.1);
  });
});

describe("Identity opening (2026-11-27): one Tamil agent's own switch, followed by its flow", () => {
  let n = 0;
  beforeEach(() => void (adminSub = `u-admin-identity-${++n}`));
  afterAll(() => void (adminSub = "u-ADMIN"));
  type Got = { identityOpening: boolean; unpublishedChanges: boolean };
  const get = async (id: string) => (await (await req("GET", `/api/ai-agents/${id}`)).json()) as Got;
  const lastFlow = () => previews.at(-1)!.flow as { greeting: { text: string }; autonomous: Record<string, unknown> };

  it("off unless switched on, kept in Settings (no ai_agents column), and only on the agent that switched it", async () => {
    const plain = await createAgent("ta", { ...AGENT, name: "Other Tamil agent" });
    const a = await createAgent("ta", { ...AGENT, identityOpening: true });
    expect(plain.identityOpening).toBe(false);
    expect((await get(a.id)).identityOpening).toBe(true);
    expect(T("aiAgent").find((r) => r.id === a.id)).not.toHaveProperty("identityOpening");
    expect(T("setting").find((s) => s.key === `aiAgentIdentityOpening:${a.id}`)?.value).toBe(true);
    expect(T("setting").some((s) => s.key === `aiAgentIdentityOpening:${plain.id}`)).toBe(false);
  });

  it("its next publish speaks the line word for word; switching it off goes back to the opening as before", async () => {
    const a = await createAgent("ta", { ...AGENT, identityOpening: true });
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    expect(lastFlow().greeting.text).toMatch(/^Hello\. \{\{time_greeting\}\}, \{\{title_to_use\}\}\. .*Am I speaking with \{\{customer_name\}\}, \{\{title_to_use\}\}\?$/);
    expect(lastFlow().autonomous.fixed_greeting).toBe(true);
    expect((await get(a.id)).unpublishedChanges).toBe(false);
    await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, identityOpening: false } });
    expect(await get(a.id)).toMatchObject({ identityOpening: false, unpublishedChanges: true });
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    expect(lastFlow().autonomous).not.toHaveProperty("fixed_greeting");
    expect(lastFlow().greeting.text).not.toContain("Am I speaking with");
  });

  it("a published agent that never had it stays published (its hash is as before)", async () => {
    const a = await createAgent("ta");
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, identityOpening: false } });
    expect((await get(a.id)).unpublishedChanges).toBe(false);
    await req("PUT", `/api/ai-agents/${a.id}`, { agent: AGENT }); // an older client that doesn't send it
    expect(await get(a.id)).toMatchObject({ identityOpening: false, unpublishedChanges: false });
  });

  it("Voicecall Contacts: a Not specified contact is called as unknown (never Male) with this agent only", async () => {
    const on = await createAgent("ta", { ...AGENT, identityOpening: true });
    const off = await createAgent("ta", { ...AGENT, name: "Other Tamil agent" });
    const flowOf = async (id: string) => ((await (await req("POST", `/api/ai-agents/${id}/publish`)).json()) as { flowId: string }).flowId;
    const [onFlow, offFlow] = [await flowOf(on.id), await flowOf(off.id)];
    const contact = (id: string, gender: string, i: number) =>
      ({ id, customerName: "Kumar", gender, followUpDetail: null, phone: `+91987650000${i}`, language: "ta", deletedAt: null }) as Row;
    T("aiCallCustomer").push(contact("cu_m", "male", 1), contact("cu_u", "unspecified", 2), contact("cu_f", "female", 3));
    const call = async (flowId: string) => {
      const r = await req("POST", "/api/ai-call-customers/call", { customerIds: ["cu_m", "cu_u", "cu_f"], mode: "all", flowId, language: "ta" });
      expect(r.status).toBe(200);
      return runCalls.at(-1)!;
    };
    const withIt = await call(onFlow);
    expect((withIt[0] as { rows: { gender: string }[] }).rows.map((r) => r.gender)).toEqual(["male", "unspecified", "female"]);
    expect(withIt[3]).toEqual({ neutralGenderRows: new Set([1]) }); // only the Not specified row
    expect((await call(offFlow))[3]).toBeUndefined(); // another agent: exactly as before
  });

  it("speak only Tamil: its own switch in Settings, published as the pure style; off keeps the hash", async () => {
    const a = await createAgent("ta", { ...AGENT, pureLanguage: true });
    expect(((await (await req("GET", `/api/ai-agents/${a.id}`)).json()) as { pureLanguage: boolean }).pureLanguage).toBe(true);
    expect(T("setting").find((s) => s.key === `aiAgentPureLanguage:${a.id}`)?.value).toBe(true);
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    expect((previews.at(-1)!.flow as { language_style?: string }).language_style).toBe("pure");
    const plain = await createAgent("ta");
    expect((await req("POST", `/api/ai-agents/${plain.id}/publish`)).status).toBe(200);
    expect(previews.at(-1)!.flow).not.toHaveProperty("language_style");
    await req("PUT", `/api/ai-agents/${plain.id}`, { agent: { ...AGENT, pureLanguage: false } });
    expect(((await (await req("GET", `/api/ai-agents/${plain.id}`)).json()) as { unpublishedChanges: boolean }).unpublishedChanges).toBe(false);
    const en = await createAgent("en", { ...AGENT, pureLanguage: true });
    expect(T("setting").some((s) => s.key === `aiAgentPureLanguage:${en.id}`)).toBe(false);
  });

  it("a language without an identity opening never keeps it", async () => {
    const a = await createAgent("hi", { ...AGENT, identityOpening: true });
    expect((await get(a.id)).identityOpening).toBe(false);
    expect(T("setting").some((s) => s.key === `aiAgentIdentityOpening:${a.id}`)).toBe(false);
  });
});

describe("Maximum duration (Call settings): typed by hand, followed by the agent's flow", () => {
  let n = 0;
  beforeEach(() => void (adminSub = `u-admin-max-${++n}`));
  afterAll(() => void (adminSub = "u-ADMIN"));
  const made = async (max: number) =>
    (await createAgent("en", { ...AGENT, targetDurationSec: 45, maxDurationSec: max })) as unknown as { id: string; maxDurationSec: number };
  const get = async (id: string) => (await (await req("GET", `/api/ai-agents/${id}`)).json()) as { maxDurationSec: number; unpublishedChanges: boolean };
  const lastPublished = () => (previews.at(-1)!.flow as { limits: { max_duration_sec: number } }).limits.max_duration_sec;

  it("a typed maximum is kept and published exactly, the limits included", async () => {
    for (const max of [45, 147, 180]) {
      const a = await made(max);
      expect((await get(a.id)).maxDurationSec).toBe(max);
      expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
      expect(lastPublished()).toBe(max);
    }
  });

  it("a new maximum reaches calls with the next publish, and shows as unpublished until then", async () => {
    const a = await made(105);
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, targetDurationSec: 45, maxDurationSec: 180 } });
    expect(await get(a.id)).toMatchObject({ maxDurationSec: 180, unpublishedChanges: true });
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    expect(lastPublished()).toBe(180);
  });

  it("refuses a maximum outside the limits, and the saved one stays", async () => {
    for (const bad of [44, 181, 345]) {
      expect((await req("POST", "/api/ai-agents", { language: "en", agent: { ...AGENT, targetDurationSec: 45, maxDurationSec: bad } })).status).toBe(400);
    }
    const a = await made(147);
    expect((await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, targetDurationSec: 45, maxDurationSec: 345 } })).status).toBe(400);
    expect((await get(a.id)).maxDurationSec).toBe(147);
  });
});

describe("Kannada Autonomous AI calls are paused (until native-speaker review)", () => {
  /** An agent of `language` whose own flow already has a live autonomous version (as after a publish). */
  async function liveAgent(language: string, agent: Record<string, unknown> = AGENT) {
    const a = await createAgent(language, agent);
    const flowId = `flow_${a.id}`;
    T("callFlow").push({ id: flowId, name: "Agent flow", base: "executive", language, archivedAt: null });
    T("callFlowVersion").push({
      id: `v_${a.id}`, flowId, version: 1, status: "PUBLISHED", definition: { language, autonomous: { target_duration_sec: 60, dnc_enforce: true } },
    });
    T("aiAgent").find((r) => r.id === a.id)!.callFlowId = flowId;
    return a;
  }

  it("a Kannada autonomous agent can't call (check or real), with the reason; nothing is planned", async () => {
    const a = await liveAgent("kn");
    for (const body of [{ dryRun: true }, {}]) {
      const r = await req("POST", `/api/ai-agents/${a.id}/call`, body);
      expect(r.status).toBe(409);
      expect(((await r.json()) as { error: string }).error).toMatch(/^Kannada Autonomous AI calls are paused until a native speaker/);
    }
    expect(runCalls).toEqual([]);
  });

  it("Kannada agents can still be created, edited and given knowledge", async () => {
    const a = await createAgent("kn");
    expect((await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, name: "Kannada - edited" } })).status).toBe(200);
    const up = await upload(a.id, [{ name: "k.csv", text: CSV }]);
    expect(up.status).toBe(201);
    expect(T("aiAgentKnowledgeItem").filter((i) => i.agentId === a.id).length).toBeGreaterThan(0);
    const k = await req("POST", `/api/ai-agents/${a.id}/knowledge/decide`, { ids: [T("aiAgentKnowledgeItem")[0]!.id], status: "approved" });
    expect(k.status).toBe(200);
  });

  it("a Tamil autonomous agent calls with its own flow only, even with another Tamil flow published and left on the agent", async () => {
    // "ABC Hospital - Thaara": an ordinary published Tamil Call Flow, and an old Guided pick still saved on the agent.
    T("callFlow").push({ id: "abc_thaara", name: "ABC Hospital - Thaara", base: "executive", language: "ta", archivedAt: null });
    T("callFlowVersion").push({
      id: "v_abc", flowId: "abc_thaara", version: 9, status: "PUBLISHED", publishedAt: new Date(),
      definition: { language: "ta", greeting: { text: "நான் Thaara, ABC Hospital-ல இருந்து" }, voice_id: "anushka", limits: { max_duration_sec: 300 } },
    });
    const a = await liveAgent("ta", { ...AGENT, name: "Kagzso Technology", executiveName: "Kayal", companyName: "Kagzso Technology" });
    T("aiAgent").find((r) => r.id === a.id)!.guidedFlowId = "abc_thaara";
    expect((await req("POST", `/api/ai-agents/${a.id}/call`, { dryRun: true })).status).toBe(200);
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0]![0]).toMatchObject({ flowId: `flow_${a.id}`, language: "ta" });
    expect(JSON.stringify(runCalls[0])).not.toMatch(/abc_thaara|ABC Hospital|anushka/);
  });

  it("English, Tamil and Hindi autonomous agents and Kannada GUIDED agents call as before", async () => {
    for (const language of ["en", "ta", "hi"]) {
      const a = await liveAgent(language);
      expect((await req("POST", `/api/ai-agents/${a.id}/call`, { dryRun: true })).status, language).toBe(200);
    }
    T("callFlow").push({ id: "kn_nila", name: "Kannada Nila", base: "nila", language: "kn", archivedAt: null });
    T("callFlowVersion").push({ id: "v_kn1", flowId: "kn_nila", version: 1, status: "PUBLISHED", definition: { language: "kn" } });
    const g = await createAgent("kn", { name: "Guided kn", mode: "guided", guidedFlowId: "kn_nila", contactPhone: "+919876543210" });
    expect((await req("POST", `/api/ai-agents/${g.id}/call`, { dryRun: true })).status).toBe(200);
    expect(runCalls).toHaveLength(4);
    expect(runCalls[3]![0]).toMatchObject({ flowId: "kn_nila" });
  });
});

describe("Preview and Publish with the built-in flows a real voice backend serves (unset settings as null)", () => {
  let n = 0;
  beforeEach(() => void (adminSub = `u-admin-catalog-${++n}`));
  afterAll(() => void (adminSub = "u-ADMIN"));
  const GREETING = { en: "This is Thaara calling from", ta: "நான் Thaara", hi: "मेरा नाम Thaara", kn: "ನಾನು Thaara" } as const;

  it.each(["en", "ta", "hi", "kn"] as const)("%s: Raagul, male, one approved item - preview and publish succeed", async (lang) => {
    expect(JSON.stringify(CATALOGS[lang]!.flows.executive)).toMatch(/"language_style":null.*"autonomous":null|"autonomous":null.*"language_style":null/);
    const a = await createAgent(lang, { ...AGENT, name: `Thaara ${lang}`, contactName: "Raagul", contactGender: "male" });
    await upload(a.id, [{ name: "k.csv", text: "Topic,Answer,Question\nIntegration,It works alongside your software.,Will it replace our software?\n" }]);
    const item = T("aiAgentKnowledgeItem").find((i) => i.agentId === a.id)!;
    expect((await req("POST", `/api/ai-agents/${a.id}/knowledge/decide`, { ids: [item.id], status: "approved" })).status).toBe(200);

    const preview = await req("POST", `/api/ai-agents/${a.id}/preview`, { customerName: "Raagul", gender: "male" });
    expect(preview.status, await preview.clone().text()).toBe(200);
    const sent = previews.at(-1)! as { backend: string; sample: unknown; flow: Record<string, unknown> & { training: { knowledge: { status: string; topic: string; text: string }[] } } };
    expect(sent.backend).toBe(lang); // asked the agent's own language's voice backend
    expect(sent.sample).toEqual({ customer_name: "Raagul", gender: "male" });
    expect(sent.flow.language).toBe(lang);
    expect(sent.flow).not.toHaveProperty("language_style");
    expect(sent.flow.autonomous).toEqual({ target_duration_sec: 60, dnc_enforce: true, natural_lines: true, voice_pace: 0.9, contact_business: true, instructions_lead: true });
    expect(String((sent.flow.greeting as { text: string }).text)).toContain(GREETING[lang]);
    expect(sent.flow.training.knowledge.map((k) => [k.status, k.topic, k.text])).toEqual([
      ["active", "Integration", "It works alongside your software."],
    ]);

    const pub = await req("POST", `/api/ai-agents/${a.id}/publish`, {});
    expect(pub.status, await pub.clone().text()).toBe(200);
    const { flowId, version } = (await pub.json()) as { flowId: string; version: number };
    expect(version).toBe(1);
    const live = T("callFlowVersion").find((v) => v.flowId === flowId && v.status === "PUBLISHED")!;
    const def = live.definition as Record<string, unknown> & { training: { knowledge: { topic: string }[] } };
    expect(def.language).toBe(lang);
    expect(def.training.knowledge.map((k) => k.topic)).toEqual(["Integration"]);
    expect(T("callFlow").find((f) => f.id === flowId)!.language).toBe(lang);
  });

  it("a built-in that is really invalid is named in the error (field: message)", async () => {
    const { compileAgent } = await import("../src/domain/aiAgents.js");
    const a = await createAgent("ta");
    const row = T("aiAgent").find((r) => r.id === a.id)!;
    const broken = { ...CATALOGS.ta!.flows.executive, language_style: null, autonomous: null, greeting: null };
    await expect(compileAgent(row as never, broken)).rejects.toThrow(
      /^The voice backend's built-in Business executive flow failed validation \(greeting: .+; language_style: .+; autonomous: .+\)$/,
    );
  });
});

describe("Voice Call Flows: New flow from a built-in (unset settings as null)", () => {
  let n = 0;
  beforeEach(() => void (adminSub = `u-admin-newflow-${++n}`));
  afterAll(() => void (adminSub = "u-ADMIN"));
  it.each(["en", "ta", "hi", "kn"] as const)("%s: every base can be copied into a new draft", async (lang) => {
    for (const b of ["executive", "nila", "followup"] as const) {
      const r = await req("POST", "/api/call-flows", { name: `My ${b} (${lang})`, base: b, language: lang });
      expect(r.status, `${lang} ${b}: ${await r.clone().text()}`).toBe(201);
      const { id } = (await r.json()) as { id: string };
      const draft = T("callFlowVersion").find((v) => v.flowId === id)!;
      expect(draft).toMatchObject({ version: 1, status: "DRAFT" });
      const def = draft.definition as Record<string, unknown>;
      expect(def).toMatchObject({ base: b, language: lang, name: `My ${b} (${lang})` });
      expect(def).not.toHaveProperty("language_style");
      expect(def).not.toHaveProperty("autonomous");
      // The draft is the served built-in with only the unset settings left out (plus its new name).
      const { language_style: _ls, autonomous: _au, ...rest } = CATALOGS[lang]!.flows[b]!;
      expect(def).toEqual({ ...rest, name: `My ${b} (${lang})`, language: lang });
    }
  });
});

describe("AI Voice (Settings → AI Voice): the AI's own voice, independent of the contact's gender", () => {
  let n = 0;
  beforeEach(() => void (adminSub = `u-admin-voice-${++n}`));
  afterAll(() => void (adminSub = "u-ADMIN"));
  type Def = Record<string, unknown> & { voice_id?: string; blocks: { id: string; text?: string }[] };
  const publishLive = async (id: string): Promise<Def> => {
    const r = await req("POST", `/api/ai-agents/${id}/publish`, {});
    expect(r.status, await r.clone().text()).toBe(200);
    const { flowId, version } = (await r.json()) as { flowId: string; version: number };
    return T("callFlowVersion").find((v) => v.flowId === flowId && v.version === version)!.definition as Def;
  };
  const voiceBlock = (def: Def) => def.blocks.find((b) => b.id === "voice_delivery")!.text!;
  const get = async (id: string) => (await (await req("GET", `/api/ai-agents/${id}`)).json()) as Record<string, unknown>;

  it("saves the backend's own id, name, gender and language; reopening returns the same voice", async () => {
    const a = await createAgent("ta", { ...AGENT, voiceId: "ROOPA" });
    const roopa = { voiceId: "roopa", voiceGender: "female", voiceDisplayName: "Roopa", voiceLanguage: "ta" };
    expect(a).toMatchObject(roopa);
    expect(T("aiAgent").find((r) => r.id === a.id)).toMatchObject(roopa);
    expect(await get(a.id)).toMatchObject(roopa);
    // Changed to the male voice, saved, reopened.
    expect((await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, voiceId: "shubh" } })).status).toBe(200);
    expect(await get(a.id)).toMatchObject({ voiceId: "shubh", voiceGender: "male", voiceDisplayName: "Shubh", voiceLanguage: "ta" });
    // A save that leaves voiceId out (as a guided agent's save does) keeps the saved voice.
    expect((await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, instructions: "Be brief." } })).status).toBe(200);
    expect(await get(a.id)).toMatchObject({ voiceId: "shubh", voiceGender: "male", instructions: "Be brief." });
  });

  it.each([
    ["roopa", "female"],
    ["ritu", "female"],
    ["simran", "female"],
    ["ishita", "female"],
    ["shubh", "male"],
    [TA_F, "female"],
    [TA_M1, "male"],
    [TA_M2.toUpperCase().replace("SVC-", "svc-"), "male"],
  ] as const)("Tamil %s (%s): the published flow speaks with that voice", async (picked, gender) => {
    const voiceId = picked.toLowerCase();
    const a = await createAgent("ta", { ...AGENT, voiceId: picked });
    expect(a).toMatchObject({ voiceId, voiceGender: gender });
    const def = await publishLive(a.id);
    expect(def.voice_id).toBe(voiceId);
    expect(voiceBlock(def)).toContain(`Your voice is a ${gender} voice.`);
    expect(voiceBlock(def)).toContain("never by the voice's gender");
  });

  it.each([
    ["male", "roopa", "female"],
    ["female", "shubh", "male"],
  ] as const)("a %s contact with the %s (%s) voice: still addressed by the contact's gender", async (contactGender, voiceId, voiceGender) => {
    const a = await createAgent("ta", { ...AGENT, contactGender, voiceId });
    expect(a).toMatchObject({ contactGender, voiceGender });
    expect((await req("POST", `/api/ai-agents/${a.id}/preview`, {})).status).toBe(200);
    const sent = previews.at(-1) as { sample: { gender: string }; flow: { voice_id: string; greeting: { text: string } } };
    expect(sent.sample.gender).toBe(contactGender); // sir / madam come from the contact, not the voice
    expect(sent.flow.voice_id).toBe(voiceId);
    expect(sent.flow.greeting.text).toContain("{{title}}");
  });

  it("only voices the backend offers WITH a gender can be picked (never a typed or guessed one)", async () => {
    const notOffered = await req("POST", "/api/ai-agents", { language: "ta", agent: { ...AGENT, voiceId: "kavya" } });
    expect(notOffered.status).toBe(400);
    expect(((await notOffered.json()) as { error: string }).error).toMatch(/"kavya" is not offered by the Tamil voice backend/);
    const untagged = await req("POST", "/api/ai-agents", { language: "ta", agent: { ...AGENT, voiceId: "priya" } });
    expect(untagged.status).toBe(400);
    expect(((await untagged.json()) as { error: string }).error).toMatch(/Priya has no gender/);
    expect((await req("POST", "/api/ai-agents", { language: "ta", agent: { ...AGENT, voiceId: "bad id!" } })).status).toBe(400);
    expect((await req("POST", "/api/ai-agents", { language: "en", agent: { ...AGENT, voiceId: "shubh" } })).status).toBe(400); // not offered in English
    expect(T("aiAgent")).toHaveLength(0);
  });

  it("a Bulbul v4 Flash voice (Sarvam states no gender) can be picked: saved with no gender, published with its exact id", async () => {
    const a = await createAgent("ta", { ...AGENT, voiceId: "vijay_ta_narration" });
    expect(a).toMatchObject({ voiceId: "vijay_ta_narration", voiceGender: null, voiceDisplayName: "Vijay (Narration)" });
    const def = await publishLive(a.id);
    expect(def.voice_id).toBe("vijay_ta_narration");
    expect(voiceBlock(def)).not.toContain("Your voice is a"); // no gender claimed for it
  });

  it("an agent without a voice compiles and hashes exactly as before; the Tamil Roopa default then shows as unpublished", async () => {
    const { VOICE_DELIVERY_BLOCK } = await import("../src/domain/aiAgentCompile.js");
    const a = await createAgent("ta");
    expect(a).toMatchObject({ voiceId: null, voiceGender: null, voiceDisplayName: null, voiceLanguage: null });
    const def = await publishLive(a.id);
    // The built-in's own voice (null = the backend's default voice), exactly as before.
    expect(def.voice_id ?? null).toBe(CATALOGS.ta!.flows.executive!.voice_id ?? null);
    expect(voiceBlock(def)).toBe(VOICE_DELIVERY_BLOCK);
    expect((await get(a.id)).unpublishedChanges).toBe(false);
    // Migration 0032 gives an existing Tamil agent Roopa: "unpublished changes" until an admin publishes again.
    Object.assign(T("aiAgent").find((r) => r.id === a.id)!, { voiceId: "roopa", voiceGender: "female", voiceDisplayName: "Roopa", voiceLanguage: "ta" });
    expect((await get(a.id)).unpublishedChanges).toBe(true);
    expect((await publishLive(a.id)).voice_id).toBe("roopa");
    expect((await get(a.id)).unpublishedChanges).toBe(false);
  });

  it("a saved voice the backend no longer offers is reported (409), never silently replaced; nothing is published", async () => {
    const a = await createAgent("ta", { ...AGENT, voiceId: "ritu" });
    Object.assign(T("aiAgent").find((r) => r.id === a.id)!, { voiceId: "kavya", voiceDisplayName: "Kavya" });
    for (const path of ["publish", "preview"]) {
      const r = await req("POST", `/api/ai-agents/${a.id}/${path}`, {});
      expect(r.status).toBe(409);
      expect(((await r.json()) as { error: string }).error).toMatch(/Kavya \(kavya\) is no longer offered by the Tamil voice backend/);
    }
    expect(T("callFlowVersion")).toHaveLength(0);
  });
});

describe("Reply speed (Settings → AI Voice): a Tamil agent's own, read when a call is dialled", () => {
  let n = 0;
  beforeEach(() => void (adminSub = `u-admin-reply-${++n}`));
  afterAll(() => void (adminSub = "u-ADMIN"));
  const FAST = voiceTuningPreset("fast");
  const PATIENT = voiceTuningPreset("patient");
  const MANUAL = { ...voiceTuningPreset("balanced"), preset: "custom" as const, finishedSilenceMs: 500, endOfSpeechSilenceMs: 1000, hardCapMs: 1800 };
  const key = (id: string) => `aiAgentReplySpeed:${id}`;
  const saved = (id: string) => T("setting").find((s) => s.key === key(id));
  const get = async (id: string) => (await (await req("GET", `/api/ai-agents/${id}`)).json()) as { replySpeed: unknown; unpublishedChanges: boolean };
  const put = async (id: string, replySpeed: unknown) => (await req("PUT", `/api/ai-agents/${id}`, { agent: { ...AGENT, replySpeed } })).status;

  it("a new or untouched agent has none and nothing is saved, so it follows Settings", async () => {
    const a = await createAgent("ta");
    expect(a.replySpeed).toBeNull();
    expect(saved(a.id)).toBeUndefined();
    expect((await req("PUT", `/api/ai-agents/${a.id}`, { agent: AGENT })).status).toBe(200); // an older form, without the field
    expect((await get(a.id)).replySpeed).toBeNull();
    expect(saved(a.id)).toBeUndefined();
  });

  it("a picked speed is kept and shown again, one per agent, and Use Settings removes it", async () => {
    const a = await createAgent("ta", { ...AGENT, replySpeed: FAST });
    const other = await createAgent("ta");
    expect(a.replySpeed).toEqual(FAST);
    expect(saved(a.id)?.value).toEqual(FAST);
    expect((await get(other.id)).replySpeed).toBeNull();
    expect(((await (await req("GET", "/api/ai-agents?language=ta")).json()) as { id: string; replySpeed: unknown }[]).find((x) => x.id === a.id)?.replySpeed).toEqual(FAST);
    expect(await put(a.id, PATIENT)).toBe(200);
    expect((await get(a.id)).replySpeed).toEqual(PATIENT);
    expect(await put(a.id, null)).toBe(200);
    expect((await get(a.id)).replySpeed).toBeNull();
    expect(saved(a.id)).toBeUndefined();
    expect(T("aiAgent").find((r) => r.id === a.id)).not.toHaveProperty("replySpeed");
  });

  it("Manual waits are kept as typed and shown again", async () => {
    const a = await createAgent("ta", { ...AGENT, replySpeed: MANUAL });
    expect(a.replySpeed).toEqual(MANUAL);
    expect((await get(a.id)).replySpeed).toEqual(MANUAL);
    const changed = { ...MANUAL, extraWaitIfIncompleteMs: 0, hardCapMs: 0 }; // 0 = no cap
    expect(await put(a.id, changed)).toBe(200);
    expect((await get(a.id)).replySpeed).toEqual(changed);
  });

  it("a bare preset name, as the first version of the form sent it, is saved as that preset", async () => {
    const a = await createAgent("ta", { ...AGENT, replySpeed: "fast" });
    expect(a.replySpeed).toEqual(FAST);
    expect(saved(a.id)?.value).toEqual(FAST);
  });

  it("needs no publish: a published agent stays published, and nothing reaches its flow", async () => {
    const a = await createAgent("ta");
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    expect((await get(a.id)).unpublishedChanges).toBe(false);
    const flow = JSON.stringify(previews.at(-1)!.flow);
    expect(await put(a.id, MANUAL)).toBe(200);
    expect(await get(a.id)).toMatchObject({ replySpeed: MANUAL, unpublishedChanges: false });
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    expect(JSON.stringify(previews.at(-1)!.flow)).toBe(flow);
    expect(flow).not.toMatch(/reply_?speed|silence_?ms/i);
  });

  it("the agent's flow carries its pick to the dial; any other agent's follows Settings", async () => {
    const { voiceTuningForCall } = await import("../src/domain/aiCallVoiceTuning.js");
    const a = await createAgent("ta", { ...AGENT, replySpeed: MANUAL });
    const b = await createAgent("ta", { ...AGENT, replySpeed: PATIENT });
    const other = await createAgent("ta");
    for (const x of [a, b, other]) expect((await req("POST", `/api/ai-agents/${x.id}/publish`)).status).toBe(200);
    const flowOf = (id: string) => T("aiAgent").find((r) => r.id === id)!.callFlowId as string;
    expect(await voiceTuningForCall("ta", flowOf(a.id))).toMatchObject({ preset: "custom", finished_silence_ms: 500, end_of_speech_silence_ms: 1000, hard_cap_ms: 1800 });
    expect((await voiceTuningForCall("ta", flowOf(b.id)))?.preset).toBe("patient");
    expect((await voiceTuningForCall("ta", flowOf(other.id)))?.preset).toBe("balanced");
  });

  it("an agent in a language without tuning saves none", async () => {
    const a = await createAgent("en", { ...AGENT, replySpeed: MANUAL });
    expect(a.replySpeed).toBeNull();
    expect(saved(a.id)).toBeUndefined();
    expect(await put(a.id, FAST)).toBe(200);
    expect((await get(a.id)).replySpeed).toBeNull();
    expect(saved(a.id)).toBeUndefined();
  });

  it.each([
    ["an unknown preset", "turbo"],
    ["a number", 1.2],
    ["a preset without its values", { preset: "fast" }],
    ["a wait out of range", { ...MANUAL, endOfSpeechSilenceMs: 100 }],
    ["a cap below the end-of-speech wait", { ...MANUAL, hardCapMs: 900 }],
    ["a finished-sentence wait above the end-of-speech wait", { ...MANUAL, finishedSilenceMs: 1200 }],
    ["a fraction", { ...MANUAL, endOfSpeechSilenceMs: 950.5 }],
    ["an extra field", { ...MANUAL, speed: 2 }],
  ])("%s is refused and the saved speed stays", async (_what, bad) => {
    expect((await req("POST", "/api/ai-agents", { language: "ta", agent: { ...AGENT, replySpeed: bad } })).status).toBe(400);
    const a = await createAgent("ta", { ...AGENT, replySpeed: MANUAL });
    expect(await put(a.id, bad)).toBe(400);
    expect((await get(a.id)).replySpeed).toEqual(MANUAL);
  });
});

describe("Tamil agent fixed lines (callLines, 2026-11-28): saved on the agent, published with its flow", () => {
  let n = 0;
  beforeEach(() => void (adminSub = `u-admin-lines-${++n}`));
  afterAll(() => void (adminSub = "u-ADMIN"));
  type Got = { callLines: Record<string, string>; unpublishedChanges: boolean };
  const get = async (id: string) => (await (await req("GET", `/api/ai-agents/${id}`)).json()) as Got;
  const lastFlow = () => previews.at(-1)!.flow as { autonomous: Record<string, unknown> };
  const DNC = "மன்னிக்கவும், இனிமேல் அழைக்க மாட்டோம்.";
  const SILENT = "நான் பேசுறது கேக்குதா?";

  it("only the typed lines are kept, in Settings (no ai_agents column), and published as autonomous.lines", async () => {
    const a = await createAgent("ta", { ...AGENT, callLines: { dncReply: `  ${DNC} `, silenceReprompt: SILENT, silenceClosing: "   ", unheard: "" } });
    expect((await get(a.id)).callLines).toEqual({ dncReply: DNC, silenceReprompt: SILENT });
    expect(T("setting").find((s) => s.key === `aiAgentCallLines:${a.id}`)?.value).toEqual({ dncReply: DNC, silenceReprompt: SILENT });
    expect(T("aiAgent").find((r) => r.id === a.id)).not.toHaveProperty("callLines");
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    expect(lastFlow().autonomous.lines).toEqual({ dnc: DNC, silence_reprompt: SILENT });
    expect((await get(a.id)).unpublishedChanges).toBe(false);
    // A changed line is a change to publish.
    await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, callLines: { dncReply: DNC } } });
    expect(await get(a.id)).toMatchObject({ callLines: { dncReply: DNC }, unpublishedChanges: true });
  });

  it("empty fields: nothing stored, no lines in the flow (the voice backend's defaults speak), the hash as before", async () => {
    const a = await createAgent("ta");
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    expect(lastFlow().autonomous).not.toHaveProperty("lines");
    await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, callLines: { dncReply: "", silenceReprompt: " " } } });
    expect(await get(a.id)).toMatchObject({ callLines: {}, unpublishedChanges: false });
    expect(T("setting").some((s) => s.key === `aiAgentCallLines:${a.id}`)).toBe(false);
    // Clearing typed lines removes them.
    const b = await createAgent("ta", { ...AGENT, callLines: { unheard: "திரும்ப சொல்லுங்க." } });
    await req("PUT", `/api/ai-agents/${b.id}`, { agent: { ...AGENT, callLines: { unheard: "" } } });
    expect(T("setting").some((s) => s.key === `aiAgentCallLines:${b.id}`)).toBe(false);
    // An older client that leaves the field out keeps what is saved.
    const c = await createAgent("ta", { ...AGENT, callLines: { unheard: "திரும்ப சொல்லுங்க." } });
    await req("PUT", `/api/ai-agents/${c.id}`, { agent: AGENT });
    expect((await get(c.id)).callLines).toEqual({ unheard: "திரும்ப சொல்லுங்க." });
  });

  it.each([
    ["English letters only", "Sorry, we will not call again.", "Write it in Tamil script"],
    ["two sentences", "மன்னிக்கவும். இனி அழைக்க மாட்டோம்.", "One sentence only"],
    ["over 150 characters", "அ".repeat(151), "At most 150 characters"],
    ["a variable", "வணக்கம் {{customer_name}}.", "No {{ }} or [[ ]] markers"],
  ])("refuses %s, and the saved lines stay", async (_what, line, message) => {
    const a = await createAgent("ta", { ...AGENT, callLines: { dncReply: DNC } });
    const r = await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, callLines: { silenceClosing: line } } });
    expect(r.status).toBe(400);
    expect(JSON.stringify(await r.json())).toContain(message);
    expect((await get(a.id)).callLines).toEqual({ dncReply: DNC });
  });

  it.each(["hi", "kn"])("%s: no such fields - lines sent anyway are not kept or published", async (language) => {
    const a = await createAgent(language, { ...AGENT, callLines: { dncReply: DNC } });
    expect((await get(a.id)).callLines).toEqual({});
    expect(T("setting").some((s) => s.key === `aiAgentCallLines:${a.id}`)).toBe(false);
    if (language !== "kn") {
      expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
      expect(lastFlow().autonomous).not.toHaveProperty("lines");
    }
  });
});

describe("Identity opening text (identityText, 2026-11-28): the greeting and identity question on the agent", () => {
  let n = 0;
  beforeEach(() => void (adminSub = `u-admin-idtext-${++n}`));
  afterAll(() => void (adminSub = "u-ADMIN"));
  type Got = { identityText: Record<string, string>; identityOpening: boolean; unpublishedChanges: boolean };
  const get = async (id: string) => (await (await req("GET", `/api/ai-agents/${id}`)).json()) as Got;
  const lastFlow = () => previews.at(-1)!.flow as { greeting: { text: string }; autonomous: Record<string, unknown> };
  const GREETING = "வணக்கம். {{time_greeting}}, {{title_to_use}}. நான் {agent}, {company}-ல இருந்து.";
  const QUESTION = "நான் {{customer_name}} கிட்ட பேசுறேனா?";

  it("only typed parts are kept, in Settings (no ai_agents column), and published as the greeting", async () => {
    const a = await createAgent("ta", { ...AGENT, identityOpening: true, identityText: { greeting: ` ${GREETING} `, question: "  " } });
    expect((await get(a.id)).identityText).toEqual({ greeting: GREETING });
    expect(T("setting").find((s) => s.key === `aiAgentIdentityText:${a.id}`)?.value).toEqual({ greeting: GREETING });
    expect(T("aiAgent").find((r) => r.id === a.id)).not.toHaveProperty("identityText");
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    expect(lastFlow().greeting.text.endsWith("-ல இருந்து. Am I speaking with {{customer_name}}, {{title_to_use}}?")).toBe(true);
    expect(lastFlow().autonomous.fixed_greeting).toBe(true);
    expect((await get(a.id)).unpublishedChanges).toBe(false);
    // A changed part is a change to publish.
    await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, identityOpening: true, identityText: { greeting: GREETING, question: QUESTION } } });
    expect(await get(a.id)).toMatchObject({ identityText: { greeting: GREETING, question: QUESTION }, unpublishedChanges: true });
  });

  it("hashed only when typed and the opening is on: empty, or typed with it off, leaves a published agent published", async () => {
    const a = await createAgent("ta", { ...AGENT, identityOpening: true });
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, identityOpening: true, identityText: { greeting: "", question: " " } } });
    expect(await get(a.id)).toMatchObject({ identityText: {}, unpublishedChanges: false });
    expect(T("setting").some((s) => s.key === `aiAgentIdentityText:${a.id}`)).toBe(false);
    const off = await createAgent("ta");
    expect((await req("POST", `/api/ai-agents/${off.id}/publish`)).status).toBe(200);
    await req("PUT", `/api/ai-agents/${off.id}`, { agent: { ...AGENT, identityText: { question: QUESTION } } });
    expect(await get(off.id)).toMatchObject({ identityText: { question: QUESTION }, identityOpening: false, unpublishedChanges: false });
    // An older client that leaves the field out keeps what is saved.
    await req("PUT", `/api/ai-agents/${off.id}`, { agent: AGENT });
    expect((await get(off.id)).identityText).toEqual({ question: QUESTION });
  });

  it.each([
    ["a question without the name", { question: "Am I speaking with the owner?" }, "Must contain {{customer_name}}"],
    ["an unknown marker", { greeting: "Hello {{phone_number}}." }, "Only {{time_greeting}}"],
    ["a greeting over 300 characters", { greeting: "அ".repeat(301) }, "At most 300 characters"],
  ])("refuses %s, and the saved text stays", async (_what, identityText, message) => {
    const a = await createAgent("ta", { ...AGENT, identityOpening: true, identityText: { question: QUESTION } });
    const r = await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, identityOpening: true, identityText } });
    expect(r.status).toBe(400);
    expect(JSON.stringify(await r.json())).toContain(message);
    expect((await get(a.id)).identityText).toEqual({ question: QUESTION });
  });

  it.each(["hi", "kn"])("%s: no such fields - text sent anyway is not kept", async (language) => {
    const a = await createAgent(language, { ...AGENT, identityOpening: true, identityText: { question: QUESTION } });
    expect((await get(a.id)).identityText).toEqual({});
    expect(T("setting").some((s) => s.key === `aiAgentIdentityText:${a.id}`)).toBe(false);
  });
});

describe("HIDE_TAMIL_CALL_FLOWS (2026-11-28): Tamil calls use Autonomous AI Agents only", () => {
  let n = 0;
  beforeEach(() => {
    adminSub = `u-admin-hide-${++n}`;
    T("callFlow").push({ id: "ta_script", name: "Tamil script", base: "nila", language: "ta", archivedAt: null });
    T("callFlowVersion").push({ id: "v_ts", flowId: "ta_script", version: 1, status: "PUBLISHED", definition: { language: "ta" } });
  });
  afterAll(() => {
    adminSub = "u-ADMIN";
    delete process.env.HIDE_TAMIL_CALL_FLOWS;
  });
  const hide = (on: boolean) => {
    if (on) process.env.HIDE_TAMIL_CALL_FLOWS = "true";
    else delete process.env.HIDE_TAMIL_CALL_FLOWS;
  };
  const GUIDED = { ...AGENT, name: "Guided ta", mode: "guided", guidedFlowId: "ta_script" };
  const hidden = async () => ((await (await req("GET", "/api/ai-calls/config")).json()) as { hideTamilCallFlows: boolean }).hideTamilCallFlows;

  it("off (default): config says so, and a Tamil Guided agent is created exactly as before", async () => {
    hide(false);
    expect(await hidden()).toBe(false);
    expect((await req("POST", "/api/ai-agents", { language: "ta", agent: GUIDED })).status).toBe(201);
  });

  it("on: no new Tamil Guided agent and no switch to Guided; one that is Guided already keeps saving as Guided", async () => {
    hide(false);
    const existing = await createAgent("ta", GUIDED);
    const autonomous = await createAgent("ta");
    hide(true);
    expect(await hidden()).toBe(true);
    const created = await req("POST", "/api/ai-agents", { language: "ta", agent: GUIDED });
    expect(created.status).toBe(400);
    expect(JSON.stringify(await created.json())).toContain("Guided mode is hidden for Tamil agents");
    expect((await req("PUT", `/api/ai-agents/${autonomous.id}`, { agent: GUIDED })).status).toBe(400);
    expect((await req("PUT", `/api/ai-agents/${existing.id}`, { agent: { ...GUIDED, name: "Renamed" } })).status).toBe(200);
    expect(T("aiAgent").find((r) => r.id === existing.id)!.mode).toBe("GUIDED"); // never converted
    // Other languages: as before.
    T("callFlow").push({ id: "kn_g", name: "Kannada", base: "nila", language: "kn", archivedAt: null });
    T("callFlowVersion").push({ id: "v_kn_g", flowId: "kn_g", version: 1, status: "PUBLISHED", definition: { language: "kn" } });
    expect((await req("POST", "/api/ai-agents", { language: "kn", agent: { ...GUIDED, guidedFlowId: "kn_g" } })).status).toBe(201);
    hide(false);
  });

  it("the run guard: on, a Tamil call takes only a live Autonomous agent's flow; off or another language, any flow", async () => {
    const { tamilAgentOnlyReason } = await import("../src/domain/callFlows.js");
    const a = await createAgent("ta");
    T("aiAgent").find((r) => r.id === a.id)!.callFlowId = "flow_ta_agent";
    hide(false);
    expect(await tamilAgentOnlyReason("ta_script", "ta")).toBeNull();
    hide(true);
    expect(await tamilAgentOnlyReason("flow_ta_agent", "ta")).toBeNull();
    expect(await tamilAgentOnlyReason("ta_script", "ta")).toMatch(/^Tamil calls use a published Autonomous AI Agent only/);
    expect(await tamilAgentOnlyReason(null, "ta")).not.toBeNull();
    expect(await tamilAgentOnlyReason("ta_script", "kn")).toBeNull();
    T("aiAgent").find((r) => r.id === a.id)!.archivedAt = new Date(); // a removed agent's flow is not used either
    expect(await tamilAgentOnlyReason("flow_ta_agent", "ta")).not.toBeNull();
    hide(false);
  });

  it("HIDE_TAMIL_CALL_FLOWS never reaches English", async () => {
    const { tamilAgentOnlyReason } = await import("../src/domain/callFlows.js");
    hide(true);
    expect(await tamilAgentOnlyReason("ta_script", "en")).toBeNull();
    expect(await tamilAgentOnlyReason(null, "en")).toBeNull();
    expect(((await (await req("GET", "/api/ai-calls/config")).json()) as { hideEnglishCallFlows: boolean }).hideEnglishCallFlows).toBe(false);
    hide(false);
  });
});

describe("HIDE_ENGLISH_CALL_FLOWS (2026-11-30): English calls use Autonomous AI Agents only", () => {
  let n = 0;
  beforeEach(() => {
    adminSub = `u-admin-hide-en-${++n}`;
    T("callFlow").push({ id: "en_script", name: "English script", base: "nila", language: "en", archivedAt: null });
    T("callFlowVersion").push({ id: "v_es", flowId: "en_script", version: 1, status: "PUBLISHED", definition: { language: "en" } });
  });
  afterAll(() => {
    adminSub = "u-ADMIN";
    delete process.env.HIDE_ENGLISH_CALL_FLOWS;
  });
  const hide = (on: boolean) => {
    if (on) process.env.HIDE_ENGLISH_CALL_FLOWS = "true";
    else delete process.env.HIDE_ENGLISH_CALL_FLOWS;
  };
  const GUIDED = { ...AGENT, name: "Guided en", mode: "guided", guidedFlowId: "en_script" };
  const config = async () =>
    (await (await req("GET", "/api/ai-calls/config")).json()) as { hideEnglishCallFlows: boolean; hideTamilCallFlows: boolean };

  it("off (default): config says so, and an English Guided agent is created exactly as before", async () => {
    hide(false);
    expect((await config()).hideEnglishCallFlows).toBe(false);
    expect((await req("POST", "/api/ai-agents", { language: "en", agent: GUIDED })).status).toBe(201);
  });

  it("on: no new English Guided agent and no switch to Guided; one that is Guided already keeps saving as Guided", async () => {
    hide(false);
    const existing = await createAgent("en", GUIDED);
    const autonomous = await createAgent("en");
    hide(true);
    expect(await config()).toMatchObject({ hideEnglishCallFlows: true, hideTamilCallFlows: false });
    const created = await req("POST", "/api/ai-agents", { language: "en", agent: GUIDED });
    expect(created.status).toBe(400);
    expect(JSON.stringify(await created.json())).toContain("Guided mode is hidden for English agents");
    expect((await req("PUT", `/api/ai-agents/${autonomous.id}`, { agent: GUIDED })).status).toBe(400);
    expect((await req("PUT", `/api/ai-agents/${existing.id}`, { agent: { ...GUIDED, name: "Renamed" } })).status).toBe(200);
    expect(T("aiAgent").find((r) => r.id === existing.id)!.mode).toBe("GUIDED"); // never converted
    // Tamil: as before (its own switch is off).
    T("callFlow").push({ id: "ta_g", name: "Tamil", base: "nila", language: "ta", archivedAt: null });
    T("callFlowVersion").push({ id: "v_ta_g", flowId: "ta_g", version: 1, status: "PUBLISHED", definition: { language: "ta" } });
    expect((await req("POST", "/api/ai-agents", { language: "ta", agent: { ...GUIDED, guidedFlowId: "ta_g" } })).status).toBe(201);
    hide(false);
  });

  it("the run guard: on, an English call takes only a live Autonomous agent's flow - never a Call Flow or no flow (the default agent)", async () => {
    const { tamilAgentOnlyReason } = await import("../src/domain/callFlows.js");
    const a = await createAgent("en");
    T("aiAgent").find((r) => r.id === a.id)!.callFlowId = "flow_en_agent";
    hide(false);
    expect(await tamilAgentOnlyReason("en_script", "en")).toBeNull();
    expect(await tamilAgentOnlyReason(null, "en")).toBeNull();
    hide(true);
    expect(await tamilAgentOnlyReason("flow_en_agent", "en")).toBeNull();
    expect(await tamilAgentOnlyReason("en_script", "en")).toMatch(/^English calls use a published Autonomous AI Agent only/);
    expect(await tamilAgentOnlyReason(null, "en")).toMatch(/^English calls use a published Autonomous AI Agent only/);
    expect(await tamilAgentOnlyReason("en_script", "ta")).toBeNull(); // Tamil follows its own switch only
    T("aiAgent").find((r) => r.id === a.id)!.archivedAt = new Date();
    expect(await tamilAgentOnlyReason("flow_en_agent", "en")).not.toBeNull();
    hide(false);
  });
});

describe("English agent fixed lines and identity opening (2026-11-30)", () => {
  let n = 0;
  beforeEach(() => void (adminSub = `u-admin-en-lines-${++n}`));
  afterAll(() => void (adminSub = "u-ADMIN"));
  const get = async (id: string) =>
    (await (await req("GET", `/api/ai-agents/${id}`)).json()) as {
      callLines: Record<string, string>;
      identityOpening: boolean;
      identityText: Record<string, string>;
      unpublishedChanges: boolean;
    };
  const lastFlow = () => previews.at(-1)!.flow as { greeting: { text: string }; autonomous: Record<string, unknown> };
  const LINE = "Okay, we will never call you again.";

  it("typed English lines are kept and published; empty ones are left to the voice backend's defaults", async () => {
    const a = await createAgent("en", { ...AGENT, callLines: { dncReply: LINE, unheard: " " } });
    expect((await get(a.id)).callLines).toEqual({ dncReply: LINE });
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    expect(lastFlow().autonomous.lines).toEqual({ dnc: LINE });
  });

  it("an English agent with nothing typed publishes exactly as before (no lines, no fixed greeting)", async () => {
    const a = await createAgent("en");
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    expect(lastFlow().autonomous).not.toHaveProperty("lines");
    expect(lastFlow().autonomous).not.toHaveProperty("fixed_greeting");
    expect(lastFlow().greeting.text).toBe("Hello {{title}}. This is Thaara calling from Kagzso Technology Services.");
  });

  it.each([
    ["Tamil script", "மன்னிக்கவும், இனி அழைக்க மாட்டோம்.", "Write it in English letters"],
    ["two sentences", "Sorry. We won't call again.", "One sentence only"],
    ["over 150 characters", "a".repeat(151), "At most 150 characters"],
    ["a variable", "Hello {{customer_name}}.", "No {{ }} or [[ ]] markers"],
  ])("refuses %s, and the saved lines stay", async (_what, line, message) => {
    const a = await createAgent("en", { ...AGENT, callLines: { dncReply: LINE } });
    const r = await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, callLines: { silenceClosing: line } } });
    expect(r.status).toBe(400);
    expect(JSON.stringify(await r.json())).toContain(message);
    expect((await get(a.id)).callLines).toEqual({ dncReply: LINE });
  });

  it("the identity opening: kept, compiled as the fixed English greeting, own wording too", async () => {
    const a = await createAgent("en", { ...AGENT, identityOpening: true });
    expect((await get(a.id)).identityOpening).toBe(true);
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    expect(lastFlow().autonomous.fixed_greeting).toBe(true);
    expect(lastFlow().greeting.text).toBe(
      "Hello. {{time_greeting}}, {{title_to_use}}. My name is Thaara, calling from Kagzso Technology Services. " +
        "Am I speaking with {{customer_name}}, {{title_to_use}}?",
    );
    const typed = { greeting: "Hi, {{time_greeting}}. I'm {agent} from {company}." };
    await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, identityOpening: true, identityText: typed } });
    expect((await get(a.id)).identityText).toEqual(typed);
    expect((await req("POST", `/api/ai-agents/${a.id}/publish`)).status).toBe(200);
    expect(lastFlow().greeting.text).toBe(
      "Hi, {{time_greeting}}. I'm Thaara from Kagzso Technology Services. Am I speaking with {{customer_name}}, {{title_to_use}}?",
    );
  });
});

describe("Settings → AI agent instructions length (2026-11-29)", () => {
  const LIMIT = "/api/settings/ai-agent-instructions";
  const box = (n: number) => "x".repeat(n);
  const row = (id: string) => T("aiAgent").find((x) => x.id === id)!;
  const config = async () =>
    ((await (await req("GET", "/api/ai-calls/config", undefined, "EDITOR")).json()) as { aiAgentInstructions: Record<string, number> })
      .aiAgentInstructions;
  const setLimit = async (maxChars: unknown) => req("PUT", LIMIT, { maxChars });
  let n = 0;
  beforeEach(() => void (adminSub = `u-admin-limit-${++n}`));
  afterAll(() => void (adminSub = "u-ADMIN"));

  it("no row: the limit is 10,000, with its bounds, for every signed-in user", async () => {
    expect(T("setting")).toEqual([]);
    expect(await config()).toEqual({ max: 10000, min: 1000, ceiling: 13000, default: 10000 });
  });

  it("admins change it; editors get 403 and a request without a login 401; nothing is stored then", async () => {
    expect((await req("PUT", LIMIT, { maxChars: 12000 }, "EDITOR")).status).toBe(403);
    const anonymous = await fetch(base + LIMIT, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ maxChars: 12000 }) });
    expect(anonymous.status).toBe(401);
    expect(T("setting")).toEqual([]);
    const r = await setLimit(12000);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ maxChars: 12000 });
    expect(T("setting")).toMatchObject([{ key: "aiAgentInstructionsMax", value: { maxChars: 12000 } }]);
    expect((await config()).max).toBe(12000);
  });

  it("bounds: 1,000 to 13,000 whole numbers; 999, 13,001 and anything else is refused and changes nothing", async () => {
    for (const bad of [999, 13001, 0, -5, 1500.5, "12000", "abc", null]) {
      const r = await setLimit(bad);
      expect(r.status, String(bad)).toBe(400);
      expect(JSON.stringify(await r.json())).toContain("Enter a whole number from 1,000 to 13,000");
    }
    expect((await req("PUT", LIMIT, {})).status).toBe(400);
    expect((await req("PUT", LIMIT, { maxChars: 12000, extra: 1 })).status).toBe(400);
    expect(T("setting")).toEqual([]);
    for (const ok of [1000, 13000]) {
      expect((await setLimit(ok)).status).toBe(200);
      expect((await config()).max).toBe(ok);
    }
  });

  it("a stored value out of range or unreadable is clamped, or the default", async () => {
    T("setting").push({ id: "s1", key: "aiAgentInstructionsMax", value: { maxChars: 99999 } });
    expect((await config()).max).toBe(13000);
    T("setting")[0]!.value = { maxChars: "lots" };
    expect((await config()).max).toBe(10000);
    T("setting")[0]!.value = "garbage";
    expect((await config()).max).toBe(10000);
  });

  it("saves are checked against the stored value: at the limit saves, one over is refused (create and edit)", async () => {
    expect((await setLimit(12000)).status).toBe(200);
    expect((await req("POST", "/api/ai-agents", { language: "en", agent: { ...AGENT, instructions: box(12000) } })).status).toBe(201);
    const over = await req("POST", "/api/ai-agents", { language: "en", agent: { ...AGENT, instructions: box(12001) } });
    expect(over.status).toBe(400);
    expect(await over.json()).toMatchObject({
      error: "The instructions are 12,001 characters; the limit is 12,000. Shorten them by 1 to save.",
      details: { fieldErrors: { instructions: [expect.stringContaining("the limit is 12,000")] } },
    });
    const a = await createAgent();
    expect((await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, instructions: box(12000) } })).status).toBe(200);
    expect((await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, instructions: box(12001) } })).status).toBe(400);
    expect(row(a.id).instructions).toBe(box(12000));
    // Lowered: the same lengths now follow the new value.
    expect((await setLimit(8000)).status).toBe(200);
    expect((await req("POST", "/api/ai-agents", { language: "en", agent: { ...AGENT, instructions: box(8000) } })).status).toBe(201);
    expect((await req("POST", "/api/ai-agents", { language: "en", agent: { ...AGENT, instructions: box(8001) } })).status).toBe(400);
  });

  it("past the ceiling is refused whatever is stored: 13,001 never saves", async () => {
    T("setting").push({ id: "s1", key: "aiAgentInstructionsMax", value: { maxChars: 99999 } });
    expect((await req("POST", "/api/ai-agents", { language: "en", agent: { ...AGENT, instructions: box(13000) } })).status).toBe(201);
    expect((await req("POST", "/api/ai-agents", { language: "en", agent: { ...AGENT, instructions: box(13001) } })).status).toBe(400);
  });

  it("an agent saved at 10,000, limit lowered to 8,000: opens in full, previews, publishes, saves voice / objective; an instructions change must fit", async () => {
    const long = "நீங்க ஒரு friendly receptionist.\n".repeat(400).slice(0, 10000);
    expect(long).toHaveLength(10000);
    const a = await createAgent("en", { ...AGENT, instructions: long });
    expect((await setLimit(8000)).status).toBe(200);
    // Opens in full.
    const got = (await (await req("GET", `/api/ai-agents/${a.id}`)).json()) as { instructions: string };
    expect(got.instructions).toBe(long);
    // Previews, with every character in the flow it compiles.
    const pre = await req("POST", `/api/ai-agents/${a.id}/preview`, {});
    expect(pre.status).toBe(200);
    const previewed = ((await pre.json()) as { definition: { blocks: { id: string; text?: string }[] } }).definition;
    expect(previewed.blocks.filter((b) => b.id.startsWith("ai_instructions")).map((b) => b.text).join("")).toContain(
      long.split("\n").map((l) => `> ${l}`).join("\n"),
    );
    // Publishes, with every character in the flow.
    const pub = await req("POST", `/api/ai-agents/${a.id}/publish`);
    expect(pub.status).toBe(200);
    const sent = previews.at(-1)!.flow as { blocks: { id: string; text?: string }[] };
    const parts = sent.blocks.filter((b) => b.id.startsWith("ai_instructions")).map((b) => b.text).join("");
    expect(parts).toContain(long.split("\n").map((l) => `> ${l}`).join("\n"));
    // Saves when only the voice and the objective change (instructions identical to the stored text).
    const same = await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, instructions: long, objective: "A new objective.", voiceId: "ritu" } });
    expect(same.status).toBe(200);
    expect(row(a.id)).toMatchObject({ objective: "A new objective.", voiceId: "ritu", instructions: long });
    // Any change to the instructions is checked: still over is refused, within the limit saves.
    expect((await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, instructions: long.slice(0, -1) } })).status).toBe(400);
    expect((await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, instructions: long + "!" } })).status).toBe(400);
    expect(row(a.id).instructions).toBe(long);
    expect((await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, instructions: long.slice(0, 8000) } })).status).toBe(200);
    expect(row(a.id).instructions).toBe(long.slice(0, 8000));
  });

  it("unchanged = the stored text with CRLF read as LF on both sides, nothing trimmed: an added character or trailing space is a change", async () => {
    const crlf = "Ask about clinic appointments.\r\n".repeat(400).slice(0, 10000); // stored with CRLF (an API client)
    const a = await createAgent("en", { ...AGENT, instructions: crlf });
    expect(row(a.id).instructions).toBe(crlf);
    expect((await setLimit(8000)).status).toBe(200);
    const save = (instructions: string, objective = "Changed objective.") =>
      req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, objective, instructions } });
    // CRLF stored, LF submitted (what a browser box sends back): unchanged, so the other change saves.
    const lf = crlf.replace(/\r\n/g, "\n");
    expect(lf.length).toBeLessThan(crlf.length);
    expect(lf.length).toBeGreaterThan(8000);
    expect((await save(lf)).status).toBe(200);
    expect(row(a.id).objective).toBe("Changed objective.");
    // Stored LF now; CRLF submitted: unchanged as well.
    expect((await save(lf.replace(/\n/g, "\r\n"), "Back again.")).status).toBe(200);
    // One added character, or a trailing space / line break: changed, so checked against 8,000 and refused.
    for (const changed of [lf + "x", lf + " ", lf + "\n", " " + lf]) {
      const r = await save(changed, "Should not save.");
      expect(r.status, JSON.stringify(changed.slice(-3))).toBe(400);
      expect(JSON.stringify(await r.json())).toContain("the limit is 8,000");
    }
    expect(row(a.id).objective).toBe("Back again.");
  });

  it("an agent with no instructions saved compares as empty: an empty box always saves", async () => {
    const a = await createAgent("en", { ...AGENT, instructions: "" });
    expect(row(a.id).instructions).toBeNull();
    expect((await setLimit(1000)).status).toBe(200);
    expect((await req("PUT", `/api/ai-agents/${a.id}`, { agent: { ...AGENT, instructions: "" } })).status).toBe(200);
  });

  it.each(["ta", "en", "hi", "kn"] as const)("%s: a 13,000-character box saves and publishes at the maximum", async (language) => {
    expect((await setLimit(13000)).status).toBe(200);
    const instructions = "Ask about their work.\n".repeat(600).slice(0, 13000);
    expect(instructions).toHaveLength(13000);
    const a = await createAgent(language, { ...AGENT, name: `Max ${language}`, instructions });
    const pub = await req("POST", `/api/ai-agents/${a.id}/publish`);
    expect(pub.status).toBe(200);
    const sent = previews.at(-1)! as { backend: string; flow: { blocks: { id: string; text?: string }[] } };
    expect(sent.backend).toBe(language);
    const parts = sent.flow.blocks.filter((b) => b.id.startsWith("ai_instructions"));
    expect(parts.length).toBeGreaterThanOrEqual(2);
    for (const p of parts) expect(p.text!.length).toBeLessThanOrEqual(8000);
  });
});
