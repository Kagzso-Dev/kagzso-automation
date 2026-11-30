"""Per-language turn-taking and reply tuning (Dispatch: Settings → Voice response tuning).

Tamil only today. A call in any language without an entry in LANGUAGE_RULES never reaches this logic: for_session
hands back the very Settings object it was given, so the call runs on exactly the values it always had. Adding a
language = one LanguageRules entry here, plus its code in VOICE_TUNING_LANGUAGES (packages/shared/src/aiCallVoiceTuning.ts).

With tuning a call:
  - replies quickly after a clearly finished sentence, waits longer after an unfinished one, and never waits past the cap
  - never starts a reply over the customer: a reply that is ready waits until they stop, and new words join the same turn
  - answers a lone sound ("aaa", "ம்ம்", "a") with one fixed check-in line instead of the LLM; an Autonomous AI Agent
    says it in its own words instead (call_service.AGENT_SOUND_INSTRUCTION), as it does its silence lines
  - keeps replies short (a prompt line, a lower token cap and a spoken limit that always keeps the reply's question)
The "Current behavior" preset sends no tuning at all, so it is an exact rollback. Timing logs stay on for the language.
"""
from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass
from typing import Any, FrozenSet, List, Mapping, Optional, Tuple

from app.core.config import Settings
from app.core.logging import get_logger
from app.services import voice_focus as vf

log = get_logger("turn_tuning")

VARIABLE = "flow_voice_tuning"  # on the call's variables: the tuning Dispatch sent, as JSON
COMPLETE, NORMAL, TRAILING = "complete", "normal", "trailing"  # how finished the customer's words sound

# ------------------------------------------------------------------ Tamil
# NEEDS NATIVE-SPEAKER REVIEW before relying on them. These lists decide when the AI speaks, so they are kept here,
# small and easy to edit: add or remove a word and nothing else has to change.

# A sound on its own, not an answer. voice_focus.LONE_FILLERS is the main list; only what it lacks goes here.
# A held sound ("aaaa", "ஆஆஆ", "ம்ம்ம்ம்") and any single letter already count, so they need no entry.
TAMIL_EXTRA_SOUNDS = frozenset({
    "ஓஹோ", "ஓஹ்", "ஆஹா", "ஆஹ்", "அஹ்", "ஹா", "ஹ", "aha", "oho",
})
# One or two characters that ARE words: everything else that short counts as a sound.
TAMIL_SHORT_REAL_WORDS = frozenset({"ok", "no", "ya", "hi", "வா", "போ", "நீ", "தா", "யா"})
# Answers that are complete on their own: the AI may reply quickly (up to four of these in a row).
TAMIL_SHORT_ANSWERS = frozenset({
    "ஆமா", "ஆமாம்", "ஆமாங்க", "ஆம்", "சரி", "சரிங்க", "ஓகே", "ok", "okay", "yes", "no", "yeah", "ya",
    "இல்ல", "இல்லை", "இல்லைங்க", "இல்லங்க", "வேண்டாம்", "வேணாம்", "வேண்டாங்க", "வேணாங்க", "வேணும்", "வேண்டும்", "போதும்",
    "சொல்லுங்க", "ஹலோ", "hello", "thanks", "நன்றி", "sir", "madam", "சார்", "மேடம்",
})
# The sentence so far ends on one of these words: the customer is not done, so the AI waits the extra time.
TAMIL_UNFINISHED_WORDS = frozenset({
    # joining words
    "ஆனா", "ஆனால்", "அப்புறம்", "அதனால", "அதனால்", "அதாவது", "என்னன்னா", "ஏன்னா", "மற்றும்", "பிறகு", "அப்போ", "அப்ப", "வந்து", "சோ",
    # words that open what comes next
    "ஒரு", "இந்த", "அந்த", "என்", "என்னோட", "எங்க", "உங்க", "நம்ம", "நான்", "நாங்க", "நீங்க", "அவங்க", "இவங்க",
    # endings said as a word after an English word ("hotel-ல"), and words that need the rest of the sentence
    "ல", "ல்", "க்கு", "கு", "ஓட", "ஐ", "கிட்ட", "பத்தி", "மாதிரி", "கூட", "வரைக்கும்",
    "எனக்கு", "உங்களுக்கு", "எங்களுக்கு", "நமக்கு", "அவங்களுக்கு", "ரொம்ப", "கொஞ்சம்", "நிறைய", "இன்னும்", "வேற",
    # English, on a code-mixed call
    "and", "but", "so", "or", "because", "then", "the", "a", "an", "to", "of", "my", "our", "is", "are", "with", "like",
    "if", "that", "which", "for", "in", "on",
})
TAMIL_UNFINISHED_ENDINGS = ("ன்னா", "னா", "ந்தா", "ந்து", "ட்டு", "ல்", "ல", "ோட", "ோடு")
# The sentence so far ends like a finished one (verb forms, question words): the AI replies quickly.
TAMIL_FINISHED_WORDS = frozenset({
    "இருக்கு", "இருக்கா", "இருக்கும்", "இல்ல", "இல்லை", "இல்லையா", "வேணும்", "வேண்டும்", "முடியும்", "தெரியும்", "போதும்",
    "ஆகும்", "புரியும்", "யாரு", "யார்", "என்ன", "என்னது", "எது", "எப்படி", "எவ்வளவு", "எத்தனை", "எதுக்கு", "ஏன்", "எப்போ", "எங்கே",
    "okay", "ok", "thanks", "sir", "madam",
})
TAMIL_FINISHED_ENDINGS = ("ேன்", "ோம்", "ங்க", "ாம்", "ச்சு", "குது", "ுமா", "ாது", "யல", "க்கல", "ரல")
# The one fixed line said after a lone sound, in turn. Pre-rendered when the call starts, so it plays at once.
TAMIL_CHECKIN_LINES = ("இது ஓகே வா?", "இதுல உங்களுக்கு interest இருக்கா?")
TAMIL_REPLY_RULE = (
    "\n- Reply length: your whole reply is at most two short sentences, about 20 words in all, even when you explain "
    "something. Say one thing, then stop and let the customer speak."
)
# The model all but ignored the line above (real Tamil replies: 3.0 sentences with or without it). Right beside the
# customer's words it listens better (2.5), and the spoken limit below makes sure of the rest.
TAMIL_REPLY_REMINDER = (
    "\n\n(System reminder, not said by the customer: reply in at most two short sentences, about 20 words in all, then stop.)"
)
TAMIL_MAX_REPLY_SENTENCES = 2  # spoken; a one- or two-word acknowledgement ("புரியுது sir.") doesn't use one up
# A safety net above a normal reply, not what shortens it: a reply that reached the cap would stop mid-sentence.
TAMIL_MAX_REPLY_TOKENS = 260

