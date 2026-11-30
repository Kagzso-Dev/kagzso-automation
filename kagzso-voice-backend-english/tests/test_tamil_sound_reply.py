"""TAMIL_SOUND_RULES (2026-11-30): a lone sound on a Tamil AI Agent's tuned call with a two-step identity opening.

The reply waits TAMIL_SOUND_HOLD_MS for more words, then follows the agent's last line: after the identity question a
sound is never a yes (one short check), after a yes/no question a yes sound ("ம்", "ஆ", "mm-hmm", "uh-huh") is a yes,
after any other question one short nudge, after a statement the agent carries on. The question is never said again.

Real transcript (before this change): "Am I speaking with Kumar, Sir?" + "uh" -> "Sir, நான் Kumar, Sir-கிட்ட தான்
பேசுறேனா?"; "இப்போ ஒரு few minutes இத பத்தி discuss பண்ணலாமா?" + "ம்" -> the same question again.

Off (default), English, one-line openings and fixed-lines calls: exactly as before."""
from __future__ import annotations

import time

import pytest

from app.core.config import settings
from app.services import call_service as cs
from app.services import turn_tuning as tt
from tests.test_identity_two_step import (ONE_LINE_OPENING, QUESTION, REPLY, _call, _customer_rows, _end,
                                          _lines, _says, _sent, _to_the_question)
from tests.test_identity_two_step import ringing  # noqa: F401  (fixture)
from tests.test_reply_speed import _ack, _events, said  # noqa: F401
from tests.test_nila_flow import _send, _until
from tests.test_turn_tuning import AFTER, SAID

TA = tt.LANGUAGE_RULES["ta"]
PITCH = "இப்போ ஒரு few minutes இத பத்தி discuss பண்ணலாமா?"  # the real call's question
BAD_IDENTITY = "Sir, நான் Kumar, Sir-கிட்ட தான் பேசுறேனா?"  # what the real call said after "uh"
CHECK = tt.TAMIL_SOUND_CHECK_LINE
CARRY_ON = "சரி sir. நாங்க AI calling software பண்றோம்."


@pytest.fixture
def rules_on(monkeypatch):
    monkeypatch.setattr(settings, "TAMIL_SOUND_RULES", True)
    monkeypatch.setattr(settings, "TAMIL_SOUND_HOLD_MS", 0)  # the hold has its own tests


def _note(plan, sound):
    return cs.SOUND_INSTRUCTIONS[plan].format(sound=sound)


# ------------------------------------------------------------------ the lists (native-speaker reviewed)
@pytest.mark.parametrize("text", ["ம்", "ம.", "ம்ம்", "ம் ம்", "ம", "உம்", "உம்ம்", "ஆ", "ஆ...", "ஆஆ", "mm", "mhm",
                                  "mm-hmm", "uh-huh", "ம் ஆ"])
def test_yes_sounds(text):
    assert TA.sound_kind(text) == tt.YES


@pytest.mark.parametrize("text", ["ம்ம்ம்", "ம்ம்ம்ம்", "ஹ்ம்", "ஹ்ம்ம்", "ஹ்ம்ம்ம்", "ஹம்", "ஹம்ம்", "hm", "hmm", "hmm.",
                                  "hmmm", "mmm", "ம் hmm"])
def test_thinking_sounds(text):
    assert TA.sound_kind(text) == tt.THINKING


@pytest.mark.parametrize("text", ["அ", "ஆஆஆ", "உ", "ஊ", "ஏ", "ஓ", "ஹா", "ஹா?", "ஹ", "ஆஹா", "ஆஹ்", "அஹ்", "ஓஹோ", "ஓஹ்",
                                  "ஹூம்", "uh", "uhh", "um", "umm", "ah", "ahh", "Ahh...", "aah", "aa", "er", "erm", "eh",
                                  "oh", "ooh", "huh", "aha", "oho", "uh ம்"])
def test_neutral_sounds(text):
    assert TA.sound_kind(text) == tt.NEUTRAL


@pytest.mark.parametrize("text", ["ம் சரி", "ஆ ஆமா", "ஆமா", "ஆமாம்", "சொல்லுங்க", "நான் தான்", "yes", "okay", "இல்ல", ""])
def test_real_words_are_never_a_sound(text):
    assert TA.sound_kind(text) is None


def test_aa_has_its_own_list():
    assert tt.TAMIL_AA_SOUNDS == {"ஆ", "ஆஆ"} and tt.TAMIL_AA_IS_YES
    assert tt.TAMIL_AA_SOUNDS <= tt.TAMIL_SOUNDS.yes and not tt.TAMIL_AA_SOUNDS & tt.TAMIL_YES_SOUNDS


