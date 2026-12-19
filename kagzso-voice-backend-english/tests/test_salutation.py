"""app/core/salutation.py: the one place this backend decides Sir / Mam. tests/fixtures/madam_cases.json is checked by
Dispatch's packages/shared/src/salutation.ts too (apps/api/test/salutation.test.ts): both must agree."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.core.salutation import normalize_madam, title_for
from app.services import llm_service as llm

CASES = json.loads((Path(__file__).parent / "fixtures" / "madam_cases.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("text,expected", CASES)
def test_every_spelling_of_madam_is_mam(text, expected):
    assert normalize_madam(text) == expected
    assert normalize_madam(expected) == expected  # running it twice changes nothing


@pytest.mark.parametrize("gender,title", [
    ("male", "sir"), (" Male ", "sir"), ("female", "Mam"), ("FEMALE", "Mam"),
    (None, ""), ("", ""), ("unknown", ""), ("unspecified", ""), ("not specified", ""), ("other", ""),
])
def test_a_title_only_for_a_given_gender(gender, title):
    assert title_for(gender) == title


def test_no_title_leaves_no_comma_or_gap():
    line = "Hi {{customer_name}} {{title}}, am I speaking with {{customer_name}}, {{title_to_use}}?"
    say = lambda gender: llm.render_first_message(line, {"customer_name": "Alex", "gender": gender})
    assert say("unknown") == "Hi Alex, am I speaking with Alex?"
    assert say("male") == "Hi Alex sir, am I speaking with Alex, sir?"
    assert say("female") == "Hi Alex Mam, am I speaking with Alex, Mam?"


def test_typed_text_and_the_models_replies_say_mam():
    assert llm.render_first_message("Good morning Madam, {{time_greeting}}.", {"time_greeting": "Hi"}).startswith("Good morning Mam")
    assert "madam" not in llm.render_prompt("Say madam or MA'AM politely.", {}).lower()
    assert llm.clean_spoken_text("Sure ma'am, **thank you** Madam.") == "Sure Mam, thank you Mam."
