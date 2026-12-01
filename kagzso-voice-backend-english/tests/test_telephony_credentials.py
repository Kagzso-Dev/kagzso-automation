"""Calling-line credentials (Plivo / Twilio) from the admin page: TELEPHONY_CREDENTIAL_SETTINGS off = exactly the .env
behaviour; on = a switched-on entry's saved values over .env, field by field, the token encrypted and never returned,
webhooks accepted with either token, any failure = .env. No real call or provider request is made."""
import asyncio
import base64
import json
import os
from urllib.parse import parse_qs

import httpx
import pytest
from pydantic import SecretStr
from sqlalchemy import text

from app.core.config import settings
from app.db.database import dispose_engine
from app.services import call_service, telephony_credentials as tc
from app.services.plivo_service import TelephonyError
from app.services.twilio_service import TwilioService
from tests.conftest import FakeLLM, FakePlivo, FakeSTT, FakeTTS

KEY_A = base64.b64encode(os.urandom(32)).decode()
KEY_B = base64.b64encode(os.urandom(32)).decode()
BASE = "/api/admin/ai-providers/telephony"
ENV_SID = "AC" + "0" * 32
DB_SID = "AC" + "1" * 32
DB_TOKEN = "db-twilio-token-0123456789"
DB_FROM = "+15005550007"
PHONE = "+919876543210"


@pytest.fixture(autouse=True)
def clean(monkeypatch, sync_engine):
    monkeypatch.setattr(settings, "PROVIDER_SECRETS_KEY", SecretStr(KEY_A))
    monkeypatch.setattr(settings, "TELEPHONY_CREDENTIAL_SETTINGS", False)
    tc._SNAPSHOT.clear()
    tc._SERVICES.clear()
    tc.invalidate()
    yield
    with sync_engine.begin() as c:
        c.execute(text("delete from ai_provider_settings where id in ('plivo_telephony', 'twilio_telephony')"))
    tc._SNAPSHOT.clear()
    tc._SERVICES.clear()
    tc.invalidate()


@pytest.fixture
def on(monkeypatch):
    monkeypatch.setattr(settings, "TELEPHONY_CREDENTIAL_SETTINGS", True)


@pytest.fixture
def twilio_mode(monkeypatch):
    monkeypatch.setattr(settings, "TELEPHONY_PROVIDER", "twilio")


def run(coro):
    """Run DB work in its own loop, then drop the engine bound to it."""
    async def wrapper():
        try:
            return await coro
        finally:
            await dispose_engine()

    return asyncio.run(wrapper())


def put(client, auth, line, body):
    return client.put(f"{BASE}/{line}", headers={**auth, "X-Actor": "admin@test"}, json=body)


def save_twilio(client, auth, enabled=True):
    r = put(client, auth, "twilio", {"account": DB_SID, "auth_token": DB_TOKEN, "from_number": DB_FROM})
    assert r.status_code == 200, r.text
    if enabled:
        assert put(client, auth, "twilio", {"enabled": True}).status_code == 200


def outbound(client, auth):
    agent = next(a["id"] for a in client.get("/api/agents", headers=auth).json() if a["name"] == "Nila")
    r = client.post("/api/calls/outbound", headers=auth,
                    json={"phone_number": PHONE, "customer_name": "Ragul", "gender": "male", "agent_id": agent})
    assert r.status_code == 200, r.text
    return r.json()


def real_twilio(seen):
    def handler(req: httpx.Request) -> httpx.Response:
        seen.append({"url": str(req.url), "auth": req.headers["authorization"], "form": parse_qs(req.content.decode())})
        return httpx.Response(201, json={"sid": "CA123", "status": "queued"})

    return TwilioService(settings, client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))


def basic(sid, token):
    return "Basic " + base64.b64encode(f"{sid}:{token}".encode()).decode()


# ------------------------------------------------------------------ switch off (default)
def test_off_every_endpoint_404_and_nothing_changes(client, auth):
    assert client.get(BASE, headers=auth).status_code == 404
    assert put(client, auth, "twilio", {"enabled": True}).status_code == 404
    assert client.post(f"{BASE}/twilio/test", headers=auth).status_code == 404
    assert tc.effective_cfg(settings) is settings
    svc = TwilioService(settings)
    assert tc.with_saved(svc) is svc
    assert tc.webhook_tokens("twilio", "env-token") == ["env-token"]


