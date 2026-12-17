"""Call orchestration + real-time conversation engine.

Pipeline per customer turn (all async, nothing blocks the WebSocket loop):

    Plivo media (mu-law 8k) -> VAD endpointer -> [utterance]
        -> Sarvam STT -> LLM (streamed) -> sentence chunker
        -> Sarvam TTS (streamed, mu-law 8k) -> Plivo playAudio

Barge-in: when the VAD detects customer speech while the agent is generating
or playing audio, the in-flight turn is cancelled (LLM + TTS), Plivo's queued
audio is cleared with `clearAudio`, and the new utterance is processed.

Latency markers (per turn):
    T0 customer stopped speaking   T1 end of speech detected (after the VAD silence)
    T2 STT completed   T3 LLM started   T4 LLM completed   T5 TTS started   T6 first TTS audio
"""
from __future__ import annotations

import asyncio
import random
import re
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Dict, List, Mapping, Optional, Protocol, Sequence, Set, Tuple

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import LANGUAGE_NAMES, Settings, settings as default_settings
from app.core.logging import call_context, get_logger
from app.core import voices as voice_list
from app.core.voices import offered_voice
from app.db import repositories as repo
from app.db.database import session_factory
from app.db.models import FINAL_CALL_STATUSES, LOCKED_OUTCOMES, Call, CallOutcome, CallStatus, utcnow
from app.flows.loader import FlowError, resolve_flow_agent
from app.flows.training import runtime_json
from app.schemas.calls import OutboundCallRequest
from app.services import audio_service as audio
from app.services import guided_call, provider_registry
from app.services import status_callback
from app.services import customer_questions
from app.services import recording
from app.services.noise_suppression import InputCleaner
from app.services.public_url import check_public_url
from app.services.sarvam_tts import SarvamTTS
from app.services.tts import TTSError, TTSProvider, create_tts_provider
from app.services.llm_service import (
    MAX_REPLY_TOKENS,
    OUTCOME_SYSTEM,
    TURN_INFO,
    LLMError,
    LLMProvider,
    SentenceChunker,
    agent_call,
    agent_default_sir,
    CUSTOMER_HISTORY_VARIABLE,
    build_call_variables,
    calm_spoken_text,
    customer_history_json,
    clean_spoken_text,
    has_pause_markers,
    pauses_from_variables,
    split_pauses,
    create_llm_provider,
    extract_end_call,
    known_business,
    outcome_system,
    parse_customer_business,
    parse_outcome,
    parse_reached,
    render_first_message,
    reply_issues,
    safe_variables,
    spoken_business,
)
from app.services.plivo_service import PlivoError, PlivoService, get_plivo_service
from app.services.twilio_service import TwilioService, get_twilio_service
from app.services.sarvam_stt import SarvamSTT, STTError, STTProvider, STTStream, create_stt_provider
from app.services.session_store import SessionStore, get_session_store
from app.services import reply_speed as rs
from app.services import tamil_agent_only as tao
from app.services import turn_tuning
from app.services import voice_focus as vf

log = get_logger("voice.pipeline")

# Noise reduction: lowest speech level while listening (about -55 dBFS, measured before the
# auto-gain; the adaptive floor raises it on noisy lines), and how often the per-chunk timing is
# logged (every 5 s).
QUIET_VOICE_MIN_RMS = 60
NOISE_LOG_EVERY_FRAMES = 250

GREETING_INSTRUCTION = (
    "(The customer has picked up the phone but has not said anything yet. "
    "Greet them warmly, introduce yourself in one sentence, and ask if now is a good time.)"
)
# Autonomous AI Agents with natural lines (CallContextData.natural_lines): the LLM says these moments in its own
# words, in the call's language. Sent as this turn's message only; never stored as the customer's words.
# A call variable set when an agent's call opens with its published greeting (AGENT_FIXED_GREETING).
FIXED_GREETING_VARIABLE = "flow_fixed_greeting"
# A Dispatch AI Agent's identity opening (its flow's autonomous.fixed_greeting, Tamil only): set with the one above.
# Only these calls get the opening's own titles and lose its question when there is no name (opening_line); a greeting
# that AGENT_FIXED_GREETING makes fixed is said exactly as before.
IDENTITY_OPENING_VARIABLE = "flow_identity_opening"
# Identity opening + AI Greeting Delay: the most the greeting waits past the delay for the customer to stop talking.
# 1 s (was 8 s): a 2 s delay greets at 2-3 s. Callers who hear silence keep saying "Hello?", and each one pushed the
# greeting back until the cap, so live calls greeted at 10 s.
IDENTITY_GREETING_MAX_EXTRA_SEC = 1.0
# Set with it when the customer has a name, so the opening asked whether this is them: the prompt then says the question
# was asked and the first reply answers it (llm_service.GREETING_IDENTITY_RULES).
GREETING_IDENTITY_VARIABLE = "flow_greeting_identity"
AGENT_GREETING_INSTRUCTION = (
    "(The customer has just picked up the phone and has not said anything yet. Open the call as OPENING says, "
    "in your own words. One or two short sentences.)"
)
# Added to that instruction per call language: sent with the opening request itself, where this model follows a rule
# (a rule in the system prompt changed little - see turn_tuning). A Tamil call once opened with the verb first, before
# the company. Described, never a quoted line for the model to copy (the project's rule). Used when the LLM writes
# the opening (AGENT_FIXED_GREETING off); the published Tamil greeting already ends with the verb.
AGENT_OPENING_ORDER = {
    "ta": (" (In Tamil, end the sentence with the verb, as people do on the phone: your name and where you are calling "
           "from come first, and the verb for speaking comes last. Add sir / madam only as title_to_use gives it.)"),
}


# An agent whose admin's instructions lead (autonomous.instructions_lead): how to open is theirs to say, in any
# language - no set length, no word order. Agents published before it keep the two lines above.
INSTRUCTIONS_LEAD_VARIABLE = "flow_instructions_lead"
AGENT_LEAD_GREETING_INSTRUCTION = (
    "(The customer has just picked up the phone and has not said anything yet. Open the call in your own words, "
    "the way your instructions describe.)"
)


def agent_greeting_instruction(language: Optional[str], instructions_lead: bool = False) -> str:
    """What an Autonomous AI Agent's LLM is asked when it opens the call (live, or while the phone rings)."""
    if instructions_lead:
        return AGENT_LEAD_GREETING_INSTRUCTION
    return AGENT_GREETING_INSTRUCTION + AGENT_OPENING_ORDER.get((language or "").split("-")[0].lower(), "")
AGENT_SILENCE_REPROMPT_INSTRUCTION = (
    "(The customer has been silent for a while. In one short, natural sentence, check gently whether they can "
    "hear you. Nothing else.)"
)
AGENT_SILENCE_CLOSE_INSTRUCTION = (
    "(The customer is still silent. Say one short, warm goodbye in your own words. The call ends after it.)"
)
# The customer spoke but their words were lost (speech recognition failed): asked once, then a goodbye after a
# second failure in a row - in the agent's own words, like the silence lines.
AGENT_UNHEARD_INSTRUCTION = (
    "(The customer just said something, but their words did not come through clearly. In one short, natural "
    "sentence, ask them to say it again. Nothing else.)"
)
AGENT_UNHEARD_CLOSE_INSTRUCTION = (
    "(Their words still did not come through. Say one short, warm goodbye in your own words. The call ends after it.)"
)
# A call with voice response tuning (turn_tuning.py), after the AI finished: the customer made only a sound. A fixed
# check-in line there made an agent sound like an IVR, and a "ம்" after a question is often the answer itself.
AGENT_SOUND_INSTRUCTION = (
    "(The customer made only a short sound after your last words: {sound}. On a phone call that usually means yes, "
    "or that they are listening. Carry on naturally from where you were in one short sentence, or ask your last "
    "question again more simply if it still needs an answer.)"
)
# TAMIL_SOUND_RULES (a Tamil AI Agent's tuned call with a two-step identity opening): the same moment, by what the
# agent's last line asked (turn_tuning.SoundRules). None of them ever asks the question again.
SOUND_IDENTITY_INSTRUCTION = (
    "(The customer made only a short sound after you asked whether you are speaking with them: {sound}. That is not a "
    "yes. In one very short sentence, in your own words, check gently whether they can hear you. Never ask whether you "
    "are speaking with them again, in any words, and do not say their name.)"
)
SOUND_YES_INSTRUCTION = (
    "(The customer answered your question with only a short sound: {sound}. Here it means yes. Carry on as after a "
    "yes, in one or two short sentences. Never ask that question again, in any words. If what comes next would fix a "
    "callback time or end the call, first confirm it in one short line.)"
)
SOUND_NUDGE_INSTRUCTION = (
    "(The customer made only a short sound after your question: {sound}. They may still be thinking. In one very "
    "short sentence, in your own words, gently invite them to answer. Never repeat your question, in any words.)"
)
SOUND_LISTENING_INSTRUCTION = (
    "(The customer made only a short sound after your last words: {sound}. They are listening. Carry on naturally "
    "from where you were in one short sentence.)"
)
SOUND_INSTRUCTIONS = {"identity": SOUND_IDENTITY_INSTRUCTION, "yes": SOUND_YES_INSTRUCTION,
                      "nudge": SOUND_NUDGE_INSTRUCTION, "listening": SOUND_LISTENING_INSTRUCTION}
FALLBACK_REPLIES = {
    "en": "Sorry, I couldn't hear you clearly. Could you please repeat that?",
    "ta": "Sorry, clear-ஆ கேக்கல. கொஞ்சம் repeat பண்ணுங்க please.",
    "hi": "Sorry, आपकी आवाज़ clear नहीं आई। Please एक बार फिर से बोलिए।",
    "kn": "Sorry, ನಿಮ್ಮ ಮಾತು clear ಆಗಿ ಕೇಳಿಸ್ಲಿಲ್ಲ. ದಯವಿಟ್ಟು ಇನ್ನೊಮ್ಮೆ ಹೇಳ್ತೀರಾ?",
}
# Silence handling (script "SILENCE"): one re-prompt, then a polite close. A call flow's own
# silence lines replace these; they are only used by calls without a flow.
SILENCE_REPROMPTS = {
    "en": "Hello, can you hear me?",
    "ta": "Hello, கேக்குதா? Hear பண்றீங்களா?",
    "hi": "Hello, क्या आपको मेरी आवाज़ आ रही है?",
    "kn": "Hello, ನನ್ನ ಮಾತು ಕೇಳಿಸ್ತಿದೆಯಾ?",
}
SILENCE_CLOSINGS = {
    "en": "No problem. Thank you for your time. Have a nice day.",
    "ta": "No problem. Thank you for your time. Have a nice day.",
    "hi": "कोई बात नहीं। आपके समय के लिए धन्यवाद। Have a nice day.",
    "kn": "ಪರವಾಗಿಲ್ಲ. ನಿಮ್ಮ ಸಮಯಕ್ಕೆ ಧನ್ಯವಾದಗಳು. Have a nice day.",
}


# Short line checks / backchannels ("Hello?", "Yes", "Hmm", "Can you hear me?") said while the agent
# is talking or preparing a reply: the agent's reply already answers them, so they never interrupt.
_FILLER_WORDS = {
    "hello", "helo", "hallo", "hi", "hey", "yes", "yeah", "ya", "yep", "yup", "ok", "okay", "ha", "haan", "han",
    "hmm", "hm", "mm", "mhm", "uh", "um", "ah", "oh", "sir", "madam", "can", "you", "hear", "me", "are", "there",
}


def is_filler(text: str) -> bool:
    words = _words(text)
    allowed = _FILLER_WORDS | rs.INDIC_BACKCHANNELS if default_settings.INDIC_WORD_SPLIT else _FILLER_WORDS
    return 0 < len(words) <= 7 and all(w in allowed for w in words)


# A bare "Hello?" in answer to "Hi, is this <name>?" is not a yes - the customer is
# just checking the line. The identity question is asked once more before moving on.
_GREETING_ONLY_WORDS = {"hello", "helo", "hallo", "halo", "hi", "hey", "hmm", "hm"}
IDENTITY_REASK = "Sorry, am I speaking with {name}?"
# Openings like "Hi {{title_to_use}}, {{time_greeting}}." don't ask for the customer: the system
# asks this GREETING_WAIT_SECONDS after the opening, or at once when the customer says anything
# (then IDENTITY_REASK at most once).
IDENTITY_QUESTION = "Am I speaking with {name}, {title}?"

# Said to the opening, these still go to the script instead of the identity question:
# do-not-call (always highest priority) and "are you a bot / a real person?" (honest AI answer).
_DO_NOT_CALL_RE = re.compile(
    r"\b(stop|quit)\s+(calling|ringing|call(ing)?\s+me)"
    r"|\b(don'?t|do\s+not|never|no\s+more)\s+(call|calls|calling|contact|phone|ring)"
    r"|\bremove\s+(my|this)\s+(number|name|contact)"
    r"|\b(take|delete)\s+(me|my\s+number)\s+off|\bunsubscribe\b|\bdo\s+not\s+disturb\b"
    r"|\b(call|phone)\s+(panna(dh|th)?ee?nga|pannadhinga|panna\s+vendam|pannatheenga)"
    r"|\b(call|phone)\s+mat\s+(karo|karna|kariye|kijiye)",
    re.IGNORECASE,
)
_AI_QUESTION_RE = re.compile(
    r"\b(bot|robot|robo|a\.?i\.?|artificial|machine|computer|recording|recorded|automated|human"
    r"|real\s+person|actual\s+person)\b",
    re.IGNORECASE,
)


def identity_silence_action(now: float, last_activity: float, playback_until: float, wait: float,
                            repeats: int, reprompts: int) -> Optional[str]:
    """Silence after the identity question, counted from the end of the agent's audio
    (max of the last activity / playback ack and the estimated playback end):
    "repeat" the question once, then "reprompt" (the silence line) once, else None
    (keep waiting, or hand over to the normal silence flow)."""
    if now - max(last_activity, playback_until) < wait:
        return None
    if repeats == 0:
        return "repeat"
    if reprompts == 0:
        return "reprompt"
    return None


def greeting_delay_of(variables: Mapping[str, Any]) -> Optional[float]:
    """The call's "AI Greeting Delay" in seconds (0-10), or None = the configured timing."""
    raw = variables.get("greeting_delay_sec")
    if raw in (None, ""):
        return None
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None
    return value if 0 <= value <= 10 else None


def first_speech_greeting_due(now: float, started: float, wait: float, hold_max: float,
                              in_speech: bool, transcribing: bool) -> Optional[str]:
    """When the first-speech wait (started = stream start) should give way to the greeting:
    None (keep waiting), "silence" (the wait ended quietly) or "hold_limit" (the customer is
    still talking FIRST_SPEECH_HOLD_MAX_SECONDS after the wait - greet anyway). While their
    words are being transcribed, that turn plays the greeting instead."""
    if now < started + wait or transcribing:
        return None
    if in_speech:
        return "hold_limit" if now >= started + wait + hold_max else None
    return "silence"


# What an answering machine / carrier announcement says (English + common Hindi / Tamil wording).
_VOICEMAIL_RE = re.compile(
    r"leave (a |your )?(message|msg)|after the (tone|beep)|at the (tone|beep)|voice ?mail|mail ?box"
    r"|not available|unavailable|can(no|')?t take your call|record your message|is busy right now"
    r"|switched off|not reachable|out of (coverage|service)|number you have (dialled|dialed|called)"
    r"|the subscriber|please try (again )?later|vyast hai|uplabdh nahi|band hai|thodi der baad"
    r"|தொடர்பு கொள்ள முடியாது|அணைக்கப்பட்டுள்ளது",
    re.IGNORECASE,
)
MACHINE_LONG_WORDS = 12  # one utterance this long right after answering is a recorded greeting
MACHINE_LONG_SPEECH_MS = 6000  # or this long without a pause (MACHINE_DETECTION_STRICT_WORDS: once words were heard)
# MACHINE_DETECTION_STRICT_WORDS: a recognised hello on its own ("Hello", "Hello hello", "ஹலோ", "வணக்கம்"), in English
# letters or Tamil script as STT writes it, is a person picking up. It is never hung up on as a machine.
_HELLO_RE = re.compile(r"^\W*(?:(?:hello|helo|hallo|halo|hi|hey|ஹலோ|ஹல்லோ|வணக்கம்)\W*){1,3}$", re.IGNORECASE)


def machine_evidence(texts: List[str], speaking_ms: int = 0, strict_words: bool = False) -> Optional[str]:
    """What the customer audio says about Plivo's "machine" verdict: "machine", "human" or None.
    strict_words (MACHINE_DETECTION_STRICT_WORDS): only customer words decide "machine" - a voicemail phrase, a long
    monologue, or long speech once words were heard. Sound alone never does, and a recognised hello is always a person."""
    if not strict_words:  # exactly as before
        if any(_VOICEMAIL_RE.search(t) for t in texts):
            return "machine"
        if any(len(_words(t)) > MACHINE_LONG_WORDS for t in texts) or speaking_ms > MACHINE_LONG_SPEECH_MS:
            return "machine"
        return "human" if any(_words(t) for t in texts) else None
    if any(_HELLO_RE.match(t or "") for t in texts):
        return "human"
    if any(_VOICEMAIL_RE.search(t) for t in texts):
        return "machine"
    heard_words = any(_words(t) for t in texts)
    if any(len(_words(t)) > MACHINE_LONG_WORDS for t in texts) or (heard_words and speaking_ms > MACHINE_LONG_SPEECH_MS):
        return "machine"
    return "human" if heard_words else None


def needs_script_at_opening(text: str) -> bool:
    """A reply to the opening that the script must answer itself: do-not-call or an AI question."""
    text = text.replace("\u2019", "'")
    return bool(_DO_NOT_CALL_RE.search(text) or _AI_QUESTION_RE.search(text))


# DNC_ENFORCE: the same request in Tamil, Hindi and Telugu script (code-mixed STT writes "call" / "phone"
# in English letters). NEEDS NATIVE-SPEAKER REVIEW before DNC_ENFORCE is switched on for those languages.
_DO_NOT_CALL_INDIC_RE = re.compile(
    r"(?:call|phone|\u0b95\u0bbe\u0bb2\u0bcd|\u0baa\u0bcb\u0ba9\u0bcd)\s*-?\s*(?:\u0baa\u0ba3\u0bcd\u0ba3\u0bbe\u0ba4\u0bc0\u0b99\u0bcd\u0b95|\u0baa\u0ba3\u0bcd\u0ba3\u0bbe\u0ba4\u0bc0\u0bb0\u0bcd\u0b95\u0bb3\u0bcd|\u0baa\u0ba3\u0bcd\u0ba3\s*\u0bb5\u0bc7\u0ba3\u0bcd\u0b9f\u0bbe\u0bae\u0bcd|\u0baa\u0ba3\u0bcd\u0ba3\s*\u0bb5\u0bc7\u0ba3\u0bbe\u0bae\u0bcd)"
    r"|\u0b95\u0bc2\u0baa\u0bcd\u0baa\u0bbf\u0b9f\u0bbe\u0ba4\u0bc0\u0b99\u0bcd\u0b95|\u0b95\u0bc2\u0baa\u0bcd\u0baa\u0bbf\u0b9f\s*\u0bb5\u0bc7\u0ba3\u0bcd\u0b9f\u0bbe\u0bae\u0bcd|\u0b95\u0bc2\u0baa\u0bcd\u0baa\u0bbf\u0b9f\s*\u0bb5\u0bc7\u0ba3\u0bbe\u0bae\u0bcd|\u0ba4\u0bca\u0ba8\u0bcd\u0ba4\u0bb0\u0bb5\u0bc1\s*\u0baa\u0ba3\u0bcd\u0ba3\u0bbe\u0ba4\u0bc0\u0b99\u0bcd\u0b95"
    r"|(?:call|phone|\u0915\u0949\u0932|\u092b\u094b\u0928|\u092b\u093c\u094b\u0928)\s*(?:\u092e\u0924|\u0928\u093e)\s*(?:\u0915\u0930\u094b|\u0915\u0930\u0928\u093e|\u0915\u0930\u0947\u0902|\u0915\u0940\u091c\u093f\u090f|\u0915\u0930\u093f\u090f|\u0915\u0930\u093f\u092f\u0947\u0917\u093e)"
    r"|(?:call|phone|\u0c15\u0c3e\u0c32\u0c4d|\u0c2b\u0c4b\u0c28\u0c4d)\s*(?:\u0c1a\u0c47\u0c2f\u0c15\u0c02\u0c21\u0c3f|\u0c1a\u0c47\u0c2f\u0c4a\u0c26\u0c4d\u0c26\u0c41|\u0c1a\u0c47\u0c2f\u0c35\u0c26\u0c4d\u0c26\u0c41)",
    re.IGNORECASE,
)
# "Don't call me now" / "don't call now, call in the evening" is busy or a callback, not do-not-call:
# DNC_ENFORCE leaves those to the AI, as before.
_NOT_NOW_RE = re.compile(
    r"\b(now|later|evening|tomorrow|morning|afternoon|tonight|after|next\s+week|some\s*other\s+time)\b"
    r"|\u0b87\u0baa\u0bcd\u0baa\u0bcb|\u0b87\u0baa\u0bcd\u0baa|\u0b85\u0baa\u0bcd\u0baa\u0bc1\u0bb1\u0bae\u0bcd|\u0b85\u0baa\u0bcd\u0baa\u0bb1\u0bae\u0bcd|\u0baa\u0bbf\u0bb1\u0b95\u0bc1|\u0b9a\u0bbe\u0baf\u0b99\u0bcd\u0b95\u0bbe\u0bb2\u0bae\u0bcd|\u0ba8\u0bbe\u0bb3\u0bc8\u0b95\u0bcd\u0b95\u0bc1|\u0ba8\u0bbe\u0bb3\u0bc8|\u0b95\u0bbe\u0bb2\u0bc8\u0baf\u0bbf\u0bb2|\u0bae\u0ba4\u0bbf\u0baf\u0bae\u0bcd"
    r"|\u0905\u092d\u0940|\u092c\u093e\u0926\s*\u092e\u0947\u0902|\u0915\u0932|\u0936\u093e\u092e|\u0938\u0941\u092c\u0939"
    r"|\u0c07\u0c2a\u0c4d\u0c2a\u0c41\u0c21\u0c41|\u0c24\u0c30\u0c4d\u0c35\u0c3e\u0c24|\u0c30\u0c47\u0c2a\u0c41|\u0c38\u0c3e\u0c2f\u0c02\u0c24\u0c4d\u0c30\u0c02",
    re.IGNORECASE,
)


# Kannada (script, code-mixed and romanised): "don't call (again)", "calls not wanted", "stop calling",
# "remove my number / take me off the list". The verb allows the common spellings STT writes:
# \u0cae\u0cbe\u0ca1\u0cac\u0cc7\u0ca1\u0cbf / \u0cae\u0cbe\u0ca1\u0ccd\u0cac\u0cc7\u0ca1\u0cbf / \u0cae\u0cbe\u0ca1\u0ccd \u0cac\u0cc7\u0ca1\u0cbf / \u0cae\u0cbe\u0ca1\u0cac\u0cc7\u0ca1 / \u0cae\u0cbe\u0ca1\u0ccd\u0cac\u0cc7\u0ca1\u0ccd\u0cb0\u0cbf / \u0cae\u0cbe\u0ca1\u0cb2\u0cc7\u0cac\u0cc7\u0ca1\u0cbf / \u0cae\u0cbe\u0ca1\u0ccd\u0cac\u0ccd\u0caf\u0cbe\u0ca1\u0cbf (north Karnataka),
# \u0cae\u0cbe\u0ca1\u0cac\u0cbe\u0cb0\u0ca6\u0cc1, \u0cae\u0cbe\u0ca1\u0ccb\u0ca6\u0cc1 \u0cac\u0cc7\u0ca1 / \u0cae\u0cbe\u0ca1\u0cc1\u0cb5\u0cc1\u0ca6\u0cc1 \u0cac\u0cc7\u0ca1. "\u0ca4\u0cc6\u0c97\u0cc6\u0ca6\u0cc1\u0c95\u0cca\u0cb3\u0ccd\u0cb3\u0cbf" (take the number down) is deliberately not removal.
# NEEDS NATIVE-SPEAKER REVIEW (as the Tamil / Hindi / Telugu phrases above).
_KN_LETTER = r"[\u0c80-\u0cff]"
# Whole words only ("\u0cb8\u0c95\u0ccd\u0c95\u0cb0\u0cc6 \u0cac\u0cc7\u0ca1" = "no sugar" must not match \u0c95\u0cb0\u0cc6), with the usual case endings.
_KN_CASE = r"(?:\u200c?(?:\u0c97\u0cb3\u0cc1|\u0c97\u0cb3\u0ca8\u0ccd\u0ca8\u0cc1|\u0c97\u0cb3\u0ca8\u0ccd\u0ca8|\u0c97\u0cb3|\u0ca8\u0ccd\u0ca8\u0cc1|\u0ca8\u0ccd\u0ca8|\u0caf\u0ca8\u0ccd\u0ca8\u0cc1|\u0caf\u0ca8\u0ccd\u0ca8|\u0c85\u0ca8\u0ccd\u0ca8\u0cc1|\u0c97\u0cc6|\u0cb8\u0ccd|s))?"
_KN_CALL = rf"(?<![A-Za-z\u0c80-\u0cff])(?:calls?|phone|\u0c95\u0cbe\u0cb2\u0ccd|\u0cab\u0ccb\u0ca8\u0ccd|\u0c95\u0cb0\u0cc6){_KN_CASE}\s*"
_KN_DONT = r"(?:\u0cac\u0cc7\u0ca1|\u0cac\u0ccd\u0caf\u0cbe\u0ca1)"
_KN_REMOVE = (r"(?:\u0ca4\u0cc6\u0c97\u0cc6\u0ca6\u0cc1\s*\u0cb9\u0cbe\u0c95|\u0ca4\u0cc6\u0c97\u0cc6\u0ca6\u0ccd\s*\u0cb9\u0cbe\u0c95|\u0ca4\u0cc6\u0c97\u0ccd\u0ca6\u0ccd\s*\u0cb9\u0cbe\u0c95|\u0ca4\u0cc6\u0c97\u0cc6\u0caf\u0cbf\u0cb0\u0cbf|\u0ca4\u0cc6\u0c97\u0cc6\u0caf\u0cbf|\u0ca4\u0cc6\u0c97\u0cc0\u0cb0\u0cbf|\u0ca4\u0cc6\u0c97\u0cbf\u0cb0\u0cbf|\u0ca4\u0cc6\u0c97\u0cc6\u0ca6\u0cc1\s*\u0cac\u0cbf\u0ca1\u0cbf|\u0ca4\u0cc6\u0c97\u0ccd\u0ca6\u0ccd\s*\u0cac\u0cbf\u0ca1\u0cbf"
              r"|\u0ca1\u0cbf\u0cb2\u0cc0\u0c9f\u0ccd|\u0ca1\u0cbf\u0cb2\u0cbf\u0c9f\u0ccd|\u0cb0\u0cbf\u0cae\u0cc2\u0cb5\u0ccd|\u0cb0\u0cbf\u0cae\u0cc1\u0cb5\u0ccd|delete|remove)")
