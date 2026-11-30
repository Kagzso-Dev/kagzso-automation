"""ENGLISH_AGENT_ONLY on (2026-11-30): an English backend dials nothing but a published Autonomous AI Agent, from its
own settings, with the same hardcoded safety lock last - the English copy of TAMIL_AGENT_ONLY.

    the prompt          the agent's name, company, objective, instructions and Knowledge + technical rules + data +
                        timing + SAFETY_LOCK (last, once) + the English language rule; no block of any flow
    refused (409)       no flow (never the default agent), a Guided flow, an ordinary Call Flow, a rejected flow, an
                        agent published before compiler 4: nothing dialled
    fixed lines         the agent's own (autonomous.lines), else LINE_DEFAULTS_EN; never the flow's silence lines
    failures            the LLM down: the English re-ask, then the failure close

Off (default): tests/test_agent_only_off.py (English prompts byte for byte as before). TAMIL_AGENT_ONLY never reaches an
English backend, and ENGLISH_AGENT_ONLY never reaches a Tamil one. Fake STT / LLM / TTS / Plivo."""
from __future__ import annotations

import copy

import pytest

from app.core.config import settings
from app.services import call_service as cs
from app.services import llm_service as llm
from app.services import tamil_agent_only as tao
from tests.test_autonomous_agent import _capture_systems
from tests.test_autonomous_conversation import _converse, _dial, _flow
from tests.test_reply_speed import said  # noqa: F401
from tests.test_call_policy import _agent_lines
from tests.test_fallback_line import _failing_llm
from tests.test_nila_flow import PHONE
from tests.test_tamil_agent_only import NEVER, _call_count, _instruction_lines, _place, _variables

CUSTOM = {
    "dnc": "Okay, we will never call you again.",
    "unheard": "Sorry, could you repeat that?",
    "failure_close": "Sorry, something went wrong, goodbye.",
}
# The Tamil-only parts of a Tamil agent-only prompt: never on an English call.
TAMIL_ONLY = [llm.AGENT_ONLY_LANGUAGE_RULES.strip(), llm.BRAND_REST_RULES["ta"].strip()]


@pytest.fixture
def on(monkeypatch):
    flow = _flow("en", monkeypatch)  # CALL_LANGUAGE=en; the compiled English agent (tests/fixtures/autonomous/en.json)
    monkeypatch.setattr(settings, "ENGLISH_AGENT_ONLY", True)
    return flow


def test_the_switches_belong_to_their_own_language(monkeypatch):
    for lang, tamil, english, expected in [("en", False, False, False), ("en", True, False, False),
                                           ("en", False, True, True), ("ta", False, True, False),
                                           ("ta", True, False, True), ("hi", True, True, False)]:
        monkeypatch.setattr(settings, "CALL_LANGUAGE", lang)
        monkeypatch.setattr(settings, "TAMIL_AGENT_ONLY", tamil)
        monkeypatch.setattr(settings, "ENGLISH_AGENT_ONLY", english)
        assert tao.enabled(settings) is expected, (lang, tamil, english)


def test_tamil_values_are_unchanged():
    assert tao.line_defaults("ta") is tao.LINE_DEFAULTS and tao.llm_retry_line("ta") == tao.LLM_RETRY_LINE
    assert tao.no_agent_flow("ta") == tao.NO_AGENT_FLOW and tao.switch_name("ta") == "TAMIL_AGENT_ONLY"
    assert tao.line_defaults("en") is tao.LINE_DEFAULTS_EN and set(tao.LINE_DEFAULTS_EN) == set(tao.LINE_DEFAULTS)
    for line in [*tao.LINE_DEFAULTS_EN.values(), tao.LLM_RETRY_LINE_EN]:  # one sentence, English letters
        assert line.isascii() and len(line) <= 150


