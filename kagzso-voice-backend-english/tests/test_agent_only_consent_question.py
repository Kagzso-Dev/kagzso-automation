"""TAMIL_AGENT_ONLY / ENGLISH_AGENT_ONLY (2026-12-12): Dispatch's WhatsApp consent question block reaches the call.

agent_prompt() reads no block of the flow except the admin's instructions; the one exception is the block Dispatch
compiles last when INTERESTED_LEADS_CONSENT_QUESTION lists the agent's language (id whatsapp_consent). It goes in word
for word, after the instructions, so the agent asks the question in its own language.

tests/fixtures/consent_block.json is consentQuestionText("en" / "ta") of Dispatch (apps/api/src/domain/interestedLeads/
consentQuestion.ts); apps/api/test/interestedLeadsConsentCheck.test.ts fails when the two drift apart.

    with the block      it is in the agent's prompt, last, and in the call's whole prompt before the system's rules
                        and the safety lock (still last, once), on an English and a Tamil agent-only call
    without the block   the agent's prompt is as before: nothing added"""
from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from app.core.config import settings
from app.flows.schema import CallFlow
from app.services import llm_service as llm
from app.services import tamil_agent_only as tao
from tests.test_autonomous_conversation import _flow
from tests.test_tamil_agent_only import _place, _variables

BLOCKS = json.loads((Path(__file__).parent / "fixtures" / "consent_block.json").read_text(encoding="utf-8"))
QUESTION = {"en": "May I send the details on WhatsApp?", "ta": "விவரங்களை வாட்ஸ்அப்பில் அனுப்பலாமா?"}
SWITCH = {"en": "ENGLISH_AGENT_ONLY", "ta": "TAMIL_AGENT_ONLY"}


def _with_block(flow: dict, lang: str) -> dict:
    """The flow as Dispatch compiles it with the question on: the block appended last, group rules."""
    out = copy.deepcopy(flow)
    out["blocks"].append({"id": "whatsapp_consent", "group": "rules", "text": BLOCKS[lang]})
    return out


def _block_text(lang: str) -> str:
    return BLOCKS[lang].strip().removesuffix("---").rstrip()


@pytest.fixture(params=["en", "ta"])
def agent_only(request, monkeypatch):
    lang = request.param
    flow = _flow(lang, monkeypatch)  # CALL_LANGUAGE=lang; the compiled agent (tests/fixtures/autonomous/<lang>.json)
    monkeypatch.setattr(settings, SWITCH[lang], True)
    return lang, flow


def test_the_fixture_is_the_one_exception_wording(agent_only):
    lang, _ = agent_only
    text = BLOCKS[lang]
    assert text.startswith("# WHATSAPP CONSENT QUESTION (FIXED)\n\n")
    assert f'Ask this question ONCE, word for word: "{QUESTION[lang]}"' in text
    assert "As soon as the customer has shown interest in what you offer, and in any case before you say goodbye" in text
    assert "This question is the one exception to HONEST ANSWERS and WHAT YOU CAN AND CANNOT DO" in text
    assert "never ask for a phone number, an email address or other contact details" in text
    assert text.endswith("\n\n---\n\n")  # the compiler's separator, left out of the agent's prompt


def test_the_block_is_in_the_agents_prompt_last_after_the_instructions(agent_only):
    lang, flow = agent_only
    before = tao.agent_prompt(CallFlow.model_validate(flow))
    after = tao.agent_prompt(CallFlow.model_validate(_with_block(flow, lang)))
    assert after == before + "\n" + _block_text(lang) + "\n"  # appended, nothing else changed
    assert after.index("# AI CONVERSATION INSTRUCTIONS (FROM THE ADMIN)") < after.index("# WHATSAPP CONSENT QUESTION")
    assert QUESTION[lang] in after
    assert tao.refusal(CallFlow.model_validate(_with_block(flow, lang)), lang) is None  # still callable


def test_without_the_block_the_agents_prompt_is_unchanged(agent_only):
    lang, flow = agent_only
    prompt = tao.agent_prompt(CallFlow.model_validate(flow))
    assert not any(b["id"] == "whatsapp_consent" for b in flow["blocks"])
    assert "WHATSAPP" not in prompt and "WhatsApp" not in prompt and QUESTION[lang] not in prompt
    # The prompt as built before 2026-12-12: who, objective, the admin's instructions, nothing after them.
    assert prompt.endswith(tao._instructions(CallFlow.model_validate(flow)) + "\n")


def test_a_placed_call_carries_the_block_into_the_whole_prompt(client, auth, fakes, sync_engine, agent_only):
    lang, flow = agent_only
    r = _place(client, auth, _with_block(flow, lang), customer_business="ABC Restaurant")
    assert r.status_code == 200, r.text
    v = _variables(sync_engine, r.json()["call_id"])
    assert v[tao.VARIABLE] == "true"
    prompt = llm.build_system_prompt(v[tao.PROMPT_VARIABLE], v, lang)
    block = _block_text(lang)
    assert prompt.count(block) == 1
    assert prompt.index(block) < prompt.index("--- Phone call technical rules (system) ---")
    assert prompt.endswith(tao.SAFETY_LOCK) and prompt.count("--- Safety lock") == 1  # the lock stays last, once


def test_a_placed_call_without_the_block_has_no_consent_question(client, auth, fakes, sync_engine, agent_only):
    lang, flow = agent_only
    r = _place(client, auth, flow, customer_business="ABC Restaurant")
    assert r.status_code == 200, r.text
    v = _variables(sync_engine, r.json()["call_id"])
    assert v[tao.PROMPT_VARIABLE] == tao.agent_prompt(CallFlow.model_validate(flow))
    assert "WHATSAPP CONSENT QUESTION" not in llm.build_system_prompt(v[tao.PROMPT_VARIABLE], v, lang)
