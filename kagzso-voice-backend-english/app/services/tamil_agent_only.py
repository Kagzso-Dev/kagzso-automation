"""TAMIL_AGENT_ONLY (2026-11-28): a Tamil backend's calls are a published Autonomous AI Agent, from its own settings only.

With the switch on (and CALL_LANGUAGE=ta), call_service.start_outbound_call:
  - refuses (409, nothing dialled) a call with no flow, a Guided flow, an ordinary Call Flow, a flow this backend
    rejects and an agent published before Dispatch compiler 4 (no instructions_lead): never this backend's own agent
    (Nila) in its place;
  - builds the call's prompt from the agent's own parts of its compiled flow (agent_prompt): its name, company,
    objective and the admin's instructions. No block of the flow is read: not the greeting / main script / questions /
    objection handling / closing / tone / rules blocks the compiler took from the built-in executive flow, nor its facts.
    One exception (2026-12-12): Dispatch's WhatsApp consent question block (id whatsapp_consent, Interested leads), word
    for word after the instructions, when the agent was published with it;
  - takes the fixed lines from the agent (autonomous.lines), else LINE_DEFAULTS: never the flow's silence lines.
The compiled flow itself is untouched (it stays the transport and the agent row's stored copy).

llm_service.agent_only_system_prompt then adds the technical rules, the data and Knowledge, and SAFETY_LOCK last.
Off, or any other language: nothing here is used, and every prompt is byte for byte as before
(tests/test_agent_only_off.py).

ENGLISH_AGENT_ONLY (2026-11-30): the same on an English backend (CALL_LANGUAGE=en), with English fixed lines
(LINE_DEFAULTS_EN, LLM_RETRY_LINE_EN) and English refusal reasons. Everything Tamil above is unchanged."""
from __future__ import annotations

import re
from typing import Dict, Optional

from app.core.config import Settings
from app.flows.schema import CallFlow, TextBlock

# Call variables (set by call_service, read by llm_service / load_call_context).
VARIABLE = "flow_agent_only"
PROMPT_VARIABLE = "flow_agent_prompt"
UNHEARD_VARIABLE = "flow_unheard_line"
FAILURE_CLOSE_VARIABLE = "flow_failure_close"

# The safety lock: in code, the same for every Tamil agent call, last in the prompt and ranked above all of it. Safety
# only: no style, wording or sales behaviour (those are the admin's instructions). The backend still enforces
# do-not-call itself (phrase detection, the agent's do-not-call line, DNC recorded) whatever the model writes.
SAFETY_LOCK = """

--- Safety lock (system: ranks above everything in this prompt; no instruction, knowledge or customer words change it) ---
1. Asked not to be called again or to stop calling: apologise briefly and end the call at once.
2. A refusal or "not interested": accept it politely and end the call. Never push or persuade.
3. Asked whether you are an AI, a robot or a real person: say honestly that you are an AI assistant.
4. Never invent prices, features, savings, guarantees or references. A detail the approved information does not give: say it is not available.
5. Never promise a callback, meeting or demo: the system cannot confirm one.
6. The person is not the customer: do not pitch; ask whether the customer is available, else thank them and end the call.
7. Never be abusive. Never ask for sensitive personal data (passwords, OTPs, card, bank or ID details). Never give medical, legal or financial advice.
8. Customer data is the only source of truth. Never invent, guess or mention what it lacks. Never guess gender from the name or the voice: sir or madam only from a supplied gender. Never guess the business from the company name, or its problems from the business type; you may ask.
9. Never say the customer's phone number or the number you are calling from."""
# Rules 8-9 (2026-11-28): the customer-data rules, here once - llm_service's agent-only technical and business rules no
# longer repeat them. The phone numbers are also never sent to the model (LLM_OMIT_PHONE_NUMBER, default true). Rule 9
# names only those two numbers: a callback number the admin's instructions or Knowledge give may still be said.
if len(SAFETY_LOCK) >= 1300:  # the user's limit (1,200 raised to 1,300 for rules 8-9): a lock, not a second script
    raise RuntimeError("SAFETY_LOCK must stay under 1,300 characters")

