import { describe, expect, it } from "vitest";
import { parseAnalysis } from "../src/domain/interestedLeads/analysis.js";
import {
  fillScope,
  followUpBlocks,
  matchIndustry,
  parseMoney,
  pickCopy,
  placeholderMapProblems,
  renderBody,
  resolvePlaceholders,
  suggestListings,
  type BlockInput,
  type CopyLite,
  type FillContext,
  type IndustryLite,
  type ListingLite,
} from "../src/domain/callFollowups/rules.js";

// Call follow-ups, Phase C — the pure rules, table-driven: the industry match (business name → topic → none), money
// in Indian notation, the listing suggestions, which template copy is pre-selected, filling the placeholders, and ONE
// case per rule that blocks a manual WhatsApp send.

const IND: IndustryLite[] = [
  { id: "i-rest", name: "Restaurant", keywords: ["KOT", "hotel", "biryani"] },
  { id: "i-hosp", name: "Hospital", keywords: ["HMS", "clinic"] },
  { id: "i-re", name: "Real estate", keywords: ["flat", "villa", "2BHK"] },
];

describe("matchIndustry: business name, then topic, then none (never invented)", () => {
  it.each([
    ["business name (keyword)", { business: "Ravi Biryani Point", topic: "HMS" }, "Restaurant", "business"],
    ["business name (industry name)", { business: "City Hospital", topic: null }, "Hospital", "business"],
    ["topic when the business says nothing", { business: "Ravi Enterprises", topic: "KOT" }, "Restaurant", "topic"],
    ["topic, case and punctuation ignored", { business: null, topic: "hms." }, "Hospital", "topic"],
    ["the AI's pick from the list counts in the topic step", { business: null, topic: null, aiField: "Real estate" }, "Real estate", "topic"],
    ["whole words only (\"flats\" is not \"flat\")", { business: "Flatsome Ltd", topic: null }, null, null],
    ["nothing known", { business: "ABC Traders", topic: "pricing" }, null, null],
    ["nothing at all", {}, null, null],
  ])("%s", (_n, input, industry, by) => {
    const m = matchIndustry(input, IND);
    expect(m.industry?.name ?? null).toBe(industry);
    expect(m.matchedBy).toBe(by);
    if (!industry) expect(m.reason).toMatch(/Industry not found.*company template/);
  });

  it("a tie between two industries is not a match (no guess)", () => {
    const m = matchIndustry({ business: "Hotel and Clinic Services" }, IND);
    expect(m.industry).toBeNull();
    expect(m.reason).toMatch(/more than one industry/);
  });

  it("the most keywords wins in a step", () => {
    expect(matchIndustry({ business: "KOT biryani clinic" }, IND).industry?.name).toBe("Restaurant");
  });

  it("an empty industry list never yields an industry", () => {
    expect(matchIndustry({ business: "Hospital", topic: "HMS", aiField: "Hospital" }, []).industry).toBeNull();
  });
});

describe("parseMoney (rupees)", () => {
  it.each([
    ["95L", 9_500_000],
    ["95 lakhs", 9_500_000],
    ["₹95L", 9_500_000],
    ["1.2 Cr", 12_000_000],
    ["1.2 crore", 12_000_000],
    ["50k", 50_000],
    ["₹45,00,000", 4_500_000],
    ["Rs. 4500000", 4_500_000],
    ["around 80 lacs", 8_000_000],
    ["no idea", null],
    ["", null],
    [null, null],
  ])("%j → %j", (raw, want) => expect(parseMoney(raw as string | null)).toBe(want));
});

const L = (id: string, o: Partial<ListingLite>): ListingLite => ({ id, title: id, area: null, location: null, price: null, active: true, ...o });
const LISTINGS = [
  L("adyar-95", { title: "2BHK Adyar", location: "Adyar, Chennai", price: "₹95L" }),
  L("adyar-1.5", { title: "3BHK Adyar", location: "Adyar, Chennai", price: "1.5 Cr" }),
  L("velachery-80", { title: "2BHK Velachery", location: "Velachery, Chennai", price: "80L" }),
  L("omr-60", { title: "1BHK OMR", location: "OMR, Chennai", price: "60L" }),
  L("adyar-off", { title: "2BHK Adyar (sold)", location: "Adyar", price: "90L", active: false }),
];

describe("suggestListings: at most 3, from the location and budget heard", () => {
  it.each([
    ["location only (ties by title)", { location: "Adyar" }, ["adyar-95", "adyar-1.5"]],
    ["location + budget: the place within budget first; far above budget dropped", { location: "Adyar", budget: "1 crore" }, ["adyar-95", "omr-60", "velachery-80"]],
    ["budget only: within it, then ≤ 20 % above", { budget: "85 lakhs" }, ["omr-60", "velachery-80", "adyar-95"]],
    ["at most 3", { location: "Chennai" }, ["omr-60", "adyar-95", "velachery-80"]],
    ["nothing heard → no suggestion", {}, []],
    ["nothing fits → no suggestion", { location: "Mumbai" }, []],
  ])("%s", (_n, hint, want) => {
    const got = suggestListings(LISTINGS, hint);
    expect(got).toEqual(want);
    expect(got.length).toBeLessThanOrEqual(3);
    expect(got).not.toContain("adyar-off"); // inactive never
  });
});