# ------------------------------------------------------------------ Tamil: what a lone sound means (TAMIL_SOUND_RULES)
# Reviewed by a native speaker 2026-11-30. A reply is a sound only when every word of it is one; any real word in it
# ("ம் சரி", "ஆ ஆமா", "நான் தான்", "yes") makes it real words, for the LLM as before.
# "ஆ" on its own: a yes after a yes/no question. False moves it to neutral, nothing else changes.
TAMIL_AA_SOUNDS = frozenset({"ஆ", "ஆஆ"})
TAMIL_AA_IS_YES = True
# Yes after a yes/no question ("mm-hmm", "uh-huh" are written here without the hyphen).
TAMIL_YES_SOUNDS = frozenset({"ம்", "ம்ம்", "ம", "உம்", "உம்ம்", "mm", "mhm", "mmhmm", "uhhuh"})
# Still thinking. Also any "ம்" held three times or more ("ம்ம்ம்ம்"), and held hums ("ஹ்ம்ம்ம்", "hmmmm").
TAMIL_THINKING_SOUNDS = frozenset({"ம்ம்ம்", "ஹ்ம்", "ஹ்ம்ம்", "ஹ்ம்ம்ம்", "ஹம்", "ஹம்ம்", "hm", "hmm", "hmmm", "mmm"})
TAMIL_THINKING_PATTERNS = (r"(ம்){3,}", r"ஹ்(ம்)+", r"ஹம்(ம்)*", r"m{3,}", r"h+m+")
# Neutral: every other sound - voice_focus.LONE_FILLERS and TAMIL_EXTRA_SOUNDS ("uh", "ahh", "அ", "ஹா", "ஹூம்", "aa"), a
# held letter ("ஆஆஆ") and any single stray letter. Never a yes.
# A "what / how" question: any of these words in the agent's last sentence. "எங்க" only as its first word ("எங்க
# இருக்கீங்க?"): elsewhere it is "our" ("எங்க company").
TAMIL_QUESTION_WORDS = frozenset({
    "யார்", "யாரு", "யாருக்கு", "என்ன", "என்னது", "என்னென்ன", "எது", "எதுக்கு", "எதுல", "எந்த", "எப்படி", "எவ்வளவு",
    "எவ்ளோ", "எவ்வளோ", "எத்தனை", "ஏன்", "எப்போ", "எப்ப", "எப்போது", "எங்கே", "எங்கிருந்து",
    "what", "which", "who", "whom", "whose", "when", "where", "why", "how",
})
TAMIL_FIRST_QUESTION_WORDS = frozenset({"எங்க"})
# A choice question ("WhatsApp-ஆ email-ஆ?"): one of these words, or "-ஆ" after two or more words.
TAMIL_CHOICE_WORDS = frozenset({"or", "அல்லது", "இல்லன்னா", "இல்லனா"})
TAMIL_CHOICE_PARTICLE = "ஆ"
# A yes/no question even without a final "?": the last word ends in one of these ("பண்ணலாமா", "இருக்கா", "ஓகே வா",
# "useful-ஆ").
TAMIL_YES_NO_ENDINGS = ("லாமா", "இருக்கா", "வா", "ஆ")
# Said instead when every sentence of a sound's reply was the question again.
TAMIL_SOUND_CHECK_LINE = "Hello, கேக்குதா?"


