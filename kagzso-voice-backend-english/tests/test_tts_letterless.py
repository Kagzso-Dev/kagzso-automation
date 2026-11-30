"""TTS_SKIP_LETTERLESS (2026-11-30): a piece of an AI reply with no letter never goes to TTS.

Real Tamil call, 04:33 UTC: the reply below has a lone "..." between two sentences. The sentence splitter sent it to
TTS on its own, Sarvam rejected it (422 "Text must contain at least one character from the allowed languages") and the
customer heard nothing until a one-shot retry 3.8 s later. The saved reply stops at 200 characters ("... உங்க Real
Estate bu"); the end of its last sentence here is filled in.

Off (default): exactly as before - the "..." still reaches TTS."""
from __future__ import annotations

import pytest

from app.core.config import Settings, settings
from app.services import call_service as cs
from tests.test_identity_two_step import TUNED, _call, _end, _says, _to_the_question
from tests.test_identity_two_step import ringing  # noqa: F401  (fixture)
from tests.test_reply_speed import said  # noqa: F401

REAL_REPLY = ("இப்ப இருக்கிற AI world-ல mostly எல்லா business-லயும் automation use பண்ண Start பண்ணிட்டாங்க and உங்க "
              "business-ல எந்த வேலையா இருந்தாலும், அதை automate பண்ண நாங்க help பண்ணுவோம். ... உங்க Real Estate "
              "business-ல எந்த வேலை அதிகமா இருக்கு?")


def _tts_texts(client, auth, fakes, monkeypatch, said, tuned, on):  # noqa: F811
    """Every text the call sent to TTS, after the customer answers the identity question with "ஆமா"."""
    monkeypatch.setattr(settings, "TTS_SKIP_LETTERLESS", on)
    fakes.tts.streams.clear()
    call_id, token = _call(client, auth, fakes, monkeypatch, tuned)
    fakes.llm.reply = REAL_REPLY
    with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
        _to_the_question(ws, said)
        _says(ws, said, "ஆமா")
        _end(ws)
    return [t for s in fakes.tts.streams for t in s.texts]


def test_off_by_default():
    assert Settings.model_fields["TTS_SKIP_LETTERLESS"].default is False


def test_off_the_lone_dots_still_reach_tts(client, auth, fakes, sync_engine, monkeypatch, ringing,
                                           said):  # noqa: F811
    texts = _tts_texts(client, auth, fakes, monkeypatch, said, tuned=False, on=False)
    assert "..." in texts  # today's behaviour: the piece Sarvam rejects


@TUNED
def test_on_the_dots_never_reach_tts_and_the_rest_plays(client, auth, fakes, sync_engine, monkeypatch, ringing, said,
                                                       tuned):  # noqa: F811
    off = _tts_texts(client, auth, fakes, monkeypatch, said, tuned, on=False)
    on = _tts_texts(client, auth, fakes, monkeypatch, said, tuned, on=True)
    assert "..." not in on
    assert on == [t for t in off if t != "..."]  # the only change: every other piece is sent as before
    assert any("பண்ணுவோம்." in t for t in on)


def test_a_reply_without_a_lone_piece_is_unchanged(client, auth, fakes, sync_engine, monkeypatch, ringing,
                                                   said):  # noqa: F811
    plain = REAL_REPLY.replace(" ... ", " ")

    def texts(on):
        monkeypatch.setattr(settings, "TTS_SKIP_LETTERLESS", on)
        fakes.tts.streams.clear()
        call_id, token = _call(client, auth, fakes, monkeypatch, False)
        fakes.llm.reply = plain
        with client.websocket_connect(f"/ws/plivo/media?call_id={call_id}&token={token}") as ws:
            _to_the_question(ws, said)
            _says(ws, said, "ஆமா")
            _end(ws)
        return [t for s in fakes.tts.streams for t in s.texts]

    assert texts(True) == texts(False)


# ------------------------------------------------------------------ the piece rule
@pytest.mark.parametrize("piece", ["...", ".", "?", "…", "—", "\"."])
def test_a_piece_without_letters_or_digits_is_dropped(piece):
    carry: list = []
    assert cs.speakable_piece(piece, carry) == "" and carry == []


@pytest.mark.parametrize("piece", ["சரி.", "Okay.", "உங்க Real Estate business-ல?", "ம்.", "Rs. 500 தான்."])
def test_a_piece_with_a_letter_is_unchanged(piece):
    carry: list = []
    assert cs.speakable_piece(piece, carry) == piece and carry == []


def test_a_digits_only_piece_joins_the_next_sentence():
    carry: list = []
    assert cs.speakable_piece("10.", carry) == ""
    assert carry == ["10."]
    assert cs.speakable_piece("...", carry) == ""  # still no letter: kept together, never sent alone
    assert cs.speakable_piece("மேலும் பேசலாம்.", carry) == "10. ... மேலும் பேசலாம்."
    assert carry == []


def test_empty_stays_empty_and_keeps_what_is_carried():
    carry = ["98765."]
    assert cs.speakable_piece("", carry) == ""
    assert carry == ["98765."]
