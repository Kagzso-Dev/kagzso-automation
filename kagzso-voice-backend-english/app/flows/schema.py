"""Call flow definition (schema_version 1).

A flow is the editable form of an agent's prompt: an ordered list of blocks that
are joined end to end into the system prompt, plus the fixed greeting line, the
silence lines and a duration limit. Dispatch stores and versions flows; this
module is the authoritative validator.

Locked blocks carry only a key. Their text comes from builtin/locked_blocks.json
(runtime customer data, customer data safety), so an editor can reorder the rest of
the script but can never change or drop them. Do-not-call, wrong person, outcome
rules, callback and safety rules 21-31 are editable text now (see UNLOCKED_KEYS);
the fixed rules appended in llm_service always apply on top of any flow.
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Dict, List, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.core.config import settings
from app.flows.training import FlowTraining, cap_issue

BUILTIN_DIR = Path(__file__).resolve().parent / "builtin"
LOCKED_BLOCKS: Dict[str, str] = json.loads((BUILTIN_DIR / "locked_blocks.json").read_text(encoding="utf-8"))

# "executive": a lean, objective-driven script (the AI decides each next step; who calls and why come from
# the training's agent profile). It keeps nila's opening and nila's locked blocks (LOCKED_BASE).
FLOW_BASES = ("nila", "followup", "executive")
# Whose locked blocks a base uses (default: its own, "<base>_..." keys).
LOCKED_BASE = {"executive": "nila"}
# Variables a flow may use. phone_number is deliberately absent: it is never spoken.
FLOW_VARIABLES = ("customer_name", "name", "honorific", "title", "gender", "addressed_name",
                  "follow_up_detail", "company_name", "business_type", "title_to_use", "time_greeting",
                  # pause markers: silence inside a line the system speaks (see FlowPauses)
                  "short_delay", "medium_delay", "long_delay")
BLOCK_GROUPS = ("greeting", "main_script", "questions", "objections", "closing", "tone", "rules")
MAX_BLOCK_CHARS = 8000
MAX_PROMPT_CHARS = 50000  # same ceiling as AgentCreate.system_prompt

_VAR_RE = re.compile(r"\{\{\s*([^{}]*?)\s*\}\}")
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_FORBIDDEN = ("[[END_CALL]]",)  # the hang-up marker belongs to the fixed rules, never to a script


# Safety blocks that are editable text now. Published and older versions still carry them as
# {id, locked: key}: those keep loading and render byte for byte from LOCKED_BLOCKS, but they are
# optional (at most once) instead of required. The system's own rules (VOICE_RULES / SAFETY_RULES in
# llm_service) are appended after every flow and stay out of reach of any edit.
UNLOCKED_KEYS = ("nila_callback_request", "nila_do_not_call", "nila_outcome_rules", "nila_rules_safety",
                 "nila_wrong_person")


def required_locked_keys(base: str) -> List[str]:
    prefix = LOCKED_BASE.get(base, base)
    return sorted(k for k in LOCKED_BLOCKS if k.startswith(f"{prefix}_") and k not in UNLOCKED_KEYS)


def optional_locked_keys(base: str) -> List[str]:
    if base in LOCKED_BASE:  # a newer base: no legacy locked references to keep loading
        return []
    return sorted(k for k in UNLOCKED_KEYS if k.startswith(f"{base}_"))


def check_text(value: str, *, multiline: bool) -> str:
    if _CONTROL_RE.search(value):
        raise ValueError("contains control characters")
    if not multiline and ("\n" in value or "\r" in value):
        raise ValueError("must be a single line")
    for token in _FORBIDDEN:
        if token in value:
            raise ValueError(f"must not contain {token}")
    unknown = sorted({m.group(1) for m in _VAR_RE.finditer(value) if m.group(1) not in FLOW_VARIABLES})
    if unknown:
        raise ValueError(f"unknown variable(s): {', '.join('{{' + u + '}}' for u in unknown)}; "
                         f"allowed: {', '.join(FLOW_VARIABLES)}")
    return value


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class FlowGreeting(_Strict):
    text: str = Field(..., min_length=1, max_length=300)

    @field_validator("text")
    @classmethod
    def _text(cls, v: str) -> str:
        return check_text(v, multiline=False)


_NAME_VAR_RE = re.compile(r"\{\{\s*(customer_name|name)\s*\}\}")


class FlowIdentity(_Strict):
    """The system-spoken identity question after a time-of-day opening ("Hi sir, Good morning."),
    and its re-ask. None / absent = the built-in lines (IDENTITY_QUESTION / IDENTITY_REASK)."""
    question: str = Field(..., min_length=1, max_length=200)
    reask: Optional[str] = Field(None, max_length=200)

    @field_validator("question", "reask")
    @classmethod
    def _text(cls, v: Optional[str]) -> Optional[str]:
        v = (v or "").strip()
        if not v:
            return None
        check_text(v, multiline=False)
        if not _NAME_VAR_RE.search(v):
            raise ValueError("must contain {{customer_name}} (it is skipped when the customer has no name)")
        return v

    @model_validator(mode="after")
    def _question(self) -> "FlowIdentity":
        if not self.question:
            raise ValueError("question is required (leave identity out to use the built-in line)")
        return self


class TextBlock(_Strict):
    id: str = Field(..., pattern=r"^[a-z0-9_]{1,40}$")
    group: Literal[BLOCK_GROUPS]  # type: ignore[valid-type]
    text: str = Field(..., min_length=1, max_length=MAX_BLOCK_CHARS)

    @field_validator("text")
    @classmethod
    def _text(cls, v: str) -> str:
        return check_text(v, multiline=True)


class LockedBlock(_Strict):
    id: str = Field(..., pattern=r"^[a-z0-9_]{1,40}$")
    locked: str = Field(..., max_length=60)

    @field_validator("locked")
    @classmethod
    def _known(cls, v: str) -> str:
        if v not in LOCKED_BLOCKS:
            raise ValueError(f"unknown locked block '{v}'")
        return v


class FlowSilence(_Strict):
    reprompt: str = Field(..., min_length=1, max_length=200)
    closing: str = Field(..., min_length=1, max_length=200)

    @field_validator("reprompt", "closing")
    @classmethod
    def _text(cls, v: str) -> str:
        return check_text(v, multiline=False)


class FlowLimits(_Strict):
    # Clamped to the server's MAX_CALL_DURATION_SECONDS when the call is placed.
    max_duration_sec: int = Field(..., ge=30, le=600)


class FlowPauses(_Strict):
    """Length of {{short_delay}} / {{medium_delay}} / {{long_delay}} in ms. A flow without it uses these defaults."""
    short_ms: int = Field(300, ge=0, le=3000)
    medium_ms: int = Field(700, ge=0, le=3000)
    long_ms: int = Field(1200, ge=0, le=3000)


class FlowAgentLines(_Strict):
    """A Tamil or English agent's own fixed lines (its form's fields, only the typed ones). Spoken word for word under
    TAMIL_AGENT_ONLY / ENGLISH_AGENT_ONLY; an absent one is the code default (tamil_agent_only.LINE_DEFAULTS /
    LINE_DEFAULTS_EN). One line each, no variables."""
    dnc: Optional[str] = Field(None, min_length=1, max_length=200)
    silence_reprompt: Optional[str] = Field(None, min_length=1, max_length=200)
    silence_closing: Optional[str] = Field(None, min_length=1, max_length=200)
    unheard: Optional[str] = Field(None, min_length=1, max_length=200)
    failure_close: Optional[str] = Field(None, min_length=1, max_length=200)

    @field_validator("dnc", "silence_reprompt", "silence_closing", "unheard", "failure_close")
    @classmethod
    def _line(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return v
        if "{{" in v or "}}" in v:
            raise ValueError("must not contain variables")
        return check_text(v, multiline=False)


class FlowAutonomous(_Strict):
    """An Autonomous AI Agent's flow (Dispatch "AI Agents", compiled into a base "executive" flow). None = a
    normal flow, exactly as before. With it, the call (only this call):
      - is told each turn how long it has been running, and to start closing once target_duration_sec has
        passed (the hard stop stays limits.max_duration_sec, the Plivo / Twilio time limit);
      - enforces do-not-call in the backend (as DNC_ENFORCE does) whatever DNC_ENFORCE is set to;
      - natural_lines: the LLM leads the whole conversation: it says the opening and the silence lines in its own
        words instead of the fixed greeting / identity question / silence lines, nobody is asked to confirm who they
        are, and all the approved knowledge is offered to it on every reply (training.tail_items). The do-not-call
        line and the fallback lines (LLM down) stay fixed. False = the fixed lines, as before.
      - contact_business: each call uses the contact's own business (customer_business from Dispatch), or the AI
        asks what it is when there is none on file (llm_service.customer_business_rules), and a business learned that
        way goes back to Dispatch. Needs natural_lines. False = an agent published before it, as before.
      - instructions_lead: the admin's AI Conversation Instructions lead the conversation (Dispatch compiler 4+): the
        backend adds no conversation rules of its own (no question order, no opening or business-question script, no
        reply length), only the safety, truthfulness, privacy and technical ones (llm_service.build_system_prompt).
        Only with natural_lines (without them it does nothing). False = an agent published before it, as before.
      - fixed_greeting: the flow's greeting is the call's first line, word for word (a Dispatch agent's identity
        opening), whatever AGENT_FIXED_GREETING says; everything after it is the LLM's own. Only with natural_lines.
        False = the opening as before (AGENT_FIXED_GREETING decides)."""
    target_duration_sec: int = Field(60, ge=20, le=600)
    dnc_enforce: Literal[True] = True
    natural_lines: bool = False
    voice_pace: Optional[float] = Field(None, ge=0.5, le=2.0)  # the agent's voice speed; None = AGENT_TTS_PACE
    contact_business: bool = False
    instructions_lead: bool = False
    fixed_greeting: bool = False
    # The agent's own fixed lines (Dispatch's Tamil call-line fields); None = none typed. Read only under TAMIL_AGENT_ONLY.
    lines: Optional[FlowAgentLines] = None


class FlowTransfer(_Strict):
    # Stored only: live transfer is not implemented, so it cannot be switched on yet.
    enabled: Literal[False] = False
    number: Optional[str] = Field(None, pattern=r"^\+[1-9]\d{7,14}$")


class CallFlow(_Strict):
    schema_version: Literal[1]
    base: Literal[FLOW_BASES]  # type: ignore[valid-type]
    name: str = Field(..., min_length=1, max_length=100)
    # One backend per language: only flows in this backend's CALL_LANGUAGE (settings.call_language).
    language: str = Field(..., max_length=8)
    voice_id: Optional[str] = Field(None, pattern=r"^[A-Za-z0-9_-]{1,100}$")
    greeting: FlowGreeting
    blocks: List[Union[LockedBlock, TextBlock]] = Field(..., min_length=1, max_length=80)
    silence: FlowSilence
    limits: FlowLimits
    transfer: FlowTransfer = Field(default_factory=FlowTransfer)
    pauses: Optional[FlowPauses] = None  # None = DEFAULT pause lengths (flows saved before pauses existed)
    # Spoken word for word right after the greeting while CALL_RECORDING_ENABLED; None = no notice.
    recording_notice: Optional[str] = Field(None, max_length=300)
    # Identity question / re-ask spoken by the system; None = the built-in lines.
    identity: Optional[FlowIdentity] = None
    # How a non-English flow speaks: "mixed" (Tanglish / Hinglish / Kanglish, everyday English words kept
    # in English) or "pure". None = "mixed", what every flow did before this setting. English flows: None.
    language_style: Optional[Literal["mixed", "pure"]] = None
    # Training tab: tone and knowledge notes compiled into a prompt block (app/flows/training.py).
    # None = no training: the prompt is exactly what it was before training existed.
    training: Optional[FlowTraining] = None
    # Autonomous AI Agent settings (FlowAutonomous). None = a normal flow: nothing about the call changes.
    autonomous: Optional[FlowAutonomous] = None

    @field_validator("language")
    @classmethod
    def _language(cls, v: str) -> str:
        own = settings.call_language
        if v != own:
            raise ValueError(f"this voice backend calls in '{own}' (CALL_LANGUAGE); "
                             f"a '{v}' flow belongs to that language's voice backend")
        return v

    @field_validator("recording_notice")
    @classmethod
    def _notice(cls, v: Optional[str]) -> Optional[str]:
        v = (v or "").strip()
        return check_text(v, multiline=False) if v else None

    @model_validator(mode="after")
    def _style(self) -> "CallFlow":
        if self.language_style is not None and self.language == "en":
            raise ValueError("an English flow has no language style")
        return self

    @model_validator(mode="after")
    def _autonomous(self) -> "CallFlow":
        if self.autonomous is not None:
            if self.base != "executive":
                raise ValueError("autonomous settings need base 'executive'")
            if self.autonomous.target_duration_sec > self.limits.max_duration_sec:
                raise ValueError("autonomous.target_duration_sec must not exceed limits.max_duration_sec")
        return self

    @model_validator(mode="after")
    def _training_cap(self) -> "CallFlow":
        if self.training is not None and (issue := cap_issue(self.training, self.language, self.language_style)):
            raise ValueError(f"training: {issue}")
        return self

    @model_validator(mode="after")
    def _blocks(self) -> "CallFlow":
        ids = [b.id for b in self.blocks]
        dupes = sorted({i for i in ids if ids.count(i) > 1})
        if dupes:
            raise ValueError(f"duplicate block id(s): {', '.join(dupes)}")
        locked = [b.locked for b in self.blocks if isinstance(b, LockedBlock)]
        required = required_locked_keys(self.base)
        optional = optional_locked_keys(self.base)
        missing = sorted(set(required) - set(locked))
        extra = sorted(set(locked) - set(required) - set(optional))
        twice = sorted({k for k in locked if locked.count(k) > 1})
        if missing or extra or twice:
            parts = ([f"missing {', '.join(missing)}"] if missing else []) + \
                    ([f"not allowed for base '{self.base}': {', '.join(extra)}"] if extra else []) + \
                    (["each locked block must appear exactly once"] if twice else [])
            raise ValueError("locked blocks: " + "; ".join(parts))
        if len(render_blocks(self)) > MAX_PROMPT_CHARS:
            raise ValueError(f"the script is longer than {MAX_PROMPT_CHARS} characters")
        return self


# An agent whose admin's instructions lead (autonomous.instructions_lead): the runtime-data block keeps its data rules
# (source of truth, nothing invented or guessed, phone numbers never spoken) without the screening-era conversation
# rules (use the name only in an identity question; never ask for a missing business) - those would override the
# admin's instructions. The key and every other flow (Nila, Guided, ordinary flows, older agents) stay as they are.
INSTRUCTIONS_LEAD_LOCKED_TEXT: Dict[str, str] = {
    "nila_runtime_data": (
        "# RUNTIME CUSTOMER DATA\n\n"
        "The call request may contain:\n\n"
        "* `contact_name`\n* `gender`\n* `company_name`\n* `business_type`\n* `phone_number`\n* `from_number`\n\n"
        "Treat supplied runtime data as the **only source of truth**.\n\n"
        "### FIELD RULES\n\n"
        "* `contact_name` and `gender` → only as `address_as` and title_to_use in the customer details give them.\n"
        "* `company_name` → optional business context.\n"
        "* `business_type` → optional business context.\n"
        "* `phone_number` and `from_number` → telephony only. Never speak them.\n"
        "* Never invent missing information.\n"
        "* Never guess gender from the customer's name.\n"
        "* Never guess gender from the voice.\n"
        "* Never guess the business type from the company name.\n\n---\n\n"
    ),
}


def render_blocks(flow: CallFlow) -> str:
    """The agent system prompt: blocks joined end to end (locked text from code)."""
    lead = flow.autonomous is not None and flow.autonomous.instructions_lead and flow.autonomous.natural_lines
    locked = {**LOCKED_BLOCKS, **INSTRUCTIONS_LEAD_LOCKED_TEXT} if lead else LOCKED_BLOCKS
    return "".join(locked[b.locked] if isinstance(b, LockedBlock) else b.text for b in flow.blocks)