@pytest.mark.parametrize("last_reply", [None, "Hello sir."])
def test_the_prompt_is_the_agent_its_data_and_the_lock_last_and_no_flow_section(client, auth, fakes, sync_engine, on, last_reply):
    r = _place(client, auth, on, customer_business="ABC Hospital")
    assert r.status_code == 200, r.text
    v = _variables(sync_engine, r.json()["call_id"])
    assert v[tao.VARIABLE] == "true"
    prompt = llm.build_system_prompt(v[tao.PROMPT_VARIABLE], v, "en", last_reply=last_reply)
    assert prompt.endswith(tao.SAFETY_LOCK) and prompt.count("--- Safety lock") == 1  # last, once
    assert prompt.startswith("# WHO YOU ARE\n\nYou are Thaara, an AI calling assistant for Kagzso Technology Services")
    assert llm.AGENT_ONLY_LANGUAGE_RULES_EN in prompt
    for line in _instruction_lines(on):  # the admin's instructions, word for word
        assert line in prompt
    for k in on["training"]["knowledge"]:  # the agent's Knowledge
        assert k["text"] in prompt
    for gone in [*NEVER, *TAMIL_ONLY]:
        assert gone not in prompt, gone
    for line in (on["silence"]["reprompt"], on["silence"]["closing"]):  # the base flow's lines
        assert line not in prompt


def test_no_flow_is_refused_never_the_default_agent(client, auth, fakes, sync_engine, on):
    before = _call_count(sync_engine)
    r = client.post("/api/calls/outbound", headers=auth, json={"phone_number": PHONE, "customer_name": "Ragul",
                                                               "agent_name": "Nila"})
    assert r.status_code == 409 and r.json()["detail"] == {"code": "agent_only", "message": tao.NO_AGENT_FLOW_EN}
    assert fakes.plivo.placed == [] and _call_count(sync_engine) == before


def test_a_guided_flow_is_refused(client, auth, fakes, sync_engine, on):
    r = _place(client, auth, {"schema_version": 2, "language": "en"}, flow_schema=2)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "agent_only"
    assert fakes.plivo.placed == []


def test_an_ordinary_call_flow_is_refused(client, auth, fakes, sync_engine, on):
    ordinary = {k: v for k, v in on.items() if k not in ("autonomous", "training")}
    r = _place(client, auth, ordinary, flow_id="en_script")
    assert r.status_code == 409 and r.json()["detail"] == {"code": "agent_only", "message": tao.NOT_AN_AGENT_EN}
    assert fakes.plivo.placed == []


@pytest.mark.parametrize("old", ["instructions_lead", "natural_lines"])
def test_an_agent_published_before_compiler_4_is_refused_with_publish_again(client, auth, fakes, sync_engine, on, old):
    flow = copy.deepcopy(on)
    flow["autonomous"][old] = False
    r = _place(client, auth, flow, flow_id=f"old_{old}")
    assert r.status_code == 409 and r.json()["detail"] == {"code": "agent_only", "message": tao.REPUBLISH_EN}
    assert fakes.plivo.placed == []


def test_a_rejected_flow_is_refused(client, auth, fakes, sync_engine, on):
    r = _place(client, auth, {**on, "a_setting_from_a_newer_dispatch": True}, flow_id="rejected")
    assert r.status_code == 409 and r.json()["detail"]["code"] == "agent_flow_rejected"
    assert fakes.plivo.placed == []


def test_typed_lines_are_the_calls_lines_and_empty_ones_the_english_defaults(client, auth, fakes, sync_engine, on):
    typed = copy.deepcopy(on)
    typed["autonomous"]["lines"] = {"dnc": CUSTOM["dnc"], "unheard": CUSTOM["unheard"]}
    v = _variables(sync_engine, _place(client, auth, typed, flow_id="typed").json()["call_id"])
    assert v["flow_dnc_line"] == CUSTOM["dnc"] and v[tao.UNHEARD_VARIABLE] == CUSTOM["unheard"]
    assert v["flow_silence_reprompt"] == tao.LINE_DEFAULTS_EN["silence_reprompt"]  # left empty: the default
    assert v["flow_silence_closing"] == tao.LINE_DEFAULTS_EN["silence_closing"]
    assert v[tao.FAILURE_CLOSE_VARIABLE] == tao.LINE_DEFAULTS_EN["failure_close"]
    none = _variables(sync_engine, _place(client, auth, on, flow_id="none").json()["call_id"])
    assert {k: none[x] for k, x in (("dnc", "flow_dnc_line"), ("silence_reprompt", "flow_silence_reprompt"),
                                    ("silence_closing", "flow_silence_closing"), ("unheard", tao.UNHEARD_VARIABLE),
                                    ("failure_close", tao.FAILURE_CLOSE_VARIABLE))} == tao.LINE_DEFAULTS_EN


