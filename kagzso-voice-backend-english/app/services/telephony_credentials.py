"""Calling-line credentials (Plivo / Twilio) from the admin page (Dispatch -> AI providers), per language.

Off unless TELEPHONY_CREDENTIAL_SETTINGS=true in this backend's .env. Off, nothing here reads the database and
every call, hangup and webhook check uses the .env credentials exactly as before.

On: an admin can save the Auth ID / Account SID, Auth Token and From number for Plivo and for Twilio, and switch
each one on ("Use for calls"). Only a switched-on entry is used, field by field over .env (a field not saved here
comes from .env). The token is stored only encrypted (provider_secrets, PROVIDER_SECRETS_KEY) and never returned.

* Stored in the existing ai_provider_settings table under the ids plivo_telephony / twilio_telephony (no
  migration). provider_registry only reads its own ids, so the AI provider settings never see these rows.
* Every process keeps a snapshot (refreshed at most every CACHE_SECONDS, at once after a save): placing a call,
  hanging up and the credentials test use it (call_service.Providers.telephony()).
* Webhook signatures are accepted when they match the .env token OR the saved token, so a wrong saved token can
  never block the callbacks of calls placed with .env credentials (or the other way round).
* Any failure to read the saved values (no table, DB down, a token that can't be decrypted) = .env, logged.
"""
from __future__ import annotations

import re
import time
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple

from pydantic import SecretStr
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import Settings, settings as default_settings
from app.core.logging import get_logger
from app.db.database import session_factory
from app.db.models import AiProviderAudit, AiProviderSetting, utcnow
from app.services import provider_secrets as secrets

log = get_logger("telephony_credentials")

CACHE_SECONDS = 30.0


@dataclass(frozen=True)
class LineSpec:
    name: str  # plivo | twilio (= TELEPHONY_PROVIDER, Call.telephony_provider)
    row_id: str  # ai_provider_settings.id
    label: str
    account_var: str
    token_var: str
    from_var: str
    account_label: str
    account_re: str


LINES: Dict[str, LineSpec] = {
    "plivo": LineSpec("plivo", "plivo_telephony", "Plivo", "PLIVO_AUTH_ID", "PLIVO_AUTH_TOKEN", "PLIVO_FROM_NUMBER",
                      "Auth ID", r"^[A-Z0-9]{10,40}$"),
    "twilio": LineSpec("twilio", "twilio_telephony", "Twilio", "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN",
                       "TWILIO_FROM_NUMBER", "Account SID", r"^AC[0-9a-fA-F]{32}$"),
}
ROW_IDS = {s.row_id for s in LINES.values()}
FROM_RE = r"^\+[1-9]\d{6,14}$"


class TelephonySettingsError(Exception):
    def __init__(self, status: int, message: str, code: str = "invalid"):
        super().__init__(message)
        self.status = status
        self.message = message
        self.code = code


@dataclass(frozen=True)
class Saved:
    """One switched-on entry, decrypted. Empty strings = not saved (that field comes from .env)."""
    account: str
    token: str
    from_number: str


def enabled(cfg: Settings = default_settings) -> bool:
    return bool(getattr(cfg, "TELEPHONY_CREDENTIAL_SETTINGS", False))


# ------------------------------------------------------------------ the snapshot every process keeps
_SNAPSHOT: Dict[str, Saved] = {}
_STATE: Dict[str, Any] = {"loaded_at": None}


def invalidate() -> None:
    _STATE["loaded_at"] = None


def _decode(row: AiProviderSetting, spec: LineSpec, cfg: Settings) -> Tuple[Optional[Saved], Optional[str]]:
    """(entry, problem): the row as it would be used for calls, or why its token can't be read."""
    opts = row.options or {}
    token, problem = "", None
    if row.encrypted_key:
        try:
            token = secrets.decrypt(row.encrypted_key, spec.row_id, cfg)
        except secrets.SecretsError as exc:
            problem = str(exc)
    return Saved(str(opts.get("account") or ""), token, str(opts.get("from_number") or "")), problem


async def _load(db: AsyncSession, cfg: Settings) -> Dict[str, Saved]:
    rows = (await db.execute(select(AiProviderSetting).where(AiProviderSetting.id.in_(ROW_IDS)))).scalars().all()
    by_id = {r.id: r for r in rows}
    out: Dict[str, Saved] = {}
    for spec in LINES.values():
        row = by_id.get(spec.row_id)
        if row is None or not row.enabled:
            continue
        saved, problem = _decode(row, spec, cfg)
        if problem:
            log.warning("%s token saved on the AI providers page can't be read (%s) - using the .env token",
                        spec.label, problem)
        if saved and (saved.account or saved.token or saved.from_number):
            out[spec.name] = saved
    return out