def test_off_ignores_values_already_saved(client, auth, monkeypatch):
    monkeypatch.setattr(settings, "TELEPHONY_CREDENTIAL_SETTINGS", True)
    save_twilio(client, auth)
    monkeypatch.setattr(settings, "TELEPHONY_CREDENTIAL_SETTINGS", False)
    run(tc.refresh(force=True))
    assert tc.effective_cfg(settings) is settings
    seen = []
    svc = real_twilio(seen)
    assert tc.with_saved(svc) is svc
    assert tc.webhook_tokens("twilio", "env-token") == ["env-token"]


# ------------------------------------------------------------------ switch on
def test_token_encrypted_and_never_returned(client, auth, on, sync_engine):
    r = put(client, auth, "twilio", {"account": DB_SID, "auth_token": DB_TOKEN, "from_number": DB_FROM})
    assert r.status_code == 200
    assert DB_TOKEN not in r.text
    line = next(l for l in r.json()["lines"] if l["id"] == "twilio")
    assert line["token_saved"] is True and line["enabled"] is False
    assert line["account"] == DB_SID and line["from_number"] == DB_FROM
    assert DB_TOKEN not in client.get(BASE, headers=auth).text
    with sync_engine.connect() as c:
        stored = c.execute(text("select encrypted_key, options from ai_provider_settings where id='twilio_telephony'")).one()
    assert DB_TOKEN not in json.dumps(list(stored)) and stored[0].startswith("v1:")


def test_saved_but_switched_off_line_is_not_used(client, auth, on):
    save_twilio(client, auth, enabled=False)
    run(tc.refresh(force=True))
    assert tc.effective_cfg(settings) is settings


def test_switched_on_line_places_calls_with_saved_values(client, auth, on):
    save_twilio(client, auth)
    run(tc.refresh(force=True))
    seen = []
    providers = call_service.Providers(stt=FakeSTT(), llm=FakeLLM(), tts=FakeTTS(), plivo=FakePlivo(), twilio=real_twilio(seen))
    asyncio.run(providers.telephony("twilio").make_outbound_call("cid1", PHONE))
    assert seen[0]["url"].startswith(f"https://api.twilio.com/2010-04-01/Accounts/{DB_SID}/")
    assert seen[0]["auth"] == basic(DB_SID, DB_TOKEN)
    assert seen[0]["form"]["From"] == [DB_FROM]
    # Hangup goes through the same account.
    asyncio.run(providers.telephony("twilio").hangup("CA123"))
    assert seen[1]["auth"] == basic(DB_SID, DB_TOKEN)
    # Plivo has nothing saved: unchanged (.env).
    assert providers.telephony("plivo") is providers.plivo


def test_empty_fields_come_from_env(client, auth, on):
    assert put(client, auth, "twilio", {"from_number": DB_FROM, "enabled": True}).status_code == 200
    run(tc.refresh(force=True))
    cfg = tc.effective_cfg(settings)
    assert cfg.TWILIO_FROM_NUMBER == DB_FROM
    assert cfg.TWILIO_ACCOUNT_SID == ENV_SID
    assert cfg.TWILIO_AUTH_TOKEN.get_secret_value() == settings.TWILIO_AUTH_TOKEN.get_secret_value()


def test_outbound_call_records_the_saved_from_number(client, auth, on, fakes, sync_engine, twilio_mode):
    save_twilio(client, auth)
    outbound(client, auth)
    assert fakes.twilio.placed == [PHONE]
    with sync_engine.connect() as c:
        row = c.execute(text("select telephony_provider, from_number from calls order by created_at desc limit 1")).one()
    assert row == ("twilio", DB_FROM)


def test_webhooks_accept_either_token(client, auth, on, fakes, twilio_mode, monkeypatch):
    from twilio.request_validator import RequestValidator

    save_twilio(client, auth)
    monkeypatch.setattr(settings, "TWILIO_VALIDATE_SIGNATURE", True)
    call_id = outbound(client, auth)["call_id"]
    path = f"/api/webhooks/twilio/voice?call_id={call_id}"
    params = {"CallSid": "CA" + "1" * 32, "CallStatus": "in-progress", "AccountSid": DB_SID}
    url = "https://test.example.com" + path
    assert client.post(path, data=params, headers={"X-Twilio-Signature": "bogus"}).status_code == 403
    for token in (DB_TOKEN, "twilio-test-token-abcdef"):
        sig = RequestValidator(token).compute_signature(url, params)
        assert client.post(path, data=params, headers={"X-Twilio-Signature": sig}).status_code == 200
    sig = RequestValidator("some-other-token").compute_signature(url, params)
    assert client.post(path, data=params, headers={"X-Twilio-Signature": sig}).status_code == 403


