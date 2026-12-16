"""OpenAI on the AI Providers page, and LLM_PAGE_ONLY (the page as the only LLM source while live). All HTTP is mocked:
no paid request, no call."""
import asyncio
import json
import logging

import httpx
import pytest
from pydantic import SecretStr

from app.core.config import settings
from app.services import call_service, llm_service, provider_registry as registry
from app.services.llm_service import (MAX_REPLY_TOKENS, ChainLLMProvider, LLMError, NoLLMProvider, OpenAIProvider)
from tests.test_ai_providers import BASE, GROQ_KEY, _seed, _with_db, put, run, secrets_key, select_  # noqa: F401

OPENAI_KEY = "sk-test-openai-key-0123456789"
SSE = {"content-type": "text/event-stream"}


def sse(*chunks):
    return httpx.Response(200, headers=SSE, text="".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n")


def text_chunk(text, **choice):
    return {"choices": [{"index": 0, "delta": {"content": text}, "finish_reason": None, **choice}]}


def provider(handler, model="gpt-6-luna", level="minimal"):
    cfg = settings.model_copy(update={"LLM_PROVIDER": "openai", "LLM_MODEL": model, "LLM_API_KEY": SecretStr(OPENAI_KEY),
                                      "LLM_THINKING_LEVEL": level, "LLM_BASE_URL": ""})
    return OpenAIProvider(cfg, client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))


async def ask(p):
    return [d async for d in p._stream("You are Thaara.", [{"role": "user", "content": "ஆமா"}])]


# ------------------------------------------------------------------ the adapter
@pytest.mark.parametrize("model,level,effort,tokens", [
    ("gpt-6-luna", "minimal", "none", 260), ("gpt-6.1-terra", "", "none", 260),
    ("gpt-6.2-sol", "minimal", "low", 4096), ("gpt-6.3-astra", "none", "low", 4096),  # these reject "none"
    ("gpt-6-luna", "high", "high", 4096),
])
async def test_gpt6_request(model, level, effort, tokens):
    seen = []

    def handler(req):
        seen.append(req)
        return sse({"choices": [{"delta": {"role": "assistant", "content": ""}}]}, text_chunk("வணக்கம் "), text_chunk("sir."),
                   {"choices": [], "usage": None})

    token = MAX_REPLY_TOKENS.set(260)  # a Tamil agent call's reply cap
    try:
        assert await ask(provider(handler, model, level)) == ["வணக்கம் ", "sir."]  # piece by piece, as it arrives
    finally:
        MAX_REPLY_TOKENS.reset(token)
    body = json.loads(seen[0].content)
    assert str(seen[0].url) == "https://api.openai.com/v1/chat/completions"
    assert seen[0].headers["authorization"] == f"Bearer {OPENAI_KEY}" and OPENAI_KEY not in seen[0].content.decode()
    assert body == {"model": model, "stream": True, "store": False, "reasoning_effort": effort, "max_completion_tokens": tokens,
                    "messages": [{"role": "developer", "content": "You are Thaara."}, {"role": "user", "content": "ஆமா"}]}


async def test_other_openai_models_get_the_request_they_always_got():
    seen = []
    await ask(provider(lambda r: (seen.append(json.loads(r.content)), sse(text_chunk("ok")))[1], "some-model"))
    assert seen[0] == {"model": "some-model", "stream": True, "temperature": settings.LLM_TEMPERATURE,
                       "max_completion_tokens": settings.LLM_MAX_OUTPUT_TOKENS,
                       "messages": [{"role": "system", "content": "You are Thaara."}, {"role": "user", "content": "ஆமா"}]}


@pytest.mark.parametrize("answer,kind", [
    (httpx.Response(401, json={"error": {"message": f"Incorrect API key provided: {OPENAI_KEY}"}}), "auth"),
    (httpx.Response(429, json={"error": {"code": "credit_balance_exhausted", "message": "x"}}), "rate_limit"),
    (httpx.Response(503, json={"error": {"message": "overloaded"}}), "provider"),
    (sse({"error": {"code": "server_is_overloaded", "message": "private text"}}), "provider"),
    (sse({"choices": [{"delta": {"refusal": "I can't"}}]}), "blocked"),
    (sse({"choices": [{"delta": {}, "finish_reason": "content_filter"}]}), "blocked"),
])
async def test_openai_failures(answer, kind):
    with pytest.raises(LLMError) as err:
        await ask(provider(lambda r: answer))
    assert err.value.kind == kind and OPENAI_KEY not in str(err.value) and "private text" not in str(err.value)