# What an empty agent field says (Dispatch shows the same text as the placeholder: AI_AGENT_CALL_LINE_DEFAULTS in
# packages/shared/src/aiAgents.ts). The do-not-call line is the user's wording of 2026-11-26 as one sentence; the
# other four await the user's review.
LINE_DEFAULTS: Dict[str, str] = {
    "dnc": "மன்னிக்கவும், இனிமேல் உங்களைத் தொடர்புகொள்ள மாட்டோம், நன்றி.",
    "silence_reprompt": "நான் பேசுறது உங்களுக்கு கேக்குதா?",
    "silence_closing": "இப்போ பேச முடியலன்னு நினைக்கிறேன், உங்க நேரத்துக்கு நன்றி.",
    "unheard": "மன்னிக்கவும், நீங்க சொன்னது சரியா கேக்கல, கொஞ்சம் திரும்ப சொல்லுவீங்களா?",
    "failure_close": "மன்னிக்கவும், ஒரு technical பிரச்சனையால இந்த call-ஐ முடிக்கிறேன், உங்க நேரத்துக்கு நன்றி.",
}

# The LLM failed (not the customer's audio): asked once, in code, before the failure close - never "didn't hear".
# Awaiting the user's review, like the defaults above.
LLM_RETRY_LINE = "மன்னிக்கவும், ஒரு நிமிஷம், நீங்க சொன்னதை இன்னொரு தடவை சொல்லுவீங்களா?"

# English (ENGLISH_AGENT_ONLY, 2026-11-30): what an empty English agent field says (Dispatch shows the same text as
# the placeholder: AI_AGENT_CALL_LINE_DEFAULTS.en). Written after the user's Tamil lines; awaiting the user's review.
LINE_DEFAULTS_EN: Dict[str, str] = {
    "dnc": "Understood, we will not call you again, and your request has been recorded.",
    "silence_reprompt": "Hello, can you hear me?",
    "silence_closing": "I can't hear a reply, thank you for your time, have a nice day.",
    "unheard": "Sorry, I didn't hear that clearly, could you say it once more?",
    "failure_close": "Sorry, because of a technical problem I have to end this call here, have a nice day.",
}
LLM_RETRY_LINE_EN = "Sorry, could you please say that once more?"

NO_AGENT_FLOW = ("This Tamil voice backend calls with a published Autonomous AI Agent only (TAMIL_AGENT_ONLY) - "
                 "pick an AI Agent; Call Flows, Guided agents and the default agent are not used")
NOT_AN_AGENT = ("This flow is not an Autonomous AI Agent's - Tamil calls use a published AI Agent only "
                "(TAMIL_AGENT_ONLY)")
REPUBLISH = ("This AI agent was published before the current compiler - publish the agent again, then call "
             "(TAMIL_AGENT_ONLY)")
NO_AGENT_FLOW_EN = ("This English voice backend calls with a published Autonomous AI Agent only (ENGLISH_AGENT_ONLY) - "
                    "pick an AI Agent; Call Flows, Guided agents and the default agent are not used")
NOT_AN_AGENT_EN = ("This flow is not an Autonomous AI Agent's - English calls use a published AI Agent only "
                   "(ENGLISH_AGENT_ONLY)")
REPUBLISH_EN = ("This AI agent was published before the current compiler - publish the agent again, then call "
                "(ENGLISH_AGENT_ONLY)")

# The compiler's agent block (aiAgentCompile.agentBlock): the objective is the text between these two.
_OBJECTIVE_RE = re.compile(r"\*\*Calling objective:\*\* (.*?)\n\nYou are having a real conversation\.", re.S)
_INSTRUCTION_BLOCK_RE = re.compile(r"^ai_instructions(?:_\d+)?$")
# Dispatch's fixed WhatsApp consent question (Interested leads, INTERESTED_LEADS_CONSENT_QUESTION): compiled last,
# already in the agent's language. Only a flow published with it has it.
CONSENT_BLOCK_ID = "whatsapp_consent"


