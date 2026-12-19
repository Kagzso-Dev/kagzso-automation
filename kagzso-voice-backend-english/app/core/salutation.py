"""Sir / Mam: the one place the voice backend decides how a customer is addressed.

  * title_for(gender)       male -> "sir", female -> "Mam", anything else -> "" (no title; there is no default).
  * normalize_madam(text)   every spelling of "Madam" -> "Mam".

Dispatch decides the gender (set by a person, else its own guess from the name) and sends it; this backend never guesses.
The same rules in TypeScript: packages/shared/src/salutation.ts. tests/fixtures/madam_cases.json is checked by both."""
from __future__ import annotations

import re
from typing import Optional

SIR = "sir"
MAM = "Mam"

# Left exactly as they are: {{variables}}, HTML tags, links, e-mail addresses and domains. (Lengths are limited, so a long
# text stays fast.)
_KEEP = (r"\{\{[^{}]*\}\}|<[^<>]*>|(?:https?://|www\.)[^\s<>\"']+|[A-Za-z0-9_.+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}"
         r"|[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.(?:com|in|org|net|co|io|ai|shop|store|info|biz)(?![A-Za-z0-9-])(?:/[^\s<>\"']*)?")
_APOSTROPHE = r"(?:['\u2018\u2019\u02bc\uff07`\u00b4]|&#0?39;|&#x27;|&apos;|&rsquo;|&lsquo;)"
# Latin letters only at the edges, so a Tamil ending joins the title ("madam-க்கு" -> "Mam-க்கு"). The last part steps
# over every other word whole ("Madampatti" stays).
_MADAM_RE = re.compile(
    rf"(?:{_KEEP})|(madame?|ma{_APOSTROPHE}a?m|maam|mam)(?![A-Za-z0-9_@]|-[A-Za-z0-9]|/(?!sir))|[A-Za-z0-9_-]+", re.IGNORECASE)


def normalize_madam(text: str) -> str:
    """"Madam", "MADAM", "Madame", "Ma'am", "Maam", "mam" -> "Mam". Words that only contain it ("Madampatti") stay."""
    def repl(m: re.Match) -> str:
        if not m.group(1):
            return m.group(0)
        before = text[max(0, m.start() - 4):m.start()].lower()
        # "#madam" and "/madam" (a path) stay; "Sir/Madam" doesn't.
        return m.group(0) if before.endswith(("@", "#")) or (before.endswith("/") and before != "sir/") else MAM

    return _MADAM_RE.sub(repl, text)


def title_for(gender: Optional[str]) -> str:
    """The title for a gender that was given; "" for anything else: never a default, never guessed here."""
    return {"male": SIR, "female": MAM}.get((gender or "").strip().lower(), "")