# ------------------------------------------------------------------ per-language rules
YES, THINKING, NEUTRAL = "yes", "thinking", "neutral"  # what a lone sound means
YES_NO, OPEN, STATEMENT = "yes_no", "open", "statement"  # what the agent's last line was
_SENTENCE = re.compile(r"[^.?!…]+[.?!…]*")


@dataclass(frozen=True)
class SoundRules:
    """TAMIL_SOUND_RULES: what a lone sound means, and which of the agent's lines are yes/no questions."""
    yes: FrozenSet[str]
    thinking: FrozenSet[str]
    thinking_patterns: Tuple["re.Pattern[str]", ...]
    question_words: FrozenSet[str]
    first_question_words: FrozenSet[str]
    choice_words: FrozenSet[str]
    choice_particle: str
    yes_no_endings: Tuple[str, ...]
    check_line: str


TAMIL_SOUNDS = SoundRules(
    yes=TAMIL_YES_SOUNDS | (TAMIL_AA_SOUNDS if TAMIL_AA_IS_YES else frozenset()),
    thinking=TAMIL_THINKING_SOUNDS,
    thinking_patterns=tuple(re.compile(p) for p in TAMIL_THINKING_PATTERNS),
    question_words=TAMIL_QUESTION_WORDS,
    first_question_words=TAMIL_FIRST_QUESTION_WORDS,
    choice_words=TAMIL_CHOICE_WORDS,
    choice_particle=TAMIL_CHOICE_PARTICLE,
    yes_no_endings=TAMIL_YES_NO_ENDINGS,
    check_line=TAMIL_SOUND_CHECK_LINE,
)
def _letters(word: str) -> List[str]:
    """The word's letters, each with its vowel signs, with held letters counted once: "aaaa" -> ["a"], "ohhh" -> ["o",
    "h"], "ம்ம்ம்" -> ["ம்"]."""
    letters: List[str] = []
    for c in word:
        if letters and unicodedata.category(c)[0] == "M":
            letters[-1] += c
        else:
            letters.append(c)
    return [x for i, x in enumerate(letters) if i == 0 or x != letters[i - 1]]


