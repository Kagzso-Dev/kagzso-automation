"""The offered voices (app/core/voices.py): Roopa, Ritu, Simran and Ishita, Roopa by default, then the rest of
Sarvam's bulbul:v3 speakers (appended 2026-11-30). Any other voice - an old flow or SARVAM_TTS_SPEAKER naming a voice that is no longer offered -
plays as Roopa. "Listen" previews only synthesize audio; nothing is dialled."""
import base64
import io
import json
import wave

import httpx
import pytest

from app.core.config import settings
from app.core.voices import DEFAULT_VOICE, VOICE_IDS, voice_or_default
from app.services.sarvam_tts import SarvamTTS


def _wav(pcm: bytes, rate: int) -> bytes:
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return out.getvalue()


ALL_V3 = ("roopa", "ritu", "simran", "ishita",  # the original four, order and default unchanged
          "priya", "neha", "pooja", "kavya", "shreya", "tanya", "shruti", "suhani", "kavitha", "rupali",
          "shubh", "aditya", "rahul", "rohan", "amit", "dev", "ratan", "varun", "manan",
          "ashutosh", "mani", "rehan", "sumit", "kabir", "aayan", "advait", "anand", "tarun", "sunny", "gokul",
          "vijay", "mohit", "soham")


def test_every_v3_voice_roopa_first_and_default():
    assert VOICE_IDS == ALL_V3 and len(set(ALL_V3)) == 37
    assert DEFAULT_VOICE == "roopa"
    for gone in ("anushka", "manisha", "vidya", "", None):  # Bulbul v2 speakers: not v3, not offered
        assert voice_or_default(gone) == "roopa"
    assert voice_or_default("Ishita") == "ishita"


def test_the_main_voice_is_always_an_offered_voice(monkeypatch):
    monkeypatch.setattr(settings, "SARVAM_TTS_SPEAKER", "anushka")
    assert settings.tts_speaker == "roopa"
    assert not hasattr(settings, "voice_rotation")  # no rotation: one voice per call


def test_a_flow_or_call_naming_a_removed_voice_speaks_as_roopa(monkeypatch):
    monkeypatch.setattr(settings, "SARVAM_TTS_SPEAKER", "roopa")
    assert SarvamTTS(settings, voice_id="anushka").voice_id == "roopa"
    assert SarvamTTS(settings, voice_id="manisha").voice_id == "roopa"
    assert SarvamTTS(settings, voice_id="tanya").voice_id == "tanya"  # offered since 2026-11-30
    assert SarvamTTS(settings, voice_id="simran").voice_id == "simran"


def test_catalog_lists_every_v3_voice(client, auth):
    r = client.get("/api/flows/builtin", headers=auth)
    assert r.status_code == 200
    body = r.json()
    assert [v["id"] for v in body["voices"]] == list(ALL_V3)
    assert [v["name"] for v in body["voices"]][:4] == ["Roopa", "Ritu", "Simran", "Ishita"]
    assert all(v["name"] == v["id"].capitalize() for v in body["voices"])
    assert body["default_voice"] == "roopa"


def test_preview_returns_wav_for_the_chosen_voice_and_places_no_call(client, auth, fakes, monkeypatch):
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content))
        return httpx.Response(200, json={"audios": [base64.b64encode(_wav(b"\x01\x00" * 2205, 22050)).decode()]})

    monkeypatch.setattr(settings, "SARVAM_API_KEY", type(settings.SARVAM_API_KEY)("sarvam-test-key"))
    fakes.tts = SarvamTTS(settings, client=httpx.AsyncClient(base_url="https://api.sarvam.ai", transport=httpx.MockTransport(handler)))

    r = client.post("/api/voices/preview", json={"voice_id": "ritu", "text": "Hi, is this Ragul?"}, headers=auth)
    assert r.status_code == 200 and r.headers["content-type"] == "audio/wav"
    with wave.open(io.BytesIO(r.content)) as w:
        assert (w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()) == (1, 2, 22050, 2205)
    assert seen[0]["speaker"] == "ritu" and seen[0]["text"] == "Hi, is this Ragul?"
    assert seen[0]["speech_sample_rate"] == 22050
    assert fakes.plivo.calls == [] if hasattr(fakes.plivo, "calls") else True


def test_preview_at_an_agents_speed_sounds_as_its_calls_do(client, auth, fakes, monkeypatch):
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content))
        return httpx.Response(200, json={"audios": [base64.b64encode(_wav(b"\x01\x00" * 2205, 22050)).decode()]})

    monkeypatch.setattr(settings, "SARVAM_API_KEY", type(settings.SARVAM_API_KEY)("sarvam-test-key"))
    fakes.tts = SarvamTTS(settings, client=httpx.AsyncClient(base_url="https://api.sarvam.ai", transport=httpx.MockTransport(handler)))
    body = {"voice_id": "ritu", "text": "Hi, is this Ragul?"}
    assert client.post("/api/voices/preview", json={**body, "pace": 1.2}, headers=auth).status_code == 200
    assert client.post("/api/voices/preview", json=body, headers=auth).status_code == 200
    assert (seen[0]["pace"], seen[0]["temperature"], seen[0]["speaker"]) == (1.2, settings.AGENT_TTS_TEMPERATURE, "ritu")
    assert (seen[1]["pace"], seen[1]["temperature"]) == (settings.SARVAM_TTS_PACE, settings.SARVAM_TTS_TEMPERATURE)  # as before
    for bad in (0.4, 2.1):
        assert client.post("/api/voices/preview", json={**body, "pace": bad}, headers=auth).status_code == 422
    for typed in (0.5, 1.37, 2.0):
        assert client.post("/api/voices/preview", json={**body, "pace": typed}, headers=auth).status_code == 200
        assert seen[-1]["pace"] == typed