async def refresh(db: Optional[AsyncSession] = None, cfg: Settings = default_settings, force: bool = False) -> None:
    """Load the switched-on entries. Off: clears them, no database read. Never raises."""
    if not enabled(cfg):
        _SNAPSHOT.clear()
        _STATE["loaded_at"] = None
        return
    now = time.monotonic()
    if not force and _STATE["loaded_at"] is not None and now - _STATE["loaded_at"] < CACHE_SECONDS:
        return
    try:
        if db is not None:
            fresh = await _load(db, cfg)
        else:
            async with session_factory()() as own:
                fresh = await _load(own, cfg)
    except Exception as exc:  # no table, DB down: keep what was loaded (or nothing = .env)
        log.warning("Calling-line settings not read (%s) - using %s", type(exc).__name__,
                    "the last loaded values" if _SNAPSHOT else "the .env credentials")
        _STATE["loaded_at"] = now
        return
    _SNAPSHOT.clear()
    _SNAPSHOT.update(fresh)
    _STATE["loaded_at"] = now


def saved_for(name: str) -> Optional[Saved]:
    return _SNAPSHOT.get(name) if enabled() else None


def effective_cfg(cfg: Settings = default_settings) -> Settings:
    """cfg with the switched-on saved values laid over .env, field by field. Nothing saved / off: cfg itself."""
    if not enabled(cfg) or not _SNAPSHOT:
        return cfg
    update: Dict[str, Any] = {}
    for name, saved in _SNAPSHOT.items():
        spec = LINES[name]
        if saved.account:
            update[spec.account_var] = saved.account
        if saved.token:
            update[spec.token_var] = SecretStr(saved.token)
        if saved.from_number:
            update[spec.from_var] = saved.from_number
    return cfg.model_copy(update=update) if update else cfg


_SERVICES: Dict[str, Tuple[Saved, Any, Any]] = {}


def with_saved(service: Any) -> Any:
    """The phone service to use: the given one (.env), or one built on the saved values when that line's entry is
    switched on. Anything that isn't the real Plivo / Twilio service (a test fake) is returned unchanged."""
    from app.services.plivo_service import PlivoService
    from app.services.twilio_service import TwilioService

    name = getattr(service, "name", None)
    saved = saved_for(name) if isinstance(name, str) else None
    if saved is None or type(service) not in (PlivoService, TwilioService):
        return service
    hit = _SERVICES.get(name)
    if hit is not None and hit[0] == saved and hit[1] is service:
        return hit[2]
    cfg = effective_cfg(service.cfg)
    built = PlivoService(cfg) if isinstance(service, PlivoService) else TwilioService(cfg, client=service._client)
    _SERVICES[name] = (saved, service, built)  # one per line; replaced when the saved values change
    return built


def webhook_tokens(name: str, env_token: str) -> List[str]:
    """Tokens a webhook signature may be checked against: .env first, then the saved one (if any)."""
    tokens = [env_token] if env_token else []
    saved = saved_for(name)
    if saved and saved.token and saved.token not in tokens:
        tokens.append(saved.token)
    return tokens


# ------------------------------------------------------------------ admin page
def _mask(v: str) -> str:
    return v if len(v) <= 8 else f"{v[:4]}…{v[-4:]}"


async def view(db: AsyncSession, cfg: Settings = default_settings) -> Dict[str, Any]:
    rows = {r.id: r for r in (await db.execute(
        select(AiProviderSetting).where(AiProviderSetting.id.in_(ROW_IDS)))).scalars().all()}
    lines = []
    for spec in LINES.values():
        row = rows.get(spec.row_id)
        saved, problem = _decode(row, spec, cfg) if row is not None else (None, None)
        env_account = str(getattr(cfg, spec.account_var) or "")
        env_from = str(getattr(cfg, spec.from_var) or "")
        env_token = getattr(cfg, spec.token_var).get_secret_value()
        has_saved_token = bool(row is not None and row.encrypted_key)
        lines.append({
            "id": spec.name,
            "label": spec.label,
            "account_label": spec.account_label,
            "enabled": bool(row is not None and row.enabled),
            "account": (saved.account if saved else "") or None,
            "from_number": (saved.from_number if saved else "") or None,
            "token_saved": has_saved_token and problem is None,
            "token_unreadable": problem is not None,
            "env": {"account": _mask(env_account) if env_account else None, "from_number": env_from or None,
                    "token_set": bool(env_token)},
            "in_use_for_calls": cfg.telephony_provider == spec.name,
            "last_test_status": row.last_test_status if row is not None else None,
            "last_test_message": row.last_test_message if row is not None else None,
            "last_test_at": row.last_test_at.isoformat() if row is not None and row.last_test_at else None,
        })
    return {"telephony_provider": cfg.telephony_provider, "lines": lines, "secrets_problem": secrets.ready(cfg)}


def _audit(db: AsyncSession, actor: Optional[str], action: str, provider: str, detail: Optional[dict]) -> None:
    from app.services.provider_registry import clean_actor

    db.add(AiProviderAudit(actor=clean_actor(actor), action=action, provider=provider, detail=detail,
                           created_at=utcnow()))