@dataclass(frozen=True)
class LanguageRules:
    sounds: FrozenSet[str]
    short_real_words: FrozenSet[str]
    short_answers: FrozenSet[str]
    unfinished_words: FrozenSet[str]
    unfinished_endings: Tuple[str, ...]
    finished_words: FrozenSet[str]
    finished_endings: Tuple[str, ...]
    checkin_lines: Tuple[str, ...]
    reply_rule: str
    reply_reminder: str
    max_reply_sentences: int
    max_reply_tokens: int
    sound: Optional[SoundRules] = None  # TAMIL_SOUND_RULES; None = the language has none

    def sound_kind(self, text: str) -> Optional[str]:
        """What a reply of only sounds means: YES ("ம்", "ம் ம்", "mm-hmm", "uh-huh"), THINKING ("hmm", "ம்ம்ம்") or
        NEUTRAL ("uh", "ஹா", "ஆஆஆ"). None: real words in it, or no sound rules for the language. Yes sounds with a
        neutral one ("uh ம்") are neutral; any thinking sound among sounds is thinking."""
        s = self.sound
        words = vf.words(text.replace("-", ""))
        if s is None or not words:
            return None
        kinds = []
        for w in words:
            if w in s.yes:
                kinds.append(YES)
            elif w in s.thinking or any(p.fullmatch(w) for p in s.thinking_patterns):
                kinds.append(THINKING)
            elif self._is_sound_word(w):
                kinds.append(NEUTRAL)
            else:
                return NEUTRAL if self.is_sound(text) else None
        if all(k == YES for k in kinds):
            return YES
        return THINKING if THINKING in kinds else NEUTRAL

    def question_kind(self, line: Optional[str]) -> str:
        """What the agent's line asked, from its last sentence: YES_NO ("...பண்ணலாமா?", "...இருக்கா" without a "?"),
        OPEN (a question word, "எங்க" as the first word, or a choice) or STATEMENT."""
        s = self.sound
        sentences = [x for x in _SENTENCE.findall(line or "") if vf.words(x)]
        if s is None or not sentences:
            return STATEMENT
        last = sentences[-1].strip()
        words = vf.words(last)
        if not (last.rstrip(".… ").endswith("?") or words[-1].endswith(s.yes_no_endings)):
            return STATEMENT  # a question word in a statement ("நாங்க என்ன பண்றோம்னா", "எங்க company ...") asks nothing
        if (any(w in s.question_words or w in s.choice_words for w in words) or words[0] in s.first_question_words
                or words.count(s.choice_particle) >= 2):
            return OPEN
        return YES_NO

    def _is_sound_word(self, word: str) -> bool:
        if word.isdigit():
            return len(word) == 1
        letters = _letters(word)
        held = "".join(letters)  # "okk" -> "ok", "ohhh" -> "oh"
        if word in self.short_real_words or held in self.short_real_words:
            return False
        return word in self.sounds or held in self.sounds or len(letters) == 1

    def is_sound(self, text: str) -> bool:
        """Only a sound or a stray letter, nothing a person says as a word: "aaa", "ஆஆ", "ம்ம்", "mm-hmm", "a", or one or
        two characters that are not a word. "ஆமா", "சரி", "இல்ல", "okay", "no" and "10" never are."""
        words = vf.words(text.replace("-", ""))
        if not words:
            return False
        if all(self._is_sound_word(w) for w in words):
            return True
        joined = "".join(words)
        return len(joined) <= 2 and joined not in self.short_real_words and not joined.isdigit()

    def utterance_kind(self, text: str, min_words: int = 1) -> str:
        """How finished the customer's words sound. Rules only: no second LLM call. When unsure: NORMAL, the usual wait."""
        words = vf.words(text)
        if not words or self.is_sound(text):
            return NORMAL  # a sound may be the start of a thought
        last, stripped = words[-1], text.rstrip()
        if stripped.endswith(("...", "…", ",")):
            return TRAILING
        if len(words) <= 4 and all(w in self.short_answers for w in words):
            return COMPLETE
        if len(words) < min_words:
            return TRAILING
        if last in self.finished_words:
            return COMPLETE
        if last in self.unfinished_words:
            return TRAILING
        if last.endswith(self.finished_endings):
            return COMPLETE
        if last.endswith(self.unfinished_endings):
            return TRAILING
        return COMPLETE if stripped.endswith((".", "?", "!")) else NORMAL


LANGUAGE_RULES = {
    "ta": LanguageRules(
        sounds=vf.LONE_FILLERS | TAMIL_EXTRA_SOUNDS,
        short_real_words=TAMIL_SHORT_REAL_WORDS,
        short_answers=TAMIL_SHORT_ANSWERS,
        unfinished_words=TAMIL_UNFINISHED_WORDS,
        unfinished_endings=TAMIL_UNFINISHED_ENDINGS,
        finished_words=TAMIL_FINISHED_WORDS,
        finished_endings=TAMIL_FINISHED_ENDINGS,
        checkin_lines=TAMIL_CHECKIN_LINES,
        reply_rule=TAMIL_REPLY_RULE,
        reply_reminder=TAMIL_REPLY_REMINDER,
        max_reply_sentences=TAMIL_MAX_REPLY_SENTENCES,
        max_reply_tokens=TAMIL_MAX_REPLY_TOKENS,
        sound=TAMIL_SOUNDS,
    ),
}