# ------------------------------------------------------------------ the page
def row(view, pid):
    return next(p for p in view["providers"] if p["id"] == pid)


def test_openai_row(client, auth):
    view = client.get(BASE, headers=auth).json()
    p = row(view, "openai_llm")
    assert (p["label"], p["model"], p["enabled"], p["priority"]) == ("OpenAI (GPT)", "gpt-6-luna", False, 5)
    r = put(client, auth, "openai_llm", {"api_key": OPENAI_KEY, "enabled": True})
    assert r.status_code == 200 and OPENAI_KEY not in r.text
    assert row(r.json(), "openai_llm")["key_source"] == "saved" and r.json()["usable_llm"] == ["openai_llm"]


def build(monkeypatch, live=True, page_only=True, **rows):
    monkeypatch.setattr(settings, "LLM_PAGE_ONLY", page_only)
    registry.invalidate()
    registry._LAST_READ.clear()

    async def go(db):
        await _seed(db, live=live, **{k: dict(v) for k, v in rows.items()})  # _seed empties "key"
        return await registry.build_call_providers(db, settings)

    return run(_with_db(go))


OPENAI = {"enabled": True, "model": "gpt-6-luna", "priority": 1, "key": OPENAI_KEY}
GROQ = {"enabled": True, "model": "openai/gpt-oss-120b", "priority": 2, "key": GROQ_KEY}


def test_page_order_is_the_chain(monkeypatch):
    monkeypatch.setattr(settings, "LLM_FALLBACK_MODEL", "env-fallback")
    p = build(monkeypatch, groq_llm=GROQ, openai_llm=OPENAI,
              anthropic_llm={"enabled": False, "priority": 3, "key": "sk-ant-test-key-0123456789"},  # disabled
              gemini_llm={"enabled": True, "priority": 4})  # .env's provider: its .env key is not the page's
    assert isinstance(p.llm, ChainLLMProvider)
    assert p.llm.labels == ["openai:gpt-6-luna", "groq:openai/gpt-oss-120b"]


async def test_openai_failure_goes_to_the_next_row(caplog):
    cfg = settings
    ok = httpx.AsyncClient(transport=httpx.MockTransport(lambda r: sse(text_chunk("சரி sir."))))
    bad = httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(429, json={"error": {"message": "x"}})))
    links = [("openai", registry.build_llm("openai_llm", "gpt-6-luna", OPENAI_KEY, cfg)),
             ("groq", registry.build_llm("groq_llm", "openai/gpt-oss-120b", GROQ_KEY, cfg))]
    links[0][1]._client, links[1][1]._client = bad, ok
    with caplog.at_level(logging.INFO):
        out = [d async for d in ChainLLMProvider(cfg, links).stream_response("S", [], "hi", {})]
    assert out == ["சரி sir."] and "trying groq" in caplog.text
    assert OPENAI_KEY not in caplog.text and GROQ_KEY not in caplog.text


def test_nothing_usable_never_uses_env_and_refuses_the_call(client, auth, monkeypatch, caplog):
    p = build(monkeypatch, gemini_llm={"enabled": True, "priority": 1}, openai_llm={**OPENAI, "enabled": False})
    assert isinstance(p.llm, NoLLMProvider)
    assert registry.describe_call(p, p.stt, p.tts)["llm"] == ["none:"]

    async def ask_it():
        return [d async for d in p.llm.stream_response("S", [], "hi", {})]

    with pytest.raises(LLMError) as err:
        run(ask_it())
    assert err.value.kind == "not_configured"
    r = client.post("/api/calls/outbound", headers=auth, json={"contact_name": "Ragul", "phone_number": "+919876543210", "agent_name": "Priya"})
    assert r.status_code == 503 and "not placed" in r.text
    assert call_service.get_providers().plivo.placed == []  # refused before dialling
    lines = [x.getMessage() for x in caplog.records if "Call refused" in x.getMessage()]
    assert lines == ["Call refused before dialling (LLM_PAGE_ONLY, language English): No language model on the AI "
                     "Providers page is enabled with a saved key and a model"]
    assert not any(k in caplog.text for k in (OPENAI_KEY, "llm-test-key", "sarvam-test-key"))
    view = client.get(BASE, headers=auth).json()  # and the page says so
    assert any("new AI calls are refused until one is" in w for w in view["warnings"])