def test_aa_moved_to_neutral_needs_no_logic_change():
    moved = tt.LanguageRules(**{**TA.__dict__, "sound": tt.SoundRules(**{**tt.TAMIL_SOUNDS.__dict__,
                                                                          "yes": tt.TAMIL_YES_SOUNDS})})
    assert moved.sound_kind("ஆ") == tt.NEUTRAL and moved.sound_kind("ம்") == tt.YES


@pytest.mark.parametrize("line, kind", [
    ("இதுல உங்களுக்கு interest இருக்கா?", tt.YES_NO),
    ("ஒரு 2 நிமிஷம் பேசலாமா sir?", tt.YES_NO),
    ("நான் details WhatsApp-ல அனுப்பலாமா?", tt.YES_NO),
    ("உங்க business-க்கு இது useful-ஆ இருக்குமா?", tt.YES_NO),
    ("இது ஓகே தானே, இல்லையா?", tt.YES_NO),
    (PITCH, tt.YES_NO),
    (QUESTION, tt.YES_NO),  # but the identity question is checked first
    ("நன்றி sir. நாளைக்கு அனுப்பறேன். சரியா?", tt.YES_NO),  # the last sentence decides
    # a yes/no ending without "?"
    ("இப்போ ஒரு few minutes இத பத்தி discuss பண்ணலாமா", tt.YES_NO),
    ("நன்றி sir. இது உங்களுக்கு interest இருக்கா", tt.YES_NO),
    ("சரி, நான் அனுப்பவா", tt.YES_NO),
    ("இது ஓகே வா", tt.YES_NO),
    ("Sir, இது உங்களுக்கு useful-ஆ", tt.YES_NO),
    ("இதுல உங்களுக்கு interest இருக்கா? ...", tt.YES_NO),  # an interrupted line
    # what / how and choice questions
    ("உங்க business என்ன sir?", tt.OPEN),
    ("எத்தனை staff இருக்காங்க?", tt.OPEN),
    ("எப்போ call பண்ணலாம்?", tt.OPEN),
    ("What time is good for you?", tt.OPEN),
    ("WhatsApp-ஆ email-ஆ?", tt.OPEN),
    ("WhatsApp-ல அனுப்பவா அல்லது email-ல அனுப்பவா?", tt.OPEN),
    ("எங்க இருக்கீங்க?", tt.OPEN),  # "எங்க" first: where
    ("எங்க company பத்தி சொல்லலாமா?", tt.OPEN),  # the rule as approved: "எங்க" first
    ("எப்படி இருக்கா", tt.OPEN),
    # statements
    ("நாங்க AI calling software பண்றோம்.", tt.STATEMENT),
    ("எங்க company AI calling பண்றோம்.", tt.STATEMENT),  # "எங்க" = our, and no question
    ("நாங்க என்ன பண்றோம்னா, AI calling.", tt.STATEMENT),  # a question word in a statement asks nothing
    ("சரி sir.", tt.STATEMENT),
    ("", tt.STATEMENT),
    (None, tt.STATEMENT),
])
def test_what_the_agents_line_asked(line, kind):
    assert TA.question_kind(line) == kind


def test_other_languages_have_no_sound_rules():
    for lang in ("en", "hi", "te", "kn"):
        rules = tt.rules_for(lang)
        assert rules is None or rules.sound is None


def test_the_switch_is_off_by_default():
    assert type(settings).model_fields["TAMIL_SOUND_RULES"].default is False
    assert type(settings).model_fields["TAMIL_SOUND_HOLD_MS"].default == 1500


# ------------------------------------------------------------------ the real transcript
@pytest.mark.parametrize("sound", ["uh", "ஆ", "ம்", "உம்", "ஹா", "hmm", "mm-hmm"])
def test_a_sound_after_the_identity_question_is_never_a_yes(client, auth, fakes, sync_engine, monkeypatch, ringing,
                                                            said, rules_on, sound):  # noqa: F811
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    fakes.llm.reply = "Sir, கேக்குதா?"
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        _says(ws, said, sound)
        history = list(cs.ACTIVE_SESSIONS[call_id].history)
        _end(ws)
    assert _lines(sync_engine, call_id, 3)[1:] == [QUESTION, "Sir, கேக்குதா?"]
    assert _sent(fakes) == [_note("identity", sound) + tt.TAMIL_REPLY_REMINDER]
    assert {"role": "user", "content": sound} not in history  # not recorded as the customer's answer
    assert _customer_rows(sync_engine, call_id)[-1] == f"[filler] {sound}"