def test_unreadable_token_falls_back_to_env(client, auth, on, monkeypatch):
    save_twilio(client, auth)
    monkeypatch.setattr(settings, "PROVIDER_SECRETS_KEY", SecretStr(KEY_B))
    run(tc.refresh(force=True))
    cfg = tc.effective_cfg(settings)
    assert cfg.TWILIO_AUTH_TOKEN.get_secret_value() == "twilio-test-token-abcdef"
    assert cfg.TWILIO_ACCOUNT_SID == DB_SID  # the readable fields still apply
    line = next(l for l in client.get(BASE, headers=auth).json()["lines"] if l["id"] == "twilio")
    assert line["token_unreadable"] is True and line["token_saved"] is False


def test_a_failed_read_never_raises_and_keeps_env(on, monkeypatch):
    async def boom(*a, **k):
        raise RuntimeError("db down")

    monkeypatch.setattr(tc, "_load", boom)
    run(tc.refresh(force=True))
    assert tc.effective_cfg(settings) is settings


def test_validation(client, auth, on):
    assert put(client, auth, "twilio", {"account": "not-a-sid"}).status_code == 422
    assert put(client, auth, "plivo", {"from_number": "12345"}).status_code == 422
    assert put(client, auth, "twilio", {"auth_token": "has space"}).status_code == 422
    assert put(client, auth, "nope", {"enabled": True}).status_code == 404
    r = put(client, auth, "plivo", {"account": "MATESTAUTHID111111", "from_number": "+91 80350 00001"})
    assert r.status_code == 200
    assert next(l for l in r.json()["lines"] if l["id"] == "plivo")["from_number"] == "+918035000001"


def test_remove_token_and_clear_field(client, auth, on):
    save_twilio(client, auth)
    r = put(client, auth, "twilio", {"remove_token": True, "from_number": ""})
    line = next(l for l in r.json()["lines"] if l["id"] == "twilio")
    assert line["token_saved"] is False and line["from_number"] is None and line["account"] == DB_SID


def test_connection_test_uses_saved_values_and_never_returns_the_token(client, auth, on, monkeypatch):
    used = {}

    async def ok(self):
        used["sid"], used["token"] = self.cfg.TWILIO_ACCOUNT_SID, self.cfg.TWILIO_AUTH_TOKEN.get_secret_value()
        return {"account_type": "Full"}

    async def bad(self):
        raise TelephonyError("auth", f"Twilio authentication failed with {DB_TOKEN}")

    save_twilio(client, auth, enabled=False)
    monkeypatch.setattr(TwilioService, "verify_credentials", ok)
    r = client.post(f"{BASE}/twilio/test", headers={**auth, "X-Actor": "admin@test"})
    assert r.status_code == 200 and used == {"sid": DB_SID, "token": DB_TOKEN}
    assert next(l for l in r.json()["lines"] if l["id"] == "twilio")["last_test_status"] == "ok"
    monkeypatch.setattr(TwilioService, "verify_credentials", bad)
    r = client.post(f"{BASE}/twilio/test", headers={**auth, "X-Actor": "admin@test"})
    line = next(l for l in r.json()["lines"] if l["id"] == "twilio")
    assert line["last_test_status"] == "error" and DB_TOKEN not in r.text


def test_reencrypt_moves_saved_tokens(client, auth, on, monkeypatch, sync_engine):
    save_twilio(client, auth)
    monkeypatch.setattr(settings, "PROVIDER_SECRETS_KEY", SecretStr(KEY_B))
    monkeypatch.setattr(settings, "PROVIDER_SECRETS_OLD_KEYS", SecretStr(KEY_A))
    assert client.post("/api/admin/ai-providers/reencrypt", headers={**auth, "X-Actor": "admin@test"}).status_code == 200
    monkeypatch.setattr(settings, "PROVIDER_SECRETS_OLD_KEYS", SecretStr(""))
    line = next(l for l in client.get(BASE, headers=auth).json()["lines"] if l["id"] == "twilio")
    assert line["token_saved"] is True and line["token_unreadable"] is False


def test_ai_provider_settings_never_see_the_telephony_rows(client, auth, on):
    save_twilio(client, auth)
    view = client.get("/api/admin/ai-providers", headers=auth).json()
    assert all(p["id"] not in ("plivo_telephony", "twilio_telephony") for p in view["providers"])
