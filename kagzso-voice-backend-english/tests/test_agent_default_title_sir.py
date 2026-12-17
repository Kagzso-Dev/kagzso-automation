"""AGENT_DEFAULT_TITLE_SIR (2026-12-17): every AI Agent call says sir for a male contact, madam for a female contact
and sir when the gender is not given - in the identity opening, the AI's data (title_to_use, address_as) and the rules
that tell it how to use them. Off (the default): exactly as before. Other calls never change.
"""
from __future__ import annotations

import json

import pytest

from app.services import call_service as cs
from app.services import llm_service as ls
from app.services import tamil_agent_only as tao

OPENING = "Hello. {{time_greeting}}, {{title_to_use}}. நான் Kayal. Am I speaking with {{customer_name}}, {{title_to_use}}?"


def _vars(gender: str, name: str = "Ragul", agent: bool = True) -> dict:
    v = ls.build_call_variables(name, gender, "+919876543210")
    if agent:
        v.update(flow_target_sec="60", flow_voice_profile="agent")
    return v


def _data(prompt: str) -> dict:
    return json.loads(prompt.split(ls.CUSTOMER_DATA_TITLE, 1)[1].split("\n", 1)[0])


@pytest.fixture
def sir_on(monkeypatch):
    monkeypatch.setattr(ls.default_settings, "AGENT_DEFAULT_TITLE_SIR", True)


def test_off_by_default():
    assert ls.default_settings.AGENT_DEFAULT_TITLE_SIR is False
    assert ls.address_as_for("Ragul", "unknown", "ta") == "Ragul"
    assert ls.agent_title("unknown") == "" and ls.with_default_sir(ls.AGENT_ADDRESS_RULES) == ls.AGENT_ADDRESS_RULES


def test_every_swap_matches_its_rule_text():
    texts = ls.AGENT_ADDRESS_RULES + ls.AGENT_ONLY_ADDRESS_RULE + tao.SAFETY_LOCK
    for old, _new in ls.DEFAULT_SIR_SWAPS:
        assert old in texts, old


@pytest.mark.parametrize("lang", ["en", "ta", "kn"])
def test_address_as_male_sir_female_madam_else_sir(sir_on, lang):
    a = ls.address_as_for
    assert [a("Ragul", "male", lang), a("Priya", "female", lang), a("Ragul", "unknown", lang)] == \
           ["Ragul sir", "Priya madam", "Ragul sir"]
    assert a("Ragul", "unknown", "hi") == "Ragul ji"  # Hindi keeps ji
    assert a("", "unknown", lang) == ""


@pytest.mark.parametrize("gender,title", [("male", "sir"), ("female", "madam"), ("unknown", "sir"), ("", "sir")])
@pytest.mark.parametrize("natural", [False, True])
def test_agent_prompt_data_and_rules(sir_on, gender, title, natural):
    v = _vars(gender, "Priya" if gender == "female" else "Ragul")
    if natural:
        v.update(flow_natural_lines="true", flow_instructions_lead="true")
    p = ls.build_system_prompt("# Agent\nTalk.", v, language="ta")
    data = _data(p)
    assert data["title_to_use"] == title and data["address_as"].endswith(title)
    assert "then never add sir or madam" not in p
    assert "Without a given gender it is the name with sir" in p


def test_other_calls_never_change(sir_on, monkeypatch):
    v = _vars("unknown", agent=False)
    on = ls.build_system_prompt("# Nila\nTalk.", v, language="ta")
    monkeypatch.setattr(ls.default_settings, "AGENT_DEFAULT_TITLE_SIR", False)
    assert on == ls.build_system_prompt("# Nila\nTalk.", v, language="ta")


@pytest.mark.parametrize("lang", ["ta", "en"])
def test_agent_only_prompt(sir_on, lang):
    v = {**_vars("unknown"), tao.VARIABLE: "true"}
    p = ls.agent_only_system_prompt("# Agent\nTalk.", v, lang)
    data = _data(p)
    assert data["title_to_use"] == "sir" and data["address_as"] == "Ragul sir"
    assert "without a given gender it is the name with sir." in p
    assert p.endswith(ls.with_default_sir(tao.SAFETY_LOCK)) and p.count("--- Safety lock") == 1  # still last, once
    assert "madam only for a supplied female gender, otherwise sir" in p
    assert "sir or madam only from a supplied gender" not in p


def test_agent_only_prompt_off_is_unchanged():
    v = {**_vars("unknown"), tao.VARIABLE: "true"}
    p = ls.agent_only_system_prompt("# Agent\nTalk.", v, "ta")
    assert _data(p)["title_to_use"] == "" and _data(p)["address_as"] == "Ragul"
    assert p.endswith(tao.SAFETY_LOCK)


def test_identity_opening_under_agent_only(monkeypatch):
    v = {**_vars("unknown"), tao.VARIABLE: "true"}
    off = cs.identity_opening_text(OPENING, v)
    assert "{{title_to_use}}" not in off and "Sir" not in off  # as before: no title
    monkeypatch.setattr(ls.default_settings, "AGENT_DEFAULT_TITLE_SIR", True)
    on = cs.identity_opening_text(OPENING, v)
    assert on == OPENING.replace("{{title_to_use}}", "Sir")
    assert cs.identity_opening_text(OPENING, {**_vars("female", "Priya"), tao.VARIABLE: "true"}) == \
        OPENING.replace("{{title_to_use}}", "Madam")
