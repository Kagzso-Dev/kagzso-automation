import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AI_AGENT_CALL_LINE_DEFAULTS, AI_AGENT_CALL_LINE_KEYS, AI_CALL_LANGUAGES, aiAgentLanguageSupported, type AiAgentView, type AiCallLanguage } from "@dispatch/shared";
import { AiAgentsPage } from "../src/pages/AiAgents";
import { AiAgentForm } from "../src/components/AiAgentForm";
import { ConfirmProvider } from "../src/components/confirm";
import { ToastProvider } from "../src/components/toast";
import { AiCallLanguageProvider } from "../src/lib/aiCallLanguage";

// AI Agents page: the new-agent form starts from the defaults (Thaara, Kagzso Technology Services, Male,
// 1 min target, 1 min 45 s maximum) and creates the agent in the section's language. fetch is stubbed:
// nothing reaches the API, a voice backend or a phone.

const posts: { url: string; body: Record<string, unknown> }[] = [];
const RETIRED = ["categoryId", "customCategory", "industryId", "customIndustry", "businessName"];
let flowItems: unknown[] = [];
let hideTamil = false; // HIDE_TAMIL_CALL_FLOWS as the API reports it
let hideEnglish = false; // HIDE_ENGLISH_CALL_FLOWS as the API reports it
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  posts.length = 0;
  flowItems = [];
  hideTamil = false;
  hideEnglish = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: { method?: string; body?: string } = {}) => {
      if (url === "/api/ai-calls/config") {
        return json({ enabled: true, configured: true, canStart: true, flowEditor: true, hideTamilCallFlows: hideTamil, hideEnglishCallFlows: hideEnglish, languages: [{ code: "ta", name: "Tamil", configured: true, enabled: true }] });
      }
      if (url.startsWith("/api/ai-agents/library")) throw new Error("the form must not load the industry library");
      if (url.startsWith("/api/call-flows")) return json({ items: flowItems });
      if (init.method === "POST" && url === "/api/ai-agents") {
        const body = JSON.parse(init.body ?? "{}");
        posts.push({ url, body });
        return json({ ...body.agent, id: "ag1", language: body.language, callFlowId: null, liveVersion: null, unpublishedChanges: true, knowledge: { draft: 0, approved: 0, rejected: 0, files: 0 } }, 201);
      }
      if (url.startsWith("/api/ai-agents/ag1/knowledge")) return json({ files: [], items: [] });
      if (url.startsWith("/api/ai-agents/ag1")) return json({ ...posts[0]!.body.agent as object, id: "ag1", language: "en", mode: "autonomous", callFlowId: null, liveVersion: null, unpublishedChanges: true, knowledge: { draft: 0, approved: 0, rejected: 0, files: 0 } });
      if (url.startsWith("/api/ai-agents")) return json([]);
      return json({});
    }),
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function page(language: AiCallLanguage = "en") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <ConfirmProvider>
          <AiCallLanguageProvider language={language}>
            <AiAgentsPage />
          </AiCallLanguageProvider>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

/** The input under a label (or a section heading), found by the label's text. */
const field = (label: string) =>
  screen.getAllByText((_, el) => !!el && ["LABEL", "H3"].includes(el.tagName) && (el.textContent ?? "").startsWith(label))[0]!.parentElement!.querySelector(
    "input, select, textarea",
  ) as HTMLInputElement;

/** An agent saved before the Business card went: its old fields are still on the row. */
const oldAgent = (language: AiCallLanguage) => {
  const autonomous = aiAgentLanguageSupported(language);
  return {
    id: "ag9", language, name: "ABC Mills", mode: autonomous ? "autonomous" : "guided", categoryId: "cat_h", customCategory: null, industryId: null,
    customIndustry: "Textile mill", businessName: "ABC Mills", objective: autonomous ? "o" : "", contactName: null, contactGender: "male", contactPhone: null,
    executiveName: "Thaara", companyName: "Kagzso Technology Services", callbackNumber: null, personality: "professional", instructions: "",
    targetDurationSec: 60, maxDurationSec: 105, guidedFlowId: autonomous ? null : "flow1", voiceId: null, callFlowId: null, liveVersion: null, unpublishedChanges: true,
    knowledge: { draft: 0, approved: 0, rejected: 0, files: 0 }, voiceGender: null, voiceDisplayName: null, voiceLanguage: null,
    createdByEmail: null, createdAt: "", updatedAt: "",
  } as unknown as AiAgentView;
};