def test_real_transcript_uh_never_asks_the_identity_question_again(client, auth, fakes, sync_engine, monkeypatch,
                                                                   ringing, said, rules_on):  # noqa: F811
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    fakes.llm.reply = BAD_IDENTITY  # what the model said on the real call
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        _says(ws, said, "uh")
        _end(ws)
    lines = _lines(sync_engine, call_id, 3)
    assert lines[1:] == [QUESTION, CHECK]  # the short check, never BAD_IDENTITY
    assert not [line for line in lines if "Kumar" in line and line != QUESTION]
    assert _events(sync_engine, call_id, "repeat_question_skipped")


@pytest.mark.parametrize("reply", ["ஆமா", "சொல்லுங்க", "நான் தான்", "yes", "ம் சரி"])
def test_real_words_after_the_identity_question_still_count(client, auth, fakes, sync_engine, monkeypatch, ringing,
                                                            said, rules_on, reply):  # noqa: F811
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        _says(ws, said, reply)
        _end(ws)
    assert _lines(sync_engine, call_id, 3)[1:] == [QUESTION, REPLY]
    assert _sent(fakes)[0].startswith(reply)
    assert not _events(sync_engine, call_id, "checkin_sent")


def test_real_transcript_m_after_the_pitch_is_a_yes(client, auth, fakes, sync_engine, monkeypatch, ringing, said,
                                                    rules_on):  # noqa: F811
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    fakes.llm.replies = [PITCH, PITCH]  # the real call: the model said the question again
    fakes.llm.reply = "சரி sir."
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        _says(ws, said, "ஆமா")
        _says(ws, said, "ம்")
        _end(ws)
    lines = _lines(sync_engine, call_id, 4)
    assert lines[1:] == [QUESTION, PITCH, CHECK]
    assert lines.count(PITCH) == 1  # never twice
    assert _sent(fakes)[1] == _note("yes", "ம்") + tt.TAMIL_REPLY_REMINDER


def test_a_yes_reply_keeps_everything_but_the_question(client, auth, fakes, sync_engine, monkeypatch, ringing, said,
                                                       rules_on):  # noqa: F811
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    fakes.llm.replies = [PITCH, CARRY_ON + " " + PITCH]
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        _says(ws, said, "ஆமா")
        _says(ws, said, "ம்")
        _end(ws)
    assert _lines(sync_engine, call_id, 4)[1:] == [QUESTION, PITCH, CARRY_ON]


@pytest.mark.parametrize("sound", ["ம்", "ஆ", "mm-hmm", "uh-huh", "ம் ம்"])
def test_a_yes_sound_after_a_yes_no_question(client, auth, fakes, sync_engine, monkeypatch, ringing, said, rules_on,
                                             sound):  # noqa: F811
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    fakes.llm.replies = [PITCH, CARRY_ON]
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        _says(ws, said, "ஆமா")
        _says(ws, said, sound)
        _end(ws)
    assert _lines(sync_engine, call_id, 4)[1:] == [QUESTION, PITCH, CARRY_ON]
    assert _sent(fakes)[1].startswith(_note("yes", sound))
    assert "confirm it in one short line" in _sent(fakes)[1]  # before a callback time or ending the call


@pytest.mark.parametrize("first, sound, plan", [
    (PITCH, "uh", "nudge"),  # a yes/no question, a neutral sound
    (PITCH, "hmm", "nudge"),  # thinking
    (PITCH, "ம்ம்ம்", "nudge"),
    (PITCH, "ஹா", "nudge"),
    ("உங்க business என்ன sir?", "ம்", "nudge"),  # a "what" question: "ம்" is no answer
    ("WhatsApp-ஆ email-ஆ?", "ம்", "nudge"),  # a choice
    ("நாங்க AI calling software பண்றோம்.", "ம்", "listening"),  # a statement
    ("நாங்க AI calling software பண்றோம்.", "uh", "listening"),
])
def test_every_other_sound_by_the_agents_last_line(client, auth, fakes, sync_engine, monkeypatch, ringing, said,
                                                   rules_on, first, sound, plan):  # noqa: F811
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    fakes.llm.replies = [first, "சொல்லுங்க sir."]
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        _says(ws, said, "ஆமா")
        _says(ws, said, sound)
        _end(ws)
    assert _lines(sync_engine, call_id, 4)[1:] == [QUESTION, first, "சொல்லுங்க sir."]
    assert _sent(fakes)[1] == _note(plan, sound) + tt.TAMIL_REPLY_REMINDER


