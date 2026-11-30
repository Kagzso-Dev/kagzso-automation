"""A Tamil AI Agent's two-step identity opening (call_service.identity_opening_parts): the greeting alone, then the
identity question once. What the customer says in reply to that question is the LLM's to answer - a short sound
("ஆ", "ம்") on a tuned call included (2026-11-30): it reaches the LLM as the customer's words, as on an untuned call,
never as AGENT_SOUND_INSTRUCTION ("... ask your last question again"), which made the LLM ask the question twice.
A sound said to anything else - the greeting, a later line, a one-line opening - is handled exactly as before."""
from __future__ import annotations

import time

import pytest

from app.core.config import settings
from app.services import call_service as cs
from tests.conftest import silence_mulaw
from tests.test_autonomous_conversation import _dial, _flow
from tests.test_call_policy import _agent_lines, _rows
from tests.test_nila_flow import _send, _start, _until
from tests.test_reply_speed import _ack, _events, _wait_for, said  # noqa: F401
from tests.test_turn_tuning import AFTER, BALANCED, SAID

GREETING = "Hello. {{time_greeting}}, {{title_to_use}}. நான் Thaara, Kagzso Automation-ல இருந்து பேசுறேன்."
OPENING = GREETING + " Am I speaking with {{customer_name}}, {{title_to_use}}?"
QUESTION = "Am I speaking with Kumar, Sir?"
# A typed question without "?": no split, the opening is said as one line (as before the two-step opening).
ONE_LINE_OPENING = GREETING + " {{customer_name}} {{title_to_use}} தானே பேசுறது."
REPLY = "சரி sir, ரொம்ப நன்றி. இப்போ இரண்டு நிமிஷம் பேசலாமா?"
SOUND_NOTE = cs.AGENT_SOUND_INSTRUCTION.split("{sound}")[0]  # "(The customer made only a short sound after ..."
TUNED = pytest.mark.parametrize("tuned", [True, False], ids=["tuned", "untuned"])


@pytest.fixture
def ringing(monkeypatch):
    monkeypatch.setattr(settings, "AGENT_FIXED_GREETING", False)  # the flow decides, not the backend's switch
    monkeypatch.setattr(settings, "GREETING_PRERENDER", True)
    monkeypatch.setattr(settings, "INDIC_WORD_SPLIT", True)  # as the Tamil backend runs (.env.ta)


def _call(client, auth, fakes, monkeypatch, tuned, opening=OPENING, language="ta"):
    flow = _flow(language, monkeypatch)
    flow["greeting"] = {"text": opening}
    flow["autonomous"]["fixed_greeting"] = True
    fakes.llm.reply = REPLY
    extra = {"voice_tuning": BALANCED} if tuned else {}
    return _dial(client, auth, flow, customer_name="Kumar", **extra)


def _says(ws, said, text):  # noqa: F811
    said["text"] = text
    _send(ws, SAID + AFTER)
    _ack(ws, _until(ws, "checkpoint"))
    time.sleep(0.2)


def _to_the_question(ws, said):  # noqa: F811
    """Greeting (the customer is silent, so the agent greets first), a pickup "ஹலோ", then the identity question."""
    _start(ws)
    _ack(ws, _until(ws, "checkpoint"))
    _says(ws, said, "ஹலோ")


def _end(ws):
    _send(ws, silence_mulaw(200))
    ws.send_text('{"event": "stop"}')


def _lines(sync_engine, call_id, count):
    _wait_for(lambda: len(_agent_lines(sync_engine, call_id)) >= count, 3.0)
    return _agent_lines(sync_engine, call_id)


def _customer_rows(sync_engine, call_id):
    return [r[0] for r in _rows(sync_engine, "select text from transcripts where call_id = :id and speaker = 'customer' "
                                              "order by id", call_id)]


def _sent(fakes):
    """Every customer turn the LLM was sent (the last message of each request)."""
    return [m[-1]["content"] for m in fakes.llm.seen_messages]