def test_the_last_llm_cannot_be_switched_off_while_live(client, auth, monkeypatch):
    build(monkeypatch, openai_llm=OPENAI)
    r = put(client, auth, "openai_llm", {"enabled": False, "confirm": True})
    assert r.status_code == 400 and r.json()["detail"]["code"] == "last_llm"
    assert put(client, auth, "openai_llm", {"remove_key": True, "confirm": True}).status_code == 400


def test_live_needs_a_usable_llm(client, auth, monkeypatch):
    build(monkeypatch, live=False)
    r = select_(client, auth, {"live": True, "confirm": True})
    assert r.status_code == 400 and r.json()["detail"]["code"] == "no_usable_llm"


def test_settings_unreadable_keeps_the_last_page_chain(monkeypatch):
    build(monkeypatch, openai_llm=OPENAI)

    async def go():
        first = await registry.providers_for_call()
        registry.invalidate()

        async def broken(db, cfg):
            raise RuntimeError("db down")

        monkeypatch.setattr(registry, "build_call_providers", broken)
        return first, await registry.providers_for_call()

    async def wrapped(db):
        return await go()

    first, second = run(_with_db(wrapped))
    assert first is second and first.llm.labels == ["openai:gpt-6-luna"]


# ------------------------------------------------------------------ switch off = as before
def test_live_off_is_env_either_way(monkeypatch):
    for page_only in (False, True):
        assert build(monkeypatch, live=False, page_only=page_only, openai_llm=OPENAI) is None


def test_switch_off_is_as_before(client, auth, monkeypatch):
    assert settings.LLM_PAGE_ONLY is False
    p = build(monkeypatch, page_only=False, gemini_llm={"enabled": True, "priority": 1})
    assert p.llm.labels == ["gemini:test-model"]  # .env's key and model, as today
    assert p.llm.links[0][1].cfg.LLM_API_KEY.get_secret_value() == "llm-test-key"


def test_switch_off_with_nothing_usable_is_the_env_llm(monkeypatch):
    p = build(monkeypatch, page_only=False)
    assert p.llm is call_service.get_providers().llm

    async def problem(db):
        return await registry.page_only_problem(db, settings)

    assert run(_with_db(problem)) is None


CALL = {"contact_name": "Ragul", "phone_number": "+919876543210", "agent_name": "Priya"}


@pytest.mark.parametrize("live", [False, None, True])  # None: nothing was ever saved on the page
def test_page_only_off_never_refuses_and_live_off_is_env(client, auth, monkeypatch, caplog, live):
    """Today's behaviour: with nothing usable on the page the call is dialled and the .env LLM answers it."""
    if live is None:
        registry.invalidate()
    else:
        build(monkeypatch, live=live, page_only=False, openai_llm={**OPENAI, "enabled": False})
    env = call_service.get_providers()

    async def used(db):
        return await registry.providers_for_call()

    p = run(_with_db(used))
    assert p.llm is env.llm and (live is True or p is env)
    r = client.post("/api/calls/outbound", headers=auth, json=CALL)
    assert r.status_code < 300, r.text
    assert len(env.plivo.placed) == 1 and "Call refused" not in caplog.text


@pytest.mark.parametrize("fields", [{"enabled": False, "key": GROQ_KEY}, {"enabled": True}, {"enabled": True, "key": ""}])
@pytest.mark.parametrize("page_only", [False, True])
def test_a_disabled_row_or_one_without_a_key_is_skipped(monkeypatch, page_only, fields):
    p = build(monkeypatch, page_only=page_only, groq_llm={"model": "openai/gpt-oss-120b", "priority": 1, **fields},
              openai_llm={**OPENAI, "priority": 2})
    assert p.llm.labels == ["openai:gpt-6-luna"]


@pytest.mark.parametrize("order", [["openai_llm", "groq_llm"], ["groq_llm", "openai_llm"]])
def test_moving_rows_changes_the_chain(client, auth, monkeypatch, order):
    build(monkeypatch, openai_llm=OPENAI, groq_llm=GROQ)
    full = order + ["sarvam_llm", "anthropic_llm", "gemini_llm"]
    r = select_(client, auth, {"llm_order": full})
    assert r.status_code == 200 and r.json()["llm_order"] == full and r.json()["usable_llm"] == order

    async def go(db):
        return (await registry.build_call_providers(db, settings)).llm.labels

    names = {"openai_llm": "openai:gpt-6-luna", "groq_llm": "groq:openai/gpt-oss-120b"}
    assert run(_with_db(go)) == [names[x] for x in order]


