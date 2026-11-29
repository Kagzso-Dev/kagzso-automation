"""TAMIL_AGENT_ONLY off (the default), and every backend that is not Tamil: each agent prompt is byte for byte what it
was before the switch existed (2026-11-28). The golden prompts were written from the code before the change
(UPDATE_GOLDEN=1), for every language's compiled agent fixture, with and without a contact business, on the opening
reply and on a later one. English, Hindi and Kannada are also checked with the switch ON: it is read by a Tamil
backend only.

Fake everything: no provider is called."""
from __future__ import annotations

import os
from pathlib import Path

import pytest

from app.core.config import settings
from app.flows.schema import render_blocks
from app.services import llm_service as llm
from tests.test_instructions_lead import _call_variables, _fixture, _flow

GOLDEN = Path(__file__).resolve().parent / "fixtures" / "agent_only"
CASES = [(lang, business, last) for lang in ("en", "ta", "hi", "kn") for business in ("", "ABC Hospital")
         for last in (None, "Hello, this is Thaara.")]


def _prompt(lang: str, business: str, last, monkeypatch) -> str:
    flow = _flow(_fixture(lang), lang, monkeypatch)
    return llm.build_system_prompt(render_blocks(flow), _call_variables(flow, business), lang, last_reply=last)


def _name(lang: str, business: str, last) -> str:
    return f"prompt_{lang}_{'business' if business else 'none'}_{'later' if last else 'opening'}.txt"


@pytest.mark.parametrize("lang, business, last", CASES)
def test_switch_off_every_language_is_byte_for_byte_as_before(monkeypatch, lang, business, last):
    assert settings.TAMIL_AGENT_ONLY is False if hasattr(settings, "TAMIL_AGENT_ONLY") else True  # the default
    prompt = _prompt(lang, business, last, monkeypatch)
    path = GOLDEN / _name(lang, business, last)
    if os.environ.get("UPDATE_GOLDEN") == "1":
        GOLDEN.mkdir(parents=True, exist_ok=True)
        path.write_text(prompt, encoding="utf-8", newline="")
    assert prompt == path.read_text(encoding="utf-8")


@pytest.mark.parametrize("lang, business, last", [c for c in CASES if c[0] != "ta"])
def test_switch_on_other_languages_are_byte_for_byte_as_before(monkeypatch, lang, business, last):
    monkeypatch.setattr(settings, "TAMIL_AGENT_ONLY", True, raising=False)
    assert _prompt(lang, business, last, monkeypatch) == (GOLDEN / _name(lang, business, last)).read_text(encoding="utf-8")