_DO_NOT_CALL_KN_RE = re.compile(
    _KN_CALL + r"(?:\u0cae\u0cbe\u0ca1(?:\u0ccd|\u0cb2\u0cc7)?\s*" + _KN_DONT + r"|\u0cae\u0cbe\u0ca1\u0cac\u0cbe\u0cb0\u0ca6\u0cc1|\u0cae\u0cbe\u0ca1(?:\u0ccb\u0ca6\u0cc1|\u0ccb\u0ca6\u0ccd|\u0cc1\u0cb5\u0cc1\u0ca6\u0cc1)\s*" + _KN_DONT
    + r"|\u0cae\u0cbe\u0ca1(?:\u0ccb\u0ca6\u0ca8\u0ccd\u0ca8|\u0ccb\u0ca6\u0ca8\u0ccd\u0ca8\u0cc1|\u0cc1\u0cb5\u0cc1\u0ca6\u0ca8\u0ccd\u0ca8\u0cc1)\s*\u0ca8\u0cbf\u0cb2\u0ccd\u0cb2\u0cbf\u0cb8\u0cbf|" + _KN_DONT + r")"
    r"|(?:\u0cae\u0ca4\u0ccd\u0ca4\u0cc6|\u0c87\u0ca8\u0ccd\u0ca8\u0cc1\s*\u0cae\u0cc1\u0c82\u0ca6\u0cc6|\u0c87\u0ca8\u0ccd\u0cae\u0cc1\u0c82\u0ca6\u0cc6|\u0caf\u0cbe\u0cb5\u0ca4\u0ccd\u0ca4\u0cc2)\s*(?:\u0ca8\u0ca8\u0c97\u0cc6\s*)?(?:\u0ca1\u0cbf\u0cb8\u0ccd\u0c9f\u0cb0\u0ccd\u0cac\u0ccd|\u0ca4\u0cca\u0c82\u0ca6\u0cb0\u0cc6)\s*(?:\u0cae\u0cbe\u0ca1|\u0c95\u0cca\u0ca1)(?:\u0ccd|\u0cb2\u0cc7)?\s*" + _KN_DONT
    + r"|\b(?:call|phone|kare)\s*(?:maada|mada|maad|mad)\s*(?:be+dri|be+di|be+da|bya+di|bya+da)\b",
    re.IGNORECASE,
)
# Removal requests never mean "not now", so the not-now check does not apply to them.
_REMOVE_NUMBER_INDIC_RE = re.compile(
    r"(?<![A-Za-z\u0c80-\u0cff])(?:number|\u0ca8\u0c82\u0cac\u0cb0\u0ccd|\u0ca8\u0c82\u0cac\u0cb0|\u0cb8\u0c82\u0c96\u0ccd\u0caf\u0cc6|\u0cb2\u0cbf\u0cb8\u0ccd\u0c9f\u0ccd|\u0cb2\u0cbf\u0cb8\u0ccd\u0c9f|\u0caa\u0c9f\u0ccd\u0c9f\u0cbf)"
    r"(?:\u200c?(?:\u0ca8\u0ccd\u0ca8\u0cc1|\u0ca8\u0ccd\u0ca8|\u0ca8\u0cbf\u0c82\u0ca6|\u0c87\u0c82\u0ca6|\u0caf\u0ca8\u0ccd\u0ca8\u0cc1|\u0caf\u0cbf\u0c82\u0ca6|\u0c85\u0ca8\u0ccd\u0ca8\u0cc1|s))?\s*(?:\u0ca8\u0cbf\u0c82\u0ca6\s*)?" + _KN_REMOVE
    # Tamil: \u0ba8\u0bae\u0bcd\u0baa\u0bb0\u0bcd \u0bb0\u0bbf\u0bae\u0bc2\u0bb5\u0bcd / \u0b9f\u0bc6\u0bb2\u0bbf\u0b9f\u0bcd \u0baa\u0ba3\u0bcd\u0ba3\u0bc1\u0b99\u0bcd\u0b95, \u0ba8\u0bae\u0bcd\u0baa\u0bb0\u0bc8 \u0ba8\u0bc0\u0b95\u0bcd\u0b95\u0bc1\u0b99\u0bcd\u0b95 ("\u0b8e\u0b9f\u0bc1\u0ba4\u0bcd\u0ba4\u0bc1\u0b95\u0bcd\u0b95\u0bcb\u0b99\u0bcd\u0b95" = take it down: not removal)
    + r"|(?:\u0ba8\u0bae\u0bcd\u0baa\u0bb0\u0bcd|\u0ba8\u0bae\u0bcd\u0baa\u0bb0\u0bc8|\u0bb2\u0bbf\u0bb8\u0bcd\u0b9f\u0bcd)\S*\s*(?:\u0b87\u0bb0\u0bc1\u0ba8\u0bcd\u0ba4\u0bc1\s*)?(?:\u0bb0\u0bbf\u0bae\u0bc2\u0bb5\u0bcd|\u0bb0\u0bbf\u0bae\u0bc1\u0bb5\u0bcd|\u0b9f\u0bc6\u0bb2\u0bbf\u0b9f\u0bcd|\u0b9f\u0bbf\u0bb2\u0bc0\u0b9f\u0bcd|\u0b9f\u0bc6\u0bb2\u0bc0\u0b9f\u0bcd|\u0ba8\u0bc0\u0b95\u0bcd\u0b95|\u0ba8\u0bc0\u0b95\u0bcd\u0b95\u0bc1)"
    # Hindi: \u092e\u0947\u0930\u093e \u0928\u0902\u092c\u0930 \u0939\u091f\u093e \u0926\u094b / \u0921\u093f\u0932\u0940\u091f \u0915\u0930\u094b, \u0932\u093f\u0938\u094d\u091f \u0938\u0947 \u0939\u091f\u093e\u0913 / \u0928\u093f\u0915\u093e\u0932\u094b
    + r"|(?:\u0928\u0902\u092c\u0930|\u0928\u092e\u094d\u092c\u0930)\s*(?:\u0915\u094b\s*)?(?:\u0939\u091f\u093e|\u0921\u093f\u0932\u0940\u091f|\u0921\u093f\u0932\u093f\u091f|\u0930\u093f\u092e\u0942\u0935)|(?:\u0932\u093f\u0938\u094d\u091f|\u0938\u0942\u091a\u0940)\s*\u0938\u0947\s*(?:\u0939\u091f\u093e|\u0928\u093f\u0915\u093e\u0932|\u0930\u093f\u092e\u0942\u0935)"
    # Telugu: \u0c28\u0c02\u0c2c\u0c30\u0c4d \u0c24\u0c40\u0c38\u0c47\u0c2f\u0c02\u0c21\u0c3f / \u0c24\u0c4a\u0c32\u0c17\u0c3f\u0c02\u0c1a\u0c02\u0c21\u0c3f / \u0c21\u0c3f\u0c32\u0c40\u0c1f\u0c4d \u0c1a\u0c47\u0c2f\u0c02\u0c21\u0c3f
    + r"|(?:\u0c28\u0c02\u0c2c\u0c30\u0c4d|\u0c28\u0c46\u0c02\u0c2c\u0c30\u0c4d)\S*\s*(?:\u0c24\u0c40\u0c38\u0c47\u0c2f|\u0c24\u0c4a\u0c32\u0c17\u0c3f\u0c02\u0c1a|\u0c21\u0c3f\u0c32\u0c40\u0c1f\u0c4d|\u0c30\u0c3f\u0c2e\u0c42\u0c35\u0c4d)",
    re.IGNORECASE,
)
_NOT_NOW_KN_RE = re.compile(
    rf"(?<!{_KN_LETTER})\u0c88\u0c97(?!{_KN_LETTER})|\u0c86\u0cae\u0cc7\u0cb2\u0cc6|\u0c86\u0cae\u0cc7\u0cb2\u0ccd|\u0ca8\u0c82\u0ca4\u0cb0|\u0ca8\u0cbe\u0cb3\u0cc6|\u0cb8\u0c82\u0c9c\u0cc6|\u0cac\u0cc6\u0cb3\u0cbf\u0c97\u0ccd\u0c97\u0cc6|\u0cac\u0cc6\u0cb3\u0c97\u0ccd\u0c97\u0cc6|\u0cae\u0ca7\u0ccd\u0caf\u0cbe\u0cb9\u0ccd\u0ca8|\u0cb0\u0cbe\u0ca4\u0ccd\u0cb0\u0cbf"
    r"|\u0cae\u0cc1\u0c82\u0ca6\u0cbf\u0ca8\s*\u0cb5\u0cbe\u0cb0|\u0cac\u0cc7\u0cb0\u0cc6\s*(?:\u0cb8\u0cae\u0caf|\u0c9f\u0cc8\u0cae\u0ccd)|\u0cb8\u0ccd\u0cb5\u0cb2\u0ccd\u0caa\s*\u0cb9\u0cca\u0ca4\u0ccd\u0ca4"
    r"|\b(?:iga|eega|aamele|amele|naale|sanje)\b",
    re.IGNORECASE,
)


# English (any backend): more ways to ask, beyond _DO_NOT_CALL_RE (which also routes the opening, unchanged).
_DO_NOT_CALL_EN_RE = re.compile(
    r"\b(don'?t|do\s+not|never)\s+(you\s+)?(ever\s+)?(call|calls|calling|contact|phone|ring)"
    r"|\b(stop|quit)\s+(calling|ringing|phoning|contacting|bothering)"
    r"|\bnot\s+to\s+(call|contact|phone|ring)\s+me"
    r"|\b(don'?t|do\s+not)\s+want\s+(any\s+)?(more\s+)?(of\s+)?(your\s+|these\s+|such\s+)?calls"
    r"|\bno\s+(more\s+)?calls\s+(please|again|anymore|any\s+more)",
    re.IGNORECASE,
)
# "Remove / take me off / delete my number": never a "not now", whatever time words are around it.
_REMOVE_EN_RE = re.compile(
    r"\bremove\s+(me|my\s+(number|name|details|contact|phone)|this\s+number)\b"
    r"|\b(take|delete|erase|drop)\s+(me|my\s+(number|name|details|contact))\s+(off|from|out)\b"
    r"|\b(delete|erase)\s+my\s+(number|details|contact)\b|\b(my|the|this)\s+number\s+(removed|deleted)\b"
    r"|\bunsubscribe\b|\b(do\s+not|don'?t)\s+call\s+list\b|\bdnc\s+list\b|\blose\s+my\s+number\b",
    re.IGNORECASE,
)
# "From now on" / "going forward" mean "never again", not "not now": dropped before the not-now check.
_FROM_NOW_ON_RE = re.compile(
    r"\bfrom\s+(now|today|this\s+(day|moment|point))\s+(on|onwards?|forward|forth)\b|\bhenceforth\b|\bgoing\s+forward\b",
    re.IGNORECASE,
)
# "...again / anymore / ever again" is a do-not-call request even next to "now" ("I'm busy now, don't call me
# again"), unless a time to call back is named ("don't call now, call again later").
_AGAIN_EN_RE = re.compile(r"\b(again|anymore|any\s+more|ever)\b", re.IGNORECASE)
_CALLBACK_TIME_RE = re.compile(
    r"\b(later|evening|tomorrow|morning|afternoon|tonight|after|next\s+week|some\s*other\s+time|today|this\s+week"
    r"|in\s+(an?|one|two|few|\d+)\s+(hour|hours|minute|minutes|mins|days?))\b",
    re.IGNORECASE,
)
# English "not now" words beyond _NOT_NOW_RE ("don't call me today" is busy, not do-not-call).
_NOT_NOW_EN_RE = re.compile(r"\b(today|at\s+the\s+moment|this\s+week)\b", re.IGNORECASE)


def _is_do_not_call_any_language(text: str) -> bool:
    """English, romanised Tamil / Hindi and Tamil / Hindi / Telugu script (every backend)."""
    asked = (_DO_NOT_CALL_RE.search(text) or _DO_NOT_CALL_INDIC_RE.search(text) or _DO_NOT_CALL_EN_RE.search(text)
             or _REMOVE_EN_RE.search(text))
    if not asked:
        return False
    if _REMOVE_EN_RE.search(text):
        return True
    rest = _FROM_NOW_ON_RE.sub(" ", text)
    if _AGAIN_EN_RE.search(rest) and not _CALLBACK_TIME_RE.search(rest):
        return True
    return not (_NOT_NOW_RE.search(rest) or _NOT_NOW_EN_RE.search(rest))


def is_do_not_call(text: str, language: Optional[str] = None) -> bool:
    """DNC_ENFORCE: a request never to be called again (English, romanised, Tamil / Hindi / Telugu / Kannada
    script), unless the same words only mean "not now" or ask for a later call.
    English (every backend): "from now on" is not a "not now"; "...again / anymore" counts unless a time to call
    back is named; "remove me / my number" always counts; "today" / "at the moment" are "not now".
    language: the call's language (default: this backend's CALL_LANGUAGE). A Tamil / Hindi / Kannada / ...
    backend also recognises Kannada requests and "remove my number" in an Indic script (which never means
    "not now", so the not-now words don't cancel it)."""
    text = text.replace("\u2019", "'")
    if _is_do_not_call_any_language(text):
        return True
    if (language or default_settings.call_language) == "en":
        return False
    if _REMOVE_NUMBER_INDIC_RE.search(text):
        return True
    return bool(_DO_NOT_CALL_KN_RE.search(text)) and not (_NOT_NOW_RE.search(text) or _NOT_NOW_KN_RE.search(text))


def is_greeting_only(text: str) -> bool:
    words = _words(text)
    return 0 < len(words) <= 3 and all(w in _GREETING_ONLY_WORDS for w in words)


def _words(text: str) -> List[str]:
    if default_settings.INDIC_WORD_SPLIT:
        return vf.words(text)  # the same words for English text; Tamil / Hindi words stay whole
    return "".join(c if c.isalnum() or c.isspace() else " " for c in text.lower()).split()


# Sounds STT writes for breathing / line noise. "hmm", "mm", "yes", "okay" etc. are NOT here:
# they can be the customer's answer.
_NOISE_ONLY_WORDS = {"uh", "uhh", "um", "umm", "er", "erm", "ah", "eh"}


def is_noise_text(text: str) -> bool:
    """Only punctuation or non-word sounds - nothing a customer would answer with."""
    return all(w in _NOISE_ONLY_WORDS for w in _words(text))


ECHO_MIN_WORDS = 3


def is_echo(text: str, agent_text: str, split: Callable[[str], List[str]] = _words) -> bool:
    """The transcript is the agent's own line coming back: 3+ words, every one taken in order
    from `agent_text` and close together. A reply with any word of its own ("yes", "no",
    a name) is never echo, and neither is anything shorter than 3 words. `split` = how text is
    cut into words (voice focus uses one that keeps Tamil / Hindi words whole)."""
    words, ref = split(text), split(agent_text)
    if len(words) < ECHO_MIN_WORDS or not ref:
        return False
    max_span = 2 * len(words) + 2
    for start, first in enumerate(ref):
        if first != words[0]:
            continue
        j, i = 1, start + 1
        while j < len(words) and i < len(ref) and i - start < max_span:
            if ref[i] == words[j]:
                j += 1
            i += 1
        if j == len(words):
            return True
    return False


def speakable_piece(sentence: str, carry: List[str]) -> str:
    """TTS_SKIP_LETTERLESS: `sentence` as TTS gets it, or "" when it has no letter. A piece of digits only ("10.") is
    kept in `carry` and said in front of the reply's next sentence; any other letterless piece ("...", "?") is
    dropped. A piece with a letter (any script) is returned as it is, after anything carried."""
    if not sentence:
        return sentence
    if carry:
        sentence = " ".join(carry + [sentence])
        carry.clear()
    if any(c.isalpha() for c in sentence):
        return sentence
    if any(c.isdigit() for c in sentence):
        carry.append(sentence)
    else:
        log.info("Skipped a piece with no letters before TTS (%d chars)", len(sentence))
    return ""


def _lang(language: Optional[str]) -> str:
    return (language or default_settings.CALL_LANGUAGE or "en").split("-")[0].lower()


def fallback_reply(language: Optional[str] = None) -> str:
    return FALLBACK_REPLIES.get(_lang(language), FALLBACK_REPLIES["en"])


def silence_reprompt(language: Optional[str] = None) -> str:
    return SILENCE_REPROMPTS.get(_lang(language), SILENCE_REPROMPTS["en"])


def silence_closing(language: Optional[str] = None) -> str:
    return SILENCE_CLOSINGS.get(_lang(language), SILENCE_CLOSINGS["en"])


_NAME_ALIAS_RE = re.compile(r"\{\{\s*name\s*\}\}")


_TIME_GREETING_RE = re.compile(r"\{\{\s*time_greeting\s*\}\}")


# Spoken instead of a greeting that names the customer when the customer has no name.
NO_NAME_GREETING = "Hello, good day."


def greets_by_name(first_message: str) -> bool:
    """The opening line itself speaks the customer's name ({{customer_name}} / {{name}})."""
    return "customer_name" in first_message or bool(_NAME_ALIAS_RE.search(first_message))


_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+")
_TITLE_TO_USE_RE = re.compile(r"\{\{\s*title_to_use\s*\}\}")
# The title slot with the comma and spaces before it ("Good morning, {{title_to_use}}." -> "Good morning.").
_TITLE_SLOT_RE = re.compile(r"[ \t]*,?[ \t]*\{\{\s*title_to_use\s*\}\}")
# The identity opening's title, as the user wrote it (2026-11-27): from the contact's given gender only, Sir when it is
# not specified or unknown (never guessed from the name), whatever CALL_DEFAULT_TITLE says. Under TAMIL_AGENT_ONLY an
# unknown gender gets no title instead (2026-11-28, identity_opening_text).
IDENTITY_OPENING_TITLES = {"male": "Sir", "female": "Madam"}
IDENTITY_OPENING_DEFAULT_TITLE = "Sir"


def identity_opening_text(first_message: str, variables: Mapping[str, Any]) -> str:
    """An agent's identity opening before rendering: its own title in place of {{title_to_use}}, and without the
    sentences that name the customer when there is no name (the greeting stays, the question goes)."""
    safe = safe_variables(variables)
    if (variables.get(tao.VARIABLE) == "true" and safe["gender"] not in IDENTITY_OPENING_TITLES
            and not agent_default_sir()):
        # TAMIL_AGENT_ONLY with no gender given (2026-11-28): no title at all, as the prompt's data and lock rule 8 say
        # ("Hello. Good morning. ... Am I speaking with Ragul?"), never Sir by default. AGENT_DEFAULT_TITLE_SIR: Sir.
        text = _TITLE_SLOT_RE.sub("", first_message.strip()).strip()
    else:
        title = IDENTITY_OPENING_TITLES.get(safe["gender"], IDENTITY_OPENING_DEFAULT_TITLE)
        text = _TITLE_TO_USE_RE.sub(title, first_message.strip())
    if not safe["customer_name"]:
        text = " ".join(p for p in _SENTENCE_SPLIT_RE.split(text) if not greets_by_name(p))
    return text


# The identity question an AI Agent's identity opening ends with ("Am I speaking with {{customer_name}}, ...?").
_IDENTITY_QUESTION_START_RE = re.compile(r"\bam\s+i\s+speaking\s+with\b", re.IGNORECASE)


def identity_opening_parts(first_message: Optional[str], variables: Mapping[str, Any]) -> Optional[Tuple[str, str]]:
    """An AI Agent's identity opening split into (greeting, identity question), both templates, when the customer has a
    name (2026-11-29): the greeting is spoken alone, then the question once, after the customer's first words or a
    pause (CallSession). The question starts at the last "Am I speaking with", else it is the last sentence that names
    the customer. None = no split: the opening is said as one line, as before."""
    if variables.get(IDENTITY_OPENING_VARIABLE) != "true" or not safe_variables(variables)["customer_name"]:
        return None
    text = (first_message or "").strip()
    starts = list(_IDENTITY_QUESTION_START_RE.finditer(text))
    if starts:
        cut = starts[-1].start()
        greeting, question = text[:cut].strip(), text[cut:].strip()
    else:
        sentences = _SENTENCE_SPLIT_RE.split(text)
        named = [i for i, s in enumerate(sentences) if greets_by_name(s)]
        if not named:
            return None
        greeting, question = " ".join(sentences[:named[-1]]).strip(), " ".join(sentences[named[-1]:]).strip()
    if not greeting or not question.endswith("?") or not greets_by_name(question):
        return None
    return greeting, question


def opening_line(first_message: str, variables: Mapping[str, Any]) -> str:
    """The greeting as spoken: rendered as before, or NO_NAME_GREETING when it names the customer
    and the customer has no name (never "Hello , ..." or a blank). An agent's identity opening: see
    identity_opening_text."""
    if variables.get(IDENTITY_OPENING_VARIABLE) == "true":
        if line := render_first_message(identity_opening_text(first_message, variables), variables):
            return line
    if greets_by_name(first_message) and not safe_variables(variables)["customer_name"]:
        return NO_NAME_GREETING
    return render_first_message(first_message, variables)


def identity_lines(variables: Mapping[str, Any], question: Optional[str] = None,
                   reask: Optional[str] = None) -> Tuple[Optional[str], Optional[str]]:
    """The identity question and its re-ask as spoken: a call flow's own lines (templates) when it
    has them, else IDENTITY_QUESTION / IDENTITY_REASK. (None, None) when the customer has no name."""
    safe = safe_variables(variables)
    name = safe["customer_name"]
    if not name:
        return None, None
    q = (render_first_message(question, variables) if question
         else render_first_message(IDENTITY_QUESTION.format(name=name, title=safe["title_to_use"]), {}))
    r = render_first_message(reask, variables) if reask else IDENTITY_REASK.format(name=name)
    return q or None, r or None


def identity_after_greeting(first_message: Optional[str]) -> bool:
    """The opening is a time-of-day greeting that doesn't name the customer, so the
    identity question (IDENTITY_QUESTION) follows the customer's first reply."""
    first = first_message or ""
    return (bool(_TIME_GREETING_RE.search(first)) and "customer_name" not in first
            and not _NAME_ALIAS_RE.search(first))


_QUESTION_SPLIT_RE = re.compile(r"(?<=[.!?])\s+")
_WORDS_RE = re.compile(r"[a-z0-9']+")


def _question_words(text: str) -> List[str]:
    words = _WORDS_RE.findall(text.lower())
    if default_settings.INDIC_WORD_SPLIT:  # English words exactly as before, plus the Indic-script words
        words += [w for w in vf.words(text) if not w.isascii()]
    return words


def asked_questions(lines: List[str]) -> List[List[str]]:
    """The questions (sentences ending in "?") in the agent's lines, as word lists."""
    out = []
    for line in lines:
        for sentence in _QUESTION_SPLIT_RE.split(line or ""):
            if sentence.strip().endswith("?"):
                out.append(_question_words(sentence))
    return out


def is_repeated_question(sentence: str, asked: List[List[str]], min_words: int = 4, overlap: float = 0.8) -> bool:
    """`sentence` is a question the agent already asked: most words of the shorter of the two
    questions appear in the other ("Do you have just one minute?" ~ "Do you have just a minute
    to hear more?"). Short questions ("Is that okay?") never count."""
    if not sentence.strip().endswith("?"):
        return False
    new = set(_question_words(sentence))
    if len(new) < min_words:
        return False
    for prev in asked:
        old = set(prev)
        shorter = new if len(new) <= len(old) else old
        if len(shorter) >= min_words and len(new & old) / len(shorter) >= overlap:
            return True
    return False


def _ms(a: Optional[float], b: Optional[float]) -> Optional[int]:
    return int((b - a) * 1000) if a is not None and b is not None else None


def latency_summary(rows: List[Dict[str, Any]], slow_speaker: bool = False) -> str:
    """One log line per call: avg / max per step over its AI-reply turns (numbers only)."""
    llm = [r for r in rows if r.get("reply_source") == "llm"]

    def stat(key: str, of: List[Dict[str, Any]]) -> str:
        vals = [r[key] for r in of if r.get(key) is not None]
        return f"{sum(vals) // len(vals)}/{max(vals)}" if vals else "-"

    return (
        f"Call latency summary (avg/max ms over {len(llm)} AI replies, {len(rows)} turns"
        f"{', slow-speaker wait on' if slow_speaker else ''}): "
        f"reply_delay={stat('reply_delay_ms', llm)} eos_wait={stat('eos_wait_ms', llm)} stt={stat('stt_ms', llm)} "
        f"llm_first_token={stat('llm_first_token_ms', llm)} llm_full={stat('llm_ms', llm)} "
        f"tts_wait={stat('tts_wait_ms', llm)} tts_first_audio={stat('tts_first_byte_ms', llm)} "
        f"| all turns reply_delay={stat('reply_delay_ms', rows)}"
    )


# ===========================================================================
# Provider container (overridable in tests)
# ===========================================================================
@dataclass
class Providers:
    stt: STTProvider
    llm: LLMProvider
    tts: TTSProvider
    plivo: PlivoService
    twilio: Optional[TwilioService] = None

    def telephony(self, name: Optional[str] = None):
        """Phone provider by name (default: TELEPHONY_PROVIDER). With TELEPHONY_CREDENTIAL_SETTINGS on and that line
        switched on in the admin page, the same provider on the saved credentials (telephony_credentials)."""
        from app.services import telephony_credentials

        name = (name or default_settings.telephony_provider).lower()
        if name == "twilio":
            if self.twilio is None:
                self.twilio = get_twilio_service()
            return telephony_credentials.with_saved(self.twilio)
        return telephony_credentials.with_saved(self.plivo)

    # Where these providers come from (the call trace): "env" = the .env setup, "admin" = AI Providers page.
    source = "env"

    def tts_for_voice(self, voice_id: Optional[str]) -> TTSProvider:
        if voice_id and isinstance(self.tts, SarvamTTS):
            voiced = SarvamTTS(self.tts.cfg, voice_id=voice_id, client=self.tts._client)
            return voiced if voiced.voice_id != self.tts.voice_id else self.tts
        return self.tts

    def tts_for_agent_voice(self, voice_id: str) -> TTSProvider:
        """An AI Agent's saved voice (Settings → AI Voice): that speaker for every line of the call. Here the
        same as tts_for_voice; the AI Providers page's setup (provider_registry) overrides it."""
        return self.tts_for_voice(voice_id)

    async def aclose(self) -> None:
        for p in (self.stt, self.llm, self.tts, self.twilio):
            if p is None:
                continue
            try:
                await p.aclose()
            except Exception:
                pass


_providers: Optional[Providers] = None


def get_providers() -> Providers:
    global _providers
    if _providers is None:
        _providers = Providers(
            stt=create_stt_provider("sarvam"),
            llm=create_llm_provider(),
            tts=create_tts_provider("sarvam"),
            plivo=get_plivo_service(),
            twilio=get_twilio_service(),
        )
    return _providers


def set_providers(p: Optional[Providers]) -> None:
    global _providers
    _providers = p


def stt_for_call(stt: STTProvider, variables: Mapping[str, Optional[str]], cfg: Settings = default_settings) -> STTProvider:
    """The speech recogniser for one call: the shared one, except a "Pure" language-style flow while
    SARVAM_STT_MODE_PURE is set - then its own copy with that mode (same connection pool)."""
    mode = (cfg.SARVAM_STT_MODE_PURE or "").strip()
    if not mode or variables.get("flow_language_style") != "pure" or not isinstance(stt, SarvamSTT) or mode == stt.cfg.SARVAM_STT_MODE:
        return stt
    # The call's own STT settings (the AI Providers page's model and key when switched on), only the mode changed.
    return SarvamSTT(stt.cfg.model_copy(update={"SARVAM_STT_MODE": mode}), client=stt._client)