# ------------------------------------------------------------------ a reply, from OpenAI's stream into TTS
class Gated(httpx.AsyncByteStream):
    """An SSE answer sent piece by piece: an asyncio.Event in `parts` holds it until the test sets it."""

    def __init__(self, *parts):
        self.parts = parts

    async def __aiter__(self):
        for part in self.parts:
            if isinstance(part, asyncio.Event):
                await part.wait()
            elif isinstance(part, Exception):
                raise part
            else:
                yield f"data: {part if isinstance(part, str) else json.dumps(part)}\n\n".encode()
                await asyncio.sleep(0)


def chain(monkeypatch, openai, groq, model="gpt-6-luna"):
    """The page's chain GPT -> Groq with both hosts mocked; seen = the requests each got."""
    seen = {"openai": [], "groq": []}

    def client_for(name, answer):
        def handler(req):
            seen[name].append(req)
            out = answer()
            return httpx.Response(200, headers=SSE, stream=out) if isinstance(out, Gated) else out
        return httpx.AsyncClient(transport=httpx.MockTransport(handler))

    monkeypatch.setitem(registry._LLM_CLIENTS, "openai", client_for("openai", openai))
    monkeypatch.setitem(registry._LLM_CLIENTS, "groq", client_for("groq", groq))
    links = [("openai", registry.build_llm("openai_llm", model, OPENAI_KEY, settings)),
             ("groq", registry.build_llm("groq_llm", "openai/gpt-oss-120b", GROQ_KEY, settings))]
    return ChainLLMProvider(settings, links), seen


class _Sender:
    async def send_audio(self, mulaw): ...
    async def clear(self): ...
    async def checkpoint(self, name): ...


def start_reply(llm):
    """One live reply of a real CallSession: the LLM's stream cut into sentences and sent to (fake) TTS."""
    providers = call_service.get_providers()
    providers.llm = llm
    ctx = call_service.CallContextData(call_id="c-gpt", agent_prompt="You are Thaara.", variables={})
    s = call_service.CallSession(ctx, _Sender(), providers)
    st, m = call_service._TurnState(user_text="சொல்லுங்க", record_user=True), call_service.TurnMetrics()
    task = asyncio.create_task(s._speak_streaming(st, m, asyncio.create_task(s.tts.open_stream())))
    return task, st, providers.tts


async def until(check):
    for _ in range(300):
        if check():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("never happened")


@pytest.mark.parametrize("model", ["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.3-astra"])
async def test_gpt6_speaks_each_sentence_before_the_next_is_written(monkeypatch, model):
    more, end = asyncio.Event(), asyncio.Event()
    llm, seen = chain(monkeypatch, lambda: Gated(text_chunk("வணக்கம் "), text_chunk("sir. நாங்க "), more,
                                                 text_chunk("website பண்றோம். உங்களுக்கு "), end,
                                                 text_chunk("வேணுமா?"), "[DONE]"),
                      lambda: pytest.fail("the next row was asked"), model)
    task, st, tts = start_reply(llm)
    await until(lambda: tts.streams and tts.streams[-1].texts)
    assert tts.streams[-1].texts == ["வணக்கம் sir."] and not more.is_set()  # spoken while the model is still writing
    more.set()
    await until(lambda: len(tts.streams[-1].texts) == 2)
    assert tts.streams[-1].texts[1] == "நாங்க website பண்றோம்."
    end.set()
    await asyncio.wait_for(task, 5)
    assert tts.streams[-1].texts[2:] == ["உங்களுக்கு வேணுமா?"]
    assert len(seen["openai"]) == 1 and seen["groq"] == []
    sent = json.loads(seen["openai"][0].content)
    assert sent["stream"] is True and "temperature" not in sent and "top_p" not in sent