/** Everything the Business card showed, and everything that opened from it. */
function noBusinessUi() {
  for (const gone of ["Business", "Category", "Industry", "Business / company name"]) expect(screen.queryByText(gone)).toBeNull();
  for (const gone of [/Pick a category/, /Pick an industry/, /AI agent industries/, /discovery topics/i, /Other . Enter manually/, /Enter the business name/]) {
    expect(screen.queryByText(gone)).toBeNull();
  }
  expect(screen.queryByPlaceholderText("e.g. ABC Hospital")).toBeNull();
}

/** Opens an old agent in the form, saves it unchanged, and returns what was sent. */
async function saveOldAgent(language: AiCallLanguage) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const puts: Record<string, unknown>[] = [];
  (fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init: { method?: string; body?: string } = {}) => {
    if (init.method === "PUT") puts.push(JSON.parse(init.body ?? "{}").agent);
    return json({ items: flowItems });
  });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <ConfirmProvider>
          <AiCallLanguageProvider language={language}>
            <AiAgentForm agent={oldAgent(language)} onCreated={() => {}} />
          </AiCallLanguageProvider>
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  expect(field("Agent name").value).toBe("ABC Mills");
  if (aiAgentLanguageSupported(language)) expect(field("Calling objective").value).toBe("o");
  noBusinessUi();
  fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
  await waitFor(() => expect(puts).toHaveLength(1));
  return puts[0]!;
}