# ===========================================================================
# Status transitions
# ===========================================================================
async def transition(
    db: AsyncSession, call: Call, status: CallStatus, payload: Optional[dict] = None, **fields: Any
) -> None:
    """Update call status (never regress from a final state) and persist an event."""
    current = CallStatus(call.status)
    if current in FINAL_CALL_STATUSES and status not in FINAL_CALL_STATUSES:
        if fields:
            await repo.update_call(db, call, **fields)
        return
    if current == CallStatus.completed and status in FINAL_CALL_STATUSES and status != CallStatus.completed:
        status = CallStatus.completed  # a conversation happened; keep "completed"
    await repo.update_call(db, call, status=status.value, **fields)
    if status in FINAL_CALL_STATUSES:
        _GREETING_AUDIO.pop(call.id, None)  # unanswered calls never use it
        _VOICE_FELL_BACK.discard(call.id)
    await repo.add_event(db, call.id, f"status:{status.value}", payload)
    await get_session_store().set_fields(call.id, status=status.value)
    log.info("Call status -> %s", status.value)
    status_callback.notify(call)


# ===========================================================================
# Pre-rendered greeting
# ===========================================================================
# The fixed first sentence is synthesized while the phone is still ringing and
# played the moment the call is answered. Without this, the customer hears
# silence for the greeting delay plus a full TTS round-trip, and often hangs up.
# call_id -> (text, pace, pause lengths, audio)
_GREETING_AUDIO: Dict[str, Tuple[str, Optional[float], Tuple[Tuple[str, int], ...], bytes]] = {}
_PRERENDER_TASKS: Set[asyncio.Task] = set()
# Calls whose greeting, rendered while the phone rang, fell back to the stock voice: the call starts on it too.
_VOICE_FELL_BACK: Set[str] = set()


def pause_key(pauses: Optional[Mapping[str, int]]) -> Tuple[Tuple[str, int], ...]:
    """Part of the pre-rendered audio's cache key: the same line with other pause lengths sounds different."""
    return tuple(sorted((pauses or {}).items()))