def test_no_instruction_ever_asks_the_question_again():
    for text in cs.SOUND_INSTRUCTIONS.values():
        assert "ask your last question again" not in text


# ------------------------------------------------------------------ streaks and silence
def test_two_yes_sounds_in_a_row_are_both_answered(client, auth, fakes, sync_engine, monkeypatch, ringing, said,
                                                   rules_on):  # noqa: F811
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    second = "சரி sir. இதுல உங்களுக்கு interest இருக்கா?"
    fakes.llm.replies = [PITCH, second, CARRY_ON]
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        _says(ws, said, "ஆமா")
        _says(ws, said, "ம்")
        _says(ws, said, "ம்")
        _end(ws)
    assert _lines(sync_engine, call_id, 5)[1:] == [QUESTION, PITCH, second, CARRY_ON]
    assert not _events(sync_engine, call_id, "checkin_skipped")


def test_a_second_sound_after_a_check_stays_quiet(client, auth, fakes, sync_engine, monkeypatch, ringing, said,
                                                  rules_on):  # noqa: F811
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    fakes.llm.reply = "Sir, கேக்குதா?"
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        _says(ws, said, "uh")
        said["text"] = "uh"
        _send(ws, SAID + AFTER)
        time.sleep(0.5)
        _end(ws)
    assert _lines(sync_engine, call_id, 3)[1:] == [QUESTION, "Sir, கேக்குதா?"]
    assert len(fakes.llm.seen_messages) == 1
    assert len(_events(sync_engine, call_id, "checkin_skipped")) == 1


def test_silence_after_the_check_closes_instead_of_a_second_check(client, auth, fakes, sync_engine, monkeypatch,
                                                                  ringing, said, rules_on):  # noqa: F811
    monkeypatch.setattr(settings, "SILENCE_REPROMPT_SECONDS", 0.4)
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    fakes.llm.reply = "Sir, கேக்குதா?"
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        _says(ws, said, "uh")
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and not _events(sync_engine, call_id, "silence_close"):
            time.sleep(0.1)
        _end(ws)
    assert _events(sync_engine, call_id, "silence_close")
    assert not _events(sync_engine, call_id, "silence_reprompt")


# ------------------------------------------------------------------ the hold
def test_words_after_a_sound_join_it_in_one_turn(client, auth, fakes, sync_engine, monkeypatch, ringing, said,
                                                 rules_on):  # noqa: F811
    monkeypatch.setattr(settings, "TAMIL_SOUND_HOLD_MS", 1500)
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    fakes.llm.replies = ["Sir, கேக்குதா?"]  # the sound's reply: never played
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        said["text"] = "uh"
        _send(ws, SAID + AFTER)
        time.sleep(0.4)  # the sound's reply is waiting
        said["text"] = "ஆமா பேசுறேன்"
        _send(ws, SAID + AFTER)
        _ack(ws, _until(ws, "checkpoint"))
        time.sleep(0.2)
        history = list(cs.ACTIVE_SESSIONS[call_id].history)
        _end(ws)
    assert _lines(sync_engine, call_id, 3)[1:] == [QUESTION, REPLY]  # one reply, to both
    assert _sent(fakes)[-1].startswith("uh ஆமா பேசுறேன்")
    assert {"role": "user", "content": "uh ஆமா பேசுறேன்"} in history
    assert _events(sync_engine, call_id, "sound_hold_joined")


def test_a_sound_during_the_hold_changes_nothing(client, auth, fakes, sync_engine, monkeypatch, ringing, said,
                                                 rules_on):  # noqa: F811
    monkeypatch.setattr(settings, "TAMIL_SOUND_HOLD_MS", 800)
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    fakes.llm.reply = "Sir, கேக்குதா?"
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        said["text"] = "uh"
        _send(ws, SAID + AFTER)
        time.sleep(0.3)
        said["text"] = "ம்"
        _send(ws, SAID + AFTER)
        _ack(ws, _until(ws, "checkpoint"))
        time.sleep(0.2)
        _end(ws)
    assert _lines(sync_engine, call_id, 3)[1:] == [QUESTION, "Sir, கேக்குதா?"]
    assert len(fakes.llm.seen_messages) == 1
    assert not _events(sync_engine, call_id, "sound_hold_joined")


def test_the_reply_waits_for_the_hold(client, auth, fakes, sync_engine, monkeypatch, ringing, said,
                                      rules_on):  # noqa: F811
    monkeypatch.setattr(settings, "TAMIL_SOUND_HOLD_MS", 700)
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    fakes.llm.reply = "Sir, கேக்குதா?"
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        said["text"] = "uh"
        started = time.monotonic()
        _send(ws, SAID + AFTER)
        _until(ws, "playAudio")
        waited = time.monotonic() - started
        _end(ws)
    assert waited >= 0.7