def test_preview_refuses_removed_voices_bad_text_and_missing_key(client, auth):
    assert client.post("/api/voices/preview", json={"voice_id": "anushka", "text": "Hi"}, headers=auth).status_code == 422
    assert client.post("/api/voices/preview", json={"voice_id": "roopa", "text": "x" * 201}, headers=auth).status_code == 422
    assert client.post("/api/voices/preview", json={"voice_id": "roopa", "text": "   "}, headers=auth).status_code == 422
    assert client.post("/api/voices/preview", json={"voice_id": "roopa", "text": "Hi"}).status_code in (401, 403)


def test_preview_puts_real_silence_where_the_pause_markers_are(client, auth, fakes, monkeypatch):
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content)["text"])
        return httpx.Response(200, json={"audios": [base64.b64encode(_wav(b"\x01\x00" * 2205, 22050)).decode()]})

    monkeypatch.setattr(settings, "SARVAM_API_KEY", type(settings.SARVAM_API_KEY)("sarvam-test-key"))
    fakes.tts = SarvamTTS(settings, client=httpx.AsyncClient(base_url="https://api.sarvam.ai", transport=httpx.MockTransport(handler)))

    body = {"voice_id": "roopa", "text": "Hi sir, {{short_delay}} Good afternoon.",
            "pauses": {"short_ms": 500, "medium_ms": 700, "long_ms": 1200}}
    r = client.post("/api/voices/preview", json=body, headers=auth)
    assert r.status_code == 200
    with wave.open(io.BytesIO(r.content)) as w:
        frames = w.readframes(w.getnframes())
    assert len(frames) // 2 == 2205 * 2 + 22050 * 500 // 1000  # two parts + 500 ms of silence
    assert frames[2205 * 2:(2205 + 11025) * 2] == b"\x00\x00" * 11025
    assert sorted(seen) == ["Good afternoon.", "Hi sir,"]  # the marker never reaches TTS
    assert client.post("/api/voices/preview", json={**body, "pauses": {"short_ms": 4000}}, headers=auth).status_code == 422


def test_preview_tries_once_more_after_a_dropped_connection_and_explains_a_second_failure(client, auth, fakes, monkeypatch):
    tries = []

    def flaky(request: httpx.Request) -> httpx.Response:
        tries.append(1)
        if len(tries) == 1:
            raise httpx.ConnectTimeout("connect timed out")
        return httpx.Response(200, json={"audios": [base64.b64encode(_wav(b"\x01\x00" * 2205, 22050)).decode()]})

    monkeypatch.setattr(settings, "SARVAM_API_KEY", type(settings.SARVAM_API_KEY)("sarvam-test-key"))
    fakes.tts = SarvamTTS(settings, client=httpx.AsyncClient(base_url="https://api.sarvam.ai", transport=httpx.MockTransport(flaky)))
    r = client.post("/api/voices/preview", json={"voice_id": "simran", "text": "Hello, am I speaking with Ragul?"}, headers=auth)
    assert r.status_code == 200 and r.headers["content-type"] == "audio/wav" and len(tries) == 2

    def down(request: httpx.Request) -> httpx.Response:
        tries.append(1)
        raise httpx.ConnectError("unreachable")

    tries.clear()
    fakes.tts = SarvamTTS(settings, client=httpx.AsyncClient(base_url="https://api.sarvam.ai", transport=httpx.MockTransport(down)))
    r = client.post("/api/voices/preview", json={"voice_id": "roopa", "text": "Hello"}, headers=auth)
    assert r.status_code == 502 and len(tries) == 2  # one retry only, then a clear JSON message
    assert r.json() == {"detail": "Voice preview failed: Sarvam TTS connection error: ConnectError"}

    def refused(request: httpx.Request) -> httpx.Response:
        tries.append(1)
        return httpx.Response(401, json={"error": {"message": "Invalid API key"}})

    tries.clear()
    fakes.tts = SarvamTTS(settings, client=httpx.AsyncClient(base_url="https://api.sarvam.ai", transport=httpx.MockTransport(refused)))
    r = client.post("/api/voices/preview", json={"voice_id": "roopa", "text": "Hello"}, headers=auth)
    assert r.status_code == 502 and len(tries) == 1  # a wrong key is not retried
    assert r.json()["detail"].startswith("Voice preview failed:")


@pytest.mark.parametrize("language,code", [("ta", "ta-IN"), ("en", "en-IN"), ("hi", "hi-IN"), ("kn", "kn-IN")])
@pytest.mark.parametrize("voice", ["kavya", "rohan", "suhani", "manan"])
def test_a_new_v3_voice_speaks_the_backends_language_with_bulbul_v3(language, code, voice):
    # The voice never sets the language: language_code comes from CALL_LANGUAGE, and the model stays bulbul:v3.
    cfg = settings.model_copy(update={"CALL_LANGUAGE": language, "SARVAM_TTS_MODEL": "bulbul:v3"})
    data = SarvamTTS(cfg, voice_id=voice)._voice_settings()
    assert (data["speaker"], data["language_code"], data["model"]) == (voice, code, "bulbul:v3")