def silence_mulaw(ms: int) -> bytes:
    """`ms` of 8 kHz mu-law silence, in whole 20 ms frames (160 bytes each)."""
    return b"\xff" * (max(0, ms) // 20 * 160)


async def synthesize_line(tts: TTSProvider, text: str, pauses: Optional[Mapping[str, int]] = None,
                          pace: Optional[float] = None) -> bytes:
    """One-shot audio for a line the system speaks. Pause markers become silence between parts
    synthesized separately (same voice and speed); a line without markers is synthesized as before."""
    if not has_pause_markers(text):
        return await (tts.synthesize(text) if pace is None else tts.synthesize(text, pace=pace))
    parts = split_pauses(text, pauses or {})
    if len(parts) < 2:  # markers only at the start or the end: ignored
        line = parts[0][0] if parts else ""
        return await (tts.synthesize(line) if pace is None else tts.synthesize(line, pace=pace)) if line else b""
    audios = await asyncio.gather(*(tts.synthesize(p) if pace is None else tts.synthesize(p, pace=pace)
                                    for p, _, _ in parts))
    out = b""
    for (_, requested, inserted), mulaw in zip(parts, audios):
        out += mulaw
        if inserted:
            out += silence_mulaw(inserted)
            log.info("Pause inserted: requested %d ms, actual %d ms", requested, inserted)
    return out


def agent_voice_pace(variables: Mapping[str, Any]) -> Optional[float]:
    """The agent's own voice speed (autonomous.voice_pace); None = AGENT_TTS_PACE."""
    raw = variables.get("flow_voice_pace")
    return float(raw) if raw else None


async def prerender_greeting(call_id: str, text: str, voice_id: Optional[str], pace: Optional[float] = None,
                             pauses: Optional[Mapping[str, int]] = None, agent_voice: bool = False,
                             picked_voice: Optional[str] = None, agent_pace: Optional[float] = None) -> None:
    # The same speech settings the call itself will use (admin AI provider settings, else .env; an Autonomous
    # AI Agent call: its voice profile, and its saved voice when it has one - exactly as CallSession picks them).
    providers = await provider_registry.providers_for_call()
    tts = providers.tts_for_agent_voice(picked_voice) if picked_voice else providers.tts_for_voice(voice_id)
    if agent_voice:
        tts = provider_registry.with_agent_voice(tts, agent_pace)
    tts = provider_registry.with_clone_fallback(tts)
    try:
        mulaw = await asyncio.wait_for(synthesize_line(tts, text, pauses, pace), timeout=15)
    except Exception as exc:  # live TTS still works; never fail the call over this
        log.warning("Greeting pre-render failed (%s) - it will be streamed live", type(exc).__name__)
        return
    if mulaw:
        _GREETING_AUDIO[call_id] = (text, pace, pause_key(pauses), mulaw)
        log.info("Greeting pre-rendered (%.1fs of audio)", audio.mulaw_duration_seconds(len(mulaw)))
        if getattr(tts, "_on_fallback", False):  # said in the fallback voice: so is the rest of the call (CallSession)
            _VOICE_FELL_BACK.add(call_id)


def schedule_greeting_prerender(call_id: str, text: str, voice_id: Optional[str],
                                pace: Optional[float] = None, pauses: Optional[Mapping[str, int]] = None,
                                agent_voice: bool = False, picked_voice: Optional[str] = None,
                                agent_pace: Optional[float] = None) -> None:
    task = asyncio.get_running_loop().create_task(
        prerender_greeting(call_id, text, voice_id, pace, pauses, agent_voice, picked_voice, agent_pace))
    _PRERENDER_TASKS.add(task)
    task.add_done_callback(_PRERENDER_TASKS.discard)


def has_greeting_audio(call_id: str) -> bool:
    return call_id in _GREETING_AUDIO


def take_greeting_audio(call_id: str, text: str, pace: Optional[float] = None,
                        pauses: Optional[Mapping[str, int]] = None) -> Optional[bytes]:
    """The pre-rendered greeting, if it matches the text, speed and pause lengths about to be spoken (used once)."""
    entry = _GREETING_AUDIO.pop(call_id, None)
    return entry[3] if entry and entry[0] == text and entry[1] == pace and entry[2] == pause_key(pauses) else None


def greeting_pace(first_message: Optional[str], cfg: Settings = default_settings) -> Optional[float]:
    """GREETING_TTS_SPEED for a time-of-day opening's greeting; None (configured speed) otherwise."""
    return cfg.GREETING_TTS_SPEED if identity_after_greeting(first_message) else None


# Autonomous AI Agent calls (flow_voice_profile): one calm, steady voice profile for every line - AGENT_TTS_* pace,
# temperature and synthesis chunk size, no separate greeting speed, whole sentences to the TTS (never a first clause
# cut at a comma), the first sentence flushed so first audio isn't later, exclamation marks spoken as full stops,
# and a fallback voice kept once used. Every other call is unchanged.
AGENT_VOICE_PROFILE = "agent"


# Languages whose Autonomous AI Agent calls are paused (temporary) until a native speaker has reviewed the
# do-not-call phrases and opening lines. Only autonomous flows are refused; guided and ordinary flows call as
# before. Keep in step with AI_AGENT_AUTONOMOUS_CALLS_BLOCKED in packages/shared/src/aiAgents.ts.
AUTONOMOUS_CALLS_BLOCKED: Dict[str, str] = {
    "kn": "Kannada Autonomous AI calls are paused until a native speaker has reviewed the Kannada do-not-call "
          "phrases and opening lines.",
}


class CallError(Exception):
    def __init__(self, status_code: int, message: str, code: Optional[str] = None):
        super().__init__(message)
        self.status_code = status_code
        self.message = message
        self.code = code  # guided calls: why it was refused (the API then sends {"code", "message"})


# ===========================================================================
# Outbound call
# ===========================================================================
async def start_outbound_call(db: AsyncSession, req: OutboundCallRequest, cfg: Settings = default_settings) -> Call:
    providers = get_providers()
    # Calling-line credentials saved on the admin page (TELEPHONY_CREDENTIAL_SETTINGS; off = tcfg is cfg itself).
    from app.services import telephony_credentials

    await telephony_credentials.refresh(cfg=cfg)
    tcfg = telephony_credentials.effective_cfg(cfg)
    if not tcfg.telephony_configured() or not cfg.PUBLIC_BASE_URL:
        raise CallError(503, f"{cfg.telephony_provider.title()} is not configured on the server (credentials / PUBLIC_BASE_URL)")
    if problem := await provider_registry.page_only_problem(db, cfg):  # LLM_PAGE_ONLY (off = never)
        log.warning("Call refused before dialling (LLM_PAGE_ONLY, language %s): %s",
                    LANGUAGE_NAMES.get(cfg.call_language, cfg.call_language), problem)
        raise CallError(503, f"{problem} - the call was not placed", "no_ai_provider")

    flow_vars: Dict[str, Optional[str]] = {}
    flow_event: Optional[Tuple[str, dict]] = None
    time_limit: Optional[int] = None
    flow_voice: Optional[str] = None  # the voice picked in the call flow (wins over SARVAM_TTS_SPEAKER)
    guided = guided_call.guided_requested(req.flow, req.flow_schema)
    # TAMIL_AGENT_ONLY (Tamil) / ENGLISH_AGENT_ONLY (English): a published Autonomous AI Agent or nothing
    agent_only = tao.enabled(cfg)
    if agent_only and (guided or req.flow_id is None):
        log.warning("Call refused (%s): %s", tao.switch_name(cfg.call_language),
                    "a Guided flow" if guided else "no AI agent flow")
        raise CallError(409, tao.no_agent_flow(cfg.call_language), "agent_only")
    if guided:
        # A guided flow runs exactly the version sent, or the call is refused - never another flow or agent.
        try:
            start = await guided_call.resolve_guided_flow(db, req.flow, req.flow_id, req.flow_version, req.flow_draft, cfg)
        except guided_call.GuidedCallError as exc:
            log.warning("Guided call refused (%s): %s", exc.code, exc.message)
            raise CallError(exc.status, exc.message, exc.code) from None
        agent = start.agent
        flow_voice = offered_voice(start.flow.voice_id)
        flow_vars, flow_event, time_limit = start.variables, start.event, start.time_limit
    elif req.agent_id is not None:
        agent = await repo.get_agent(db, req.agent_id)
    else:
        agent = await repo.get_agent_by_name(db, req.agent_name or "")
    if agent is None:
        raise CallError(404, "Agent not found")
    if not agent.active:
        raise CallError(400, "Agent is not active")

    # A call flow from Dispatch replaces the agent; a missing / invalid flow falls back
    # to the agent requested above, so the call still goes out exactly as before.
    if req.flow_id is not None and not guided:
        try:
            resolved = await resolve_flow_agent(db, req.flow_id, req.flow_version or 0, req.flow_draft, req.flow)
        except FlowError as exc:
            if agent_only or (cfg.TAMIL_AGENT_IGNORE_CALL_FLOWS and cfg.call_language == "ta"
                              and isinstance(req.flow, Mapping) and isinstance(req.flow.get("autonomous"), Mapping)):
                # An AI agent's call is that agent or nothing: never the built-in agent's script, voice or facts.
                log.warning("AI agent flow %s v%s refused (%s) - call not placed", req.flow_id, req.flow_version, exc.reason)
                raise CallError(409, f"The AI agent's flow was refused by the voice backend ({exc.reason}) - "
                                     "publish the agent again", "agent_flow_rejected")
            log.warning("Call flow %s v%s not used (%s) - falling back to agent '%s'",
                        req.flow_id, req.flow_version, exc.reason, agent.name)
            flow_vars = {"flow_id": req.flow_id, "flow_version": str(req.flow_version), "flow_fallback": exc.reason}
            flow_event = ("flow:fallback", {**flow_vars, "agent_id": agent.id, "errors": exc.errors[:5]})
        else:
            if agent_only and (reason := tao.refusal(resolved.flow, cfg.call_language)):
                log.warning("Call flow %s v%s refused (%s): %s", req.flow_id, req.flow_version,
                            tao.switch_name(cfg.call_language), reason)
                raise CallError(409, reason, "agent_only")
            agent = resolved.agent
            flow_voice = offered_voice(resolved.flow.voice_id)
            flow_vars = {**resolved.info, "flow_silence_reprompt": resolved.flow.silence.reprompt,
                         "flow_silence_closing": resolved.flow.silence.closing}
            if resolved.flow.recording_notice:
                flow_vars["flow_recording_notice"] = resolved.flow.recording_notice
            if resolved.flow.language_style == "pure":  # else "mixed": the AI speaks as before
                flow_vars["flow_language_style"] = "pure"
            if resolved.flow.identity is not None:  # else the built-in identity lines
                flow_vars["flow_identity_question"] = resolved.flow.identity.question
                if resolved.flow.identity.reask:
                    flow_vars["flow_identity_reask"] = resolved.flow.identity.reask
            if cfg.KEY_LINES_SCRIPTED:  # else the AI says them, as before
                flow_vars.update({f"flow_key_{k}": v for k, v in rs.flow_key_lines(resolved.flow).items()})
            autonomous = resolved.flow.autonomous  # Autonomous AI Agent (Dispatch "AI Agents"); None = as before
            if autonomous is not None and cfg.call_language in AUTONOMOUS_CALLS_BLOCKED:
                # Paused in this language (Dispatch refuses it first; this is the backstop): nothing is dialled.
                raise CallError(409, AUTONOMOUS_CALLS_BLOCKED[cfg.call_language], "autonomous_paused")
            if (cfg.DNC_ENFORCE or autonomous is not None) and (dnc_line := rs.flow_dnc_line(resolved.flow)):
                flow_vars["flow_dnc_line"] = dnc_line  # spoken word for word on a do-not-call request
            if autonomous is not None and resolved.flow.voice_id and flow_voice is None:
                # The agent's picked voice isn't offered here (SARVAM_TTS_VOICES changed): refuse rather than
                # silently speaking in another voice. Nothing is dialled. Ordinary flows keep the old behaviour.
                raise CallError(409, f"The AI agent's voice '{resolved.flow.voice_id}' is not offered by this voice "
                                     "backend (SARVAM_TTS_VOICES) - pick another voice for the agent and publish it again",
                                "voice_unavailable")
            if autonomous is not None:
                # This call only: backend do-not-call whatever DNC_ENFORCE says, and the time hint every turn.
                flow_vars["flow_dnc_force"] = "true"
                flow_vars["flow_target_sec"] = str(autonomous.target_duration_sec)
                # The hard stop as the phone system applies it (time_limit below), for the timing line only.
                flow_vars["flow_max_sec"] = str(min(resolved.flow.limits.max_duration_sec, cfg.MAX_CALL_DURATION_SECONDS))
                if autonomous.natural_lines:  # the LLM says the opening and the silence lines (load_call_context)
                    flow_vars["flow_natural_lines"] = "true"
                if autonomous.contact_business:  # this contact's own business decides the call's rules
                    flow_vars["flow_contact_business"] = "true"
                if autonomous.instructions_lead and autonomous.natural_lines:  # the admin's instructions lead
                    flow_vars[INSTRUCTIONS_LEAD_VARIABLE] = "true"
                if autonomous.fixed_greeting and autonomous.natural_lines:  # the agent's identity opening, word for word
                    flow_vars[FIXED_GREETING_VARIABLE] = "true"
                    flow_vars[IDENTITY_OPENING_VARIABLE] = "true"
                flow_vars["flow_voice_profile"] = AGENT_VOICE_PROFILE  # one calm, steady voice for the whole call
                if autonomous.voice_pace is not None:  # the agent's own speed, every line of the call
                    flow_vars["flow_voice_pace"] = str(autonomous.voice_pace)
                # The call's one voice, every line, whatever the AI Providers TTS speaker is: the agent's saved voice,
                # else the language's default voice (voices.DEFAULT_VOICE). Never another, never picked at random.
                flow_vars["flow_agent_voice"] = flow_voice or voice_list.DEFAULT_VOICE
            if resolved.flow.pauses is not None:  # else the default pause lengths
                flow_vars.update({f"flow_pause_{k}": str(v) for k, v in resolved.flow.pauses.model_dump().items()})
            # Training switched on with Active entries: compiled into each reply's prompt (llm_service.training_block).
            if training := runtime_json(resolved.flow.training, resolved.flow.language, resolved.flow.language_style):
                flow_vars["flow_training"] = training
            if agent_only:
                # The agent's own prompt and fixed lines; nothing the flow's blocks or base lines say is used.
                lines = tao.own_lines(resolved.flow, cfg.call_language)
                # (The flow's identity question / re-ask go; the agent's own identity opening stays: it is its greeting.)
                for key in [k for k in flow_vars if k.startswith(("flow_key_", "flow_identity_"))
                            and k != IDENTITY_OPENING_VARIABLE] + ["flow_recording_notice"]:
                    flow_vars.pop(key, None)
                flow_vars.update({
                    tao.VARIABLE: "true",
                    tao.PROMPT_VARIABLE: tao.agent_prompt(resolved.flow),
                    "flow_silence_reprompt": lines["silence_reprompt"],
                    "flow_silence_closing": lines["silence_closing"],
                    "flow_dnc_line": lines["dnc"],
                    tao.UNHEARD_VARIABLE: lines["unheard"],
                    tao.FAILURE_CLOSE_VARIABLE: lines["failure_close"],
                })
            time_limit = min(resolved.flow.limits.max_duration_sec, cfg.MAX_CALL_DURATION_SECONDS)
            flow_event = ("flow:selected", {**resolved.info, "agent_id": agent.id, "time_limit": time_limit})

    existing = await repo.get_contact_by_phone(db, req.phone_number)
    if existing is not None and existing.dnd:
        raise CallError(409, "Contact is marked Do-Not-Disturb; call not placed")
    # A missing name never blocks a call: a greeting that names the customer becomes the neutral
    # NO_NAME_GREETING (opening_line) and the identity question is skipped.
    contact = await repo.upsert_contact(
        db, req.phone_number, req.name, req.company_name, req.email,
        gender=req.gender, business_type=req.business_type,
    )

    name = contact.name or req.name
    # The default flow, Call Flows and guided calls get the contact's business as business_type, which their scripts
    # already read. An autonomous agent gets it as customer_business below; one published before that gets neither,
    # because the business compiled into its prompt could contradict it.
    contact_business = "" if agent_call(flow_vars) else spoken_business(req.customer_business)
    # Only an explicitly provided gender is used; never inferred.
    variables = build_call_variables(
        name,
        contact.gender,
        req.phone_number,
        follow_up_detail=req.follow_up_detail,
        company_name=contact.company_name or req.company_name,
        business_type=contact_business or contact.business_type or req.business_type,
        run_id=req.run_id,
        log_id=req.log_id,
        customer_business=req.customer_business if flow_vars.get("flow_contact_business") else None,
    )
    variables.update(flow_vars)
    if flow_vars.get("flow_natural_lines") and cfg.AGENT_FIXED_GREETING:
        variables[FIXED_GREETING_VARIABLE] = "true"  # this call opens with the agent's greeting, word for word
    if (variables.get(IDENTITY_OPENING_VARIABLE) == "true" and greets_by_name(agent.first_message or "")
            and safe_variables(variables)["customer_name"]):
        variables[GREETING_IDENTITY_VARIABLE] = "true"  # the identity opening asks whether this is the customer
    tuning = turn_tuning.call_variable(req.voice_tuning.model_dump() if req.voice_tuning else None, cfg)
    if tuning:  # only this backend's tuned language; anywhere else it is ignored
        variables[turn_tuning.VARIABLE] = tuning
    if req.greeting_delay_sec is not None:
        variables["greeting_delay_sec"] = str(req.greeting_delay_sec)
    # An AI Agent's call from Dispatch: its questions, for learning after the call. Never read by a prompt.
    if flow_vars.get("flow_natural_lines") and (known := customer_questions.known_json(
            [k.model_dump() for k in req.known_questions] if req.known_questions is not None else None)) is not None:
        variables[customer_questions.KNOWN_VARIABLE] = known
    # An AI Agent whose admin's instructions lead: this contact's earlier calls and the follow-up this call is for, as
    # Dispatch recorded them. Only with a known name: without one nobody on the call can show they are the customer,
    # so nothing about them is kept for the prompt. Every other call ignores it, exactly as before.
    if flow_vars.get(INSTRUCTIONS_LEAD_VARIABLE) and name and req.customer_history is not None:
        if history := customer_history_json(req.customer_history.model_dump(exclude_none=True)):
            variables[CUSTOMER_HISTORY_VARIABLE] = history
    # The call's voice, resolved here once and saved on the call: an AI agent's saved voice (else the language default,
    # above); any other call's own flow voice, else this backend's main voice (None). Every line of the call - the
    # greeting pre-rendered while it rings, each reply, re-ask and the closing - is spoken by the TTS CallSession builds
    # from it. No rotation, no random pick.
    voice_id = flow_vars.get("flow_agent_voice") or flow_voice
    call = await repo.create_call(
        db,
        voice_id=voice_id,
        agent_id=agent.id,
        contact_id=contact.id,
        from_number=tcfg.telephony_from_number,
        telephony_provider=cfg.telephony_provider,
        to_number=req.phone_number,
        status=CallStatus.created.value,
        direction="outbound",
        variables=variables,
    )
    with call_context(call.id):
        await repo.add_event(db, call.id, "status:created", {"agent_id": agent.id, "voice_id": voice_id})
        if flow_event:
            await repo.add_event(db, call.id, *flow_event)
        source = ("the agent's saved voice" if flow_vars.get("flow_agent_voice") and flow_voice
                  else "the language default" if flow_vars.get("flow_agent_voice")
                  else "the flow's voice" if flow_voice else "the backend's main voice")
        log.info("Call voice: %s (%s) - every line of this call", voice_id or cfg.tts_speaker, source)
        await get_session_store().set_fields(call.id, status="created", agent_id=agent.id, processing_state="idle")
        await transition(db, call, CallStatus.initiating, started_at=utcnow())
        try:
            result = await providers.telephony(call.telephony_provider).make_outbound_call(
                call.id, req.phone_number, time_limit=time_limit)
        except PlivoError as exc:
            await transition(db, call, CallStatus.failed, {"error": exc.kind}, outcome=CallOutcome.call_failed.value, ended_at=utcnow())
            raise CallError(502 if exc.kind != "not_configured" else 503,
                            f"{call.telephony_provider.title()} call failed: {exc}") from None
        await repo.update_call(db, call, provider_request_id=result.request_uuid, provider_call_id=result.request_uuid)
        await repo.add_event(db, call.id, f"{call.telephony_provider}:call_fired", {"request_uuid": result.request_uuid})
        await get_session_store().set_fields(call.id, provider_request_id=result.request_uuid)
        log.info("Plivo outbound call fired")
        watch_for_provider_callback(call.id, cfg.NO_PROVIDER_CALLBACK_SECONDS)
        # An agent's call renders its greeting too when it opens with it (AGENT_FIXED_GREETING).
        if (cfg.GREETING_PRERENDER and agent.first_message
                and (variables.get("flow_natural_lines") != "true" or variables.get(FIXED_GREETING_VARIABLE) == "true")):
            parts = identity_opening_parts(agent.first_message, variables)  # the greeting alone, when split
            greeting = opening_line(parts[0] if parts else agent.first_message, variables)
            if greeting:
                agent_voice = variables.get("flow_voice_profile") == AGENT_VOICE_PROFILE
                schedule_greeting_prerender(call.id, greeting, call.voice_id or agent.voice_id,
                                            None if agent_voice else greeting_pace(agent.first_message, cfg),
                                            pauses_from_variables(variables), agent_voice=agent_voice,
                                            picked_voice=variables.get("flow_agent_voice"),
                                            agent_pace=agent_voice_pace(variables))
    return call


# ===========================================================================
# No word from the telephony provider
# ===========================================================================
# Plivo calls ring_url within seconds of dialling and always sends the hang-up (ring timeout
# 45 s); Twilio's status callback is the same. Hearing nothing at all for
# NO_PROVIDER_CALLBACK_SECONDS means the provider can't reach PUBLIC_BASE_URL (e.g. the ngrok
# tunnel is down): the call is failed then, with a reason Dispatch shows, instead of staying
# "initiating" until Dispatch gives up on it (AI_CALLS_CALL_TIMEOUT_SEC, 15 min).
_WAITING_FOR_PROVIDER = (CallStatus.created.value, CallStatus.initiating.value)
_PROVIDER_WATCHES: Set["asyncio.Task[None]"] = set()  # strong refs: an unreferenced task can be collected


def watch_for_provider_callback(call_id: str, delay_seconds: float) -> None:
    """Fail the call if the provider has not reported on it after delay_seconds (<= 0: off)."""
    if delay_seconds <= 0:
        return
    task = asyncio.create_task(_fail_if_still_waiting(call_id, delay_seconds))
    _PROVIDER_WATCHES.add(task)
    task.add_done_callback(_PROVIDER_WATCHES.discard)


async def _fail_if_still_waiting(call_id: str, delay_seconds: float) -> None:
    await asyncio.sleep(delay_seconds)
    with call_context(call_id):
        try:
            async with session_factory()() as db:
                call = await repo.get_call(db, call_id)
                if call is not None and call.status in _WAITING_FOR_PROVIDER:
                    why = (await check_public_url(force=True)).reason
                    await fail_unreported_call(db, call, why)
        except Exception as exc:
            log.warning("No-callback check failed: %s", type(exc).__name__)


def no_callback_cause(provider: str, why: Optional[str], seconds: int) -> str:
    """hangup_cause (max 100 chars) for a call the provider never reported on."""
    if why:
        return f"No word from {provider}: PUBLIC_BASE_URL unreachable ({why}). Start ngrok or fix it"[:100]
    return f"No word from {provider} within {seconds}s of dialling. Check the {provider} console"[:100]


async def fail_unreported_call(db: AsyncSession, call: Call, why: Optional[str], *, at_startup: bool = False,
                               cfg: Settings = default_settings) -> None:
    provider = (call.telephony_provider or "plivo").title()
    if at_startup:
        cause = f"No word from {provider} before the voice backend restarted"[:100]
        log.warning("No word from %s for this call before the restart - marking it failed", provider)
    else:
        cause = no_callback_cause(provider, why, cfg.NO_PROVIDER_CALLBACK_SECONDS)
        log.warning("No word from %s for this call - marking it failed (%s)", provider, why or "the public URL answers")
    await transition(db, call, CallStatus.failed, {"error": "no_provider_callback", "public_url": why, "at_startup": at_startup},
                     outcome=CallOutcome.call_failed.value, ended_at=utcnow(), hangup_cause=cause)
    await get_session_store().delete(call.id)  # it never became a conversation: not an active call


async def recheck_unreported_calls(cfg: Settings = default_settings) -> int:
    """At start-up: calls a restart left waiting for the provider. Fails those that waited too long,
    watches the rest for their remaining time. Returns how many were failed."""
    limit = cfg.NO_PROVIDER_CALLBACK_SECONDS
    if limit <= 0:
        return 0
    failed = 0
    async with session_factory()() as db:
        for call in await repo.list_calls_in_status(db, _WAITING_FOR_PROVIDER):
            since = call.started_at or call.created_at
            waited = (utcnow() - since).total_seconds() if since else limit
            with call_context(call.id):
                if waited >= limit:
                    await fail_unreported_call(db, call, None, at_startup=True, cfg=cfg)
                    failed += 1
                else:
                    watch_for_provider_callback(call.id, limit - waited)
    return failed


# ===========================================================================
# Webhooks
# ===========================================================================
SAFE_WEBHOOK_KEYS = (
    "Event", "CallStatus", "CallUUID", "RequestUUID", "Direction", "HangupCause", "HangupCauseName",
    "HangupCauseCode", "HangupSource", "Duration", "BillDuration", "AnswerTime", "StartTime", "EndTime",
    "StreamID", "StreamId", "Status", "Error", "Machine",
)


def safe_params(params: Mapping[str, str]) -> Dict[str, str]:
    return {k: str(params[k])[:200] for k in SAFE_WEBHOOK_KEYS if k in params}


async def find_call(db: AsyncSession, call_id: Optional[str], params: Mapping[str, str]) -> Optional[Call]:
    if call_id:
        call = await repo.get_call(db, call_id)
        if call:
            return call
    for key in ("CallUUID", "RequestUUID"):
        if params.get(key):
            call = await repo.get_call_by_provider_id(db, params[key])
            if call:
                return call
    return None


async def handle_answer(db: AsyncSession, call_id: Optional[str], params: Mapping[str, str]) -> str:
    call = await find_call(db, call_id, params)
    plivo = get_providers().telephony(call.telephony_provider if call else None)
    if call is None:
        log.warning("Answer webhook for unknown call - hanging up")
        return plivo.hangup_xml()
    with call_context(call.id):
        if CallStatus(call.status) in FINAL_CALL_STATUSES:
            return plivo.hangup_xml()
        fields: Dict[str, Any] = {"answered_at": utcnow()}
        if params.get("CallUUID"):
            fields["provider_call_id"] = params["CallUUID"]
        await transition(db, call, CallStatus.answered, safe_params(params), **fields)
        await get_session_store().set_fields(call.id, provider_call_id=params.get("CallUUID", ""))
        return plivo.build_stream_xml(call.id)


def _parse_plivo_time(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S"):
        try:
            return datetime.strptime(value[:19], fmt)
        except ValueError:
            continue
    return None


def map_hangup_status(params: Mapping[str, str], answered: bool) -> CallStatus:
    status = (params.get("CallStatus") or "").lower()
    cause = f"{params.get('HangupCauseName', '')} {params.get('HangupCause', '')}".lower()
    if answered or (params.get("AnswerTime") and status == "completed"):
        return CallStatus.completed
    if "busy" in status or "busy" in cause or "rejected" in cause:
        return CallStatus.busy
    if status in ("no-answer", "timeout") or "no answer" in cause or "no_answer" in cause or "timeout" in cause:
        return CallStatus.no_answer
    if "cancel" in status or "cancel" in cause:
        return CallStatus.cancelled
    return CallStatus.failed


async def handle_machine_detection(db: AsyncSession, call_id: Optional[str], params: Mapping[str, str]) -> None:
    """Plivo async AMD callback (Event=MachineDetection, Machine=true|false)."""
    call = await find_call(db, call_id, params)
    if call is None:
        return
    with call_context(call.id):
        is_machine = str(params.get("Machine", "")).lower() == "true"
        await repo.add_event(db, call.id, "plivo:machine_detection", {"machine": is_machine})
        if not is_machine:
            return
        uuid = params.get("CallUUID") or call.provider_call_id
        session = ACTIVE_SESSIONS.get(call.id)
        if session is not None and default_settings.MACHINE_DETECTION_VERIFY:
            verdict = session.machine_evidence()
            if verdict == "human":
                log.info("Plivo said answering machine, but the customer already answered like a person - call continues")
                await repo.add_event(db, call.id, "machine_detection_overruled", {"reason": "customer_words"})
                return
            if verdict is None:
                log.info("Plivo said answering machine - checking what the customer says before hanging up")
                await repo.add_event(db, call.id, "machine_detection_verifying", None)
                session.verify_machine(uuid, call.telephony_provider)
                return
        await hang_up_as_voicemail(db, call, uuid)


async def hang_up_as_voicemail(db: AsyncSession, call: Call, uuid: Optional[str]) -> None:
    log.info("Voicemail / answering machine detected - hanging up without the sales pitch")
    await repo.update_call(db, call, outcome=CallOutcome.voicemail.value)
    session = ACTIVE_SESSIONS.get(call.id)
    if session is not None:
        session.end_call_requested = True
        if session._turn_task and not session._turn_task.done():
            session._turn_task.cancel()
    if uuid:
        await get_providers().telephony(call.telephony_provider).hangup(uuid)


OUTCOME_FOR_STATUS = {
    CallStatus.busy: CallOutcome.busy,
    CallStatus.no_answer: CallOutcome.no_answer,
    CallStatus.failed: CallOutcome.call_failed,
    CallStatus.cancelled: CallOutcome.call_failed,
}

# How long after the hangup an answered call without an outcome waits before settle_unfinalized_call finalizes it
# itself: longer than a session's own teardown takes to start (its socket closes with the call).
SETTLE_SECONDS = 20.0
_SETTLE_TASKS: Set[asyncio.Task] = set()


def settle_unfinalized_call(call_id: str, delay: Optional[float] = None) -> None:
    """Safety net for an answered call that ended with no outcome. Its media session finalizes it (CallSession.close);
    a call that never had one - its audio stream never connected, or the session failed to start - would keep no result
    for ever, in this backend and in Dispatch. After `delay` (SETTLE_SECONDS), unless a session is running or closing,
    the call has an outcome or was finalized, it is finalized here: outcome voice_error, Dispatch notified."""
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return

    async def settle() -> None:
        await asyncio.sleep(SETTLE_SECONDS if delay is None else delay)
        with call_context(call_id):
            try:
                if call_id in ACTIVE_SESSIONS or call_id in CLOSING_SESSIONS:
                    return
                async with session_factory()() as db:
                    call = await repo.get_call(db, call_id)
                    if call is None or call.outcome:
                        return
                    if any(e.event_type == "conversation_finalized" for e in await repo.list_events(db, call_id)):
                        return
                log.warning("Answered call ended without a media session or an outcome - recording it as a voice error")
                await finalize_conversation(call_id, get_providers().llm, NO_MEDIA_SESSION)
            except Exception as exc:  # a safety net must never raise
                log.warning("Settling the ended call failed: %s", type(exc).__name__)

    task = loop.create_task(settle())
    _SETTLE_TASKS.add(task)
    task.add_done_callback(_SETTLE_TASKS.discard)


async def handle_status(db: AsyncSession, call_id: Optional[str], params: Mapping[str, str]) -> None:
    call = await find_call(db, call_id, params)
    if call is None:
        log.warning("Status webhook for unknown call")
        return
    with call_context(call.id):
        event = (params.get("Event") or "").lower()
        call_status = (params.get("CallStatus") or "").lower()
        if event == "ring" or call_status == "ringing":
            fields = {"provider_call_id": params["CallUUID"]} if params.get("CallUUID") else {}
            await transition(db, call, CallStatus.ringing, safe_params(params), **fields)
            return
        if event == "hangup" or call_status in ("completed", "busy", "failed", "no-answer", "cancel", "timeout"):
            final = map_hangup_status(params, answered=call.answered_at is not None)
            fields: Dict[str, Any] = {
                "ended_at": _parse_plivo_time(params.get("EndTime")) or utcnow(),
                "hangup_cause": (params.get("HangupCauseName") or params.get("HangupCause") or None),
            }
            if params.get("Duration", "").isdigit():
                fields["duration_seconds"] = int(params["Duration"])
            if params.get("AnswerTime") and call.answered_at is None:
                fields["answered_at"] = _parse_plivo_time(params["AnswerTime"])
            # Outcome of answered calls is owned by finalize_conversation (it races
            # with this webhook); here we only set outcomes for unanswered calls.
            if final in OUTCOME_FOR_STATUS and not call.outcome:
                fields["outcome"] = OUTCOME_FOR_STATUS[final].value
            await transition(db, call, final, safe_params(params), **fields)
            if final == CallStatus.completed and not call.outcome:
                settle_unfinalized_call(call.id)  # answered: its session finalizes it - unless it never had one
            return
        await repo.add_event(db, call.id, "plivo:status", safe_params(params))


# ===========================================================================
# Conversation engine
# ===========================================================================
class AudioSender(Protocol):
    async def send_audio(self, mulaw: bytes) -> None: ...
    async def clear(self) -> None: ...
    async def checkpoint(self, name: str) -> None: ...


@dataclass
class CallContextData:
    call_id: str
    agent_prompt: str
    variables: Dict[str, Optional[str]]
    first_message: Optional[str] = None
    voice_id: Optional[str] = None
    provider_call_id: Optional[str] = None
    contact_id: Optional[int] = None
    telephony_provider: str = "plivo"
    # Call-flow silence lines (already rendered); None = the built-in lines.
    silence_reprompt: Optional[str] = None
    silence_closing: Optional[str] = None
    # Call-flow recording notice (already rendered); spoken after the greeting while recording is on.
    recording_notice: Optional[str] = None
    # Call-flow identity question / re-ask (templates, see identity_lines); None = IDENTITY_QUESTION / IDENTITY_REASK.
    identity_question: Optional[str] = None
    identity_reask: Optional[str] = None
    answered_at: Optional[datetime] = None  # UTC, from the answer webhook (timing log only)
    # KEY_LINES_SCRIPTED: the flow's introduction + permission line and company introduction (rendered).
    key_permission: Optional[str] = None
    key_intro: Optional[str] = None
    # DNC_ENFORCE: the flow's do-not-call line (rendered); None = the AI says its closing line.
    dnc_line: Optional[str] = None
    # An Autonomous AI Agent's call: do-not-call is enforced by the backend whatever DNC_ENFORCE says.
    dnc_forced: bool = False
    # An Autonomous AI Agent with natural lines: no fixed greeting (first_message None); the LLM opens the call
    # and says the silence lines in its own words. The do-not-call and fallback lines stay fixed.
    natural_lines: bool = False
    # TAMIL_AGENT_ONLY: the silence, "didn't hear" and failure lines are the agent's own fixed lines (never the LLM's),
    # an LLM failure closes the call with failure_close, and no reply-length cut applies.
    agent_only: bool = False
    unheard_line: Optional[str] = None
    failure_close: Optional[str] = None


@dataclass
class TurnMetrics:
    t1: Optional[float] = None
    t2: Optional[float] = None
    t3: Optional[float] = None
    t3_first_token: Optional[float] = None
    t4: Optional[float] = None
    t5: Optional[float] = None
    t6: Optional[float] = None
    t0: Optional[float] = None  # customer actually stopped speaking (t1 minus the VAD silence)
    tts_wait: float = 0.0  # time the first sentence waited for the TTS connection
    source: Optional[str] = None  # llm | scripted | prerendered (what produced the reply)
    # Logged only when set (the rows and the original log line are unchanged):
    t_text: Optional[float] = None  # first text of the reply ready for TTS
    t7: Optional[float] = None  # first audio handed to the phone line
    model: Optional[str] = None  # the model that answered
    failover: bool = False  # it was not the first-choice model
    eos: Optional[str] = None  # ADAPTIVE_EOS decision: short | normal | long
    ack: Optional[int] = None  # THINKING_ACK: which acknowledgement played (pool number)
    t_ack: Optional[float] = None  # ...when it started
    t_sound: Optional[float] = None  # the reply's first audio went to the line (after RHYTHM_GAP)
    gap_target: Optional[int] = None  # RHYTHM_GAP: the gap chosen for this reply
    same_opening: bool = False  # the AI reply began with the same word as its last one

    def as_row(self) -> Dict[str, Optional[int]]:
        return {
            "stt_ms": _ms(self.t1, self.t2),
            "llm_ms": _ms(self.t3, self.t4),
            "llm_first_token_ms": _ms(self.t3, self.t3_first_token),
            "tts_first_byte_ms": _ms(self.t5, self.t6),
            "total_response_ms": _ms(self.t1, self.t6),
        }

    def detail_row(self) -> Dict[str, Any]:
        """LATENCY_DETAIL_METRICS columns (migration 0005): numbers and the reply source only."""
        return {
            "eos_wait_ms": _ms(self.t0, self.t1),
            "tts_wait_ms": int(self.tts_wait * 1000) if self.t3 is not None else None,
            "reply_delay_ms": _ms(self.t0 if self.t0 is not None else self.t1, self.t6),
            "reply_source": self.source,
        }

    def log_line(self, turn: int) -> str:
        """Per-turn timing for logs (no transcript text, numbers or secrets)."""
        parts = {
            "eos_wait": _ms(self.t0, self.t1),
            "stt": _ms(self.t1, self.t2),
            "tts_wait": int(self.tts_wait * 1000) if self.t3 is not None else None,
            "llm_first_token": _ms(self.t3, self.t3_first_token),
            "first_token_to_audio": _ms(self.t3_first_token, self.t6),
            "tts_first_audio": _ms(self.t5, self.t6),
            "total": _ms(self.t1, self.t6),
            "reply_delay": _ms(self.t0 if self.t0 is not None else self.t1, self.t6),
        }
        extra = {
            "first_text": _ms(self.t3, self.t_text),
            "to_line": _ms(self.t6, self.t7),
            "model": self.model,
            "failover": "yes" if self.failover else None,
            "eos": self.eos,
            "ack": self.ack,
            "gap": _ms(self.t0, min(t for t in (self.t_ack, self.t_sound) if t is not None))
            if self.t0 is not None and (self.t_ack or self.t_sound) and (self.ack or self.gap_target) else None,
            "reply_gap": _ms(self.t0, self.t_sound) if self.ack or self.gap_target else None,
            "gap_target": self.gap_target,
            "same_opening": "yes" if self.same_opening else None,
        }
        parts.update({k: v for k, v in extra.items() if v is not None})
        return f"Turn {turn} timing (ms): " + " ".join(f"{k}={v}" for k, v in parts.items())


@dataclass
class _TurnState:
    user_text: Optional[str]
    record_user: bool
    scripted: Optional[str] = None  # fixed text spoken verbatim instead of asking the LLM
    is_greeting: bool = False
    spoken: List[str] = field(default_factory=list)
    audio_started: bool = False
    hold_until: Optional[float] = None  # RHYTHM_GAP: the reply's audio starts no sooner than this
    decision: Optional[str] = None  # turn timing log: real_word | sound | checkin
    held_ms: int = 0  # turn timing log: how long the ready reply waited for the customer
    merged: bool = False  # turn timing log: this reply also answers earlier unanswered words
    first_sound: Optional[float] = None  # when its first audio went to the line
    audio_ms: float = 0.0  # audio sent for it so far
    heard: Optional[int] = None  # BARGE_EARLY_STOP: sentences (roughly) heard before an interruption
    committed: Optional[str] = None  # the reply as saved in the history
    fallback: bool = False  # the reply is the "couldn't hear you" line (FALLBACK_RESET_ON_ANY_REPLY)
    sound_plan: Optional[str] = None  # TAMIL_SOUND_RULES: identity | yes | nudge | listening


ACTIVE_SESSIONS: Dict[str, "CallSession"] = {}
# Calls whose session is closing (CallSession.close: flushing, classifying, finalizing) - no longer in ACTIVE_SESSIONS.
CLOSING_SESSIONS: Set[str] = set()


class CallSession:
    SEND_CHUNK_BYTES = 4000  # 0.5 s of mu-law per playAudio message

    def __init__(
        self,
        ctx: CallContextData,
        sender: AudioSender,
        providers: Optional[Providers] = None,
        cfg: Settings = default_settings,
        classifier: Optional[audio.SpeechClassifier] = None,
        store: Optional[SessionStore] = None,
    ):
        self.ctx = ctx
        self.call_id = ctx.call_id
        self.sender = sender
        # Voice response tuning: a private copy of the settings for a tuned call; every other call keeps `cfg` itself.
        cfg, self._tuning = turn_tuning.for_session(cfg, ctx.variables)
        self.cfg = cfg
        self._rules = turn_tuning.rules_for(cfg.call_language)  # only for the timing logs when there is no tuning
        self._checkin_streak = 0  # check-in lines since the customer's last real word (at most one in a row)
        self._checkin_next = 0  # which check-in line is next
        self._sound_hold = False  # TAMIL_SOUND_RULES: a sound's reply is waiting for more words
        self._turn_counts = {"sound": 0, "checkin": 0, "quiet": 0, "replies": 0, "sentences": 0}  # the call's timing log
        self.providers = providers or get_providers()
        self.agent_voice = ctx.variables.get("flow_voice_profile") == AGENT_VOICE_PROFILE
        picked = ctx.variables.get("flow_agent_voice")  # an AI Agent's saved voice (Settings → AI Voice)
        self.tts = self.providers.tts_for_agent_voice(picked) if picked else self.providers.tts_for_voice(ctx.voice_id)
        if self.agent_voice:
            self.tts = provider_registry.with_agent_voice(self.tts, agent_voice_pace(ctx.variables))
        # A cloned voice (SARVAM_TTS_VOICE_<LANG>_*): this call's own fallback to a stock voice of its gender on a Sarvam error.
        self.tts = provider_registry.with_clone_fallback(self.tts)
        # Built once, here, from the voice chosen when the call was placed: the greeting, every reply, re-ask, fixed
        # line and the closing use self.tts. A greeting that already fell back while ringing: the call starts there.
        if ctx.call_id in _VOICE_FELL_BACK and provider_registry.start_on_fallback(self.tts):
            _VOICE_FELL_BACK.discard(ctx.call_id)
            log.warning("VOICE FALLBACK (call %s): the greeting was rendered in the fallback voice - the whole call "
                        "speaks in it", ctx.call_id)
        self.stt = stt_for_call(self.providers.stt, ctx.variables, cfg)
        # Which LLM chain / STT / TTS / voice this call uses (never a key): one line per call for the logs.
        log.info("Call providers: %s", provider_registry.describe_call(self.providers, self.stt, self.tts))
        self.store = store or get_session_store()
        # Input noise reduction: speech is detected on cleaned audio with an adaptive floor and a
        # low minimum (no fixed loudness gate), so quiet voices are heard; anything that started
        # as speech is kept as an utterance (when unsure, STT decides).
        self.cleaner = InputCleaner(cfg.NOISE_SUPPRESSION_STRENGTH) if cfg.NOISE_SUPPRESSION_ENABLED else None
        self._ns_logged_frames = 0
        if self.cleaner is not None:
            self._quiet_min_rms = min(cfg.VAD_MIN_RMS, QUIET_VOICE_MIN_RMS)
            noise_gate = audio.NoiseFloorGate(self._quiet_min_rms, cfg.VAD_FLOOR_MULTIPLIER, cfg.VAD_FLOOR_MAX_RMS)
            min_utterance_ms = min(cfg.VAD_MIN_UTTERANCE_MS, cfg.VAD_SPEECH_START_MS)
            vad_min_rms = 0  # the adaptive gate does the energy check
        else:
            noise_gate = (audio.NoiseFloorGate(cfg.VAD_MIN_RMS, cfg.VAD_FLOOR_MULTIPLIER, cfg.VAD_FLOOR_MAX_RMS)
                          if cfg.VAD_ADAPTIVE_FLOOR else None)
            min_utterance_ms = cfg.VAD_MIN_UTTERANCE_MS
            vad_min_rms = cfg.VAD_MIN_RMS
        self._noise_gate = noise_gate
        # Customer voice focus (VOICE_FOCUS_LEVEL): None = off; enforce = drop, else only measure + log.
        self._focus = vf.thresholds_for(cfg)
        self._focus_enforce = self._focus is not None and cfg.VOICE_FOCUS_MODE == "enforce"
        self._speech_after_agent_ms: Optional[int] = None  # current utterance began this long after the agent stopped
        self._filler_notes = 0  # lone filler sounds passed to the LLM since the last real answer (max 1)
        self._last_speech_end: Optional[float] = None
        self._slow_speaker = False
        self._early_stt: Optional[Dict[str, Any]] = None  # ADAPTIVE_EOS: STT started during the current pause
        self._early_stt_count = 0  # ...for the utterance in progress
        self._early_stt_restarts = 0  # ...and how often the customer spoke again after one started (timing log)
        self._warm_tts: Optional[Tuple[asyncio.Task, float]] = None  # TTS_WARM_STREAM: (open task, opened at)
        self._ack_last_turn = False  # THINKING_ACK played in the previous reply
        self._ack_last: Optional[int] = None  # ...and which one played last
        self._ack_until = 0.0  # ...the acknowledgement playing now ends at
        self._ack_state: Optional[Dict[str, Any]] = None  # ...this reply's {"task", "playing"}
        self._cut_rest: Optional[str] = None  # BARGE_EARLY_STOP: the unheard rest of a cut-off reply
        self._last_opening: Optional[str] = None  # first word of the last AI reply (variety log)
        self._rng = random.Random()  # RHYTHM_GAP variation
        self._latency_rows: List[Dict[str, Any]] = []  # LATENCY_DETAIL_METRICS: this call's turn timings
        self.endpointer = audio.SpeechEndpointer(
            classifier or audio.make_webrtc_classifier(cfg.VAD_AGGRESSIVENESS, vad_min_rms),
            start_ms=cfg.VAD_SPEECH_START_MS,
            end_silence_ms=cfg.VAD_SPEECH_END_SILENCE_MS,
            min_utterance_ms=min_utterance_ms,
            max_utterance_ms=cfg.MAX_UTTERANCE_SECONDS * 1000,
            noise_gate=noise_gate,
            loud_rms=cfg.BARGE_IN_MIN_RMS,
            max_gap_ms=cfg.BARGE_IN_MAX_GAP_MS,
            measure_pitch=self._focus is not None,
        )
        self.history: List[Dict[str, str]] = []
        self.state = CallStatus.connected.value
        self.turn_index = 0
        self._turn_task: Optional[asyncio.Task] = None
        self._greeting_task: Optional[asyncio.Task] = None
        self._hangup_task: Optional[asyncio.Task] = None
        self._pending_user_text = ""
        self._playback_until = 0.0
        self._playback_started = 0.0
        self._barge_candidate = False  # customer speech started while the agent was busy, not yet confirmed
        self._barge_loud_ms = 0
        self._barge_check_task: Optional[asyncio.Task] = None
        self._audio_since_clear = False
        self._checkpoint: Optional[str] = None
        self._playback_done = asyncio.Event()
        self._playback_done.set()
        self._customer_spoke = False
        self._greeted = not ctx.first_message  # agents without a fixed greeting skip this step
        self._identity_reasked = False
        self._identity_asked = False  # IDENTITY_QUESTION spoken (time-of-day openings only)
        # An AI Agent's identity opening said as two lines (identity_opening_parts): the greeting, then the identity
        # question once - never re-asked, never repeated on silence. None = as before.
        self._identity_split = identity_opening_parts(ctx.first_message, ctx.variables or {})
        self._identity_silence_repeats = 0  # IDENTITY_QUESTION repeated because of silence (max 1)
        self._identity_silence_over = False  # the customer spoke after the identity question
        self._silence_turn: Optional[int] = None  # turn index of a silence-triggered repeat / re-prompt
        # Time-of-day openings: listen FIRST_SPEECH_WAIT_SECONDS before greeting; the first words only
        # trigger the greeting (spoken at GREETING_TTS_SPEED).
        self._first_speech_mode = identity_after_greeting(ctx.first_message)
        self._opening_taken = False  # the greeting (or the script, for do-not-call / AI) took the opening
        self._greeting_trigger: Optional[str] = None  # speech | silence | hold_limit (timing log)
        self._stream_started: Optional[float] = None
        # "Yes" heard while the identity question was still playing: (text, confidence, t1), answered after playback.
        self._held_reply: Optional[tuple] = None
        self._fallback_streak = 0  # fallback lines in a row; the second one closes the call
        self._customer_texts: List[str] = []  # every recognised customer utterance (machine check)
        self._agent_spoke = False
        self._last_activity = time.monotonic()
        self._silence_prompts = 0
        self._silence_task: Optional[asyncio.Task] = None
        self.end_call_requested = False
        self._end_locked = False  # DNC_ENFORCE: the call ends after the do-not-call line, whatever is said next
        self._dnc_recorded = False
        self._closed = False
        self._session_started = time.monotonic()  # call time for an Autonomous AI Agent's timing hint
        self._agent_audio_end = 0.0  # when the agent's audio last stopped (echo tail)
        self._speaking_turn: Optional[_TurnState] = None  # the line the agent is / was last saying
        self._opening_turn: Optional[_TurnState] = None  # the agent's first line of the call
        self._speech_near_agent = False  # current utterance started over / right after the agent
        self._stt_stream: Optional[STTStream] = None  # streaming STT for the utterance in progress
        self._line_audio: Dict[str, bytes] = {}  # pre-rendered fixed lines (PRERENDER_FIXED_LINES)
        self.pauses = pauses_from_variables(ctx.variables)  # lengths of {{short_delay}} etc. in system lines
        self.recorder: Optional[recording.CallRecorder] = None  # CALL_RECORDING_ENABLED, from stream start
        self._notice_spoken = False
        self.greeting_delay = greeting_delay_of(ctx.variables)  # seconds after answer; None = configured timing
        self._answered_mono: Optional[float] = None  # the answer, on the monotonic clock (set at stream start)
        self._opening_speech = False  # the customer's current words began before the greeting (AI Greeting Delay)
        self._opening_words_end: Optional[float] = None  # when the customer's words before the greeting ended
        self._bg_tasks: Set[asyncio.Task] = set()
        self._last_prewarm = 0.0
        self._db_queue: "asyncio.Queue[Callable[[AsyncSession], Awaitable[None]]]" = asyncio.Queue()
        self._db_worker: Optional[asyncio.Task] = None

    # ------------------------------------------------------------------ lifecycle
    async def start(self) -> None:
        ACTIVE_SESSIONS[self.call_id] = self
        self._db_worker = asyncio.create_task(self._run_db_worker())
        await self._set_state(CallStatus.listening.value)
        self._stream_started = time.monotonic()
        # The greeting delay counts from the answer (webhook time), not from when the media stream connected.
        since_answer = (utcnow() - self.ctx.answered_at).total_seconds() if self.ctx.answered_at else 0.0
        self._answered_mono = self._stream_started - max(0.0, min(since_answer, 30.0))
        self.recorder = recording.start(self.call_id, self.cfg)  # None unless recording is on
        self._greeting_task = asyncio.create_task(
            self._greet_at_delay() if self.greeting_delay is not None  # Dispatch "AI Greeting Delay"
            else self._greet_after_first_wait() if self._first_speech_mode else self._greet_if_silent())
        self._silence_task = asyncio.create_task(self._watch_silence())
        if self._identity_follows_greeting():
            self._spawn(self._ask_identity_after_pause())
        self._prewarm()
        if self.cfg.PRERENDER_FIXED_LINES:
            self._spawn(self._prerender_fixed_lines())

    async def close(self, reason: str = "stream_stopped") -> None:
        if self._closed:
            return
        self._closed = True
        # From here until the outcome is saved the call is "closing", not active: settle_unfinalized_call leaves it alone.
        CLOSING_SESSIONS.add(self.call_id)
        try:
            await self._close(reason)
        finally:
            CLOSING_SESSIONS.discard(self.call_id)

    async def _close(self, reason: str) -> None:
        ACTIVE_SESSIONS.pop(self.call_id, None)
        if self._latency_rows:
            log.info(latency_summary(self._latency_rows, slow_speaker=self._slow_speaker))
        if self._rules is not None:
            c = self._turn_counts
            log.info("Turn timing %s call: preset=%s replies=%d avg_sentences=%.1f sounds=%d checkins=%d stayed_quiet=%d",
                     self.cfg.call_language, self._tuning.preset if self._tuning else "current", c["replies"],
                     c["sentences"] / c["replies"] if c["replies"] else 0, c["sound"], c["checkin"], c["quiet"])
        if self.cleaner is not None and self.cleaner.frames:
            frames, avg, peak = self.cleaner.stats()
            log.info("Noise suppression for this call: %d chunks, %.2f ms avg / %.2f ms max per 20 ms chunk%s",
                     frames, avg, peak, " (bypassed)" if self.cleaner.bypassed else "")
        for task in (self._greeting_task, self._silence_task, self._turn_task, self._hangup_task, self._barge_check_task,
                     *self._bg_tasks):
            if task and not task.done():
                task.cancel()
                try:
                    await task
                except BaseException:
                    pass
        stt_stream = self._take_stt_stream()
        if stt_stream is not None:
            await stt_stream.aclose()
        self._drop_early_stt()
        warm, self._warm_tts = self._warm_tts, None
        if warm is not None:
            await self._discard_tts(warm[0])
        try:
            await asyncio.wait_for(self._db_queue.join(), timeout=10)
        except asyncio.TimeoutError:
            log.warning("Timed out flushing pending DB writes")
        if self._db_worker:
            self._db_worker.cancel()
            try:
                await self._db_worker
            except BaseException:
                pass
        if self.recorder is not None:
            await recording.finalize(self.recorder, self.cfg)  # never raises
        await finalize_conversation(self.call_id, self.providers.llm, reason)
        await self.store.delete(self.call_id)
        # Last, once the outcome, do-not-call and follow-ups are saved: an AI Agent's call Dispatch asked it for lists
        # the customer's questions for Dispatch. Every other call skips it; it never raises.
        if customer_questions.requested(self.ctx.variables or {}):
            await customer_questions.learn_after_call(self.call_id, self.providers.llm)

    # ------------------------------------------------------------------ persistence
    def _persist(self, fn: Callable[[AsyncSession], Awaitable[None]]) -> None:
        """Queue an ordered DB write without blocking the audio path."""
        self._db_queue.put_nowait(fn)

    async def _run_db_worker(self) -> None:
        with call_context(self.call_id):
            while True:
                fn = await self._db_queue.get()
                try:
                    async with session_factory()() as db:
                        await fn(db)
                except Exception as exc:
                    log.error("DB write failed: %s", type(exc).__name__)
                finally:
                    self._db_queue.task_done()

    def _spawn(self, coro: Awaitable[None]) -> None:
        """Background work owned by the session (cancelled on close)."""
        task = asyncio.ensure_future(coro)
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)

    # ------------------------------------------------------------------ latency helpers
    PREWARM_EVERY_SECONDS = 20.0

    def _prewarm(self) -> None:
        """Open the STT / LLM connections before a turn needs them (PROVIDER_PREWARM)."""
        now = time.monotonic()
        if not self.cfg.PROVIDER_PREWARM or now - self._last_prewarm < self.PREWARM_EVERY_SECONDS:
            return
        self._last_prewarm = now
        self._spawn(self.providers.stt.prewarm())
        self._spawn(self.providers.llm.prewarm())

    def _open_stt_stream(self) -> None:
        self._drop_stt_stream()
        stream = self.stt.open_stream()
        if stream is None:
            return
        stream.feed(self.endpointer.utterance_so_far())
        self.endpointer.frame_sink = stream.feed
        self._stt_stream = stream

    def _take_stt_stream(self) -> Optional[STTStream]:
        stream, self._stt_stream = self._stt_stream, None
        self.endpointer.frame_sink = None
        return stream

    def _drop_stt_stream(self, stream: Optional[STTStream] = None) -> None:
        stream = stream or self._take_stt_stream()
        if stream is not None:
            self._spawn(stream.aclose())

    def recording_notice_text(self) -> Optional[str]:
        """The flow's recording notice, only while calls are recorded."""
        return self.ctx.recording_notice if self.cfg.CALL_RECORDING_ENABLED else None

    async def _speak_recording_notice(self, st: _TurnState) -> None:
        """Spoken word for word right after the greeting; a TTS failure only skips it."""
        self._notice_spoken = True
        line = self.recording_notice_text() or ""
        try:
            mulaw = self._line_audio.get(line) or await synthesize_line(self.tts, line, self.pauses)
        except Exception as exc:
            log.warning("Recording notice not spoken (%s)", type(exc).__name__)
            return
        st.spoken.append(clean_spoken_text(line))
        await self._play(mulaw, st)
        self._event("recording_notice", {"turn": self.turn_index})

    def _fixed_lines(self) -> List[str]:
        lang = self.cfg.CALL_LANGUAGE
        lines = [fallback_reply(lang), self.ctx.silence_reprompt or silence_reprompt(lang),
                 self.ctx.silence_closing or silence_closing(lang)]
        if self.recording_notice_text():
            lines.append(self.recording_notice_text())
        first = (self.ctx.first_message or "").strip()
        if self._identity_split is None and "customer_name" in first and first.endswith("?") and self.identity_reask_text():
            lines.append(self.identity_reask_text())
        if self._identity_split is not None and self.identity_question_text():
            lines.append(self.identity_question_text())  # never re-asked: no re-ask line
        elif identity_after_greeting(first) and self.identity_question_text():
            lines += [self.identity_question_text(), self.identity_reask_text()]
        if self.cfg.KEY_LINES_SCRIPTED:
            lines += list(self.key_lines())
        if self.cfg.THINKING_ACK:
            lines += self.ack_lines()
        if self.dnc_enforced and self.ctx.dnc_line:
            lines.append(self.ctx.dnc_line)
        if self.ctx.agent_only:  # the agent's own "didn't hear" and failure lines
            lines += [self.ctx.unheard_line, self.ctx.failure_close, tao.llm_retry_line(self.cfg.CALL_LANGUAGE)]
        if self._tuning is not None and not self.ctx.natural_lines:  # an agent answers a sound in its own words
            lines += list(self._tuning.rules.checkin_lines)  # ready to play at once
        return list(dict.fromkeys(line for line in lines if line))

    @property
    def dnc_enforced(self) -> bool:
        """Backend do-not-call handling: DNC_ENFORCE, or this call is an Autonomous AI Agent's (always on)."""
        return self.cfg.DNC_ENFORCE or self.ctx.dnc_forced

    @property
    def autonomous_call(self) -> bool:
        """An Autonomous AI Agent's call (call_service sets flow_target_sec only for those)."""
        return bool(self.ctx.variables.get("flow_target_sec"))

    @property
    def hangup_cancel_on_barge_in(self) -> bool:
        """Words over the closing line keep the call open: HANGUP_CANCEL_ON_BARGE_IN, or always on an
        Autonomous AI Agent's call (never after do-not-call: _end_locked). Every other call: the switch, as before."""
        return self.cfg.HANGUP_CANCEL_ON_BARGE_IN or self.autonomous_call

    def turn_variables(self) -> Mapping[str, Optional[str]]:
        """The variables for one LLM reply. An Autonomous AI Agent's call (flow_target_sec) also gets the
        seconds since the call connected (llm_service adds the timing line); every other call: unchanged."""
        if not self.ctx.variables.get("flow_target_sec"):
            return self.ctx.variables
        elapsed = int(time.monotonic() - self._session_started)
        return {**self.ctx.variables, "call_elapsed_sec": str(max(0, elapsed))}

    def ack_lines(self) -> List[str]:
        """THINKING_ACK: the acknowledgement pool as spoken in this call (title from title_to_use)."""
        return [render_first_message(t, self.ctx.variables)
                for t in rs.ack_templates(self.cfg.CALL_LANGUAGE, self.cfg.THINKING_ACK_TEXT)]

    def key_lines(self) -> Tuple[Optional[str], Optional[str]]:
        """KEY_LINES_SCRIPTED: (permission line, introduction) as spoken - with the flow's short pause
        between sentences when RHYTHM_SENTENCE_PAUSES is on."""
        perm, intro = self.ctx.key_permission, self.ctx.key_intro
        if self.cfg.RHYTHM_SENTENCE_PAUSES:
            perm, intro = (rs.with_sentence_pauses(x) if x else x for x in (perm, intro))
        return perm, intro

    async def _prerender_fixed_lines(self) -> None:
        with call_context(self.call_id):
            for line in self._fixed_lines():
                try:
                    mulaw = await asyncio.wait_for(synthesize_line(self.tts, line, self.pauses), timeout=15)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # live TTS still works for that line
                    log.warning("Fixed line pre-render failed (%s) - it will be streamed live", type(exc).__name__)
                    continue
                if mulaw:
                    self._line_audio[line] = mulaw
            log.info("Fixed lines pre-rendered: %d", len(self._line_audio))

    def _event(self, event_type: str, payload: Optional[dict] = None) -> None:
        self._persist(lambda db: repo.add_event(db, self.call_id, event_type, payload))

    async def _set_state(self, state: str) -> None:
        self.state = state
        audio_state = "playing" if state == CallStatus.speaking.value else "idle"
        await self.store.set_fields(self.call_id, conversation_state=state, audio_state=audio_state,
                                    processing_state="busy" if state == CallStatus.processing.value else "idle")

    # ------------------------------------------------------------------ audio in
    @property
    def ai_busy(self) -> bool:
        turn_running = self._turn_task is not None and not self._turn_task.done()
        return turn_running or time.monotonic() < self._playback_until

    async def on_media(self, mulaw: bytes) -> None:
        if self._closed:
            return
        if self.recorder is not None:
            self.recorder.add_customer(mulaw)
        pcm = audio.mulaw_to_pcm16(mulaw)
        if self.cleaner is not None:
            pcm, raw = self._clean(pcm)
        else:
            raw = None
        for ev in self.endpointer.process(pcm, raw):
            if ev.event == audio.VadEvent.SPEECH_START:
                self._note_resume()
                self._drop_early_stt()
                self._early_stt_count = self._early_stt_restarts = 0
                ack = self._ack_state
                if ack is not None and not ack["playing"] and ack["task"] is not None and not ack["task"].done():
                    ack["task"].cancel()  # THINKING_ACK: the customer is speaking
                if not self.cfg.NOISE_SAFE_STATE:  # otherwise done once STT hears words
                    self._customer_spoke = True
                    self._last_activity = time.monotonic()
                    self._silence_prompts = 0
                    self._identity_silence_over = self._identity_asked
                    if self._hangup_task is None and not self._end_locked:
                        self.end_call_requested = False  # customer is talking again; keep the call open
                if (self._greeting_task and not self._greeting_task.done() and not self._first_speech_mode
                        and self.greeting_delay is None):
                    self._greeting_task.cancel()
                self._speech_near_agent = self.ai_busy or self._agent_recently_spoke()
                # Onset = now minus the voiced time it took to declare speech.
                self._speech_after_agent_ms = (
                    None if self.ai_busy or not self._agent_audio_end
                    else max(0, int((time.monotonic() - self._agent_audio_end) * 1000) - self.cfg.VAD_SPEECH_START_MS))
                if self.greeting_delay is not None and self.ctx.first_message and not self._agent_spoke:
                    self._opening_speech = True  # before the greeting: it never moves or cuts the greeting
                if self.ai_busy:
                    # Don't cut the agent off yet: echo, line noise or "hmm" also look like speech.
                    self._barge_candidate, self._barge_loud_ms = True, 0
                else:
                    self._open_stt_stream()
                self._prewarm()
                log.debug("Customer speech started")
            elif ev.event == audio.VadEvent.SPEECH_END:
                self._on_speech_end(ev)
        if self.cfg.ADAPTIVE_EOS:
            self._adaptive_eos_step()
        if self._barge_candidate and self.endpointer.in_speech:
            await self._confirm_loud_barge_in(pcm if raw is None else raw)  # barge-in rules use the original audio

    def _on_speech_end(self, ev: audio.EndpointResult, eos: Optional[str] = None) -> None:
        """The customer stopped speaking (enough silence, or ADAPTIVE_EOS decided early)."""
        candidate, self._barge_candidate = self._barge_candidate, False
        stt_stream = self._take_stt_stream()
        # ADAPTIVE_EOS: STT that ran during this pause already has these words - kept only for an
        # ordinary turn and only if nothing was voiced since.
        early = self._early_stt
        early_made, early_restarts = self._early_stt_count, self._early_stt_restarts  # a tuned call's timing log
        early_stale = early is not None and early["voiced"] * audio.FRAME_MS != ev.voiced_ms
        if (early is None or not ev.audio or early["voiced"] * audio.FRAME_MS != ev.voiced_ms
                or self._opening_speech or candidate or self.ai_busy):
            self._drop_early_stt()
            early = None
        self._early_stt, self._early_stt_count, self._early_stt_restarts = None, 0, 0
        if not ev.audio:
            self._drop_stt_stream(stt_stream)
            self._after_noise()
            return
        t0 = time.monotonic() - ev.silence_ms / 1000
        log.info("Customer audio received (%dms)", ev.duration_ms)
        opening, self._opening_speech = self._opening_speech, False
        agent_speaking = (candidate or self.ai_busy) and not self._reply_on_hold()
        focus = None if opening else self._turn_audio(ev, agent_speaking=agent_speaking)
        if self._focus_rejects_audio(focus):  # not real customer speech: no STT, no turn
            self._drop_stt_stream(stt_stream)
            self._drop_early_stt(early)
            self._after_noise()
            return
        self._last_speech_end = t0
        if opening:
            self._opening_words_end = t0
            # AI Greeting Delay: words that began before the greeting don't start, move or cut it
            # (it plays at the delay); only a do-not-call / AI question among them gets the script.
            self._spawn(self._check_opening_words(ev.audio, stt_stream, t0))
        elif candidate or self.ai_busy:
            self._drop_stt_stream(stt_stream)
            self._check_barge_in(ev.audio, t0, focus)  # interrupt only if STT hears real words
        else:
            if early is not None:
                self._drop_stt_stream(stt_stream)
                stt_stream = None
            if self.cfg.ADAPTIVE_EOS:
                eos = eos or ("long" if early is not None and early["kind"] == "trailing" else "normal")
            if self._tuning is not None and self.cfg.ADAPTIVE_EOS:
                self._log_early_transcript(early is not None, early_stale, early_made, early_restarts, eos)
            self._start_turn(audio_pcm=ev.audio, stt_stream=stt_stream, t0=t0,
                             near_agent=self._speech_near_agent, focus=focus,
                             early_stt=early["task"] if early is not None else None, eos=eos)

    EARLY_STT_MAX = 3  # ADAPTIVE_EOS: STT requests per utterance during pauses (cost bound)

    def _log_early_transcript(self, used: bool, stale: bool, made: int, restarts: int, eos: Optional[str]) -> None:
        """A tuned call (turn rules: Tamil only): whether the reply reuses the transcript made during the customer's
        last pause, and if not why, so a "Turn timing" line with stt > 0 can be explained. Numbers only."""
        if used:
            why = "used"
        elif stale:
            why = "not used - the customer made a sound after it"
        elif made >= self.EARLY_STT_MAX:
            why = f"not used - the limit of {self.EARLY_STT_MAX} early transcripts per answer was reached"
        else:
            why = "not used - none was made for the last pause"
        log.info("Early transcript %s: turn=%d eos=%s early_made=%d spoke_again_after_one=%d", why,
                 self.turn_index + 1, eos or "normal", made, restarts)

    def _drop_early_stt(self, early: Optional[Dict[str, Any]] = None) -> None:
        """Cancel `early` (default: the session's) - its words are not used."""
        if early is None:
            early, self._early_stt = self._early_stt, None
        if early is None:
            return
        task = early["task"]
        if not task.done():
            task.cancel()
        elif not task.cancelled():
            task.exception()  # retrieved: a failed early request is not an error

    def _adaptive_eos_step(self) -> None:
        """ADAPTIVE_EOS, after every media packet. After ADAPTIVE_EOS_EARLY_MS of silence the words so
        far go to STT. Their answer sets the wait: a complete short answer ends the turn at
        ADAPTIVE_EOS_SHORT_MS (never for a slow speaker), a sentence that trails off waits
        ADAPTIVE_EOS_LONG_MS, anything else the normal silence. Speaking again cancels it all."""
        ep = self.endpointer
        if not ep.in_speech or self._barge_candidate or self.ai_busy or self._opening_speech:
            return
        early = self._early_stt
        if early is not None and early["voiced"] != ep.voiced_frames:  # spoke again: the next pause decides
            self._early_stt_restarts += 1
            self._drop_early_stt()
            ep.hold_frames = 0
            early = None
        if early is None:
            if self._stt_stream is not None:
                return  # STT_STREAMING already has the words: the normal wait, as before
            if (ep.silence_ms >= self.cfg.ADAPTIVE_EOS_EARLY_MS and self._early_stt_count < self.EARLY_STT_MAX
                    and ep.voiced_frames >= ep.min_frames):  # never for a burst that will be dropped as noise
                if self._focus_enforce:  # voice focus: what it would drop never goes to STT
                    a = self._turn_audio(ep.measure_so_far(), agent_speaking=False)
                    if a is not None and vf.check_audio(self._focus, a) is not None:
                        return
                self._early_stt_count += 1
                wav = self._stt_wav(ep.utterance_so_far(), ep.voiced_frames * audio.FRAME_MS)
                self._early_stt = {"voiced": ep.voiced_frames, "kind": None,
                                   "task": asyncio.create_task(self.stt.transcribe(wav))}
            return
        task = early["task"]
        if not task.done():
            return
        if early["kind"] is None:
            failed = task.cancelled() or task.exception() is not None
            text = "" if failed else task.result()["text"]
            last = self._last_assistant_line()
            early["kind"] = (self._tuning.utterance_kind(text) if self._tuning is not None
                             else rs.utterance_kind(text, bool(last) and vf.asks_question(last or "")))
            if early["kind"] == "trailing":
                ep.hold_frames = max(1, self.cfg.ADAPTIVE_EOS_LONG_MS // audio.FRAME_MS)
                log.info("Adaptive end of speech: the sentence trails off - waiting %d ms of silence",
                         max(self.cfg.ADAPTIVE_EOS_LONG_MS, ep.end_frames * audio.FRAME_MS))
        if early["kind"] == "complete" and not self._slow_speaker and ep.silence_ms >= self.cfg.ADAPTIVE_EOS_SHORT_MS:
            ev = ep.finish_now()
            if ev is not None:
                log.info("Adaptive end of speech: complete short answer - replying after %d ms of silence",
                         ev.silence_ms)
                self._on_speech_end(ev, eos="short")

    def _clean(self, pcm: bytes) -> Tuple[bytes, Optional[bytes]]:
        """Noise reduction before speech detection. While the agent is speaking (or its echo
        may still arrive) the gain is held at 1x and today's stricter minimum applies, so the
        cleaner can never make the agent hear itself. Returns (detection audio, STT audio)."""
        assert self.cleaner is not None
        agent_audio = self.ai_busy or self._agent_recently_spoke()
        self.cleaner.frozen = agent_audio
        if self._noise_gate is not None:
            self._noise_gate.set_min_rms(self.cfg.VAD_MIN_RMS if agent_audio else self._quiet_min_rms)
        clean, raw = self.cleaner.feed(pcm)
        if self._noise_gate is not None:
            self._noise_gate.scale = 1.0 if self.cleaner.bypassed else max(self.cleaner.gain, 1e-3)
        frames, avg, peak = self.cleaner.stats()
        if frames - self._ns_logged_frames >= NOISE_LOG_EVERY_FRAMES:
            self._ns_logged_frames = frames
            log.info("Noise suppression: %d chunks, %.2f ms avg / %.2f ms max per 20 ms chunk%s",
                     frames, avg, peak, " (bypassed)" if self.cleaner.bypassed else "")
        return clean, (None if self.cfg.NOISE_SUPPRESSION_STT_AUDIO == "cleaned" else raw)

    def machine_evidence(self) -> Optional[str]:
        strict = self.cfg.MACHINE_DETECTION_STRICT_WORDS
        if strict and self._opening_playing():
            # Sound while the greeting plays (a customer listening on a noisy line, the greeting coming back) never
            # counts toward the long-speech rule.
            speaking_ms = 0
        else:
            speaking_ms = len(self.endpointer.utterance_so_far()) * 1000 // (audio.TELEPHONY_SAMPLE_RATE * audio.SAMPLE_WIDTH)
        return machine_evidence(self._customer_texts, speaking_ms, strict_words=strict)

    def verify_machine(self, uuid: Optional[str], telephony_provider: str) -> None:
        self._spawn(self._verify_machine(uuid, telephony_provider))

    async def _verify_machine(self, uuid: Optional[str], telephony_provider: str) -> None:
        """Plivo said "machine" before any words were heard: wait up to MACHINE_VERIFY_SECONDS for
        them (longer only while the customer is still talking or being transcribed). A person's
        reply keeps the call; a voicemail phrase, a monologue or no words at all hang up as before.
        MACHINE_DETECTION_STRICT_WORDS: no words at all keep the call too - the silence re-prompt and polite close
        decide, never silence alone."""
        with call_context(self.call_id):
            start = time.monotonic()
            verdict: Optional[str] = None
            while not self._closed:
                await asyncio.sleep(0.1)
                verdict = self.machine_evidence()
                if verdict is not None:
                    break
                waited = time.monotonic() - start
                busy = self.endpointer.in_speech or (self._turn_task is not None and not self._turn_task.done())
                if waited >= self.cfg.MACHINE_VERIFY_SECONDS and not (busy and waited < self.cfg.MACHINE_VERIFY_SECONDS + 4):
                    break
            if self._closed:
                return
            if verdict == "human":
                log.info("Customer answered like a person - Plivo's answering-machine verdict ignored, call continues")
                self._event("machine_detection_overruled", {"reason": "customer_words"})
                return
            if verdict is None and self.cfg.MACHINE_DETECTION_STRICT_WORDS:
                log.info("Plivo said answering machine but no customer words were heard - call continues "
                         "(the silence re-prompt and close decide)")
                self._event("machine_detection_undecided", {"reason": "no_words"})
                return
            self._event("machine_detection_confirmed", {"reason": verdict or "no_words"})
            async with session_factory()() as db:
                call = await repo.get_call(db, self.call_id)
                if call is not None:
                    await hang_up_as_voicemail(db, call, uuid or self.ctx.provider_call_id)

    def _note_resume(self) -> None:
        """A caller who starts again within SLOW_SPEAKER_END_SILENCE_MS of their last words, before
        the agent has said anything, paused mid-sentence: give them that much end-of-speech
        silence for the rest of the call (other callers keep today's reply speed)."""
        wait_ms = self.cfg.SLOW_SPEAKER_END_SILENCE_MS
        if self._slow_speaker or wait_ms <= 0 or self._last_speech_end is None:
            return
        if self._playback_started > self._last_speech_end:
            return  # the agent spoke in between: this is a reply, not a continuation
        if (time.monotonic() - self._last_speech_end) * 1000 > wait_ms:
            return
        frames = max(1, wait_ms // audio.FRAME_MS)
        if frames > self.endpointer.end_frames:
            self._slow_speaker = True
            self.endpointer.end_frames = frames
            log.info("Caller paused mid-sentence - waiting %d ms of silence before replying from now on", wait_ms)
            self._event("slow_speaker", {"end_silence_ms": wait_ms})

    async def _confirm_loud_barge_in(self, pcm: bytes) -> None:
        """Sustained loud speech after the echo window is a real interruption: stop at once."""
        if self.cfg.BARGE_IN_CONSECUTIVE:
            loud_ms = self.endpointer.loud_run_ms  # one unbroken run of loud speech frames
        else:
            if audio.rms(pcm) >= self.cfg.BARGE_IN_MIN_RMS:
                self._barge_loud_ms += len(pcm) * 1000 // (audio.TELEPHONY_SAMPLE_RATE * audio.SAMPLE_WIDTH)
            loud_ms = self._barge_loud_ms
        playing_ms = (time.monotonic() - self._playback_started) * 1000 if self._playback_started else 0
        in_grace = time.monotonic() < self._playback_until and playing_ms < self.cfg.BARGE_IN_GRACE_MS
        if loud_ms >= self.cfg.BARGE_IN_MIN_SPEECH_MS and not in_grace:
            self._barge_candidate = False
            await self.barge_in()
        elif (self._only_ack_playing() and not in_grace
              and self._real_speech_so_far(self.cfg.BARGE_EARLY_STOP_PITCHED_MS)):
            await self._stop_ack()  # THINKING_ACK: the customer speaks; the reply is still coming
        elif (self.cfg.BARGE_EARLY_STOP and not in_grace and not self._identity_question_playing()
              and not self._silence_line_playing() and not self._opening_playing()
              and self._real_speech_so_far(self.cfg.BARGE_EARLY_STOP_PITCHED_MS)):
            ev = self.endpointer.measure_so_far()
            log.info("Early stop: the customer is really speaking - stopping the agent now")
            self._event("barge_in_early", {"turn": self.turn_index, "voiced_ms": ev.voiced_ms if ev else None})
            self._barge_candidate = False
            await self.barge_in()

    def _opening_playing(self) -> bool:
        """The agent's first line of the call is playing. A voice over it is usually "Hello?" (the customer checking
        the line), so BARGE_EARLY_STOP never cuts it on voice alone: the words decide when they end (STT) - real
        words still interrupt it, a greeting word does not. Long loud speech (BARGE_IN_MIN_SPEECH_MS) still stops it."""
        st = self._speaking_turn
        return st is not None and st is self._opening_turn and self.ai_busy

    def _real_speech_so_far(self, pitched_ms: int) -> bool:
        """The utterance in progress already passes voice focus's barge-in gates (voiced speech above
        the line's noise, a voice's pitch) with at least `pitched_ms` of pitched speech. Needs voice focus."""
        ev = self.endpointer.measure_so_far()
        if self._focus is None or ev is None or (ev.pitched_ms or 0) < pitched_ms:
            return False
        a = self._turn_audio(ev, agent_speaking=True)
        return a is not None and vf.check_audio(self._focus, a) is None

    def _only_ack_playing(self) -> bool:
        now = time.monotonic()
        return self._ack_until > now and self._playback_until <= self._ack_until + 0.05

    async def _stop_ack(self) -> None:
        log.info("Customer spoke over the acknowledgement - stopped it")
        self._event("ack_cancelled", {"turn": self.turn_index})
        self._ack_until = 0.0
        if self._audio_since_clear:
            await self.sender.clear()
            self._audio_since_clear = False
            if self.recorder is not None:
                self.recorder.cut_agent()
        self._playback_until = 0.0
        self._agent_audio_end = time.monotonic()
        self._playback_done.set()

    def _check_barge_in(self, audio_pcm: bytes, t0: Optional[float] = None, focus: Optional[vf.TurnAudio] = None) -> None:
        if self._barge_check_task and not self._barge_check_task.done():
            self._barge_check_task.cancel()
        self._barge_check_task = asyncio.create_task(self._run_barge_check(audio_pcm, time.monotonic(), t0, focus))

    async def _run_barge_check(self, audio_pcm: bytes, t1: float, t0: Optional[float] = None,
                               focus: Optional[vf.TurnAudio] = None) -> None:
        with call_context(self.call_id):
            try:
                result = await self.stt.transcribe(self._stt_wav(audio_pcm, focus.voiced_ms if focus else None))
            except STTError as exc:
                log.warning("STT failed on possible interruption (%s) - agent keeps talking", exc.kind)
                return
            if not result["text"]:
                log.info("Noise while agent was talking - ignored, agent keeps talking")
                self._event("barge_in_ignored", {"turn": self.turn_index})
                return
            if self.cfg.STT_DROP_NOISE_TEXT and is_noise_text(result["text"]):
                log.info("Only non-word sounds while agent was talking - ignored, agent keeps talking")
                self._event("barge_in_ignored", {"turn": self.turn_index, "reason": "noise_text"})
                return
            if self.cfg.ECHO_TEXT_FILTER and self._is_agent_echo(result["text"]):
                log.info("Agent's own voice came back (echo) - ignored, agent keeps talking")
                self._event("echo_ignored", {"turn": self.turn_index})
                return
            if self.ai_busy and self._tuning is not None and self._tuning.rules.is_sound(result["text"]):
                # Over the AI's voice, or over a reply waiting to start: never an interruption and never a reply.
                self._turn_counts["sound"] += 1
                log.info("Turn decision: sound while the agent is busy - ignored")
                self._event("barge_in_ignored", {"turn": self.turn_index, "reason": "sound"})
                return
            if self._sound_hold and self._reply_on_hold() and self._tuning.rules.sound_kind(result["text"]) is None:
                # TAMIL_SOUND_RULES: real words while a sound's reply waits ("uh" ... "ஆமா பேசுறேன்") - that reply
                # never plays, and the words are answered with the sound in one turn. "ஆமா", "yes" too: not filler here.
                log.info("Customer went on after a sound - answering both together")
                self._event("sound_hold_joined", {"turn": self.turn_index})
                await self.barge_in()
                self._start_turn(transcript=(result["text"], result.get("confidence"), t1), t0=t0, focus=focus)
                return
            if self.ai_busy and self._silence_line_playing():
                # A silence-triggered repeat / re-prompt never plays on top of the customer.
                log.info("Customer spoke over a silence line - stopping it")
                await self.barge_in()
                self._start_turn(transcript=(result["text"], result.get("confidence"), t1), t0=t0, focus=focus)
                return
            # Over a time-of-day opening or its identity question any words are held (never
            # discarded, never talked over) - except do-not-call / AI questions, which interrupt.
            held_ok = is_filler(result["text"]) or (self._identity_follows_greeting()
                                                     and not needs_script_at_opening(result["text"])
                                                     and not (self.dnc_enforced and is_do_not_call(result["text"])))
            if self.ai_busy and held_ok and self._identity_question_playing():
                # "Yes" said over "Hi, is this <name>?" is the answer, not a backchannel: keep it
                # and answer once the question has finished playing.
                log.info("Customer answered %r while the identity question was playing - answering after playback",
                         result["text"])
                self._held_reply = (result["text"], result.get("confidence"), t1)
                return
            if self.ai_busy and (is_filler(result["text"])
                                 or (self._focus_enforce and vf.is_lone_filler(result["text"]))):
                self._customer_texts.append(result["text"])  # a "Hmm" / "Yes" is still a person
                log.info("Customer said %r while agent busy - not an interruption, agent continues", result["text"])
                self._event("barge_in_ignored", {"turn": self.turn_index, "text": result["text"][:60]})
                return
            if self.ai_busy:
                await self.barge_in()
            self._start_turn(transcript=(result["text"], result.get("confidence"), t1), t0=t0, focus=focus)

    # ------------------------------------------------------------------ noise / echo
    def _agent_recently_spoke(self) -> bool:
        return (time.monotonic() - self._agent_audio_end) * 1000 < self.cfg.ECHO_TAIL_MS

    def _is_agent_echo(self, text: str) -> bool:
        if self._answering_opening():
            return False
        lines = []
        if self._speaking_turn is not None:
            lines.append(" ".join(self._speaking_turn.spoken))
        last = self.history[-1] if self.history else None
        if last and last["role"] == "assistant":
            lines.append(last["content"])
        split = vf.words if self._focus_enforce else _words
        return any(is_echo(text, line, split) for line in lines)

    # ------------------------------------------------------------------ voice focus
    def _turn_audio(self, ev: audio.EndpointResult, agent_speaking: bool) -> Optional[vf.TurnAudio]:
        """The measurements the voice-focus gates judge an utterance on (None when off)."""
        if self._focus is None:
            return None
        last = next((h["content"] for h in reversed(self.history) if h["role"] == "assistant"), None)
        return vf.TurnAudio(
            duration_ms=ev.duration_ms, voiced_ms=ev.voiced_ms, speech_rms=ev.speech_rms, floor_rms=ev.floor_rms,
            peak=ev.peak, max_gain=ev.max_gain, pitched_ms=ev.pitched_ms, agent_speaking=agent_speaking,
            after_agent_ms=None if agent_speaking else self._speech_after_agent_ms,
            # Nothing said yet, a question, or the time-of-day opening ("Hi sir, Good morning.") all wait for a reply.
            expects_short=last is None or vf.asks_question(last) or self._at_opening(),
            # Said over the identity question or a silence line: that is an answer, not an interruption.
            answering_question=agent_speaking and (self._identity_question_playing() or self._silence_line_playing()),
        )

    def _focus_rejects_audio(self, a: Optional[vf.TurnAudio]) -> bool:
        """Gates before STT (real speech, short answer, agent speaking, echo window). Logs what was
        measured; True = drop the utterance (VOICE_FOCUS_MODE=enforce only)."""
        if a is None or self._focus is None:
            return False
        reason = vf.check_audio(self._focus, a)
        verdict = "counts" if reason is None else f"{'dropped' if self._focus_enforce else 'would drop'} ({reason})"
        log.info("Voice focus (%s): %s -> %s", self.cfg.VOICE_FOCUS_LEVEL, vf.describe(a), verdict)
        if reason is not None:
            self._focus_event(reason, a)
        return reason is not None and self._focus_enforce

    def _focus_event(self, reason: str, a: Optional[vf.TurnAudio] = None) -> None:
        payload: Dict[str, Any] = {"turn": self.turn_index, "reason": reason, "level": self.cfg.VOICE_FOCUS_LEVEL}
        if a is not None:
            payload.update(duration_ms=a.duration_ms, voiced_ms=a.voiced_ms, snr_db=a.snr_db,
                           agent_speaking=a.agent_speaking)
        self._event("turn_rejected" if self._focus_enforce else "turn_would_reject", payload)

    def _sound_rules_on(self) -> bool:
        """TAMIL_SOUND_RULES applies to this call: a tuned call in a language with sound rules (Tamil), an AI Agent that
        says its own lines, and a two-step identity opening. English, one-line openings and fixed-lines calls: never."""
        return (self.cfg.TAMIL_SOUND_RULES and self._tuning is not None and self._tuning.rules.sound is not None
                and self.ctx.natural_lines and self._identity_split is not None)

    def _sound_plan(self, text: str) -> Optional[str]:
        """How a lone sound is answered under TAMIL_SOUND_RULES, from the agent's last line (None = as before)."""
        if not self._sound_rules_on():
            return None
        last = self._last_assistant_line()
        if self._identity_asked and last == self.identity_question_text():
            return "identity"  # never a yes
        rules = self._tuning.rules  # type: ignore[union-attr]
        asked = rules.question_kind(last)
        if asked == turn_tuning.STATEMENT:
            return "listening"
        if asked == turn_tuning.YES_NO and rules.sound_kind(text) == turn_tuning.YES:
            return "yes"
        return "nudge"

    def _waiting_on_question(self) -> bool:
        last = self._last_assistant_line()
        return bool(last) and vf.asks_question(last)

    def _low_confidence(self, confidence: Optional[float]) -> bool:
        """Only for an STT that reports how sure it is of the words (Sarvam reports the language only)."""
        floor = self.cfg.VOICE_FOCUS_MIN_STT_CONFIDENCE
        return (self._focus is not None and floor > 0 and confidence is not None
                and getattr(self.stt, "reports_transcript_confidence", False) and confidence < floor)

    def _confirm_customer_speech(self) -> None:
        """STT heard real words: now the customer counts as having spoken (NOISE_SAFE_STATE)."""
        if not self.cfg.NOISE_SAFE_STATE:
            return
        self._customer_spoke = True
        self._last_activity = time.monotonic()
        self._silence_prompts = 0
        self._identity_silence_over = self._identity_asked  # cancels the identity-silence timers
        if self._hangup_task is None and not self._end_locked:
            self.end_call_requested = False  # customer is talking again; keep the call open

    def _after_noise(self) -> None:
        """What looked like speech was only noise: make sure the greeting still plays."""
        if (not self.cfg.NOISE_SAFE_STATE or self._closed or self._agent_spoke or self._customer_spoke
                or (self._greeting_task is not None and not self._greeting_task.done())):
            return
        log.info("That was only noise - the greeting will still play")
        self._greeting_task = asyncio.create_task(self._greet_if_silent(self.cfg.GREETING_PRERENDERED_DELAY_MS))

    async def barge_in(self) -> None:
        log.info("Barge-in: customer interrupted, stopping playback")
        if self.cfg.BARGE_EARLY_STOP and self._speaking_turn is not None and self.ai_busy:
            self._note_heard(self._speaking_turn)
        hangup = self._hangup_task
        if (self.hangup_cancel_on_barge_in and not self._end_locked and hangup is not None
                and not hangup.done()):
            # Words over the closing line: the call stays open and they are answered.
            hangup.cancel()
            self._hangup_task = None
            self.end_call_requested = False
            log.info("Customer spoke over the closing line - hang-up cancelled")
            self._event("hangup_cancelled", {"turn": self.turn_index})
        task = self._turn_task
        if task and not task.done():
            task.cancel()
            try:
                await task
            except BaseException:
                pass
        if self._audio_since_clear:
            await self.sender.clear()
            self._audio_since_clear = False
            if self.recorder is not None:
                self.recorder.cut_agent()  # the cleared audio never played
        self._playback_until = 0.0
        self._agent_audio_end = time.monotonic()
        self._checkpoint = None
        self._playback_done.set()
        self._event("barge_in", {"turn": self.turn_index})
        await self._set_state(CallStatus.listening.value)

    def _note_heard(self, st: _TurnState) -> None:
        """BARGE_EARLY_STOP: roughly which sentences of a cut-off reply were heard (by the share of its
        audio that played). The sentence in progress counts as heard; the rest is kept so a backchannel
        lets the agent go on from the next sentence instead of starting over."""
        if not st.audio_started or not st.spoken or st.first_sound is None:
            return
        played_ms = (time.monotonic() - st.first_sound) * 1000
        share = min(1.0, played_ms / st.audio_ms) if st.audio_ms else 1.0
        heard_chars, done, count = share * sum(len(x) for x in st.spoken), 0, 0
        for sentence in st.spoken:
            if done + len(sentence) > heard_chars:
                break
            done, count = done + len(sentence), count + 1
        st.heard = min(len(st.spoken), count + 1)
        self._cut_rest = " ".join(st.spoken[st.heard:]) or None
        if st.committed is not None and self._cut_rest:
            # All of it was sent (and saved) before the customer cut in: keep only what was heard.
            for h in reversed(self.history):
                if h["role"] == "assistant" and h["content"] == st.committed:
                    h["content"] = " ".join(st.spoken[:st.heard]) + " ..."
                    break

    def _take_cut_rest(self, text: str) -> Optional[str]:
        """After a cut-off reply: its unheard rest if the customer only said "ம்" / "yes" (else None)."""
        rest, self._cut_rest = self._cut_rest, None
        if rest and (is_filler(text) or vf.is_lone_filler(text)):
            return rest
        return None

    async def _hold_for_gap(self, until: float) -> None:
        """RHYTHM_GAP: wait until the reply's gap has passed and the customer is not speaking. A tuned call waits for as
        long as one utterance can last, and for the check of those words: real words replace this reply with one that
        answers everything said, so it must not start and then stop."""
        deadline = time.monotonic() + (10.0 if self._tuning is None else self.cfg.MAX_UTTERANCE_SECONDS + 5.0)
        while time.monotonic() < deadline and (time.monotonic() < until or self.endpointer.in_speech
                                               or self._words_being_checked()):
            await asyncio.sleep(max(0.005, min(0.02, until - time.monotonic())))

    def _words_being_checked(self) -> bool:
        return self._tuning is not None and self._barge_check_task is not None and not self._barge_check_task.done()

    def _reply_on_hold(self) -> bool:
        """A tuned call's reply is being prepared and none of it has played: the customer is not talking over the AI."""
        return (self._tuning is not None and self._turn_task is not None and not self._turn_task.done()
                and time.monotonic() >= self._playback_until)

    # ------------------------------------------------------------------ playback callbacks
    async def on_played(self, name: str) -> None:
        if name and name == self._checkpoint:
            self._checkpoint = None
            self._playback_until = 0.0
            self._agent_audio_end = time.monotonic()
            self._audio_since_clear = False
            self._playback_done.set()
            self._last_activity = time.monotonic()
            if not (self._turn_task and not self._turn_task.done()):
                await self._set_state(CallStatus.listening.value)
                if self._held_reply and not self.endpointer.in_speech:
                    held, self._held_reply = self._held_reply, None
                    self._start_turn(transcript=held)

    async def on_cleared(self) -> None:
        self._playback_until = 0.0
        self._agent_audio_end = time.monotonic()
        self._playback_done.set()

    # ------------------------------------------------------------------ turns
    def greeting_text(self) -> str:
        if self._identity_split is not None:  # the greeting alone; the identity question follows it
            return opening_line(self._identity_split[0], self.ctx.variables)
        return opening_line(self.ctx.first_message or "", self.ctx.variables)

    def identity_reask_text(self) -> Optional[str]:
        return identity_lines(self.ctx.variables, self.ctx.identity_question, self.ctx.identity_reask)[1]

    def identity_question_text(self) -> Optional[str]:
        if self._identity_split is not None:  # the opening's own question, with the opening's own title
            q = identity_opening_text(self._identity_split[1], self.ctx.variables)
            return render_first_message(q, self.ctx.variables) or None
        return identity_lines(self.ctx.variables, self.ctx.identity_question, self.ctx.identity_reask)[0]

    def _last_assistant_line(self) -> Optional[str]:
        last = self.history[-1] if self.history else None
        return last["content"] if last and last["role"] == "assistant" else None

    def _at_opening(self) -> bool:
        """Time-of-day opening spoken, identity question not asked yet."""
        if self._identity_asked or not self._identity_follows_greeting():
            return False
        last = self._last_assistant_line()
        return bool(last and last.startswith(self.greeting_text()))

    def _identity_follows_greeting(self) -> bool:
        """The identity question is its own line after the greeting: a time-of-day opening, or a split identity opening."""
        return self._identity_split is not None or identity_after_greeting(self.ctx.first_message)

    def _should_ask_identity(self, text: str) -> bool:
        """Anything the customer says to the time-of-day opening (any word, any language) is
        only the signal to ask IDENTITY_QUESTION now - never an identity confirmation.
        Do-not-call and AI questions go to the script instead."""
        return (self._at_opening() and not needs_script_at_opening(text)
                and self.identity_question_text() is not None)

    async def _ask_identity_after_pause(self) -> None:
        """Ask IDENTITY_QUESTION GREETING_WAIT_SECONDS after the opening finished playing, unless
        the customer is speaking (their reply asks it at once) or the script took over."""
        with call_context(self.call_id):
            while not self._closed and not self._identity_asked:
                await asyncio.sleep(0.05)
                last = self._last_assistant_line()
                if last is None:
                    continue  # opening not spoken yet
                if not last.startswith(self.greeting_text()):
                    return  # the script answered something else (do-not-call, AI question)
                if (self.ai_busy or self.endpointer.in_speech or self._held_reply is not None
                        or not self._playback_done.is_set() or self.end_call_requested):
                    continue
                if time.monotonic() - self._agent_audio_end < self.cfg.GREETING_WAIT_SECONDS:
                    continue
                question = self.identity_question_text()
                if question is None:
                    return
                log.info("Pause after the opening - asking the identity question")
                self._identity_asked = True
                self._event("identity_question", {"after": "pause"})
                self._start_turn(scripted=question)
                return

    def _should_reask_identity(self, text: str) -> bool:
        """Only once, only right after the identity question - the opening line
        ("Hi, is this {{customer_name}}?") or IDENTITY_QUESTION after a time-of-day
        opening - and only when the reply is nothing but a greeting."""
        if self._identity_split is not None:
            return False  # the identity question is asked once, never again
        greeting_only = is_greeting_only(text) or (self._focus_enforce and vf.is_lone_filler(text))  # "ம்" too
        if self._identity_reasked or self.identity_reask_text() is None or not greeting_only:
            return False
        last = self._last_assistant_line()
        if not last:
            return False
        if identity_after_greeting(self.ctx.first_message):
            return self._identity_asked and last == self.identity_question_text()
        first = (self.ctx.first_message or "").strip()
        return "customer_name" in first and first.endswith("?") and last.startswith(self.greeting_text())

    def _identity_question_playing(self) -> bool:
        """The agent's last line is the opening or an identity question (greeting, identity
        question, re-ask) and no other reply is being prepared, i.e. it is busy only because
        that line is playing. A "Yes" / "Hello" said over it is the answer, not filler."""
        first = (self.ctx.first_message or "").strip()
        new_opening = self._identity_follows_greeting()
        if not new_opening and ("customer_name" not in first or not first.endswith("?")):
            return False
        if self._turn_task is not None and not self._turn_task.done():
            return False
        content = self._last_assistant_line()
        if not content:
            return False
        return (content.startswith(self.greeting_text()) or content == self.identity_reask_text()
                or (new_opening and content == self.identity_question_text()))

    def _answering_opening(self) -> bool:
        """Words right after the time-of-day opening ("Good afternoon sir") may repeat the
        opening's words but are the customer's answer, not echo."""
        return self._at_opening()

    async def _greet_if_silent(self, delay_ms: Optional[int] = None) -> None:
        if delay_ms is None:
            delay_ms = self.cfg.GREETING_DELAY_MS
            if has_greeting_audio(self.call_id):  # ready to play instantly - don't leave dead air
                delay_ms = min(delay_ms, self.cfg.GREETING_PRERENDERED_DELAY_MS)
        await asyncio.sleep(delay_ms / 1000)
        if not self._customer_spoke and not self.ai_busy and not self.endpointer.in_speech:
            log.info("Customer silent after answer - agent greets first")
            if self.ctx.first_message:
                self._start_turn(scripted=self.greeting_text())
            else:
                self._start_turn(injected=self.greeting_instruction())

    FIRST_SPEECH_HOLD_MAX_SECONDS = 2.0  # wait at most this long for the customer to stop before greeting

    def greeting_pace(self) -> Optional[float]:
        if self.agent_voice:
            return None  # the agent voice profile's pace for every line, the greeting too
        return self.cfg.GREETING_TTS_SPEED if self._first_speech_mode else None

    async def _greet_after_first_wait(self) -> None:
        """Time-of-day opening: stay silent FIRST_SPEECH_WAIT_SECONDS after the stream starts. The
        customer's first words start the greeting at once (see _run_turn); otherwise greet when the
        wait ends - but never on top of the customer: while they are speaking, wait (at most
        FIRST_SPEECH_HOLD_MAX_SECONDS) for them to stop."""
        with call_context(self.call_id):
            start = self._stream_started or time.monotonic()
            while not self._closed:
                await asyncio.sleep(0.05)
                if self._greeted or self._opening_taken:
                    return
                due = first_speech_greeting_due(
                    time.monotonic(), start, self.cfg.FIRST_SPEECH_WAIT_SECONDS, self.FIRST_SPEECH_HOLD_MAX_SECONDS,
                    self.endpointer.in_speech, self._turn_task is not None and not self._turn_task.done())
                if due is None:
                    continue
                self._opening_taken = True
                self._greeting_trigger = due
                log.info("No words in the first %.1fs - greeting", self.cfg.FIRST_SPEECH_WAIT_SECONDS)
                self._start_turn(scripted=self.greeting_text())
                return

    def _greet_now(self, trigger: str) -> None:
        """Start the greeting (once), when the AI Greeting Delay ends."""
        if self._closed or self._opening_taken or self._agent_spoke:
            return
        self._opening_taken = True
        self._greeting_trigger = trigger
        if self.ctx.first_message:
            self._start_turn(scripted=self.greeting_text())
        else:
            self._start_turn(injected=self.greeting_instruction())

    def greeting_instruction(self) -> str:
        """What the LLM is asked when it opens a call without a fixed greeting."""
        if not self.ctx.natural_lines:
            return GREETING_INSTRUCTION
        lead = (self.ctx.variables or {}).get(INSTRUCTIONS_LEAD_VARIABLE) == "true"
        return agent_greeting_instruction(self.cfg.CALL_LANGUAGE, instructions_lead=lead)


    async def _greet_at_delay(self) -> None:
        """Dispatch's AI Greeting Delay: greet exactly this long after the customer answered, whatever
        happens before (the customer's first words don't start or move it). Once per call; never
        after a hang-up or after a do-not-call / AI question took the opening (_check_opening_words)."""
        with call_context(self.call_id):
            base = (self._answered_mono or time.monotonic()) + (self.greeting_delay or 0.0)
            # Identity opening (an AI Agent's fixed identity greeting) only: never over the customer's words.
            wait_for_words = (self.ctx.variables or {}).get(IDENTITY_OPENING_VARIABLE) == "true"
            due = self._identity_greeting_due(base) if wait_for_words else base
            while not self._closed:
                await asyncio.sleep(max(0.0, min(0.05, due - time.monotonic())))
                # Agents without a fixed greeting answer the customer's first words themselves.
                if self._opening_taken or self._agent_spoke or (not self.ctx.first_message and self._customer_spoke):
                    return
                if wait_for_words:
                    due = self._identity_greeting_due(base)
                if time.monotonic() < due:
                    continue
                log.info("AI greeting delay %.1fs after answer - greeting", self.greeting_delay)
                self._greet_now("delay")
                return

    def _identity_greeting_due(self, base: float) -> float:
        """When an identity-opening greeting starts: at the AI Greeting Delay, but never while the customer is
        speaking - if they spoke first ("Hello?"), the same delay counts again from the end of their words.
        A line that never goes quiet still gets the greeting IDENTITY_GREETING_MAX_EXTRA_SEC after the delay."""
        cap = base + IDENTITY_GREETING_MAX_EXTRA_SEC
        if self.endpointer.in_speech:
            return cap
        if self._opening_words_end is not None:
            return min(cap, max(base, self._opening_words_end + (self.greeting_delay or 0.0)))
        return base

    async def _check_opening_words(self, audio_pcm: bytes, stt_stream: Optional[STTStream], t0: float) -> None:
        """Words the customer said before the greeting (AI Greeting Delay): recorded, not answered -
        unless they need the script (do-not-call, "are you a bot?"): then that is answered now."""
        with call_context(self.call_id):
            try:
                result = await self._transcribe(audio_pcm, stt_stream)
            except STTError as exc:
                log.warning("Opening words not transcribed (%s)", exc.kind)
                return
            text = (result.get("text") or "").strip()
            if self._closed or not text or (self.cfg.STT_DROP_NOISE_TEXT and is_noise_text(text)):
                return
            self._confirm_customer_speech()
            self._customer_texts.append(text)
            log.info("Customer said (before the greeting): %s", text[:200])
            self._persist(lambda db, t=text, c=result.get("confidence"): repo.add_transcript(db, self.call_id, "customer", t, confidence=c))
            if not (needs_script_at_opening(text) or (self.dnc_enforced and is_do_not_call(text))):
                return
            log.info("First words need the script - answering them instead of the greeting")
            self._event("greeting_skipped", {"reason": "script"})
            if self.ai_busy or (self._turn_task is not None and not self._turn_task.done()):
                await self.barge_in()  # stop the greeting that already started
            self._opening_taken = self._greeted = True
            self._start_turn(transcript=(text, result.get("confidence"), t0))

    def _log_greeting_start(self) -> None:
        now = time.monotonic()
        since_stream = now - self._stream_started if self._stream_started else None
        since_answer = None
        if self.ctx.answered_at is not None:
            answered = self.ctx.answered_at
            if answered.tzinfo is not None:
                answered = answered.astimezone(timezone.utc).replace(tzinfo=None)
            since_answer = (utcnow() - answered).total_seconds()
        log.info("Greeting started %s after answer, %s after stream start (trigger=%s, speed=%s)",
                 f"{since_answer:.2f}s" if since_answer is not None else "?",
                 f"{since_stream:.2f}s" if since_stream is not None else "?",
                 self._greeting_trigger or "speech", self.greeting_pace() or "default")
        self._event("greeting_started", {
            "ms_after_answer": int(since_answer * 1000) if since_answer is not None else None,
            "ms_after_stream_start": int(since_stream * 1000) if since_stream is not None else None,
            "trigger": self._greeting_trigger or "speech",
            "speed": self.greeting_pace(),
        })

    async def _watch_silence(self) -> None:
        """After the agent has spoken, wait SILENCE_REPROMPT_SECONDS for the customer;
        re-prompt once, then close politely and hang up."""
        with call_context(self.call_id):
            while not self._closed:
                await asyncio.sleep(0.25)
                if (not self._agent_spoke or self.ai_busy or self.endpointer.in_speech
                        or self.end_call_requested or self._closed):
                    continue
                if self._held_reply is not None:
                    # Words held while a line played, and the line's audio has ended without a
                    # playback ack: answer them now instead of asking "can you hear me?".
                    held, self._held_reply = self._held_reply, None
                    self._start_turn(transcript=held)
                    continue
                if self._identity_silence_active():
                    self._identity_silence_step()
                    continue
                idle =time.monotonic() - max(self._last_activity, self._playback_until)
                if idle < self.cfg.SILENCE_REPROMPT_SECONDS:
                    continue
                # The LLM says these in its own words (agents only); TAMIL_AGENT_ONLY: the agent's own fixed lines.
                natural = self.ctx.natural_lines and not self.ctx.agent_only
                if self._silence_prompts == 0:
                    self._silence_prompts = 1
                    log.info("Customer silent for %.0fs - re-prompting", idle)
                    self._event("silence_reprompt")
                    if natural:
                        self._start_turn(injected=AGENT_SILENCE_REPROMPT_INSTRUCTION)
                    else:
                        self._start_turn(scripted=self.ctx.silence_reprompt or silence_reprompt(self.cfg.CALL_LANGUAGE))
                else:
                    log.info("Still no response - closing the call politely")
                    self._event("silence_close")
                    self.end_call_requested = True  # the call ends after this line, whatever it says
                    if natural:
                        self._start_turn(injected=AGENT_SILENCE_CLOSE_INSTRUCTION)
                    else:
                        self._start_turn(scripted=self.ctx.silence_closing or silence_closing(self.cfg.CALL_LANGUAGE))
                self._last_activity = time.monotonic()

    def _identity_silence_active(self) -> bool:
        """The system's identity question (time-of-day opening) was the last line, the customer
        has not spoken since, and the repeat / re-prompt have not both been used."""
        if (self._identity_split is not None  # silence after it: the normal re-prompt, then the closing
                or not identity_after_greeting(self.ctx.first_message) or not self._identity_asked
                or self._identity_silence_over or self._silence_prompts > 0):
            return False
        last = self._last_assistant_line()
        return last is not None and last == self.identity_question_text()

    def _identity_silence_step(self) -> None:
        action = identity_silence_action(time.monotonic(), self._last_activity, self._playback_until,
                                         self.cfg.IDENTITY_SILENCE_WAIT_SECONDS,
                                         self._identity_silence_repeats, self._silence_prompts)
        if action == "repeat":
            self._identity_silence_repeats = 1
            log.info("Customer silent after the identity question - asking it once more")
            self._event("identity_silence_repeat")
            line = self.identity_question_text()
        elif action == "reprompt":
            self._silence_prompts = 1  # the normal silence flow closes the call next
            log.info("Still silent after the repeated identity question - re-prompting")
            self._event("silence_reprompt")
            line = self.ctx.silence_reprompt or silence_reprompt(self.cfg.CALL_LANGUAGE)
        else:
            return
        self._start_turn(scripted=line)
        self._silence_turn = self.turn_index
        self._last_activity = time.monotonic()

    def _silence_line_playing(self) -> bool:
        return self._silence_turn is not None and self._silence_turn == self.turn_index

    def _start_turn(self, audio_pcm: Optional[bytes] = None, injected: Optional[str] = None,
                    scripted: Optional[str] = None, transcript: Optional[tuple] = None,
                    stt_stream: Optional[STTStream] = None, t0: Optional[float] = None,
                    near_agent: bool = False, focus: Optional[vf.TurnAudio] = None,
                    early_stt: Optional[asyncio.Task] = None, eos: Optional[str] = None) -> None:
        """transcript = (text, confidence, t1) when STT already ran (confirmed barge-in).
        near_agent = the speech started over / just after the agent's audio (echo check).
        stt_stream = the streamed STT session for audio_pcm (STT_STREAMING), if any.
        focus = what voice focus measured for this utterance (VOICE_FOCUS_LEVEL), if anything.
        early_stt / eos = ADAPTIVE_EOS: STT already started on these words, and the wait it chose."""
        if self._turn_task and not self._turn_task.done():
            self._turn_task.cancel()
        if self._held_reply and (audio_pcm is not None or transcript is not None):
            # The customer spoke again before the held answer was used: answer both together.
            (held, conf, _), self._held_reply = self._held_reply, None
            self._persist(lambda db, t=held, c=conf: repo.add_transcript(db, self.call_id, "customer", t, confidence=c))
            self._pending_user_text = f"{self._pending_user_text} {held}".strip()
        self.turn_index += 1
        self._last_activity = time.monotonic()
        t1 = transcript[2] if transcript else time.monotonic()
        self._turn_task = asyncio.create_task(
            self._run_turn(self.turn_index, audio_pcm, injected, t1, scripted, transcript, stt_stream, t0, near_agent,
                           focus, early_stt, eos)
        )

    async def _transcribe(self, audio_pcm: bytes, stt_stream: Optional[STTStream], voiced_ms: Optional[int] = None,
                          early_stt: Optional[asyncio.Task] = None) -> dict:
        """Streamed transcript when available, else (or on any problem) the REST request."""
        if early_stt is not None:  # ADAPTIVE_EOS: the same words, sent during the pause
            try:
                return await early_stt
            except STTError as exc:
                log.warning("Early STT failed (%s) - using the REST request", exc.kind)
        if stt_stream is not None:
            try:
                result = await stt_stream.finish(self.cfg.STT_STREAM_FINAL_TIMEOUT_MS / 1000)
                if result["text"]:
                    return result
                log.info("Streamed STT returned no text - checking with the REST request")
            except STTError as exc:
                log.warning("Streamed STT failed (%s) - using the REST request", exc.kind)
            finally:
                await stt_stream.aclose()
        return await self.stt.transcribe(self._stt_wav(audio_pcm, voiced_ms))

    def _stt_wav(self, audio_pcm: bytes, voiced_ms: Optional[int] = None) -> bytes:
        """What STT hears for an utterance: the original audio, or (STT_NORMALIZE_AUDIO) a
        level-normalised copy of it. The live call audio is never changed. Voice focus never
        boosts a very short utterance, so noise is not lifted into a word."""
        short = (self._focus_enforce and voiced_ms is not None
                 and voiced_ms < self.cfg.VOICE_FOCUS_NO_GAIN_UNDER_MS)
        if self.cfg.STT_NORMALIZE_AUDIO and not short:
            audio_pcm = audio.normalize_for_stt(audio_pcm, self.cfg.STT_NORMALIZE_TARGET_RMS,
                                                self.cfg.STT_NORMALIZE_MAX_GAIN_DB)
        return audio.telephony_pcm_to_stt_wav(audio_pcm)

    async def _run_turn(self, turn: int, audio_pcm: Optional[bytes], injected: Optional[str], t1: float,
                        scripted: Optional[str] = None, transcript: Optional[tuple] = None,
                        stt_stream: Optional[STTStream] = None, t0: Optional[float] = None,
                        near_agent: bool = False, focus: Optional[vf.TurnAudio] = None,
                        early_stt: Optional[asyncio.Task] = None, eos: Optional[str] = None) -> None:
        with call_context(self.call_id):
            m = TurnMetrics(t1=t1, t0=t0, eos=eos)
            await self._set_state(CallStatus.processing.value)
            stream = None
            st = _TurnState(user_text=injected, record_user=False, scripted=scripted)
            if scripted is not None and not self._greeted and scripted == self.greeting_text():
                st.is_greeting = True
            # Open the TTS stream early to hide the handshake behind STT - unless the
            # pre-rendered greeting is about to play and no TTS is needed at all.
            tts_connect: Optional[asyncio.Task] = None
            if (not (st.is_greeting and has_greeting_audio(self.call_id)) and scripted not in self._line_audio
                    and not has_pause_markers(scripted)):  # a line with pauses is synthesized in parts
                tts_connect = self._open_tts()
            try:
                # ---------------- STT ----------------
                if transcript is not None:
                    result = {"text": transcript[0], "confidence": transcript[1]}
                    m.t2 = time.monotonic()
                elif audio_pcm is not None:
                    result = await self._transcribe(audio_pcm, stt_stream, focus.voiced_ms if focus else None,
                                                    early_stt)
                    stt_stream = early_stt = None
                    m.t2 = time.monotonic()
                    log.info("STT completed: %dms", _ms(m.t1, m.t2))
                if transcript is not None or audio_pcm is not None:
                    text = result["text"]
                    if not text:
                        log.info("STT returned no speech - ignoring")
                        self._after_noise()
                        return
                    sound = self._rules is not None and (  # the logs, and a tuned call's check-in
                        self._rules.is_sound(text)
                        or (self._sound_rules_on() and self._rules.sound_kind(text) is not None))  # "uh-huh"
                    if self.cfg.STT_DROP_NOISE_TEXT and is_noise_text(text) and not (sound and self._tuning is not None):
                        log.info("STT heard only non-word sounds - ignoring")
                        self._event("noise_ignored", {"turn": turn})
                        self._after_noise()
                        return
                    if self.cfg.ECHO_TEXT_FILTER and near_agent and self._is_agent_echo(text):
                        log.info("Agent's own voice came back (echo) - ignoring")
                        self._event("echo_ignored", {"turn": turn})
                        self._after_noise()
                        return
                    stored = text  # what the transcript keeps
                    resume = self._take_cut_rest(text)  # BARGE_EARLY_STOP
                    if self._low_confidence(result.get("confidence")):
                        log.info("Voice focus: STT confidence below %.2f -> %s", self.cfg.VOICE_FOCUS_MIN_STT_CONFIDENCE,
                                 "dropped" if self._focus_enforce else "would drop")
                        self._focus_event("low_confidence", focus)
                        if self._focus_enforce:
                            self._after_noise()
                            return
                    if self._rules is not None:
                        st.decision = "sound" if sound else "real_word"
                        log.info("Turn decision: classified as %s", st.decision)
                    # A "ம்" that stopped the agent early (BARGE_EARLY_STOP) is a backchannel: it goes on below instead.
                    # A sound right after a two-step identity opening's question ("ஆ", "ம்") is the customer's reply to
                    # it: the LLM gets it as their words, as on an untuned call - never "ask your last question again".
                    # TAMIL_SOUND_RULES answers it instead: never a yes, one short check (_answer_sound).
                    identity_reply = (self._identity_split is not None and self._identity_asked
                                      and self._last_assistant_line() == self.identity_question_text()
                                      and not self._sound_rules_on())
                    if sound and self._tuning is not None and self._agent_spoke and resume is None and not (
                            self._should_ask_identity(text) or self._should_reask_identity(text) or identity_reply):
                        await self._answer_sound(text, result.get("confidence"), st, m, tts_connect, turn)
                        return
                    if self._focus is not None and vf.is_lone_filler(text) and resume is None:
                        if not self._focus_enforce:
                            log.info("Voice focus: lone filler sound -> would drop (filler)")
                            self._focus_event("filler", focus)
                        else:
                            stored = f"[filler] {text}"
                            if self._should_ask_identity(text) or self._should_reask_identity(text):
                                pass  # only the cue for the scripted identity line, as for "Hello?"
                            elif self._filler_notes == 0 and self._waiting_on_question():
                                # Never an answer: the LLM is told so, once, and asks again (shorter).
                                self._filler_notes += 1
                                text = vf.FILLER_NOTE.format(text=text)
                                log.info("Voice focus: lone filler sound after a question -> asking it again once")
                            else:
                                log.info("Voice focus: lone filler sound -> dropped (filler)")
                                self._focus_event("filler", focus)
                                self._persist(lambda db, t=stored, c=result.get("confidence"): repo.add_transcript(
                                    db, self.call_id, "customer", t, confidence=c))
                                self._after_noise()
                                return
                    elif self._focus is not None:
                        self._filler_notes = 0  # a real answer
                    self._confirm_customer_speech()
                    self._checkin_streak = 0  # a real word
                    st.merged = bool(self._pending_user_text)  # the timing log
                    self._customer_texts.append(text)
                    log.info("Customer said: %s", text[:200])
                    self._persist(lambda db, t=stored, c=result.get("confidence"): repo.add_transcript(db, self.call_id, "customer", t, confidence=c))
                    st.user_text = f"{self._pending_user_text} {text}".strip()
                    st.record_user = True
                    self._pending_user_text = st.user_text  # cleared once a reply is delivered
                    if self.dnc_enforced and is_do_not_call(text):
                        self._do_not_call(st)  # any stage: highest priority, before every scripted line
                    elif not self._greeted and self._first_speech_mode and needs_script_at_opening(text):
                        # Do-not-call / "are you a bot?" before the greeting: the script answers it
                        # (safety rules keep priority) and the greeting is skipped.
                        log.info("First words need the script - greeting skipped")
                        self._opening_taken = self._greeted = True
                        self._event("greeting_skipped", {"reason": "script"})
                    elif not self._greeted:
                        # Customer spoke first ("Hello?"): answer with the fixed greeting.
                        st.scripted, st.is_greeting = self.greeting_text(), True
                        if self._first_speech_mode:
                            # Those words only start the greeting: not answered, not carried on.
                            self._opening_taken = True
                            self._greeting_trigger = "speech"
                            st.record_user = False
                            self._pending_user_text = ""
                    elif self._should_ask_identity(text):
                        st.scripted = self.identity_question_text()
                        self._identity_asked = True
                        if self._identity_split is not None:  # a pickup sound ("Hello", "ஆ"): never an answer
                            st.record_user, self._pending_user_text = False, ""
                    elif self._should_reask_identity(text):
                        st.scripted = self.identity_reask_text()
                        self._identity_reasked = True
                    elif (key := self._key_line(st.user_text)) is not None:
                        st.scripted = key
                    if resume is not None:  # only a "ம்" / "yes": go on from the next sentence
                        log.info("Backchannel after an early stop - going on from the next sentence")
                        self._event("resumed_after_backchannel", {"turn": turn})
                        st.scripted, st.record_user, self._pending_user_text = resume, False, ""
                    if self.cfg.RHYTHM_GAP and t0 is not None and not st.is_greeting:
                        m.gap_target = rs.reply_gap_ms(
                            len(vf.words(text)), self.cfg.RHYTHM_LONG_ANSWER_WORDS, self.cfg.RHYTHM_GAP_SHORT_MS,
                            self.cfg.RHYTHM_GAP_LONG_MS, self.cfg.RHYTHM_GAP_JITTER, self.cfg.RHYTHM_GAP_MIN_MS, self._rng)
                        st.hold_until = t0 + m.gap_target / 1000

                if self._tuning is not None and st.hold_until is None and not st.is_greeting:
                    st.hold_until = time.monotonic()  # no gap, but it never starts over the customer (_hold_for_gap)

                # ---------------- LLM -> TTS (streamed) ----------------
                cached = (take_greeting_audio(self.call_id, st.scripted, self.greeting_pace(), self.pauses)
                          if st.is_greeting and st.scripted else None)
                paused = split_pauses(st.scripted, self.pauses) if has_pause_markers(st.scripted) else []
                line_audio = self._line_audio.get(st.scripted) if st.scripted is not None and not cached else None
                m.source = "prerendered" if (cached or line_audio) else "scripted" if st.scripted is not None else "llm"
                if cached or line_audio:
                    log.info("Playing pre-rendered %s", "greeting" if cached else "line")
                    m.t5 = m.t6 = time.monotonic()
                    st.spoken.append(clean_spoken_text(st.scripted))
                    await self._play(cached or line_audio, st)
                elif len(paused) > 1:
                    await self._speak_with_pauses(st, m, paused)
                else:
                    if tts_connect is None:
                        tts_connect = self._open_tts()
                    if st.scripted is not None or not self.cfg.LLM_START_BEFORE_TTS:
                        stream = await tts_connect
                        if st.is_greeting and self.greeting_pace() is not None:
                            await stream.set_pace(self.greeting_pace())  # the greeting only
                    # Otherwise the LLM starts now; its first sentence waits for the connection.
                    await self._speak_streaming(st, m, tts_connect)
                    stream = tts_connect.result()
                if st.scripted is None:
                    m.t4 = m.t4 or time.monotonic()
                    log.info("LLM completed: %dms", _ms(m.t3, m.t4) or 0)
                # (an agent's own opening never had the flow's notice after it: unchanged)
                if st.is_greeting and not self.ctx.natural_lines and self.recording_notice_text() and not self._notice_spoken:
                    await self._speak_recording_notice(st)
                m.t_sound = st.first_sound
                self._commit_turn(st, interrupted=False)
                if self.cfg.FALLBACK_RESET_ON_ANY_REPLY and st.audio_started and not st.fallback:
                    self._fallback_streak = 0  # a reply got through (scripted lines too)
                if m.t6:
                    log.info("Total response latency: %dms", _ms(m.t1, m.t6))
                row: Dict[str, Any] = m.as_row()
                if self.cfg.LATENCY_DETAIL_METRICS:
                    row.update(m.detail_row())
                    self._latency_rows.append(dict(row))
                log.info(m.log_line(turn))
                self._log_turn_timing(turn, m, st)
                self._persist(lambda db, row=row: repo.add_latency_metric(db, self.call_id, turn, **row))
                await self._after_reply()
            except asyncio.CancelledError:
                if stream is None and tts_connect is not None and tts_connect.done() \
                        and not tts_connect.cancelled() and tts_connect.exception() is None:
                    stream = tts_connect.result()
                if stream is not None:
                    await stream.cancel()
                if st.audio_started:
                    self._commit_turn(st, interrupted=True)
                raise
            except (STTError, LLMError, TTSError) as exc:
                stage = "stt" if isinstance(exc, STTError) else "llm" if isinstance(exc, LLMError) else "tts"
                log.error("%s failed (%s): %s", stage.upper(), exc.kind, exc)
                self._event("pipeline_error", {"stage": stage, "kind": exc.kind, "turn": turn})
                if stage == "tts" and not st.audio_started and not self._closed:
                    await self._recover_tts_failure(st, m, turn)
                elif stage != "tts" and not st.audio_started:
                    await self._speak_fallback(st, f"{stage}_{exc.kind}")
                elif st.audio_started and self.cfg.PARTIAL_REPLY_COMMIT and not self._closed:
                    # Part of the reply already played: keep it (and the customer's words) in the history,
                    # so the next reply doesn't answer the same words again, and close it like any reply.
                    self._commit_turn(st, interrupted=True)
                    await self._after_reply()
            except Exception as exc:  # never kill the call on an unexpected bug
                log.exception("Unexpected pipeline error: %s", type(exc).__name__)
                self._event("pipeline_error", {"stage": "unknown", "kind": type(exc).__name__, "turn": turn})
            finally:
                if stt_stream is not None:  # STT never reached (turn cancelled / scripted)
                    await stt_stream.aclose()
                if early_stt is not None and not early_stt.done():
                    early_stt.cancel()
                if stream is None and tts_connect is not None:
                    tts_connect.cancel()
                    try:
                        s = await tts_connect
                        await s.aclose()
                    except BaseException:
                        pass
                elif stream is not None:
                    await stream.aclose()
                if not self.ai_busy_after_turn():
                    await self._set_state(CallStatus.listening.value)
                if st.audio_started or m.ack is not None:  # THINKING_ACK: never two replies in a row
                    self._ack_last_turn = m.ack is not None
                self._warm_up_tts()

    async def _answer_sound(self, text: str, confidence: Optional[float], st: _TurnState, m: TurnMetrics,
                            tts_connect: "asyncio.Task", turn: int) -> None:
        """A tuned call, the AI has finished and the customer made only a sound ("aaa", "ம்ம்", "a"): one fixed check-in
        line, never the LLM and never the pitch again. An agent that says its own lines (natural_lines) answers in its
        own words instead, told it was only a sound. Never two in a row: after that the AI stays quiet, and the
        existing silence handling takes over. The sound is kept in the transcript but not in the LLM's history."""
        self._turn_counts["sound"] += 1
        self._persist(lambda db, t=f"[filler] {text}", c=confidence: repo.add_transcript(
            db, self.call_id, "customer", t, confidence=c))
        plan = self._sound_plan(text)  # TAMIL_SOUND_RULES, else None: as before
        if self._checkin_streak and plan != "yes":  # a yes is an answer: never "staying quiet"
            self._turn_counts["quiet"] += 1
            log.info("Turn decision: sound right after a check-in - staying quiet")
            self._event("checkin_skipped", {"turn": turn})
            self._after_noise()
            return
        self._checkin_streak = 0 if plan == "yes" else self._checkin_streak + 1
        self._turn_counts["checkin"] += 1
        if plan is not None:
            await self._answer_sound_by_rule(plan, text, st, m, tts_connect, turn)
            return
        if self.ctx.natural_lines:
            st.user_text, st.record_user, st.decision, st.hold_until = (
                AGENT_SOUND_INSTRUCTION.format(sound=text), False, "sound_llm", time.monotonic())
            log.info("Turn decision: sound - the agent answers it in its own words")
            self._event("checkin_sent", {"turn": turn, "llm": True})
            m.source = "llm"
            await self._speak_streaming(st, m, tts_connect)
            self._commit_turn(st, interrupted=False)
            self._log_turn_timing(turn, m, st)
            await self._after_reply()
            return
        lines = self._tuning.rules.checkin_lines  # type: ignore[union-attr]
        line = lines[self._checkin_next % len(lines)]
        self._checkin_next += 1
        st.scripted, st.record_user, st.decision, st.hold_until = line, False, "checkin", time.monotonic()
        log.info("Turn decision: sound - check-in line sent")
        self._event("checkin_sent", {"turn": turn})
        line_audio = self._line_audio.get(line)
        m.source = "prerendered" if line_audio else "scripted"
        if line_audio:
            m.t5 = m.t6 = time.monotonic()
            st.spoken.append(clean_spoken_text(line))
            await self._play(line_audio, st)
        else:  # the pre-render hasn't finished or failed: TTS says it live
            await self._speak_streaming(st, m, tts_connect)
        self._commit_turn(st, interrupted=False)
        self._log_turn_timing(turn, m, st)
        await self._after_reply()

    async def _answer_sound_by_rule(self, plan: str, text: str, st: _TurnState, m: TurnMetrics,
                                    tts_connect: "asyncio.Task", turn: int) -> None:
        """TAMIL_SOUND_RULES: the agent answers the sound in its own words, told what it means here (SOUND_INSTRUCTIONS).
        The reply waits TAMIL_SOUND_HOLD_MS first: real words said meanwhile cancel it (_run_barge_check) and are
        answered together with the sound. A check or a nudge counts as the call's silence re-prompt, so silence after it
        gets the closing, never a second "can you hear me?"."""
        # A yes sound right after a yes/no question is an answer: no wait. Every other sound waits as before.
        hold = 0.0 if plan == "yes" else max(0, self.cfg.TAMIL_SOUND_HOLD_MS) / 1000
        st.user_text, st.record_user, st.decision = SOUND_INSTRUCTIONS[plan].format(sound=text), False, f"sound_{plan}"
        st.hold_until, st.sound_plan = time.monotonic() + hold, plan
        log.info("Turn decision: sound after %s - the agent answers it in its own words (hold %d ms)",
                 {"identity": "the identity question", "yes": "a yes/no question", "nudge": "a question",
                  "listening": "a statement"}[plan], hold * 1000)
        self._event("checkin_sent", {"turn": turn, "llm": True, "plan": plan})
        m.source = "llm"
        before = self._pending_user_text
        if hold:
            self._pending_user_text = f"{before} {text}".strip()  # joins the words that cancel this reply
        self._sound_hold = True
        try:
            await self._speak_streaming(st, m, tts_connect)
        finally:
            self._sound_hold = False
        self._pending_user_text = before
        self._commit_turn(st, interrupted=False)
        if plan in ("identity", "nudge"):
            self._silence_prompts = 1
        self._log_turn_timing(turn, m, st)
        await self._after_reply()

    def _repeats_question(self, st: _TurnState, sentence: str, asked: List[List[str]]) -> bool:
        """TAMIL_SOUND_RULES: a sentence of a sound's reply that asks the question again - any question the agent already
        asked ("இப்போ ... discuss பண்ணலாமா?" again), and after the identity question any question with the customer's
        name in it ("Sir, நான் Kumar, Sir-கிட்ட தான் பேசுறேனா?")."""
        if st.sound_plan is None or not sentence.rstrip(".… ").endswith("?"):
            return False
        if is_repeated_question(sentence, asked):
            return True
        name = vf.words(self.ctx.variables.get("customer_name") or "")
        return st.sound_plan == "identity" and bool(name) and all(w in vf.words(sentence) for w in name)

    def _log_turn_timing(self, turn: int, m: TurnMetrics, st: _TurnState) -> None:
        """One grep-able line per reply of a language with turn rules, tuned or not ("Current behavior" logs too), for
        comparing real calls. Numbers and decisions only: never the customer's words."""
        if self._rules is None:
            return
        sentences = turn_tuning.sentence_count(" ".join(st.spoken))
        if st.scripted is None:
            self._turn_counts["replies"] += 1
            self._turn_counts["sentences"] += sentences
        log.info("Turn timing %s: turn=%d preset=%s decision=%s eos=%s silence_wait=%s stt=%s llm_first=%s first_audio=%s "
                 "held=%d reply_delay=%s sentences=%d merged=%s source=%s", self.cfg.call_language, turn,
                 self._tuning.preset if self._tuning else "current", st.decision or "scripted", m.eos or "normal",
                 _ms(m.t0, m.t1), _ms(m.t1, m.t2), _ms(m.t3, m.t3_first_token), _ms(m.t5, m.t6), st.held_ms,
                 _ms(m.t0 if m.t0 is not None else m.t1, m.t6), sentences, "yes" if st.merged else "no", m.source)

    def _open_tts(self) -> "asyncio.Task":
        """The TTS connection for this reply: the one opened after the last reply (TTS_WARM_STREAM)
        while it is still open and young enough, else a new one as before."""
        warm, self._warm_tts = self._warm_tts, None
        if warm is not None:
            task, opened = warm
            fresh = time.monotonic() - opened <= self.cfg.TTS_WARM_MAX_AGE_SECONDS
            if fresh and (not task.done() or (not task.cancelled() and task.exception() is None
                                              and task.result().is_open())):
                return task
            self._spawn(self._discard_tts(task))
        return asyncio.create_task(self.tts.open_stream())

    def _warm_up_tts(self) -> None:
        if self.cfg.TTS_WARM_STREAM and not self._closed and self._warm_tts is None:
            self._warm_tts = (asyncio.create_task(self.tts.open_stream()), time.monotonic())

    @staticmethod
    async def _discard_tts(task: "asyncio.Task") -> None:
        if not task.done():
            task.cancel()
        try:
            stream = await task
            await stream.aclose()
        except BaseException:
            pass

    def _key_line(self, said: Optional[str]) -> Optional[str]:
        """KEY_LINES_SCRIPTED: the flow's introduction + permission line after a clear "yes" to the
        identity question, and its company introduction after a clear "yes" to that permission line.
        None = the AI replies as before."""
        if not self.cfg.KEY_LINES_SCRIPTED or not said:
            return None
        last = self._last_assistant_line()
        perm, intro = self.key_lines()
        if not last or not perm:
            return None
        spoken = [h["content"] for h in self.history if h["role"] == "assistant"]
        first = (self.ctx.first_message or "").strip()
        identity_asked = (
            rs.same_line(last, self.identity_question_text()) or rs.same_line(last, self.identity_reask_text())
            or ("customer_name" in first and first.endswith("?") and last.startswith(self.greeting_text())))
        if (identity_asked and rs.clear_yes(said, "identity")
                and not any(rs.same_line(clean_spoken_text(perm), s) for s in spoken)):
            line, which = perm, "permission"
        elif (intro and rs.same_line(last, clean_spoken_text(perm)) and rs.clear_yes(said, "permission")
              and not any(rs.same_line(clean_spoken_text(intro), s) for s in spoken)):
            line, which = intro, "introduction"
        else:
            return None
        log.info("Clear yes - the flow's %s line is spoken word for word", which)
        self._event("key_line", {"turn": self.turn_index, "line": which})
        return line

    def _do_not_call(self, st: _TurnState) -> None:
        """DNC_ENFORCE: the flow's do-not-call line word for word (without one, the AI's reply, which the
        safety rules make a short closing line), then the call ends whatever is said next. do_not_call
        (a locked outcome the classifier can't change) and Do-Not-Disturb are recorded now, not after the call."""
        log.info("Do-not-call request - backend enforced: closing line, then hang-up")
        self._event("do_not_call_detected", {"turn": self.turn_index})
        self._opening_taken = self._greeted = True
        self.end_call_requested = self._end_locked = True
        if self.ctx.dnc_line:
            st.scripted = self.ctx.dnc_line
        if not self._dnc_recorded:
            self._dnc_recorded = True
            self._persist(self._record_do_not_call)

    async def _record_do_not_call(self, db: AsyncSession) -> None:
        call = await repo.get_call(db, self.call_id)
        if call is None:
            return
        await repo.update_call(db, call, outcome=CallOutcome.do_not_call.value)
        await repo.set_contact_dnd(db, call.contact_id, True)
        log.info("Contact marked Do-Not-Call (during the call)")

    def ai_busy_after_turn(self) -> bool:
        return time.monotonic() < self._playback_until

    async def _speak_streaming(self, st: _TurnState, m: TurnMetrics, connect: "asyncio.Task") -> None:
        """`connect` is the TTS open_stream task; the LLM may already be running while it connects."""

        async def tts_stream():
            return await connect

        ack: Dict[str, Any] = {"task": None, "playing": False, "text": None}  # THINKING_ACK
        self._ack_state = ack

        async def thinking_ack(index: int, text: str, line_audio: bytes, long_answer: bool) -> None:
            """Play the acknowledgement when the AI is slow (no text after THINKING_ACK_AFTER_SECONDS),
            nothing has played for THINKING_ACK_DEAD_AIR_SECONDS since the customer stopped, or right
            away after a long answer - unless the reply already started or the customer is speaking."""
            slow_at = (m.t3 or time.monotonic()) + (0.0 if long_answer else self.cfg.THINKING_ACK_AFTER_SECONDS)
            dead = self.cfg.THINKING_ACK_DEAD_AIR_SECONDS
            dead_at = m.t0 + dead if dead > 0 and m.t0 is not None else float("inf")
            while True:
                now = time.monotonic()
                if st.audio_started or m.t6 is not None:
                    return
                if (now >= slow_at and m.t3_first_token is None) or now >= dead_at:
                    break
                if now >= slow_at and dead_at == float("inf"):
                    return  # the AI answered in time
                await asyncio.sleep(0.02)
            if self.endpointer.in_speech:
                return  # never over the customer
            ack["playing"], ack["text"], m.ack, m.t_ack = True, text, index + 1, time.monotonic()
            self._ack_last = index
            self._ack_until = time.monotonic() + audio.mulaw_duration_seconds(len(line_audio))
            self._playback_started = time.monotonic()  # the agent spoke: echo window, not a slow speaker
            log.info("Acknowledgement %d played (%s)", index + 1,
                     "long answer" if long_answer else "AI slow" if m.t3_first_token is None else "no audio yet")
            self._event("thinking_ack", {"turn": self.turn_index, "ack": index + 1})
            await self._play(line_audio)  # not part of the reply: never in the history, never a turn

        async def produce() -> None:
            # An agent call never cuts a first clause at a comma (an audible reset mid-sentence).
            first_clause = 20 if self.cfg.TTS_FIRST_CLAUSE and st.scripted is None and not self.agent_voice else 0
            chunker = SentenceChunker(first_clause_chars=first_clause)
            m.t3 = time.monotonic()
            # REPEAT_QUESTION_GUARD: questions the agent already asked in this call.
            asked = asked_questions([h["content"] for h in self.history if h["role"] == "assistant"])
            held_back: List[str] = []  # a tuned call: sentences past the reply's limit
            carry: List[str] = []  # TTS_SKIP_LETTERLESS: a digits-only piece, said with the next sentence

            async def push(sentence: str) -> None:
                sentence, end = extract_end_call(sentence)
                if end:
                    self.end_call_requested = True
                sentence = clean_spoken_text(sentence)
                if self.agent_voice:
                    sentence = calm_spoken_text(sentence)
                if self.cfg.TTS_SKIP_LETTERLESS:
                    sentence = speakable_piece(sentence, carry)  # "" for a lone "...": as if the marker came alone
                if end and not sentence and held_back:
                    sentence = held_back[-1]  # the marker came alone: what it followed is the goodbye, so that is said
                if not sentence:
                    return
                if (self._tuning is not None and not self.ctx.agent_only and st.scripted is None and not end
                        and not self._tuning.speaks(st.spoken, sentence)):
                    held_back.append(sentence)  # enough said: the rest is read for the marker, never spoken or remembered
                    return
                if st.scripted is None and self._repeats_question(st, sentence, asked + asked_questions(st.spoken)):
                    log.info("Sound reply: skipped the question asked again")
                    self._event("repeat_question_skipped", {"turn": self.turn_index, "sound": st.sound_plan})
                    return
                if (st.scripted is None and self.cfg.REPEAT_QUESTION_GUARD and st.spoken
                        and is_repeated_question(sentence, asked + asked_questions(st.spoken))):
                    # Something was already said in this reply; don't tack on a question asked before.
                    log.info("Skipped a question already asked in this call")
                    self._event("repeat_question_skipped", {"turn": self.turn_index})
                    return
                if st.scripted is None and not st.spoken and ack["text"]:
                    sentence = rs.strip_leading(sentence, ack["text"])  # "சரிங்க sir" was just said
                    if self.cfg.TTS_SKIP_LETTERLESS:
                        sentence = speakable_piece(sentence, carry)  # e.g. the "…" left after the words
                    if not sentence:
                        return
                first = m.t5 is None
                if first:
                    m.t_text = time.monotonic()
                    waited = time.monotonic()
                    stream = await tts_stream()
                    m.tts_wait = time.monotonic() - waited
                    m.t5 = time.monotonic()
                else:
                    stream = await tts_stream()
                st.spoken.append(sentence)
                await stream.send_text(sentence)
                if first and (self.cfg.TTS_FLUSH_FIRST_SENTENCE or self.agent_voice):
                    # Speak it now, even if shorter than Sarvam's buffer (an agent call's longer chunks start
                    # after the first sentence, so its first audio is not later than before).
                    await stream.flush()

            if st.scripted is not None:
                m.t3 = None  # fixed text, no LLM involved
                for sentence in chunker.feed(st.scripted + " ") + chunker.flush():
                    await push(sentence)
            else:
                said = len(vf.words(st.user_text or ""))
                if self.cfg.THINKING_ACK and not self._ack_last_turn and not st.is_greeting and said > 1:
                    lines = self.ack_lines()
                    index = rs.next_ack([i for i, x in enumerate(lines) if x in self._line_audio], self._ack_last)
                    if index is not None:
                        long_answer = (self.cfg.THINKING_ACK_AFTER_LONG_ANSWER
                                       and said >= self.cfg.RHYTHM_LONG_ANSWER_WORDS)
                        ack["task"] = asyncio.create_task(
                            thinking_ack(index, lines[index], self._line_audio[lines[index]], long_answer))
                info: Dict[str, Any] = {}
                TURN_INFO.set(info)  # this task only: which model answered
                if self._tuning is not None:
                    MAX_REPLY_TOKENS.set(self._tuning.rules.max_reply_tokens)  # this task only: this call's replies
                guard = self.cfg.REPLY_GUARD == "log"
                raw_parts: List[str] = []  # REPLY_GUARD: the model's text as sent, only read afterwards
                # A tuned call's short-reply reminder goes with this request only: the history keeps the customer's words.
                user_text = st.user_text
                if self._tuning is not None and user_text and not self.ctx.agent_only:  # TAMIL_AGENT_ONLY: no length rule
                    user_text += self._tuning.rules.reply_reminder
                try:
                    async for delta in self.providers.llm.stream_response(
                        self.ctx.agent_prompt, self.history, user_text, self.turn_variables()
                    ):
                        if guard:
                            raw_parts.append(delta)
                        if m.t3_first_token is None:
                            m.t3_first_token = time.monotonic()
                            log.info("LLM first token: %dms", _ms(m.t3, m.t3_first_token) or 0)
                        for sentence in chunker.feed(delta):
                            await push(sentence)
                    for sentence in chunker.flush():
                        await push(sentence)
                    m.t4 = time.monotonic()
                finally:
                    m.model, m.failover = info.get("model"), bool(info.get("failover"))
                if guard:
                    self._log_reply_issues("".join(raw_parts))
                if st.spoken:  # variety: the same opening word as the last AI reply is logged
                    words = vf.words(st.spoken[0])
                    opening = words[0] if words else None
                    m.same_opening = opening is not None and opening == self._last_opening
                    self._last_opening = opening
            if carry:  # TTS_SKIP_LETTERLESS: no sentence came after it
                log.info("Skipped a digits-only piece at the end of the reply (%d chars)", len(carry[0]))
            if not st.spoken and st.sound_plan is not None and self._tuning is not None:
                # TAMIL_SOUND_RULES: all of it was the question again - one short check instead, never the question.
                log.info("Sound reply had only the question again - saying the short check line")
                await push(self._tuning.rules.sound.check_line)  # type: ignore[union-attr]
            if not st.spoken:
                log.warning("LLM returned no speakable text - using fallback")
                st.fallback = True
                text, close = self._next_fallback_line("llm_empty")
                if close:
                    self.end_call_requested = True
                await push(text)
            elif st.scripted is None:
                self._fallback_streak = 0  # a real reply got through
            await (await tts_stream()).end_input()

        async def consume() -> None:
            stream = await tts_stream()
            async for chunk in stream.audio():
                if m.t6 is None:
                    m.t6 = time.monotonic()
                    log.info("TTS first audio: %dms", _ms(m.t5, m.t6) or 0)
                    if ack["task"] is not None and ack["playing"]:
                        await asyncio.gather(ack["task"], return_exceptions=True)  # the reply follows it
                    elif ack["task"] is not None:
                        ack["task"].cancel()  # the real reply is ready: no acknowledgement
                await self._play(chunk, st)
                if m.t7 is None:
                    m.t7 = time.monotonic()

        producer, consumer = asyncio.create_task(produce()), asyncio.create_task(consume())
        try:
            done, _ = await asyncio.wait({producer, consumer}, return_when=asyncio.FIRST_EXCEPTION)
            for t in done:
                if t.exception():
                    raise t.exception()  # type: ignore[misc]
            await asyncio.gather(producer, consumer)
        finally:
            for t in (producer, consumer, ack["task"]):
                if t is not None and not t.done():
                    t.cancel()
                    try:
                        await t
                    except BaseException:
                        pass
            self._ack_state = None

    async def _speak_with_pauses(self, st: _TurnState, m: TurnMetrics, parts: List[Tuple[str, int, int]]) -> None:
        """A system line with pause markers: its parts are synthesized in parallel (same voice and
        speed) and queued as part, silence, part. The silence is ordinary audio for Plivo, so
        barge-in clears it like speech, and the silence timers start after the whole line."""
        pace = self.greeting_pace() if st.is_greeting else None
        jobs = [asyncio.create_task(self.tts.synthesize(p) if pace is None else self.tts.synthesize(p, pace=pace))
                for p, _, _ in parts]
        try:
            m.t5 = time.monotonic()
            for (text, requested, inserted), job in zip(parts, jobs):
                mulaw = await job
                if m.t6 is None:
                    m.t6 = time.monotonic()
                    log.info("TTS first audio: %dms", _ms(m.t5, m.t6) or 0)
                st.spoken.append(text)
                await self._play(mulaw, st)
                if inserted:
                    await self._play(silence_mulaw(inserted), st)
                    log.info("Pause inserted: requested %d ms, actual %d ms", requested, inserted)
                    self._event("pause_inserted", {"turn": self.turn_index, "requested_ms": requested,
                                                   "actual_ms": inserted})
        finally:
            for job in jobs:
                if not job.done():
                    job.cancel()

    async def _play(self, mulaw: bytes, st: Optional[_TurnState] = None) -> None:
        if st is not None and not st.audio_started and st.hold_until is not None:
            held = time.monotonic()
            await self._hold_for_gap(st.hold_until)  # RHYTHM_GAP, and a tuned call's reply
            st.held_ms = int((time.monotonic() - held) * 1000)
        if st is not None and not self._agent_spoke:
            self._opening_turn = st  # the agent's first line of the call (_opening_playing)
        self._agent_spoke = True
        if st is not None and not st.audio_started:
            st.audio_started = True
            st.first_sound = time.monotonic()
            self._speaking_turn = st
            self._playback_started = time.monotonic()
            if st.is_greeting:
                self._greeted = True
                self._log_greeting_start()
            await self._set_state(CallStatus.speaking.value)
        for piece in audio.chunk_bytes(mulaw, self.SEND_CHUNK_BYTES):
            await self.sender.send_audio(piece)
            if self.recorder is not None:
                self.recorder.add_agent(piece)
            self._audio_since_clear = True
            self._playback_done.clear()
            now = time.monotonic()
            self._playback_until = max(self._playback_until, now) + audio.mulaw_duration_seconds(len(piece))
            self._agent_audio_end = self._playback_until  # estimate; the checkpoint gives the real end
            if st is not None:
                st.audio_ms += audio.mulaw_duration_seconds(len(piece)) * 1000

    def _commit_turn(self, st: _TurnState, interrupted: bool) -> None:
        heard = st.spoken[:st.heard] if interrupted and st.heard is not None else st.spoken  # BARGE_EARLY_STOP
        reply = " ".join(heard).strip()
        if st.record_user and st.user_text:
            self.history.append({"role": "user", "content": st.user_text})
            self._pending_user_text = ""
            self._bg(self.store.append_history(self.call_id, "user", st.user_text))
        if reply:
            content = reply + (" ..." if interrupted else "")
            st.committed = content
            self.history.append({"role": "assistant", "content": content})
            self._bg(self.store.append_history(self.call_id, "assistant", content))
            self._persist(lambda db: repo.add_transcript(db, self.call_id, "agent", reply, interrupted=interrupted))
            log.info("Agent said%s: %s", " (interrupted)" if interrupted else "", reply[:200])

    def _bg(self, coro: Awaitable[None]) -> None:
        asyncio.ensure_future(coro)

    async def _after_reply(self) -> None:
        if not self._audio_since_clear:
            return
        self._checkpoint = f"turn-{self.turn_index}"
        await self.sender.checkpoint(self._checkpoint)
        if self.end_call_requested and not self._hangup_task:
            self._hangup_task = asyncio.create_task(self._hangup_after_playback())

    async def _recover_tts_failure(self, st: _TurnState, m: TurnMetrics, turn: int) -> None:
        """The live TTS stream failed before any audio played (e.g. Sarvam TTS timed out).
        Say the same reply through one-shot synthesis instead of leaving the customer in
        silence; if the reply was cut off mid-generation, generate it again first."""
        try:
            if st.scripted is not None:
                text = clean_spoken_text(st.scripted)
            elif m.t4 is not None and st.spoken:  # LLM had finished - reuse its full reply
                text = " ".join(st.spoken)
            else:
                raw = await asyncio.wait_for(
                    self.providers.llm.generate_response(self.ctx.agent_prompt, self.history, st.user_text,
                                                         self.turn_variables()),
                    timeout=10,
                )
                raw, end = extract_end_call(raw)
                if end:
                    self.end_call_requested = True
                text = clean_spoken_text(raw)
            if not text:
                raise ValueError("no reply text")
            pace = self.greeting_pace() if st.is_greeting else None
            mulaw = await asyncio.wait_for(
                self.tts.synthesize(text) if pace is None else self.tts.synthesize(text, pace=pace), timeout=10)
            st.spoken = [text]
            await self._play(mulaw, st)
            self._commit_turn(st, interrupted=False)
            if self.cfg.FALLBACK_RESET_ON_ANY_REPLY and not st.fallback:
                self._fallback_streak = 0
            self._event("tts_recovered", {"turn": turn})
            log.info("Recovered from TTS failure with one-shot synthesis")
            await self._after_reply()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.error("TTS recovery failed (%s) - using fallback line", type(exc).__name__)
            await self._speak_fallback(st, "tts_recovery_failed")

    def _log_reply_issues(self, raw: str) -> None:
        """REPLY_GUARD=log: the names of the rules this AI reply broke (never its text). Nothing is changed:
        the reply was already spoken as the model wrote it."""
        try:
            issues = reply_issues(raw, self.cfg.CALL_LANGUAGE)
        except Exception as exc:  # a check must never affect the call
            log.warning("Reply guard check failed (%s)", type(exc).__name__)
            return
        if issues:
            log.warning("Reply guard: %s", ", ".join(issues))
            self._event("reply_guard", {"turn": self.turn_index, "issues": issues})

    def _next_fallback_line(self, reason: str) -> Tuple[str, bool]:
        """The "couldn't hear you" line once; a second one in a row closes the call politely
        instead (script "UNCLEAR AUDIO": only one clarification attempt). Returns (text, close)."""
        self._fallback_streak += 1
        close = self._fallback_streak > 1
        log.warning("Fallback line spoken (reason=%s, in a row=%d)%s", reason, self._fallback_streak,
                    " - closing the call" if close else "")
        self._event("fallback_line", {"turn": self.turn_index, "reason": reason, "close": close})
        if self.ctx.agent_only:
            if not reason.startswith("stt"):  # the AI itself failed, not the customer's audio: never "didn't hear"
                if close:  # a second failure in a row: the agent's failure close, then the call ends
                    return self.ctx.failure_close or tao.line_defaults(self.cfg.CALL_LANGUAGE)["failure_close"], True
                return tao.llm_retry_line(self.cfg.CALL_LANGUAGE), False  # once, as today: asked before closing
            if not close:
                return self.ctx.unheard_line or tao.line_defaults(self.cfg.CALL_LANGUAGE)["unheard"], False
        if close:
            return self.ctx.silence_closing or silence_closing(self.cfg.CALL_LANGUAGE), True
        return fallback_reply(self.cfg.CALL_LANGUAGE), False

    async def _speak_fallback(self, st: _TurnState, reason: str) -> None:
        text, close = self._next_fallback_line(reason)
        if self.ctx.natural_lines and not self.ctx.agent_only and reason.startswith("stt"):
            # An agent that says its own lines asks again (or says goodbye) in its own words: the customer's words were
            # lost (speech recognition failed), the LLM still works. The fixed line only if that fails too.
            text = await self._agent_line(AGENT_UNHEARD_CLOSE_INSTRUCTION if close else AGENT_UNHEARD_INSTRUCTION) or text
        try:
            pcm = self._line_audio.get(text) or await synthesize_line(self.tts, text, self.pauses)
            st.is_greeting = False
            st.spoken = [clean_spoken_text(text)]
            await self._play(pcm, st)
            # Recorded like any reply, so the LLM knows it already asked once and the
            # customer's words are kept in history instead of piling up unanswered.
            self._commit_turn(st, interrupted=False)
            if close:
                self.end_call_requested = True
            await self._after_reply()
        except Exception as exc:
            log.error("Fallback speech failed: %s", type(exc).__name__)

    AGENT_LINE_TIMEOUT_SECONDS = 6.0

    async def _agent_line(self, instruction: str) -> Optional[str]:
        """One line the agent's LLM says for a moment of the call (a one-off instruction, never stored as the
        customer's words), or None when it can't (error, timeout, nothing speakable, an end-of-call marker)."""
        try:
            raw = await asyncio.wait_for(self.providers.llm.generate_response(
                self.ctx.agent_prompt, self.history, instruction, self.turn_variables()), self.AGENT_LINE_TIMEOUT_SECONDS)
        except Exception as exc:  # the fixed line is said instead
            log.warning("Agent line not written (%s) - saying the fixed line", type(exc).__name__)
            return None
        text = clean_spoken_text(extract_end_call(raw)[0])
        if self.agent_voice:
            text = calm_spoken_text(text)
        return text or None

    async def _hangup_after_playback(self) -> None:
        with call_context(self.call_id):
            remaining = max(0.0, self._playback_until - time.monotonic())
            try:
                await asyncio.wait_for(self._playback_done.wait(), timeout=remaining + 3.0)
            except asyncio.TimeoutError:
                pass
            await asyncio.sleep(0.4)  # let the last syllable reach the handset
            log.info("Agent ended the conversation - hanging up")
            self._event("agent_hangup")
            if self.ctx.provider_call_id:
                await self.providers.telephony(self.ctx.telephony_provider).hangup(self.ctx.provider_call_id)


# ===========================================================================
# Finalisation
# ===========================================================================
OUTCOME_TIMEOUT_SECONDS = 15.0
OUTCOME_RETRY_DELAY_SECONDS = 2.0


async def classify_outcome(llm: LLMProvider, transcript: str, learn_business: bool = False) -> Optional[str]:
    """Raw classifier reply, or None. Runs after the call has ended (detached teardown),
    so the one retry on a transient failure never delays the live conversation."""
    system = outcome_system(learn_business=learn_business)
    for attempt in range(2):
        try:
            return await asyncio.wait_for(llm.complete_raw(system, transcript), timeout=OUTCOME_TIMEOUT_SECONDS)
        except Exception as exc:
            kind = exc.kind if isinstance(exc, LLMError) else "timeout" if isinstance(exc, asyncio.TimeoutError) else "unknown"
            retryable = kind in LLMProvider.RETRYABLE
            if attempt == 0 and retryable:
                log.warning("Outcome classification failed (%s: %s) - retrying once", type(exc).__name__, kind)
                await asyncio.sleep(OUTCOME_RETRY_DELAY_SECONDS)
                continue
            log.warning("Outcome classification failed: %s (%s)", type(exc).__name__, kind)
            return None
    return None


# Outcomes where what was said is not the customer talking about their own business, or where they want nothing more.
_NO_LEARNED_BUSINESS = (CallOutcome.wrong_person.value, CallOutcome.voicemail.value, CallOutcome.do_not_call.value)

# finalize_conversation's reason for an answered call that never had a media session (settle_unfinalized_call).
NO_MEDIA_SESSION = "no_media_session"


def silent_call_result(transcripts: Sequence[Any], events: Sequence[Any], reason: str) -> Tuple[str, str]:
    """(outcome, summary) of an answered call where the customer said nothing, so the classifier has nothing to read:
      voice_error   the customer heard no AI voice: the media session never started, or the AI's text-to-speech failed
                    before it said a line
      hung_up_early the customer hung up before the AI spoke, or after hearing it without saying anything
      completed     the AI said its lines and ended the call itself (silence closing), as before
    Every such call gets one of these and a one-line summary, so no answered call reaches Dispatch without a result."""
    if reason == NO_MEDIA_SESSION:
        return (CallOutcome.voice_error.value,
                "The call was answered, but the AI's audio never started, so the customer heard nothing.")
    agent_spoke = any(t.speaker == "agent" for t in transcripts)
    kinds = [e.event_type for e in events]
    tts_failed = any(e.event_type == "pipeline_error" and (e.payload or {}).get("stage") == "tts" for e in events)
    if not agent_spoke and tts_failed:
        return (CallOutcome.voice_error.value,
                "The AI's voice failed (text-to-speech error), so the customer heard nothing before the call ended.")
    if not agent_spoke:
        return CallOutcome.hung_up_early.value, "The customer hung up before the AI spoke."
    if "agent_hangup" in kinds:
        return CallOutcome.completed.value, "The customer didn't say anything; the AI ended the call."
    return CallOutcome.hung_up_early.value, "The customer hung up without saying anything."


async def finalize_conversation(call_id: str, llm: LLMProvider, reason: str) -> None:
    """Classify the outcome and close out the call record. Idempotent."""
    with call_context(call_id):
        async with session_factory()() as db:
            call = await repo.get_call(db, call_id)
            if call is None:
                return
            transcripts = await repo.list_transcripts(db, call_id)
            outcome, summary, reached, learned = None, None, None, None
            # A call that uses the contact's business and had none on file: what the customer said goes back to Dispatch.
            variables = call.variables or {}
            learn_business = (variables.get("flow_contact_business") == "true"
                              and not known_business(variables.get("customer_business")))
            if any(t.speaker == "customer" for t in transcripts):
                text = "\n".join(f"{'Customer' if t.speaker == 'customer' else 'Agent'}: {t.text}" for t in transcripts)
                raw = await classify_outcome(llm, text[:12000], learn_business=learn_business)
                if raw is None:
                    outcome = CallOutcome.unknown.value
                else:
                    outcome, summary = parse_outcome(raw)
                    reached = parse_reached(raw)
                    learned = parse_customer_business(raw) if learn_business else None
            await db.refresh(call)  # pick up outcomes set meanwhile (e.g. voicemail webhook)
            fields: Dict[str, Any] = {}
            if call.outcome in LOCKED_OUTCOMES:
                outcome = call.outcome  # hard signal wins over the transcript classifier
            elif outcome and (call.outcome in (None, "completed", "unknown") or outcome != "unknown"):
                fields["outcome"] = outcome
            elif not outcome and not call.outcome and (call.answered_at is not None or reason == NO_MEDIA_SESSION):
                # Answered, the customer never spoke: why, in the outcome and a summary (never a blank result).
                outcome, summary = silent_call_result(transcripts, await repo.list_events(db, call_id), reason)
                fields["outcome"] = outcome
            if summary:
                fields["summary"] = summary
            if learned and outcome not in _NO_LEARNED_BUSINESS:
                fields["variables"] = {**(call.variables or {}), "learned_business": learned}
            if fields:
                await repo.update_call(db, call, **fields)
            if outcome == CallOutcome.do_not_call.value:
                await repo.set_contact_dnd(db, call.contact_id, True)
                log.info("Contact marked Do-Not-Call")
            elif outcome == CallOutcome.callback_requested.value:
                await repo.add_followup(db, call.contact_id, call.id, f"Callback requested. {summary or ''}".strip())
            elif outcome == CallOutcome.interested.value and default_settings.TEAM_FOLLOWUP_ENABLED:
                await repo.add_followup(db, call.contact_id, call.id, f"Interested lead. {summary or ''}".strip())
            await repo.add_event(db, call_id, "conversation_finalized", {"reason": reason, "outcome": outcome, "reached": reached})
            # If Plivo's hangup webhook hasn't arrived yet, mark the call completed now;
            # the webhook will still fill in duration / hangup cause.
            if call.answered_at is not None and CallStatus(call.status) not in FINAL_CALL_STATUSES:
                await transition(db, call, CallStatus.completed, {"reason": reason},
                                 ended_at=call.ended_at or utcnow(), outcome=call.outcome or CallOutcome.completed.value)
            log.info("Call finalized (outcome=%s)", call.outcome)
            status_callback.notify(call, "finalized", transcripts)


async def load_call_context(call_id: str) -> Optional[CallContextData]:
    async with session_factory()() as db:
        call = await repo.get_call(db, call_id)
        if call is None:
            return None
        variables = dict(call.variables or {})
        flow_lines = {key: render_first_message(variables[f"flow_silence_{key}"], variables) or None
                      for key in ("reprompt", "closing") if variables.get(f"flow_silence_{key}")}
        natural = variables.get("flow_natural_lines") == "true"
        fixed_greeting = variables.get(FIXED_GREETING_VARIABLE) == "true"  # AGENT_FIXED_GREETING
        agent_only = variables.get(tao.VARIABLE) == "true"  # the agent's own prompt, saved on the call
        return CallContextData(
            call_id=call.id,
            agent_prompt=(variables.get(tao.PROMPT_VARIABLE) or call.agent.system_prompt) if agent_only
            else call.agent.system_prompt,
            agent_only=agent_only,
            unheard_line=variables.get(tao.UNHEARD_VARIABLE) or None if agent_only else None,
            failure_close=variables.get(tao.FAILURE_CLOSE_VARIABLE) or None if agent_only else None,
            first_message=None if natural and not fixed_greeting else call.agent.first_message,
            natural_lines=natural,
            variables=variables,
            voice_id=call.voice_id or call.agent.voice_id,
            provider_call_id=call.provider_call_id,
            contact_id=call.contact_id,
            telephony_provider=call.telephony_provider or "plivo",
            silence_reprompt=flow_lines.get("reprompt"),
            silence_closing=flow_lines.get("closing"),
            recording_notice=render_first_message(variables["flow_recording_notice"], variables) or None
            if variables.get("flow_recording_notice") else None,
            identity_question=variables.get("flow_identity_question") or None,
            identity_reask=variables.get("flow_identity_reask") or None,
            answered_at=call.answered_at,
            key_permission=render_first_message(variables["flow_key_permission"], variables) or None
            if variables.get("flow_key_permission") else None,
            key_intro=render_first_message(variables["flow_key_intro"], variables) or None
            if variables.get("flow_key_intro") else None,
            dnc_line=render_first_message(variables["flow_dnc_line"], variables) or None
            if variables.get("flow_dnc_line") else None,
            dnc_forced=variables.get("flow_dnc_force") == "true",
        )