# ------------------------------------------------------------------ the first reply to the question
@TUNED
@pytest.mark.parametrize("reply", ["ஆமா", "ஆமாம்", "yes", "சொல்லுங்க", "நான் தான்"])
def test_a_first_yes_goes_to_the_llm_and_the_question_is_spoken_once(client, auth, fakes, sync_engine, monkeypatch,
                                                                    ringing, said, reply, tuned):  # noqa: F811
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned)
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        assert len(fakes.llm.seen_messages) == 0  # greeting and question are the system's
        _says(ws, said, reply)
        _end(ws)
    lines = _lines(sync_engine, call_id, 3)
    assert lines[1:] == [QUESTION, REPLY]
    assert [line for line in lines if "speaking with" in line] == [QUESTION]
    assert len(fakes.llm.seen_messages) == 1
    assert _sent(fakes)[0].startswith(reply) and SOUND_NOTE not in _sent(fakes)[0]
    assert [m["content"] for m in fakes.llm.seen_messages[0] if m["role"] == "user"][-1].startswith(reply)


@TUNED
@pytest.mark.parametrize("sound", ["ஆ", "ம்", "உம்"])
def test_a_sound_after_the_question_is_the_customers_reply(client, auth, fakes, sync_engine, monkeypatch, ringing,
                                                           said, sound, tuned):  # noqa: F811
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned)
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        _says(ws, said, sound)
        history = list(cs.ACTIVE_SESSIONS[call_id].history)
        _end(ws)
    assert _lines(sync_engine, call_id, 3)[1:] == [QUESTION, REPLY]
    assert len(fakes.llm.seen_messages) == 1
    sent = _sent(fakes)[0]
    assert sent.startswith(sound) and SOUND_NOTE not in sent  # the words, never "ask your last question again"
    assert history[-3:] == [{"role": "assistant", "content": QUESTION}, {"role": "user", "content": sound},
                            {"role": "assistant", "content": REPLY}]  # recorded as the reply to the question
    assert _customer_rows(sync_engine, call_id)[-1] == sound  # in the transcript as said, not "[filler] ..."
    assert not _events(sync_engine, call_id, "checkin_sent")


# ------------------------------------------------------------------ everything else: as before
@TUNED
def test_a_sound_to_the_greeting_still_only_asks_the_question(client, auth, fakes, sync_engine, monkeypatch, ringing,
                                                              said, tuned):  # noqa: F811
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned)
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _start(ws)
        _ack(ws, _until(ws, "checkpoint"))  # the greeting
        _says(ws, said, "ஆ")
        _end(ws)
    assert _lines(sync_engine, call_id, 2)[1:] == [QUESTION]
    assert fakes.llm.seen_messages == []  # a pickup sound: never an answer, never the LLM's
    assert not _events(sync_engine, call_id, "checkin_sent")


def test_a_sound_after_a_later_line_still_gets_the_sound_instruction(client, auth, fakes, sync_engine, monkeypatch,
                                                                     ringing, said):  # noqa: F811
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        _says(ws, said, "ஆமா")
        _says(ws, said, "ம்")  # to the LLM's question, not the identity question
        _end(ws)
    assert len(fakes.llm.seen_messages) == 2
    assert _sent(fakes)[1].startswith(cs.AGENT_SOUND_INSTRUCTION.format(sound="ம்"))
    assert len(_events(sync_engine, call_id, "checkin_sent")) == 1


def test_a_one_line_opening_still_gets_the_sound_instruction(client, auth, fakes, sync_engine, monkeypatch, ringing,
                                                             said):  # noqa: F811
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True, opening=ONE_LINE_OPENING)
    assert cs.ACTIVE_SESSIONS.get(call_id) is None
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _start(ws)
        _ack(ws, _until(ws, "checkpoint"))  # the whole opening, one line
        assert cs.ACTIVE_SESSIONS[call_id]._identity_split is None
        _says(ws, said, "ம்")
        _end(ws)
    assert _lines(sync_engine, call_id, 2)[0].endswith("Kumar Sir தானே பேசுறது.")
    assert len(fakes.llm.seen_messages) == 1
    assert _sent(fakes)[0].startswith(cs.AGENT_SOUND_INSTRUCTION.format(sound="ம்"))


def test_another_language_has_no_tuned_sound_path_at_all(client, auth, fakes, sync_engine, monkeypatch, ringing,
                                                         said):  # noqa: F811
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True, language="en")  # tuning sent, and ignored
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        assert cs.ACTIVE_SESSIONS[call_id]._tuning is None
        _says(ws, said, "hmm")
        _end(ws)
    assert len(fakes.llm.seen_messages) == 1
    assert _sent(fakes)[0] == "hmm"  # the words, exactly as before this change
    assert not _events(sync_engine, call_id, "checkin_sent")