def rules_for(language: Optional[str]) -> Optional[LanguageRules]:
    """The language's rules, or None: every language without an entry."""
    return LANGUAGE_RULES.get((language or "").split("-")[0].strip().lower())


# ------------------------------------------------------------------ one call
@dataclass(frozen=True)
class CallTuning:
    rules: LanguageRules
    preset: str
    min_words: int

    def utterance_kind(self, text: str) -> str:
        return self.rules.utterance_kind(text, self.min_words)

    def reply_is_full(self, spoken: List[str]) -> bool:
        """The reply has said all it may. It always ends on a whole sentence, and what follows is read but not spoken."""
        return sum(len(vf.words(s)) > 2 for s in spoken) >= self.rules.max_reply_sentences

    def speaks(self, spoken: List[str], sentence: str) -> bool:
        """Whether the reply's next sentence is spoken: every one up to the limit, and past it only the reply's
        question, when none was said yet. The model puts its question last, so the limit alone dropped it from 18 of
        58 replies of a real-model tuned run (autonomous_conversation_check.py --tuned), leaving 17 that handed over:
        the customer heard a statement, then silence, and never knew it was their turn."""
        if not self.reply_is_full(spoken):
            return True
        return vf.asks_question(sentence) and not any(vf.asks_question(s) for s in spoken)


def call_variable(tuning: Optional[Mapping[str, Any]], cfg: Settings) -> Optional[str]:
    """What to keep on the call, or None: nothing was sent, or this backend's language has no rules (ignored)."""
    if tuning is None or rules_for(cfg.call_language) is None:
        return None
    return json.dumps(dict(tuning), separators=(",", ":"))


def for_session(cfg: Settings, variables: Mapping[str, Optional[str]]) -> Tuple[Settings, Optional[CallTuning]]:
    """This call's settings. Without tuning: the same `cfg` object and None. With it: a private copy (model_copy), so
    the backend's own settings and every other call stay as they are."""
    rules = rules_for(cfg.call_language)
    raw = variables.get(VARIABLE)
    if rules is None or not raw:
        return cfg, None
    try:
        data = json.loads(raw)
        finished = int(data["finished_silence_ms"])
        normal = int(data["end_of_speech_silence_ms"])
        extra = int(data["extra_wait_if_incomplete_ms"])
        cap = int(data["hard_cap_ms"])  # 0 = no cap
        tuning = CallTuning(rules=rules, preset=str(data.get("preset") or "custom"),
                            min_words=int(data.get("min_words_before_reply") or 1))
    except (ValueError, TypeError, KeyError) as exc:
        log.warning("Voice tuning not used (%s) - the call uses the backend's own settings", type(exc).__name__)
        return cfg, None

    def capped(ms: int) -> int:
        return min(ms, cap) if cap else ms

    return cfg.model_copy(update={
        "VAD_SPEECH_END_SILENCE_MS": capped(normal),
        "ADAPTIVE_EOS": True,  # the early transcript that tells a finished sentence from an unfinished one
        "ADAPTIVE_EOS_SHORT_MS": capped(finished),
        "ADAPTIVE_EOS_LONG_MS": capped(normal + extra),
        "STT_STREAMING": False,  # the early transcript needs the REST request
        "SLOW_SPEAKER_END_SILENCE_MS": 0,  # replaced by the unfinished-sentence wait, which lasts one turn, not the call
        "TTS_WARM_STREAM": True,  # the early transcript leaves no STT time to hide the TTS connection behind
        "TTS_FLUSH_FIRST_SENTENCE": True,
        "PRERENDER_FIXED_LINES": True,  # the check-in lines play at once
    }), tuning


def reply_rule(variables: Mapping[str, Optional[str]], language: Optional[str]) -> str:
    """The prompt line for short replies, or "" (no tuning on this call, or no rules for the language)."""
    rules = rules_for(language)
    return rules.reply_rule if rules is not None and variables.get(VARIABLE) else ""


_SENTENCE_MARK = re.compile(r"[.?!]+")


def sentence_count(reply: str) -> int:
    """How many sentences a reply has (timing logs only)."""
    return len(_SENTENCE_MARK.findall(reply)) or (1 if reply.strip() else 0)