def test_the_llm_failing_once_is_asked_again_in_english(client, auth, fakes, sync_engine, monkeypatch, on):
    _failing_llm(fakes, monkeypatch, fail_times=1)
    fakes.llm.reply = "Thank you sir."
    call_id, token = _dial(client, auth, on, flow_id="llm_blip")
    fakes.stt.replies = ["Hello?", "Tell me"]
    _converse(client, call_id, token, turns=1)
    lines = _agent_lines(sync_engine, call_id)
    assert lines == [tao.LLM_RETRY_LINE_EN, "Thank you sir."]
    assert tao.LLM_RETRY_LINE not in lines and fakes.plivo.hangups == []


def test_the_llm_failing_twice_says_the_agents_failure_close_and_ends(client, auth, fakes, sync_engine, monkeypatch, on):
    flow = copy.deepcopy(on)
    flow["autonomous"]["lines"] = {"failure_close": CUSTOM["failure_close"]}
    _failing_llm(fakes, monkeypatch, fail_times=5)
    call_id, token = _dial(client, auth, flow, flow_id="llm_down")
    fakes.stt.replies = ["Hello?", "Tell me"]
    _converse(client, call_id, token, turns=1)
    assert _agent_lines(sync_engine, call_id) == [tao.LLM_RETRY_LINE_EN, CUSTOM["failure_close"]]
    assert cs.FALLBACK_REPLIES["en"] not in _agent_lines(sync_engine, call_id)
    assert fakes.plivo.hangups == ["uuid-k"]


# ------------------------------------------------------------------ the English identity opening, end to end
EN_GREETING = "Hello. {{time_greeting}}, {{title_to_use}}. My name is Thaara, calling from Kagzso Automation."
EN_QUESTION = "Am I speaking with {{customer_name}}, {{title_to_use}}?"


def test_an_english_agent_only_call_greets_then_asks_once_then_the_llm_answers(client, auth, fakes, sync_engine,
                                                                               monkeypatch, said):  # noqa: F811
    from tests.test_identity_two_step import _end, _lines, _says, _sent
    from tests.test_nila_flow import _start, _until
    from tests.test_reply_speed import _ack

    monkeypatch.setattr(settings, "AGENT_FIXED_GREETING", False)
    monkeypatch.setattr(settings, "GREETING_PRERENDER", True)
    flow = _flow("en", monkeypatch)
    monkeypatch.setattr(settings, "ENGLISH_AGENT_ONLY", True)
    flow["greeting"] = {"text": f"{EN_GREETING} {EN_QUESTION}"}
    flow["autonomous"]["fixed_greeting"] = True
    systems = _capture_systems(fakes)
    fakes.llm.reply = "Thank you sir. Do you have two minutes to talk?"
    call_id, token = _dial(client, auth, flow, customer_name="Kumar")  # gender male
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _start(ws)
        _ack(ws, _until(ws, "checkpoint"))  # the greeting, alone
        _says(ws, said, "Hello")  # a pickup word: the question follows
        assert fakes.llm.seen_messages == []  # greeting and question are the system's, word for word
        _says(ws, said, "Yes, speaking")
        _end(ws)
    lines = _lines(sync_engine, call_id, 3)
    assert lines[0].startswith("Hello. Good ") and lines[0].endswith(", Sir. My name is Thaara, calling from Kagzso Automation.")
    assert lines[1:] == ["Am I speaking with Kumar, Sir?", "Thank you sir. Do you have two minutes to talk?"]
    assert len(fakes.llm.seen_messages) == 1 and _sent(fakes)[0].startswith("Yes, speaking")
    system = systems[-1]
    assert system.endswith(tao.SAFETY_LOCK) and llm.AGENT_ONLY_GREETING_ASKED_RULE in system  # never asks again
    assert llm.AGENT_ONLY_LANGUAGE_RULES_EN in system and llm.AGENT_ONLY_LANGUAGE_RULES not in system