def _wait_before_reply(client, auth, fakes, monkeypatch, said, first, sound):  # noqa: F811
    """Seconds from a sound after the agent's line `first` until the reply starts to play, with a 1.5 s hold."""
    monkeypatch.setattr(settings, "TAMIL_SOUND_HOLD_MS", 1500)
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    fakes.llm.replies = [first, CARRY_ON]
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        _says(ws, said, "ஆமா")
        said["text"] = sound
        started = time.monotonic()
        _send(ws, SAID + AFTER)
        _until(ws, "playAudio")
        waited = time.monotonic() - started
        _end(ws)
    return waited


@pytest.mark.parametrize("sound", ["ம்", "mm-hmm"])
def test_a_yes_sound_after_a_yes_no_question_does_not_wait(client, auth, fakes, sync_engine, monkeypatch, ringing,
                                                           said, rules_on, sound):  # noqa: F811
    assert _wait_before_reply(client, auth, fakes, monkeypatch, said, PITCH, sound) < 1.0


@pytest.mark.parametrize("first, sound", [
    (PITCH, "uh"),  # a yes/no question, a neutral sound
    (PITCH, "hmm"),  # a yes/no question, a thinking sound
    ("உங்க business என்ன sir?", "ம்"),  # a yes sound after a "what" question
    ("நாங்க AI calling software பண்றோம்.", "ம்"),  # after a statement
])
def test_every_other_sound_still_waits(client, auth, fakes, sync_engine, monkeypatch, ringing, said, rules_on,
                                       first, sound):  # noqa: F811
    assert _wait_before_reply(client, auth, fakes, monkeypatch, said, first, sound) >= 1.5


# ------------------------------------------------------------------ everything else: exactly as before
def _run(client, auth, fakes, monkeypatch, said, on, steps, **call):  # noqa: F811
    """The same call with the switch off and on: what the agent said and what the LLM was sent."""
    monkeypatch.setattr(settings, "TAMIL_SOUND_RULES", on)
    monkeypatch.setattr(settings, "TAMIL_SOUND_HOLD_MS", 0)
    fakes.llm.seen_messages.clear()
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True, **call)
    fakes.llm.replies = [PITCH]
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        steps(ws)
        _end(ws)
    return call_id, list(_sent(fakes))


@pytest.mark.parametrize("case", ["english", "one_line_opening", "fixed_lines"])
def test_english_one_line_openings_and_fixed_lines_are_unchanged(client, auth, fakes, sync_engine, monkeypatch,
                                                                 ringing, said, case):  # noqa: F811
    from tests.test_nila_flow import _start

    call: dict = {}
    if case == "english":
        call["language"] = "en"
    if case == "one_line_opening":
        call["opening"] = ONE_LINE_OPENING
    if case == "fixed_lines":
        original = _call.__globals__["_flow"]

        def fixed(lang, mp):
            flow = original(lang, mp)
            flow["autonomous"]["natural_lines"] = False
            return flow
        monkeypatch.setitem(_call.__globals__, "_flow", fixed)

    def steps(ws):
        _start(ws)
        _ack(ws, _until(ws, "checkpoint"))
        for text in ("ஹலோ", "ஆமா", "ம்", "uh-huh"):
            _says(ws, said, text)

    results = []
    for on in (False, True):
        call_id, sent = _run(client, auth, fakes, monkeypatch, said, on, steps, **call)
        lines = _lines(sync_engine, call_id, 2)
        results.append((lines, sent, [e for e in ("checkin_sent", "checkin_skipped")
                                      if _events(sync_engine, call_id, e)]))
        if case != "english":
            assert cs.SOUND_IDENTITY_INSTRUCTION.split("{")[0] not in " ".join(sent)
    assert results[0] == results[1]


def test_off_is_exactly_as_before(client, auth, fakes, sync_engine, monkeypatch, ringing, said):  # noqa: F811
    """Switch off: the sound after a later line gets the old instruction, and "uh-huh" is words."""
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned=True)
    fakes.llm.replies = [PITCH, "சரி sir.", "சரி sir."]
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        _says(ws, said, "ஆமா")
        _says(ws, said, "ம்")
        _says(ws, said, "uh-huh")
        _end(ws)
    sent = _sent(fakes)
    assert sent[1].startswith(cs.AGENT_SOUND_INSTRUCTION.format(sound="ம்"))
    assert sent[2].startswith("uh-huh")
