"""LLM_SINGLE_PROVIDER: one language model on at a time on the AI Providers page. No HTTP leaves the test."""
import pytest

from app.core.config import settings
from app.services import call_service, provider_registry as registry
from tests.test_ai_providers import (ANTHROPIC_KEY, BASE, GROQ_KEY, _seed, _with_db, put, run, secrets_key,  # noqa: F401
                                     select_)
from tests.test_llm_page_only import GROQ, OPENAI, OPENAI_KEY, build

CLAUDE_OFF = {"enabled": False, "model": "claude-opus-5-5", "priority": 3, "key": ANTHROPIC_KEY}


@pytest.fixture
def single(monkeypatch):
    monkeypatch.setattr(settings, "LLM_SINGLE_PROVIDER", True)


def on(view):
    return [p["id"] for p in view["providers"] if p["kind"] == "llm" and p["enabled"]]


def code(r):
    return r.status_code, r.json()["detail"]["code"]


def labels(p):
    return p.llm.labels


def rebuild():
    async def go(db):
        return await registry.build_call_providers(db, settings)

    return run(_with_db(go))


def test_off_by_default_and_several_stay_on(client, auth, monkeypatch):
    assert settings.LLM_SINGLE_PROVIDER is False
    p = build(monkeypatch, page_only=False, openai_llm=OPENAI, groq_llm=GROQ, anthropic_llm=CLAUDE_OFF)
    assert labels(p) == ["openai:gpt-6-luna", "groq:openai/gpt-oss-120b"]
    r = put(client, auth, "anthropic_llm", {"enabled": True})  # no question, nothing switched off
    assert r.status_code == 200 and r.json()["llm_single"] is False
    assert sorted(on(r.json())) == ["anthropic_llm", "groq_llm", "openai_llm"]
    assert not any("Only one language model" in w for w in r.json()["warnings"])


@pytest.mark.parametrize("page_only", [False, True])
def test_switching_one_on_asks_then_switches_the_others_off(client, auth, monkeypatch, single, page_only):
    build(monkeypatch, page_only=page_only, openai_llm=OPENAI, anthropic_llm=CLAUDE_OFF)
    r = put(client, auth, "anthropic_llm", {"enabled": True})
    assert code(r) == (409, "switches_off_others") and "switches off OpenAI (GPT)" in r.text and "no backup" in r.text
    assert on(client.get(BASE, headers=auth).json()) == ["openai_llm"]  # nothing changed yet

    r = put(client, auth, "anthropic_llm", {"enabled": True, "confirm": True})
    view = r.json()
    assert r.status_code == 200 and on(view) == ["anthropic_llm"] and view["usable_llm"] == ["anthropic_llm"]
    old = next(p for p in view["providers"] if p["id"] == "openai_llm")
    assert (old["key_source"], old["model"]) == ("saved", "gpt-6-luna")  # kept for switching back
    assert OPENAI_KEY not in r.text and ANTHROPIC_KEY not in r.text
    assert labels(rebuild()) == ["anthropic:claude-opus-5-5"]  # live calls: that one, no fallback


def test_the_switch_is_in_the_audit_log(client, auth, monkeypatch, single):
    from sqlalchemy import select

    from app.db.models import AiProviderAudit

    build(monkeypatch, openai_llm=OPENAI, anthropic_llm=CLAUDE_OFF)
    put(client, auth, "anthropic_llm", {"enabled": True, "confirm": True})

    async def last(db):
        return (await db.execute(select(AiProviderAudit).order_by(AiProviderAudit.id.desc()))).scalars().first()

    entry = run(_with_db(last))
    assert (entry.provider, entry.detail) == ("anthropic_llm", {"switched_off": ["openai_llm"], "fields": ["enabled"]})


@pytest.mark.parametrize("live", [True, False])
def test_one_without_a_key_never_replaces_the_working_one(client, auth, monkeypatch, single, live):
    build(monkeypatch, live=live, page_only=False, openai_llm=OPENAI)
    r = put(client, auth, "anthropic_llm", {"enabled": True, "confirm": True})
    assert code(r) == (400, "not_ready") and "Anthropic Claude" in r.text
    assert on(client.get(BASE, headers=auth).json()) == ["openai_llm"]
    r = put(client, auth, "anthropic_llm", {"enabled": True, "api_key": ANTHROPIC_KEY, "confirm": True})  # with its key
    assert r.status_code == 200 and on(r.json()) == ["anthropic_llm"]


def test_the_first_one_on_needs_no_question(client, auth, monkeypatch, single):
    build(monkeypatch, live=False, page_only=False, openai_llm={**OPENAI, "enabled": False})
    r = put(client, auth, "openai_llm", {"enabled": True})
    assert r.status_code == 200 and on(r.json()) == ["openai_llm"]


def test_several_left_on_from_before_use_the_first_only(client, auth, monkeypatch, single):
    p = build(monkeypatch, page_only=False, openai_llm=OPENAI, groq_llm=GROQ)
    assert labels(p) == ["openai:gpt-6-luna"]
    view = client.get(BASE, headers=auth).json()
    assert view["usable_llm"] == ["openai_llm"] and view["llm_single"] is True
    assert any("OpenAI (GPT). Also on but not used: Groq." in w for w in view["warnings"])
    r = put(client, auth, "groq_llm", {"enabled": False})
    assert r.status_code == 200 and not any("Also on" in w for w in r.json()["warnings"])


def test_switching_the_only_one_off_still_asks(client, auth, monkeypatch, single):
    build(monkeypatch, page_only=False, openai_llm=OPENAI)
    assert code(put(client, auth, "openai_llm", {"enabled": False})) == (409, "would_leave_no_llm")


def test_live_off_is_still_env(monkeypatch, single):
    assert build(monkeypatch, live=False, page_only=False, openai_llm=OPENAI) is None


def test_speech_rows_are_not_touched(client, auth, monkeypatch, single):
    build(monkeypatch, page_only=False, openai_llm=OPENAI)
    r = put(client, auth, "sarvam_stt", {"enabled": True})
    assert r.status_code == 200 and on(r.json()) == ["openai_llm"]