@pytest.mark.parametrize("failure", [
    lambda: httpx.Response(401, json={"error": {"message": f"Incorrect API key provided: {OPENAI_KEY}"}}),
    lambda: httpx.Response(429, json={"error": {"message": "x"}}),
    lambda: httpx.Response(400, json={"error": {"message": f"bad request {OPENAI_KEY}"}}),
    lambda: Gated(httpx.ReadTimeout("slow")),
    lambda: Gated({"error": {"code": "server_is_overloaded"}}),
])
async def test_a_failure_before_speech_is_answered_by_the_next_row(monkeypatch, caplog, failure):
    llm, seen = chain(monkeypatch, failure, lambda: Gated(text_chunk("சரி sir. "), text_chunk("சொல்லுங்க."), "[DONE]"))
    with caplog.at_level(logging.DEBUG):
        task, st, tts = start_reply(llm)
        await asyncio.wait_for(task, 5)
    assert tts.streams[-1].texts == ["சரி sir.", "சொல்லுங்க."]  # only the next row's words, once
    assert len(seen["openai"]) == len(seen["groq"]) == 1
    assert "trying groq" in caplog.text
    assert OPENAI_KEY not in caplog.text and GROQ_KEY not in caplog.text


async def test_a_slow_first_row_is_replaced_before_speech(monkeypatch):
    monkeypatch.setattr(settings, "LLM_PRIMARY_FIRST_TOKEN_TIMEOUT_SECONDS", 0.05)
    llm, seen = chain(monkeypatch, lambda: Gated(asyncio.Event()), lambda: Gated(text_chunk("சரி sir."), "[DONE]"))
    task, st, tts = start_reply(llm)
    await asyncio.wait_for(task, 5)
    assert tts.streams[-1].texts == ["சரி sir."] and len(seen["groq"]) == 1


@pytest.mark.parametrize("failure", [httpx.ReadTimeout("slow"), {"error": {"code": "server_is_overloaded"}}])
async def test_no_switch_once_speech_has_started(monkeypatch, failure):
    llm, seen = chain(monkeypatch, lambda: Gated(text_chunk("வணக்கம் sir. நாங்க "), failure),
                      lambda: pytest.fail("the next row was asked after speech started"))
    task, st, tts = start_reply(llm)
    with pytest.raises(LLMError):
        await asyncio.wait_for(task, 5)
    assert tts.streams[-1].texts == ["வணக்கம் sir."] and seen["groq"] == []


# ------------------------------------------------------------------ the key
async def test_the_key_is_only_in_the_authorization_header(monkeypatch, caplog):
    llm, seen = chain(monkeypatch, lambda: Gated(text_chunk("சரி sir."), "[DONE]"), lambda: None)
    prompts = []
    real = llm_service.turn_system_prompt
    monkeypatch.setattr(llm_service, "turn_system_prompt", lambda *a, **k: prompts.append(real(*a, **k)) or prompts[-1])
    with caplog.at_level(logging.DEBUG):
        task, st, tts = start_reply(llm)
        await asyncio.wait_for(task, 5)
        session_view = registry.describe_call(call_service.get_providers(), call_service.get_providers().stt, tts)
    req = seen["openai"][0]
    assert [k for k, v in req.headers.items() if OPENAI_KEY in v] == ["authorization"]
    assert prompts and not any(OPENAI_KEY in x for x in (req.content.decode(), str(req.url), caplog.text, *prompts,
                                                         json.dumps(session_view)))


def test_the_key_is_in_no_response_error_or_audit_row(client, auth, sync_engine, monkeypatch, caplog):
    from sqlalchemy import text

    answers = [httpx.Response(401, json={"error": {"message": f"Incorrect API key provided: {OPENAI_KEY}"}}),
               sse(text_chunk("OK"))]
    monkeypatch.setitem(registry._LLM_CLIENTS, "openai",
                        httpx.AsyncClient(transport=httpx.MockTransport(lambda r: answers.pop(0))))
    with caplog.at_level(logging.DEBUG):
        shown = [put(client, auth, "openai_llm", {"api_key": OPENAI_KEY, "enabled": True}),
                 put(client, auth, "openai_llm", {"api_key": OPENAI_KEY + " with a space"}),
                 client.post(f"{BASE}/providers/openai_llm/test", headers=auth),  # Test connection, mocked
                 client.post(f"{BASE}/providers/openai_llm/test", headers=auth),
                 client.get(BASE, headers=auth)]
    assert [r.status_code for r in shown] == [200, 422, 200, 200, 200]
    assert [r.json()["test"]["status"] for r in shown[2:4]] == ["error", "ok"]
    with sync_engine.connect() as c:
        stored = str(c.execute(text("select * from ai_provider_audit")).all()) + str(
            c.execute(text("select * from ai_provider_settings")).all())
    assert "openai_llm" in stored and not any(OPENAI_KEY in x for x in (stored, caplog.text, *(r.text for r in shown)))