describe("AI Agents page", () => {
  it("new agent: defaults, then created in the section's language", async () => {
    page("ta");
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    expect(field("AI executive name").value).toBe("Thaara");
    expect(field("Calling on behalf of").value).toBe("Kagzso Technology Services");
    expect(field("Gender (for Sir / Mam)").value).toBe("unspecified"); // guessed from the name, never Male by default
    expect(screen.getByText("Target duration (1 min)")).toBeTruthy();
    expect(screen.getByText("Maximum duration (1 min 45 s, hard stop)")).toBeTruthy();
    expect(screen.getByText("AI Conversation Instructions")).toBeTruthy();

    const create = screen.getByRole("button", { name: "Create AI agent" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true); // the name and the objective are required
    fireEvent.change(field("Agent name"), { target: { value: "ABC Hospital - Thaara" } });
    fireEvent.change(field("Calling objective"), { target: { value: "Introduce AI and automation." } });
    fireEvent.change(field("Contact person's name"), { target: { value: "Ragul" } });
    fireEvent.change(field("Gender (for Sir / Mam)"), { target: { value: "male" } });
    fireEvent.change(field("AI Conversation Instructions"), { target: { value: "Do not discuss pricing." } });
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.body).toMatchObject({
      language: "ta",
      agent: {
        mode: "autonomous",
        name: "ABC Hospital - Thaara",
        objective: "Introduce AI and automation.",
        contactName: "Ragul",
        contactGender: "male",
        executiveName: "Thaara",
        companyName: "Kagzso Technology Services",
        instructions: "Do not discuss pricing.",
        targetDurationSec: 60,
        maxDurationSec: 105,
      },
    });
    const sent = posts[0]!.body.agent as Record<string, unknown>;
    for (const k of RETIRED) expect(sent).not.toHaveProperty(k);
  });

  it("the form has no Business card: no category, industry or business name, and no reference to the library", async () => {
    page("ta");
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    for (const gone of ["Business", "Category", "Industry", "Business / company name"]) expect(screen.queryByText(gone)).toBeNull();
    expect(screen.queryByText(/AI agent industries/)).toBeNull();
    expect(screen.queryByText(/Other – Enter manually/)).toBeNull();
    expect(field("Calling objective")).toBeTruthy(); // it lived in that card, and it is still required
    expect(console.error).not.toHaveBeenCalled();
  });

  it("identity opening: a Tamil agent's own switch, off by default, with the line it would say; no other language shows it", async () => {
    page("ta");
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    const box = screen.getByRole("checkbox", { name: /Open every call with the fixed identity greeting/ }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(
      screen.getByText(/Hello\. Good morning, Sir\. நான் Thaara, Kagzso Technology Services-ல இருந்து பேசுறேன்\. Am I speaking with Kumar, Sir\?/),
    ).toBeTruthy();
    fireEvent.click(box);
    fireEvent.change(field("Agent name"), { target: { value: "Kayal" } });
    fireEvent.change(field("Calling objective"), { target: { value: "Introduce AI and automation." } });
    const create = screen.getByRole("button", { name: "Create AI agent" }) as HTMLButtonElement;
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect((posts[0]!.body.agent as Record<string, unknown>).identityOpening).toBe(true);
    cleanup();
    page("hi"); // English has its own since 2026-11-30 (see "English agent settings")
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    expect(screen.queryByRole("checkbox", { name: /fixed identity greeting/ })).toBeNull();
  });

  it("identity opening text: Greeting and Identity question appear once it is ticked, blank = the built-in part, sent as typed", async () => {
    page("ta");
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    expect(screen.queryByRole("textbox", { name: "Greeting" })).toBeNull(); // only with the opening on
    fireEvent.click(screen.getByRole("checkbox", { name: /Open every call with the fixed identity greeting/ }));
    const greeting = screen.getByRole("textbox", { name: "Greeting" }) as HTMLInputElement;
    const question = screen.getByRole("textbox", { name: "Identity question" }) as HTMLInputElement;
    expect(greeting.value).toBe("");
    expect(greeting.placeholder).toBe("Hello. {{time_greeting}}, {{title_to_use}}. நான் {agent}, {company}-ல இருந்து பேசுறேன்.");
    expect(question.placeholder).toBe("Am I speaking with {{customer_name}}, {{title_to_use}}?");
    fireEvent.change(question, { target: { value: "Am I speaking with the owner?" } });
    expect(await screen.findByText("Must contain {{customer_name}}")).toBeTruthy();
    fireEvent.change(question, { target: { value: "நான் {{customer_name}} கிட்ட பேசுறேனா?" } });
    // The example line follows what is typed.
    expect(screen.getByText(/நான் Kumar கிட்ட பேசுறேனா\?/)).toBeTruthy();
    fireEvent.change(field("Agent name"), { target: { value: "Kayal" } });
    fireEvent.change(field("Calling objective"), { target: { value: "Introduce AI and automation." } });
    const create = screen.getByRole("button", { name: "Create AI agent" }) as HTMLButtonElement;
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect((posts[0]!.body.agent as Record<string, unknown>).identityText).toEqual({ question: "நான் {{customer_name}} கிட்ட பேசுறேனா?" });
  });

  it("speak only Tamil: a Tamil agent's own switch, off by default and sent when ticked; English has none", async () => {
    page("ta");
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    const box = screen.getByRole("checkbox", { name: /Speak only Tamil/ }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    fireEvent.change(field("Agent name"), { target: { value: "Kayal" } });
    fireEvent.change(field("Calling objective"), { target: { value: "Introduce AI and automation." } });
    const create = screen.getByRole("button", { name: "Create AI agent" }) as HTMLButtonElement;
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect((posts[0]!.body.agent as Record<string, unknown>).pureLanguage).toBe(true);
    cleanup();
    page("en");
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    expect(screen.queryByRole("checkbox", { name: /Speak only/ })).toBeNull();
  });

  it("a NEW Tamil agent is Autonomous only: no Guided (existing Call Flow) button", async () => {
    page("ta");
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    expect(screen.getByRole("button", { name: /Autonomous AI conversation/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Guided \(existing Call Flow\)/ })).toBeNull();
    expect(screen.getByText(/New Tamil agents are Autonomous\. To call with a Call Flow, pick it on the Voicecall Contacts page\./)).toBeTruthy();
  });

  it.each(["en", "hi", "kn"] as const)("a new %s agent still offers both modes", async (language) => {
    page(language);
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    expect(screen.getByRole("button", { name: /Guided \(existing Call Flow\)/ })).toBeTruthy();
    expect(screen.queryByText(/agents are Autonomous\. To call with a Call Flow/)).toBeNull();
  });

  it("an EXISTING Tamil Guided agent stays exactly as it is: Guided shown and selected, saved with its Call Flow", async () => {
    flowItems = [{ id: "flow1", name: "Nila", published: { version: 3 } }];
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const puts: Record<string, unknown>[] = [];
    (fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (url: string, init: { method?: string; body?: string } = {}) => {
      if (init.method === "PUT") puts.push(JSON.parse(init.body ?? "{}").agent);
      return json({ items: flowItems });
    });
    const guided = { ...oldAgent("ta"), mode: "guided", guidedFlowId: "flow1", objective: "" } as unknown as AiAgentView;
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <ConfirmProvider>
            <AiCallLanguageProvider language="ta">
              <AiAgentForm agent={guided} onCreated={() => {}} />
            </AiCallLanguageProvider>
          </ConfirmProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
    const guidedButton = screen.getByRole("button", { name: /Guided \(existing Call Flow\)/ });
    expect(guidedButton.className).toContain("border-accent"); // still the selected mode
    expect(screen.queryByText(/New Tamil agents are Autonomous/)).toBeNull();
    await screen.findByRole("option", { name: /Nila/ });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toMatchObject({ mode: "guided", guidedFlowId: "flow1" });
  });

  it("a language without reviewed opening lines offers guided agents only", async () => {
    page("te");
    expect(await screen.findByText(/only guided agents/)).toBeTruthy();
  });
});

// One shared form serves every section, and this keeps it that way: each language is opened, created in and edited.
describe.each(AI_CALL_LANGUAGES)("the %s section", (language) => {
  const autonomous = aiAgentLanguageSupported(language);
  beforeEach(() => {
    flowItems = [{ id: "flow1", name: "Nila", published: { version: 3 } }];
  });

  it("has no Business UI on a new agent, and creating one works", async () => {
    page(language);
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    noBusinessUi();
    fireEvent.change(field("Agent name"), { target: { value: "Agent" } });
    if (autonomous) {
      fireEvent.change(field("Calling objective"), { target: { value: "Introduce AI and automation." } });
    } else {
      await screen.findByRole("option", { name: /Nila/ });
      fireEvent.change(field("Published Call Flow"), { target: { value: "flow1" } });
    }
    const create = screen.getByRole("button", { name: "Create AI agent" }) as HTMLButtonElement;
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.body.language).toBe(language);
    const sent = posts[0]!.body.agent as Record<string, unknown>;
    expect(sent.mode).toBe(autonomous ? "autonomous" : "guided");
    for (const k of RETIRED) expect(sent).not.toHaveProperty(k);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("opens and saves an old agent, sending none of its old business fields", async () => {
    const sent = await saveOldAgent(language);
    expect(sent.guidedFlowId ?? null).toBe(autonomous ? null : "flow1");
    for (const k of RETIRED) expect(sent).not.toHaveProperty(k);
    expect(console.error).not.toHaveBeenCalled();
  });
});

describe("Tamil agent fixed lines and HIDE_TAMIL_CALL_FLOWS (2026-11-28)", () => {
  const LABELS = ["Do-not-call reply", "Silence re-prompt", "Silence closing", "Didn't hear (words lost)", "Technical-failure close"];

  /** The agent form alone, for a saved agent. */
  function form(agent: AiAgentView, language: AiCallLanguage) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ToastProvider>
          <ConfirmProvider>
            <AiCallLanguageProvider language={language}>
              <AiAgentForm agent={agent} onCreated={() => {}} />
            </AiCallLanguageProvider>
          </ConfirmProvider>
        </ToastProvider>
      </QueryClientProvider>,
    );
  }

  it("a Tamil agent has the five fields, blank with the default as placeholder; a typed line is sent", async () => {
    page("ta");
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    const defaults = AI_AGENT_CALL_LINE_DEFAULTS.ta!;
    const boxes = LABELS.map((l) => screen.getByRole("textbox", { name: l }) as HTMLInputElement);
    expect(boxes.map((b) => b.value)).toEqual(["", "", "", "", ""]);
    expect(boxes.map((b) => b.placeholder)).toEqual(AI_AGENT_CALL_LINE_KEYS.map((k) => defaults[k]));
    fireEvent.change(boxes[0]!, { target: { value: "மன்னிக்கவும், இனி அழைக்க மாட்டோம்." } });
    fireEvent.change(field("Agent name"), { target: { value: "Kayal" } });
    fireEvent.change(field("Calling objective"), { target: { value: "Introduce AI and automation." } });
    const create = screen.getByRole("button", { name: "Create AI agent" }) as HTMLButtonElement;
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect((posts[0]!.body.agent as Record<string, unknown>).callLines).toEqual({ dncReply: "மன்னிக்கவும், இனி அழைக்க மாட்டோம்." });
  });

  it("a line in English letters or of two sentences shows why and keeps Create disabled", async () => {
    page("ta");
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    fireEvent.change(field("Agent name"), { target: { value: "Kayal" } });
    fireEvent.change(field("Calling objective"), { target: { value: "Introduce AI and automation." } });
    const box = screen.getByRole("textbox", { name: "Silence closing" });
    fireEvent.change(box, { target: { value: "Thank you, bye." } });
    expect(await screen.findByText("Write it in Tamil script")).toBeTruthy();
    fireEvent.change(box, { target: { value: "சரி. நன்றி." } });
    expect(await screen.findByText("One sentence only")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Create AI agent" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each(["hi", "kn"] as const)("%s: no such fields", async (language) => {
    page(language);
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    for (const l of LABELS) expect(screen.queryByRole("textbox", { name: l })).toBeNull();
  });

  it("switch on: a saved Autonomous Tamil agent has no Guided button; a Guided one keeps its mode; off: both, as before", async () => {
    const autonomous = { ...oldAgent("ta"), mode: "autonomous" } as AiAgentView;
    form(autonomous, "ta");
    expect(await screen.findByRole("button", { name: /Guided \(existing Call Flow\)/ })).toBeTruthy(); // off
    cleanup();
    hideTamil = true;
    form(autonomous, "ta");
    await waitFor(() => expect(screen.queryByRole("button", { name: /Guided \(existing Call Flow\)/ })).toBeNull());
    cleanup();
    form({ ...oldAgent("ta"), mode: "guided", guidedFlowId: "flow1" } as AiAgentView, "ta");
    expect(await screen.findByRole("button", { name: /Guided \(existing Call Flow\)/ })).toBeTruthy(); // never converted
  });

  it("English agent settings (2026-11-30): the five fields with English defaults; Tamil script refused; a typed line is sent", async () => {
    page("en");
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    const defaults = AI_AGENT_CALL_LINE_DEFAULTS.en!;
    const boxes = LABELS.map((l) => screen.getByRole("textbox", { name: l }) as HTMLInputElement);
    expect(boxes.map((b) => b.placeholder)).toEqual(AI_AGENT_CALL_LINE_KEYS.map((k) => defaults[k]));
    fireEvent.change(field("Agent name"), { target: { value: "Sara" } });
    fireEvent.change(field("Calling objective"), { target: { value: "Introduce AI and automation." } });
    const create = screen.getByRole("button", { name: "Create AI agent" }) as HTMLButtonElement;
    fireEvent.change(boxes[2]!, { target: { value: "சரி, நன்றி." } });
    expect(await screen.findByText("Write it in English letters")).toBeTruthy();
    expect(create.disabled).toBe(true);
    fireEvent.change(boxes[2]!, { target: { value: "" } });
    fireEvent.change(boxes[0]!, { target: { value: "Okay, we will never call you again." } });
    await waitFor(() => expect(create.disabled).toBe(false));
    fireEvent.click(create);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect((posts[0]!.body.agent as Record<string, unknown>).callLines).toEqual({ silenceClosing: "", dncReply: "Okay, we will never call you again." }); // blank = default
  });

  it("English agent settings: the identity greeting switch, off by default, with the English line it would say", async () => {
    page("en");
    fireEvent.click(await screen.findByRole("button", { name: "Create agent" }));
    const box = screen.getByRole("checkbox", { name: /Open every call with the fixed identity greeting/ }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(
      screen.getByText(/Hello\. Good morning, Sir\. My name is Thaara, calling from Kagzso Technology Services\. Am I speaking with Kumar, Sir\?/),
    ).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /Speak only/ })).toBeNull(); // Tamil only
  });

  it("HIDE_ENGLISH_CALL_FLOWS on: a saved Autonomous English agent has no Guided button; a Tamil one keeps both", async () => {
    hideEnglish = true;
    form({ ...oldAgent("en"), mode: "autonomous" } as AiAgentView, "en");
    await waitFor(() => expect(screen.queryByRole("button", { name: /Guided \(existing Call Flow\)/ })).toBeNull());
    cleanup();
    form({ ...oldAgent("ta"), mode: "autonomous" } as AiAgentView, "ta");
    expect(await screen.findByRole("button", { name: /Guided \(existing Call Flow\)/ })).toBeTruthy(); // Tamil: its own switch
  });
});