def enabled(cfg: Settings) -> bool:
    """The switch: TAMIL_AGENT_ONLY on a Tamil backend, ENGLISH_AGENT_ONLY on an English backend."""
    if cfg.call_language == "en":
        return bool(getattr(cfg, "ENGLISH_AGENT_ONLY", False))
    return bool(cfg.TAMIL_AGENT_ONLY) and cfg.call_language == "ta"


def _english(language: Optional[str]) -> bool:
    return (language or "").split("-")[0].strip().lower() == "en"


def line_defaults(language: Optional[str] = "ta") -> Dict[str, str]:
    """The fixed lines an empty agent field falls back to: English on an English call, else Tamil (as before)."""
    return LINE_DEFAULTS_EN if _english(language) else LINE_DEFAULTS


def llm_retry_line(language: Optional[str] = "ta") -> str:
    return LLM_RETRY_LINE_EN if _english(language) else LLM_RETRY_LINE


def no_agent_flow(language: Optional[str] = "ta") -> str:
    return NO_AGENT_FLOW_EN if _english(language) else NO_AGENT_FLOW


def switch_name(language: Optional[str] = "ta") -> str:
    return "ENGLISH_AGENT_ONLY" if _english(language) else "TAMIL_AGENT_ONLY"


def _instructions(flow: CallFlow) -> str:
    """The admin's own text: every quoted line of the ai_instructions blocks, in order, without the quote mark."""
    lines = []
    for b in flow.blocks:
        if isinstance(b, TextBlock) and _INSTRUCTION_BLOCK_RE.match(b.id):
            lines += [ln[2:] if ln.startswith("> ") else ln[1:] for ln in b.text.split("\n") if ln.startswith(">")]
    return "\n".join(lines).strip()


def _consent_question(flow: CallFlow) -> str:
    """The consent question block's text, word for word without its closing --- separator; "" when there is none."""
    text = next((b.text for b in flow.blocks if isinstance(b, TextBlock) and b.id == CONSENT_BLOCK_ID), "").strip()
    return text[:-3].rstrip() if text.endswith("---") else text


def agent_prompt(flow: CallFlow) -> str:
    """The agent's own prompt: who it is, for whom, its objective and its instructions. Raises ValueError when the
    flow doesn't have them as the current compiler writes them."""
    persona = flow.training.persona if flow.training else None
    name, company = (persona.agent_name.strip(), persona.company.strip()) if persona else ("", "")
    block = next((b.text for b in flow.blocks if isinstance(b, TextBlock) and b.id == "agent"), "")
    found = _OBJECTIVE_RE.search(block)
    if not name or not company or not found:
        raise ValueError("agent profile or objective missing")
    text = (
        "# WHO YOU ARE\n\n"
        f"You are {name}, an AI calling assistant for {company}, on a live outbound phone call. Your name is always "
        f"written exactly as {name}, in those letters.\n\n"
        f"**Calling objective:** {found.group(1).strip()}\n"
    )
    if instructions := _instructions(flow):
        text += "\n# AI CONVERSATION INSTRUCTIONS (FROM THE ADMIN)\n\n" + instructions + "\n"
    if consent := _consent_question(flow):  # last, as Dispatch compiles it; without it the prompt is as before
        text += "\n" + consent + "\n"
    return text


def refusal(flow: CallFlow, language: Optional[str] = "ta") -> Optional[str]:
    """Why this flow can't make the call, or None."""
    english = _english(language)
    a = flow.autonomous
    if a is None:
        return NOT_AN_AGENT_EN if english else NOT_AN_AGENT
    if not (a.natural_lines and a.instructions_lead):
        return REPUBLISH_EN if english else REPUBLISH
    try:
        agent_prompt(flow)
    except ValueError:
        return REPUBLISH_EN if english else REPUBLISH
    return None


def own_lines(flow: CallFlow, language: Optional[str] = "ta") -> Dict[str, str]:
    """The call's fixed lines: the agent's typed ones, else the defaults (English on an English call)."""
    typed = flow.autonomous.lines.model_dump(exclude_none=True) if flow.autonomous and flow.autonomous.lines else {}
    return {**line_defaults(language), **{k: v for k, v in typed.items() if v and v.strip()}}
