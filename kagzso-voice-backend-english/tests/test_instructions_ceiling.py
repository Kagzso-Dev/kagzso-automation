"""The longest AI Conversation Instructions box an admin can allow (Dispatch Settings → AI agent instructions length,
AI_AGENT_INSTRUCTIONS_LIMITS.max = 13,000 characters, 2026-11-29) publishes and calls in every agent language.

Per language, two boxes of exactly 13,000 characters, each next to the longest everything-else an agent can have
(tests/fixtures/instructions_ceiling/<lang>.json, written by apps/api/test/aiAgentCompile.test.ts):
* "prose": lines of 80 characters in the language's own script - the most UTF-8 bytes (3 a letter in ta / hi / kn);
* "blank_lines": almost every line empty - the most prompt characters (each line quoted "> ").

Each must validate here (8,000 per block, 80 blocks, MAX_PROMPT_CHARS) and its prompt must fit agents.system_prompt,
a MySQL TEXT column (65,535 bytes) that is written on the first call, not at publish. If a built-in flow grows and
one of these fails, lower AI_AGENT_INSTRUCTIONS_LIMITS.max in packages/shared/src/aiAgents.ts (or widen the column).
Fake STT / LLM / TTS / Plivo: nothing real is called."""
from __future__ import annotations

import json
from pathlib import Path

import pytest
import sqlalchemy as sa

from app.core.config import settings
from app.db.models import Agent
from app.flows.loader import parse_flow
from app.flows.schema import MAX_BLOCK_CHARS, MAX_PROMPT_CHARS, render_blocks
from tests.test_autonomous_conversation import _dial
from tests.test_call_policy import _rows

FIXTURES = Path(__file__).parent / "fixtures" / "instructions_ceiling"
CEILING = 13000  # AI_AGENT_INSTRUCTIONS_LIMITS.max (packages/shared/src/aiAgents.ts)
SYSTEM_PROMPT_MAX_BYTES = 65535  # MySQL TEXT: agents.system_prompt (migrations/versions/0001_initial.py)
LANGUAGES = ["ta", "en", "hi", "kn"]
SHAPES = ["prose", "blank_lines"]


def _flow(monkeypatch, language: str, shape: str) -> dict:
    monkeypatch.setattr(settings, "CALL_LANGUAGE", language)
    return json.loads((FIXTURES / f"{language}.json").read_text(encoding="utf-8"))[shape]


def _box(data: dict) -> str:
    """The admin's box, from the instructions parts joined (each of its lines quoted with "> ")."""
    joined = "".join(b["text"] for b in data["blocks"] if b.get("id", "").startswith("ai_instructions"))
    body = joined.split("\n\n", 2)[2].rsplit("\n\n---\n\n", 1)[0]  # after the header and its intro, before the rule
    lines = body.split("\n")
    assert all(ln.startswith("> ") for ln in lines)
    return "\n".join(ln[2:] for ln in lines)


def test_every_language_has_both_boxes():
    assert sorted(p.stem for p in FIXTURES.glob("*.json")) == sorted(LANGUAGES)
    for lang in LANGUAGES:
        assert sorted(json.loads((FIXTURES / f"{lang}.json").read_text(encoding="utf-8"))) == sorted(SHAPES)


@pytest.mark.parametrize("language", LANGUAGES)
@pytest.mark.parametrize("shape", SHAPES)
def test_the_longest_box_publishes_and_fits_the_agent_row(monkeypatch, language, shape):
    data = _flow(monkeypatch, language, shape)
    assert data["language"] == language
    assert len(_box(data)) == CEILING  # the whole box, every character
    flow = parse_flow(data)  # what publish checks: blocks, block size, block count, MAX_PROMPT_CHARS
    assert len(flow.blocks) <= 80
    assert all(len(b.text) <= MAX_BLOCK_CHARS for b in flow.blocks if hasattr(b, "text"))
    prompt = render_blocks(flow)
    assert len(prompt) <= MAX_PROMPT_CHARS
    assert len(prompt.encode("utf-8")) <= SYSTEM_PROMPT_MAX_BYTES


def test_the_agent_row_is_still_a_text_column():
    """SYSTEM_PROMPT_MAX_BYTES is MySQL TEXT's size: a wider column would allow more, a narrower one less."""
    col = Agent.__table__.c.system_prompt.type
    assert type(col) is sa.Text and col.length is None


@pytest.mark.parametrize("language,shape", [("ta", "prose"), ("hi", "blank_lines")])
def test_a_call_with_the_longest_box_stores_the_whole_prompt(client, auth, fakes, sync_engine, monkeypatch, language, shape):
    """The most bytes (Tamil prose) and nearly the most characters (Hindi blank lines; Kannada autonomous calls are
    paused, AUTONOMOUS_CALLS_BLOCKED, so its two boxes are covered by the publish and byte checks above): the call's
    agent row keeps all of the prompt."""
    data = _flow(monkeypatch, language, shape)
    call_id, _ = _dial(client, auth, data, flow_id=f"ceiling_{language}_{shape}", customer_name="Ragul")
    stored = _rows(sync_engine, "select a.system_prompt from calls c join agents a on a.id = c.agent_id where c.id = :id",
                   call_id)[0][0]
    assert stored == render_blocks(parse_flow(data))