const C = (id: string, o: Partial<CopyLite>): CopyLite => ({
  id,
  name: id,
  kind: "industry",
  industryId: "i-re",
  clientId: null,
  listingId: null,
  language: "ta",
  approvalStatus: "approved",
  usable: true,
  ...o,
});
const COPIES = [
  C("company-ta", { kind: "company", industryId: null }),
  C("re-wide", {}),
  C("re-client", { clientId: "cl-1" }),
  C("re-listing", { clientId: "cl-1", listingId: "li-1" }),
  C("re-en", { language: "en" }),
  C("re-other-client", { clientId: "cl-2" }),
];

describe("pickCopy: copies only; listing > client > industry; company only without an industry", () => {
  it.each([
    ["the picked listing's copy", { industryId: "i-re", clientId: "cl-1", listingId: "li-1", language: "ta" }, COPIES, "re-listing"],
    ["the client's copy", { industryId: "i-re", clientId: "cl-1", listingId: "li-9", language: "ta" }, COPIES, "re-client"],
    ["the whole industry's copy", { industryId: "i-re", clientId: null, listingId: null, language: "ta" }, COPIES, "re-wide"],
    ["the call's language only", { industryId: "i-re", clientId: null, listingId: null, language: "en" }, COPIES, "re-en"],
    ["no industry → a company copy", { industryId: null, clientId: null, listingId: null, language: "ta" }, COPIES, "company-ta"],
    ["industry without a copy → none (never a company copy)", { industryId: "i-rest", clientId: null, listingId: null, language: "ta" }, COPIES, null],
    ["a not-approved copy is never picked", { industryId: "i-re", clientId: null, listingId: null, language: "ta" }, [C("re-wide", { approvalStatus: "not_approved" })], null],
    ["an unusable copy (template changed / header) is never picked", { industryId: "i-re", clientId: null, listingId: null, language: "ta" }, [C("re-wide", { usable: false })], null],
    ["approved before unchecked", { industryId: "i-re", clientId: null, listingId: null, language: "ta" }, [C("b-unchecked", { approvalStatus: "unchecked" }), C("z-approved", {})], "z-approved"],
  ])("%s", (_n, want, copies, id) => expect(pickCopy(copies, want)?.id ?? null).toBe(id));
});

describe("fillScope: an industry copy may use listing / client values filled at send", () => {
  it("industry copy without a fixed listing or client: listing.* and client.* allowed", () => {
    const scope = fillScope({ kind: "industry", industryId: "i-re", clientId: null, listingId: null });
    expect(placeholderMapProblems(["t", "c"], { t: "listing.title", c: "client.name" }, scope)).toEqual([]);
  });
  it("company copy: still no listing, client or industry values (Phase A's rule)", () => {
    const scope = fillScope({ kind: "company", industryId: null, clientId: null, listingId: null });
    expect(placeholderMapProblems(["t"], { t: "listing.title" }, scope)).toEqual([expect.stringMatching(/listing/)]);
    expect(placeholderMapProblems(["i"], { i: "industry.name" }, scope)).toEqual([expect.stringMatching(/company template has no industry/)]);
  });
});