def _spec(name: str) -> LineSpec:
    spec = LINES.get(name)
    if spec is None:
        raise TelephonySettingsError(404, "Unknown calling line", "not_found")
    return spec


async def update(db: AsyncSession, name: str, change: Dict[str, Any], actor: Optional[str],
                 cfg: Settings = default_settings) -> Dict[str, Any]:
    """change: {enabled?, account?, from_number?, auth_token?, remove_token?}. "" clears a field (back to .env).
    An empty or missing auth_token never erases a saved token; remove_token does."""
    spec = _spec(name)
    row = await db.get(AiProviderSetting, spec.row_id)
    if row is None:
        row = AiProviderSetting(id=spec.row_id, enabled=False, updated_at=utcnow())
        db.add(row)
    opts = dict(row.options or {})
    changed: List[str] = []
    if "account" in change:
        v = str(change["account"] or "").strip()
        if v and not re.match(spec.account_re, v):
            raise TelephonySettingsError(422, f"That doesn't look like a {spec.label} {spec.account_label}")
        opts["account"] = v or None
        changed.append("account")
    if "from_number" in change:
        v = re.sub(r"[\s-]", "", str(change["from_number"] or ""))
        if v and not re.match(FROM_RE, v):
            raise TelephonySettingsError(422, "The From number must be in international format, e.g. +918035000000")
        opts["from_number"] = v or None
        changed.append("from_number")
    token = change.get("auth_token")
    if isinstance(token, str) and token.strip():
        token = token.strip()
        if len(token) > 200 or re.search(r"\s", token):
            raise TelephonySettingsError(422, "The Auth Token is not valid")
        problem = secrets.ready(cfg)
        if problem:
            raise TelephonySettingsError(503, f"The token can't be saved: {problem}", "secrets_error")
        row.encrypted_key = secrets.encrypt(token, spec.row_id, cfg)
        row.key_updated_at = utcnow()
        changed.append("auth_token")
    elif change.get("remove_token"):
        row.encrypted_key = None
        row.key_updated_at = utcnow()
        changed.append("remove_token")
    if "enabled" in change and change["enabled"] is not None:
        row.enabled = bool(change["enabled"])
        changed.append("enabled")
    row.options = {k: v for k, v in opts.items() if v} or None
    row.updated_at = utcnow()
    if changed:
        _audit(db, actor, "telephony_updated", spec.row_id, {"fields": changed, "enabled": row.enabled})
    await db.commit()
    invalidate()
    await refresh(db, cfg, force=True)
    return await view(db, cfg)


async def test(db: AsyncSession, name: str, actor: Optional[str], cfg: Settings = default_settings) -> Dict[str, Any]:
    """Checks the account with what the entry would use (saved over .env), switched on or not. No call is placed."""
    from app.services.plivo_service import PlivoService
    from app.services.provider_registry import safe_message
    from app.services.twilio_service import TwilioService

    spec = _spec(name)
    row = await db.get(AiProviderSetting, spec.row_id)
    saved, problem = _decode(row, spec, cfg) if row is not None else (None, None)
    if problem:
        raise TelephonySettingsError(409, "The saved token can't be read - type it again and save", "unreadable")
    update_: Dict[str, Any] = {}
    if saved and saved.account:
        update_[spec.account_var] = saved.account
    if saved and saved.token:
        update_[spec.token_var] = SecretStr(saved.token)
    if saved and saved.from_number:
        update_[spec.from_var] = saved.from_number
    test_cfg = cfg.model_copy(update=update_)
    service = PlivoService(test_cfg) if name == "plivo" else TwilioService(test_cfg)
    status, message = "ok", "Connected"
    try:
        await service.verify_credentials()
    except Exception as exc:
        status, message = "error", safe_message(getattr(exc, "kind", "provider"))
    finally:
        if isinstance(service, TwilioService):
            await service.aclose()
    if row is None:
        row = AiProviderSetting(id=spec.row_id, enabled=False, updated_at=utcnow())
        db.add(row)
    row.last_test_status, row.last_test_message, row.last_test_at = status, message[:200], utcnow()
    _audit(db, actor, "telephony_tested", spec.row_id, {"status": status})
    await db.commit()
    return await view(db, cfg)


async def reencrypt(db: AsyncSession, cfg: Settings = default_settings) -> List[str]:
    """Saved tokens re-encrypted with the current PROVIDER_SECRETS_KEY (called by provider_registry.reencrypt_keys).
    Leaves the commit to the caller."""
    moved = []
    rows = (await db.execute(select(AiProviderSetting).where(AiProviderSetting.id.in_(ROW_IDS)))).scalars().all()
    for row in rows:
        if row.encrypted_key and secrets.needs_reencrypt(row.encrypted_key, cfg):
            row.encrypted_key = secrets.encrypt(secrets.decrypt(row.encrypted_key, row.id, cfg), row.id, cfg)
            moved.append(row.id)
    if moved:
        invalidate()
    return moved