describe("resolvePlaceholders + renderBody", () => {
  const ctx: FillContext = {
    contact: { first_name: "Ravi", business_name: "" },
    listing: { title: "2BHK Adyar", area: "1100 sq ft", location: "Adyar", price: "₹95L", details: null, photoUrls: ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg"] },
    client: { name: "Sea View Homes" },
    industry: { name: "Real estate" },
  };
  const map = { first_name: "contact.first_name", title: "listing.title", photo: "listing.photo_url", client: "client.name", ind: "industry.name" };
  it("fills each from its source; the photo is the listing's FIRST link, as text in the body", () => {
    const r = resolvePlaceholders(["first_name", "title", "photo", "client", "ind"], map, ctx);
    expect(r.missing).toEqual([]);
    expect(r.values).toEqual({ first_name: "Ravi", title: "2BHK Adyar", photo: "https://cdn.example.com/a.jpg", client: "Sea View Homes", ind: "Real estate" });
    expect(renderBody("Hi {{first_name}}, {{title}}: {{ photo }}", r.values)).toBe("Hi Ravi, 2BHK Adyar: https://cdn.example.com/a.jpg");
  });
  it.each([
    ["no listing picked", { ...ctx, listing: null }, ["title", "photo", "business"]],
    ["a listing without photos", { ...ctx, listing: { ...ctx.listing!, photoUrls: [] } }, ["photo", "business"]],
    ["no client", { ...ctx, client: null }, ["client", "business"]],
    ["an empty contact value", ctx, ["business"]],
  ])("missing: %s", (_n, c, missing) => {
    const r = resolvePlaceholders(["first_name", "title", "photo", "client", "ind", "business"], { ...map, business: "contact.business_name" }, c as FillContext);
    expect(r.missing).toEqual(expect.arrayContaining(missing));
    expect(r.missing).toHaveLength(missing.length);
  });
});

/* ------------------------------------------------------------------ one case per block rule */

const OK: BlockInput = {
  modeOff: false,
  notSendable: null,
  consentProblem: null,
  suppressed: null,
  copyName: "Flat details",
  duplicate: false,
  approval: { checked: true, approved: true, detail: "APPROVED" },
  copyProblem: null,
  missing: [],
  window: { open: true, opensAt: null },
  sentToday: 3,
  dailyCap: 50,
};

describe("followUpBlocks: one case per rule, each with a clear reason", () => {
  it("everything fine → no block (send)", () => expect(followUpBlocks(OK)).toEqual([]));

  it.each<[string, Partial<BlockInput>, string, RegExp]>([
    ["mode Off", { modeOff: true }, "mode_off", /Interested leads is Off/],
    ["lead not sendable (sent / tried twice)", { notSendable: "This lead is sent: it can't be sent now." }, "not_sendable", /can't be sent now/],
    ["no consent evidence", { consentProblem: "No consent evidence: tick the transcript line(s)…" }, "no_consent_evidence", /No consent evidence/],
    ["customer said no (can't be overridden)", { consentProblem: "Consent can't be overridden." }, "no_consent_evidence", /can't be overridden/],
    ["suppressed number", { suppressed: "On the Interested leads opt-out list (Opted out)" }, "suppressed", /opt-out list \(Opted out\)\.$/],
    ["no template copy (missing template)", { copyName: null }, "no_template", /No approved template copy/],
    ["same template already sent to the number (any feature)", { duplicate: true }, "duplicate_template", /already received this template \(from this or any other feature\)/],
    ["template not approved at send time", { approval: { checked: true, approved: false, detail: "PENDING" } }, "template_not_approved", /not approved in Meta \(PENDING\)/],
    ["Meta could not be asked", { approval: { checked: false, approved: false, detail: "timeout" } }, "template_not_approved", /could not be asked.*timeout/],
    ["template changed since copied", { copyProblem: "The WhatsApp template changed since “Flat details” was copied: copy it again." }, "template_changed", /changed since/],
    ["placeholder cannot be filled", { missing: ["photo", "title"] }, "placeholder_missing", /No value for \{\{photo\}\}, \{\{title\}\}/],
    ["outside the sending window", { window: { open: false, opensAt: new Date("2026-12-12T03:30:00Z") } }, "outside_window", /Outside the sending hours: next window opens 2026-12-12T03:30:00.000Z/],
    ["daily cap reached", { sentToday: 50 }, "cap_reached", /cap is reached \(50 of 50\)/],
  ])("%s", (_n, over, code, reason) => {
    const blocks = followUpBlocks({ ...OK, ...over });
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.code).toBe(code);
    expect(blocks[0]!.reason).toMatch(reason);
  });

  it("several rules at once: all listed, consent first", () => {
    const blocks = followUpBlocks({ ...OK, consentProblem: "No consent evidence", suppressed: "On a do-not-contact / opt-out list", sentToday: 99 });
    expect(blocks.map((b) => b.code)).toEqual(["no_consent_evidence", "suppressed", "cap_reached"]);
  });
});

/* ------------------------------------------------------------------ the analysis' topic, place and budget */

describe("parseAnalysis: topic, location and budget (Phase C)", () => {
  const base = { interested: true, whatsapp_consent: false, confidence: 0.9, field: null, evidence: "keen", consent_lines: [] };
  it("an answer without them (an older prompt) is still valid: all null", () => {
    expect(parseAnalysis(base, [], "Customer: keen")).toMatchObject({ topic: null, location: null, budget: null });
  });
  it("kept trimmed, on one line and cut to the column's size", () => {
    const a = parseAnalysis({ ...base, topic: "  KOT\n billing  ", location: "Adyar, Chennai", budget: "95 lakhs" }, [], "x");
    expect(a).toMatchObject({ topic: "KOT billing", location: "Adyar, Chennai", budget: "95 lakhs" });
    expect(parseAnalysis({ ...base, topic: "x".repeat(300) }, [], "x").topic).toHaveLength(40);
    expect(parseAnalysis({ ...base, topic: "   " }, [], "x").topic).toBeNull();
  });
  it("a wrong type is an invalid answer (→ Needs review, analysis failed)", () => {
    expect(() => parseAnalysis({ ...base, topic: 42 }, [], "x")).toThrow(/invalid answer \(topic/);
  });
});
