# -*- coding: utf-8 -*-
"""Detect likely non-speech / short ASR hallucinations from timing and text.

This module is deliberately *conservative* and audio-free: it only looks at
fragments (``{"start", "end", "text"}``) and, optionally, VAD speech regions.
It is meant to run after transcription (or before a review/audit pass) and to
separate two very different things:

* **high-confidence junk** that is safe to drop automatically (the ``remove``
  list and ``removed`` evidence), and
* **review candidates** that must be left in the transcript (the ``suspects``
  list).

The typical hallucination is a short backchannel / apology / agreement word
("はい", "うん", "ごめん", ...) that Whisper emits during music, applause,
sound effects or a long silence.  Real dialogue is full of the same words, so
text alone never justifies a deletion: the word has to be short *and* slow
(low characters/second, the classic stretched Whisper timestamp) *and* be
isolated from every other fragment.

Index convention
----------------
**All indices are 1-based positions in the input ``fragments`` list** (the
first element is 1), matching the ``from``/``to`` convention already used by
``worker.py``/``audit.py`` and by ``cues.json``.  The input order is the
authoritative index order: fragments are sorted by time only internally, and
``remove``/``indices`` always refer back to the original input positions.  For
chronologically ordered input (the normal case) a group of short responses
has contiguous indices such as ``[3, 4, 5]``; for unsorted input use
``indices`` rather than assuming a contiguous range.

Return value
------------
``{"remove": [int, ...], "removed": [record, ...], "suspects": [record, ...]}``

``remove``
    1-based input indices of fragments that may be auto-removed, sorted
    ascending.  It is the flattened union of ``indices`` in ``removed``.

``removed``
    One evidence record per auto-removal decision: a single fragment or a
    whole group of short responses.  A group is one decision, so
    ``len(removed)`` can be smaller than ``len(remove)``.

``suspects``
    Review candidates that are **never** auto-removed.  They cover isolated
    short responses that miss an auto-removal threshold, short-response
    groups that are only moderately isolated, and long low-density fragments.

Every record (removed or suspect) has the same shape::

    {
        "kind": "non_speech_hallucination",
        "scope": "fragment" | "group",   # group = >= 2 short responses
        "from": int, "to": int,          # min/max 1-based input indices
        "indices": [int, ...],           # sorted 1-based input indices
        "start": float, "end": float,    # seconds, union of the record
        "duration": float,               # end - start (group span for groups)
        "chars": int,                    # visible chars, see count_chars()
        "density": float | None,         # chars / duration; None if duration 0
        "gap_before": float,             # seconds of silence before the record
        "gap_after": float | None,       # seconds after; None = unknown
        "current": str,                  # the fragment text (group: joined)
        "reason": str,                   # human-readable explanation (Chinese)
        "score": float,                  # 0..1 heuristic likelihood
        "rule": "A" | "B" | "C" | "D" | None,  # None for suspects
        "auto_remove": bool,
    }

Gap definition
--------------
``gap_before`` is the distance from the record's first fragment to the nearest
piece of *other speech evidence* before it: any non-group fragment, or a VAD
speech region that does not overlap the record.  ``gap_after`` is the same for
the following side (a VAD region after the record counts there only when a
following fragment exists; see ``pieces`` below).  This is the "distance to
the nearest non-group fragment / real speech" from the task.  VAD regions that
overlap the candidate are its own, possibly hallucinated, region and are
ignored.

Because fragment timestamps are relative to the start of the recording, a
record with nothing before it measures its pre-gap from media time 0.0
(``gap_before == start``).  There is no media end time in the input, so a
record with nothing after it reports ``gap_after is None`` ("unknown") and
**no auto-removal rule fires**; it can still become a suspect.  This keeps a
lone final "ありがとう" or a one-fragment transcript from being deleted.

``pieces`` (optional) are VAD *speech* regions, either ``(start, end)`` pairs
(like ``worker.plan_pieces``) or ``{"start", "end"}`` mappings (``"begin"``
is accepted for the start key).  They are used only as extra speech anchors
for the gap calculation: they can shrink an existing gap, never enlarge it.
A VAD region that overlaps the candidate is treated as the candidate's own
(possibly hallucinated) region and ignored, and a VAD region after a record
that has no following fragment does not create a post-gap (``gap_after``
stays ``None``).  Passing ``pieces`` therefore never enables a removal that
fragments alone would not allow; it can only make the result more
conservative (fewer removals / suspects).  A VAD region before a record with
no preceding fragment only shortens the pre-gap measured from media time 0.

Auto-removal rules (the only ways a fragment is placed in ``remove``)
---------------------------------------------------------------------
A. **Isolated single short response** -- one fragment whose text is a short
   response word, with:

   * duration <= 2.0 s,
   * density < 2.0 chars/s,
   * gap_before >= 1.5 s and gap_after >= 1.5 s (gap_after must be known).

B. **Short-response group** -- at least two consecutive short-response
   fragments (no other fragment between them), each consecutive pair separated
   by <= 0.75 s, with:

   * group density < 1.6 chars/s (chars summed, divided by the group span),
   * gap_before >= 0.4 s and gap_after >= 2.0 s (gap_after must be known).

With ``strong_isolation=True`` (used by the transcription worker unless
``--no-strong-isolation`` is passed), two stricter rules are added:

C. **Strongly isolated single short response** -- one fragment with
   duration <= 2.0 s, density < 2.5 chars/s, gap_before >= 3.0 s and
   gap_after >= 3.0 s (gap_after must be known).

D. **Strongly isolated short-response group** -- at least two consecutive
   short-response fragments with group density < 1.7 chars/s,
   gap_before >= 0.5 s and gap_after >= 3.0 s (gap_after must be known).

No other rule auto-removes anything.  In particular a low-density long
sentence, a short response tightly adjacent to real speech, and a short
response inside ordinary dialogue are never removed by this module -- they are
either reported as suspects or left alone.  A/B are the complete removal
surface with the default ``strong_isolation=False``; C/D are opt-in extra
rules for long-silence material.  ``--no-auto-cleanup`` disables all four.

Everything else
---------------
* A short response that is not removed becomes a suspect when it is still
  suspiciously isolated: a single fragment with both sides >= 1.0 s (either
  side may be the unknown tail), or a group of >= 2 with gap_before >= 0.3 s,
  gap_after >= 1.5 s (or unknown), and density < 2.5 chars/s.  Dense dialogue
  backchannels (small gaps on both sides) are left alone.
* Any fragment not already covered by a short-response decision with
  duration >= 2.0 s and density < 2.0 chars/s becomes a low-density suspect
  (scope "fragment").  It is never auto-removed, even with huge gaps.

``score`` is a 0..1 heuristic used only for ordering/review; it is not a
decision threshold.  Records are sorted by start time.  The input lists and
dicts are never modified.

Thresholds and word lists are module-level constants below so a caller can
inspect or edit them; ``detect_hallucinations(..., short_responses=...)``
accepts a replacement vocabulary for one call.  The module has no dependency
on audio, projects, specific works, or third-party packages.
"""

from __future__ import annotations

import math
import re
import unicodedata
from collections.abc import Mapping

__all__ = [
    "KIND",
    "SHORT_RESPONSE_WORDS",
    "GROUP_JOIN_GAP",
    "detect_hallucinations",
    "detect_non_speech_hallucinations",
    "is_short_response",
    "count_chars",
]

KIND = "non_speech_hallucination"

# ---------------------------------------------------------------------------
# Thresholds
# ---------------------------------------------------------------------------

# Rule A: a single short response.
SINGLE_MIN_GAP_BEFORE = 1.5
SINGLE_MIN_GAP_AFTER = 1.5
SINGLE_MAX_DURATION = 2.0
SINGLE_MAX_DENSITY = 2.0

# Rule B: a group of >= 2 short responses.
GROUP_MIN_SIZE = 2
GROUP_JOIN_GAP = 0.75          # max gap between consecutive group members
GROUP_MIN_GAP_BEFORE = 0.4
GROUP_MIN_GAP_AFTER = 2.0
GROUP_MAX_DENSITY = 1.6

# Opt-in rules for strongly isolated responses.  These are deliberately looser
# than A/B because a >3s gap on both sides is itself evidence that the short
# response is not part of an ongoing exchange.
STRONG_SINGLE_MAX_DURATION = 2.0
STRONG_SINGLE_MAX_DENSITY = 2.5
STRONG_SINGLE_MIN_GAP_BEFORE = 3.0
STRONG_SINGLE_MIN_GAP_AFTER = 3.0
STRONG_GROUP_JOIN_GAP = 1.5
STRONG_GROUP_MAX_DENSITY = 1.7
STRONG_GROUP_MIN_GAP_BEFORE = 0.5
STRONG_GROUP_MIN_GAP_AFTER = 3.0

# Suspect-only gates (never auto-remove).
SUSPECT_SINGLE_MIN_GAP = 1.0
SUSPECT_GROUP_MIN_GAP_BEFORE = 0.3
SUSPECT_GROUP_MIN_GAP_AFTER = 1.5
SUSPECT_GROUP_MAX_DENSITY = 2.5

# Low-density long fragments: suspect only, mirroring the audit's notion of
# "low text density" (duration >= 2 s, fewer than 2 chars/s).
LOW_DENSITY_MIN_DURATION = 2.0
LOW_DENSITY_MAX_DENSITY = 2.0

_EPS = 1e-9

# ---------------------------------------------------------------------------
# Short-response vocabulary
# ---------------------------------------------------------------------------

# Generic Japanese backchannels, apologies, agreement/response words and set
# courtesy phrases that Whisper commonly hallucinates on non-speech audio.
# The list is intentionally limited to stand-alone response-like utterances;
# content words and full sentences belong in neither this set nor removal.
# Callers may extend/replace it; matching normalises punctuation, katakana,
# prolonged sound marks and simple repetition ("うんうん", "はーい").  # cjk-ok
SHORT_RESPONSE_WORDS = frozenset({
    # Apology / regret
    "ごめん", "ごめんね", "ごめんよ", "ごめんな", "ごめんなさい",
    "ごめんください", "すみません", "すいません", "すみませんでした",
    "すいませんでした", "すまん", "すまない", "すまぬ", "申し訳ない",
    "申し訳ありません", "申し訳ございません", "もうしわけない",
    "もうしわけありません",
    # Thanks / acknowledgement
    "ありがとう", "ありがと", "ありがとね", "ありがとうね",
    "ありがとうございます", "ありがとうございました", "どうも",
    "どうもありがとう", "どうもありがとうございます", "あざっす", "あざす",
    "助かった", "助かります", "たすかる", "悪い", "わるい", "悪いね",
    # Agreement / backchannel / reaction
    "はい", "はいはい", "うん", "うんうん", "ええ", "えええ", "えっ", "え",
    "ああ", "あー", "あっ", "あ", "おお", "おー", "おっ", "ん", "んー",
    "うーん", "うーむ", "ふーん", "ふん", "へえ", "へー", "ほう", "ほー",
    "そう", "そうそう", "そうか", "そうですか", "そうですね", "そうだね",
    "そうだよ", "そうかな", "そうかも", "そうね", "そっか", "そっかー",
    "たしかに", "確かに", "なるほど", "なるほどね", "いや", "いやいや",
    "いやー", "いいや", "いいえ", "いえ", "いえいえ", "ううん", "まあ",
    "まあまあ", "まじ", "マジ", "まじで", "マジで", "ほんと", "ほんとう",
    "ほんとに", "本当", "本当に", "うそ", "嘘", "おっけー", "オッケー",
    "おっけ", "おけ", "OK", "okay", "yes", "yeah", "no", "sorry", "thanks",
    "thank you", "thankyou", "bye", "byebye", "hello", "hi",
    # Requests
    "お願い", "お願いします", "お願いね", "お願いよ", "おねがい",
    "おねがいします", "おねがいね", "よろしく", "よろしくね",
    "よろしくお願いします", "よろしくおねがいします", "頼む", "たのむ",
    "頼むよ", "頼むぞ",
    # Evaluative exclamations
    "すごい", "すごいね", "すごいな", "すげえ", "すげー", "やばい", "やばいね",
    "やば", "ヤバい", "ヤバいね", "やべえ", "やべー", "やべ",
    # Courtesy / set greetings and farewells
    "大丈夫", "大丈夫です", "大丈夫ですか", "大丈夫だよ", "大丈夫か",
    "だいじょうぶ", "だいじょうぶです", "お疲れ様", "お疲れさま",
    "お疲れ様です", "お疲れ様でした", "お疲れさまです", "お疲れさまでした",
    "おつかれ", "おつかれさま", "おつかれさまです", "おつかれさまでした",
    "乙", "失礼します", "失礼しました", "失礼いたします",
    "しつれいします", "しつれいしました", "どうぞ", "おはよう",
    "おはようございます", "こんにちは", "こんばんは", "おやすみ",
    "おやすみなさい", "さようなら", "さよなら", "バイバイ", "ばいばい",
    "またね", "またな", "また明日", "またあした", "じゃあ", "じゃあね",
    "じゃね", "いってきます", "いってらっしゃい", "ただいま", "おかえり",
    "おかえりなさい", "いただきます", "ごちそうさま", "ごちそうさまでした",
    "お大事に", "気をつけて", "きをつけて", "頑張って", "がんばって",
    "頑張れ", "がんばれ", "了解", "了解です", "了解しました", "りょうかい",
    "りょうかいです", "りょうかいしました", "わかった", "分かった",
    "わかりました", "分かりました", "わかる", "分かる", "任せて", "まかせて",
    "任せろ", "任せた", "お任せ", "おまかせ", "お任せください",
    "おまかせください",
})

# Punctuation / whitespace ignored when counting visible text and when
# matching short responses.  The prolonged sound mark "ー" is kept in the  # cjk-ok
# character count (it is a spoken sound) but stripped for matching, so
# "はーい" matches "はい" and "ごめーん" matches "ごめん".  # cjk-ok
_PUNCT = (
    r"\s"
    r"、。，．！？!?…‥・･·,.\-‐‑–—―"
    r"「」『』（）()\[\]【】{}｛｝〈〉《》"
    r"\"'“”‘’"
    r"〜～~"
    r"：:；;*#＃"
)
_COUNT_STRIP_RE = re.compile("[" + _PUNCT + "]+")
_MATCH_STRIP_RE = re.compile("[" + _PUNCT + "ー]+")

# Katakana -> hiragana so "ゴメン"/"ハイ" match the hiragana vocabulary.  # cjk-ok
_KATA_TO_HIRA = str.maketrans({
    chr(code): chr(code - 0x60) for code in range(0x30A1, 0x30F7)
})

# Optional sentence-final particles that do not change a short response into
# a different utterance: "ごめんね", "そうよ", "大丈夫か", ...  # cjk-ok
_FINAL_PARTICLES = frozenset("ねよなさわぞか")


def count_chars(text):
    """Count visible characters: whitespace and punctuation are ignored.

    "ごめん。" counts as 3, "はい！" as 2.  This is the character count used
    for density; it keeps punctuation from making a sparse fragment look
    denser than it is.
    """
    return len(_COUNT_STRIP_RE.sub("", str(text or "")))


def _match_key(text):
    """Normalise text for short-response matching (not for output)."""
    value = unicodedata.normalize("NFKC", str(text or "")).lower()
    value = value.translate(_KATA_TO_HIRA)
    return _MATCH_STRIP_RE.sub("", value)


def _match_forms(token):
    """All candidate base forms of an already-normalised token.

    Handles a trailing small っ, one optional final particle, and exact
    repetition of a unit ("うんうん" -> "うん", "ごめんごめん" -> "ごめん").
    """
    base = token[:-1] if token.endswith("っ") and len(token) > 1 else token
    candidates = {base}
    if len(base) > 1 and base[-1] in _FINAL_PARTICLES:
        candidates.add(base[:-1])
    forms = set()
    for candidate in candidates:
        forms.add(candidate)
        length = len(candidate)
        for unit_length in range(1, length // 2 + 1):
            if length % unit_length:
                continue
            unit = candidate[:unit_length]
            if unit * (length // unit_length) == candidate:
                forms.add(unit)
    # A repeated form may itself carry a final particle ("うんうんね").  # cjk-ok
    forms.update(
        form[:-1]
        for form in list(forms)
        if len(form) > 1 and form[-1] in _FINAL_PARTICLES
    )
    return forms


_NORMALIZED_WORDS = frozenset(
    key for key in (_match_key(word) for word in SHORT_RESPONSE_WORDS) if key
)


def is_short_response(text, words=None):
    """Return True when *text* is a short response/backchannel/apology word.

    Only the whole fragment text is considered: "ごめん" matches, while
    "ごめん、今行く" does not.  Punctuation, katakana/hiragana, prolonged
    marks, a trailing っ, a final particle and whole-token repetition are
    tolerated.  Pass *words* to check against a custom vocabulary instead of
    ``SHORT_RESPONSE_WORDS``.
    """
    token = _match_key(text)
    if not token:
        return False
    if words is None:
        vocabulary = _NORMALIZED_WORDS
    else:
        vocabulary = frozenset(
            key for key in (_match_key(word) for word in words) if key
        )
    return any(form in vocabulary for form in _match_forms(token))


# ---------------------------------------------------------------------------
# Input normalisation (never mutates the caller's objects)
# ---------------------------------------------------------------------------


def _coerce_fragments(fragments, short_responses=None):
    """Copy fragments into internal records; validate start/end/time/text."""
    records = []
    if fragments is None:
        return records
    if isinstance(fragments, (str, bytes, Mapping)):
        raise TypeError("fragments must be an iterable of mappings with start/end/text")
    for position, raw in enumerate(fragments, 1):
        if not isinstance(raw, Mapping):
            raise TypeError("fragment #%d must be a mapping, got %s"
                            % (position, type(raw).__name__))
        if "start" not in raw or "end" not in raw:
            raise ValueError("fragment #%d must contain 'start' and 'end'" % position)
        try:
            start = float(raw["start"])
            end = float(raw["end"])
        except (TypeError, ValueError) as exc:
            raise ValueError("fragment #%d: start/end must be numbers" % position) from exc
        if not (math.isfinite(start) and math.isfinite(end)):
            raise ValueError("fragment #%d: start/end must be finite" % position)
        text = raw.get("text", "")
        text = "" if text is None else str(text)
        if end < start:
            end = start
        records.append({
            "index": position,
            "start": start,
            "end": end,
            "text": text,
            "chars": count_chars(text),
            "short": is_short_response(text, short_responses),
        })
    return records


def _coerce_pieces(pieces):
    """Copy optional VAD speech regions into {"start", "end"} records."""
    regions = []
    if pieces is None:
        return regions
    if isinstance(pieces, (str, bytes, Mapping)):
        raise TypeError("pieces must be an iterable of (start, end) pairs or mappings")
    for position, raw in enumerate(pieces, 1):
        if isinstance(raw, Mapping):
            start = raw.get("start", raw.get("begin"))
            end = raw.get("end")
            if start is None or end is None:
                raise ValueError("VAD piece #%d must contain start/end" % position)
        elif isinstance(raw, (tuple, list)) and len(raw) == 2:
            start, end = raw
        else:
            raise ValueError("VAD piece #%d must be a (start, end) pair or mapping" % position)
        try:
            start = float(start)
            end = float(end)
        except (TypeError, ValueError) as exc:
            raise ValueError("VAD piece #%d: start/end must be numbers" % position) from exc
        if not (math.isfinite(start) and math.isfinite(end)):
            raise ValueError("VAD piece #%d: start/end must be finite" % position)
        if end < start:
            end = start
        regions.append({"start": start, "end": end})
    return regions


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _clamp01(value):
    if value <= 0.0:
        return 0.0
    if value >= 1.0:
        return 1.0
    return value


def _density(chars, duration):
    if duration > 0:
        return chars / duration
    return float("inf") if chars > 0 else 0.0


def _join_short_response_groups(ordered, join_gap=GROUP_JOIN_GAP):
    """Split chronologically ordered fragments into disjoint short-response runs.

    A run is a maximal sequence of *consecutive* fragments in time order whose
    texts are short responses and whose consecutive gaps are <= ``join_gap``.
    Any other fragment, or a larger gap, ends the run.  Returns a list of
    ``(first_position, last_position)`` pairs (0-based positions in *ordered*).
    """
    groups = []
    start_position = None
    previous = None
    for position, item in enumerate(ordered):
        if not item["short"]:
            if start_position is not None:
                groups.append((start_position, position - 1))
                start_position = None
            previous = None
            continue
        if start_position is not None and previous is not None:
            gap = item["start"] - previous["end"]
            if gap <= join_gap + _EPS:
                previous = item
                continue
            groups.append((start_position, position - 1))
        start_position = position
        previous = item
    if start_position is not None:
        groups.append((start_position, len(ordered) - 1))
    return groups


def _boundary_gaps(ordered, first_position, last_position, group_start, group_end, pieces):
    """Silence before/after a record in seconds.

    Anchors are (a) all fragments outside the record and (b) VAD regions that
    do not overlap the record.  A VAD region on the after side only counts
    when a following fragment exists, so pieces can shrink gaps but never
    create a post-gap.  Missing history measures from media time 0; a missing
    future is reported as None (unknown) so no remove rule fires.
    """
    before = [max(0.0, group_start - item["end"])
              for item in ordered[:first_position]]
    after = [max(0.0, item["start"] - group_end)
             for item in ordered[last_position + 1:]]
    # VAD regions may only shrink a gap that already exists between fragments.
    # In particular, a region later than the last fragment must not turn an
    # unknown ("None") post-gap into a finite one, or VAD pieces could enable
    # removals that fragments alone would never allow.
    has_following_fragment = last_position + 1 < len(ordered)
    for piece in pieces:
        overlaps = (piece["start"] < group_end - _EPS
                    and piece["end"] > group_start + _EPS)
        if overlaps:
            # The candidate's own (possibly hallucinated) VAD region.
            continue
        if piece["start"] < group_start:
            before.append(max(0.0, group_start - piece["end"]))
        elif piece["start"] >= group_end and has_following_fragment:
            after.append(max(0.0, piece["start"] - group_end))
    gap_before = min(before) if before else max(0.0, group_start)
    gap_after = min(after) if after else None
    return gap_before, gap_after


def _single_score(gap_before, gap_after, density, duration):
    """Heuristic 0..1 suspicion score for a single short response."""
    before = _clamp01(gap_before / SINGLE_MIN_GAP_BEFORE)
    after = _clamp01(gap_after / SINGLE_MIN_GAP_AFTER) if gap_after is not None else 0.35
    if math.isinf(density):
        density_part = 0.0
    else:
        density_part = _clamp01((2.5 - density) / 1.5)
    duration_part = _clamp01(duration / SINGLE_MAX_DURATION)
    return round(0.30 * before + 0.30 * after + 0.28 * density_part
                 + 0.12 * duration_part, 3)


def _group_score(gap_before, gap_after, density, size):
    """Heuristic 0..1 suspicion score for a short-response group."""
    before = _clamp01(gap_before / SINGLE_MIN_GAP_BEFORE)
    after = _clamp01(gap_after / GROUP_MIN_GAP_AFTER) if gap_after is not None else 0.35
    if math.isinf(density):
        density_part = 0.0
    else:
        density_part = _clamp01((2.5 - density) / 1.5)
    size_part = _clamp01((size - 1) / 2.0)
    return round(0.28 * before + 0.32 * after + 0.28 * density_part
                 + 0.12 * size_part, 3)


def _low_density_score(duration, density):
    density_part = _clamp01((LOW_DENSITY_MAX_DENSITY - density) / LOW_DENSITY_MAX_DENSITY)
    duration_part = _clamp01((duration - LOW_DENSITY_MIN_DURATION) / 4.0)
    return round(0.35 + 0.45 * density_part + 0.20 * duration_part, 3)


def _make_record(ordered, first_position, last_position, group_start, group_end,
                 chars, density, gap_before, gap_after, scope, rule, score, reason):
    members = ordered[first_position:last_position + 1]
    indices = sorted(item["index"] for item in members)
    duration = max(0.0, group_end - group_start)
    if len(members) == 1:
        current = members[0]["text"]
    else:
        current = " ".join(" ".join(item["text"].split()) for item in members).strip()
    return {
        "kind": KIND,
        "scope": scope,
        "from": indices[0],
        "to": indices[-1],
        "indices": indices,
        "start": round(group_start, 3),
        "end": round(group_end, 3),
        "duration": round(duration, 3),
        "chars": chars,
        "density": None if math.isinf(density) else round(density, 3),
        "gap_before": round(gap_before, 3),
        "gap_after": None if gap_after is None else round(gap_after, 3),
        "current": current,
        "reason": reason,
        "score": score,
        "rule": rule,
        "auto_remove": rule is not None,
    }


def _auto_reason_rule_a(duration, density, gap_before, gap_after):
    return (
        "孤立短应答：前间隔 %.2fs、后间隔 %.2fs，时长 %.2fs，密度 %.2f 字/秒；"
        "满足规则A（单条短应答、前≥%.1fs、后≥%.1fs、时长≤%.1fs、密度<%.1f），"
        "判定为非语音段幻听"
        % (gap_before, gap_after, duration, density,
           SINGLE_MIN_GAP_BEFORE, SINGLE_MIN_GAP_AFTER, SINGLE_MAX_DURATION,
           SINGLE_MAX_DENSITY)
    )


def _auto_reason_rule_b(size, density, gap_before, gap_after, duration):
    return (
        "连续短应答组（%d条）：组前间隔 %.2fs、组后间隔 %.2fs，组时长 %.2fs，"
        "组密度 %.2f 字/秒；满足规则B（≥%d条、前≥%.1fs、后≥%.1fs、密度<%.1f），"
        "判定为非语音段幻听"
        % (size, gap_before, gap_after, duration, density,
           GROUP_MIN_SIZE, GROUP_MIN_GAP_BEFORE, GROUP_MIN_GAP_AFTER,
           GROUP_MAX_DENSITY)
    )


def _suspect_reason_single(duration, density, gap_before, gap_after):
    missing = []
    if duration > SINGLE_MAX_DURATION + _EPS:
        missing.append("时长>%.1fs" % SINGLE_MAX_DURATION)
    if density >= SINGLE_MAX_DENSITY - _EPS:
        missing.append("密度≥%.1f字/秒" % SINGLE_MAX_DENSITY)
    if gap_before < SINGLE_MIN_GAP_BEFORE - _EPS:
        missing.append("前间隔<%.1fs" % SINGLE_MIN_GAP_BEFORE)
    if gap_after is None:
        missing.append("缺少后续语音间隔")
    elif gap_after < SINGLE_MIN_GAP_AFTER - _EPS:
        missing.append("后间隔<%.1fs" % SINGLE_MIN_GAP_AFTER)
    detail = "、".join(missing) if missing else "保守起见"
    return (
        "孤立短应答未达自动移除条件（%s）；仅作为可疑项保留待复核" % detail
    )


def _suspect_reason_group(size, density, gap_before, gap_after):
    missing = []
    if density >= GROUP_MAX_DENSITY - _EPS:
        missing.append("组密度≥%.1f字/秒" % GROUP_MAX_DENSITY)
    if gap_before < GROUP_MIN_GAP_BEFORE - _EPS:
        missing.append("组前间隔<%.1fs" % GROUP_MIN_GAP_BEFORE)
    if gap_after is None:
        missing.append("缺少组后语音间隔")
    elif gap_after < GROUP_MIN_GAP_AFTER - _EPS:
        missing.append("组后间隔<%.1fs" % GROUP_MIN_GAP_AFTER)
    detail = "、".join(missing) if missing else "保守起见"
    return (
        "连续短应答组（%d条）未达自动移除条件（%s）；仅作为可疑项保留待复核"
        % (size, detail)
    )


def _low_density_reason(duration, chars, density):
    return (
        "片段时长 %.2fs 但仅 %d 个可见字符（密度 %.2f 字/秒 < %.1f），"
        "可能为非语音段幻听或漏句；仅作为可疑项，不自动移除"
        % (duration, chars, density, LOW_DENSITY_MAX_DENSITY)
    )


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def detect_hallucinations(fragments, pieces=None, *, short_responses=None,
                          strong_isolation=False):
    """Find likely non-speech / short hallucinations in ASR fragments.

    Parameters
    ----------
    fragments:
        Iterable of ``{"start": seconds, "end": seconds, "text": str}``
        mappings.  Not modified.  ``None`` is treated as an empty sequence.
    pieces:
        Optional VAD speech regions, either ``(start, end)`` pairs or
        ``{"start", "end"}`` mappings.  Not modified.  Used only as extra
        speech anchors for gap measurement (see module docstring); passing
        them can only make the result more conservative.  A mapping with
        ``"begin"``/``"end"`` keys is also accepted.
    short_responses:
        Optional iterable of words replacing ``SHORT_RESPONSE_WORDS`` for
        this call (same normalisation as :func:`is_short_response`).  When
        omitted, the module-level vocabulary is used.  This only changes
        which fragments are classified as short responses; the same rules
        and thresholds apply.
    strong_isolation:
        Opt-in extra-conservative removal for media with long silent tails.
        It adds two rules that are not used by default: a single short
        response with at least 3.0 s of non-candidate audio on both sides may
        have density up to 2.5 chars/s; a run of short responses may have
        joins up to 1.5 s, density up to 1.7 chars/s, a 0.5 s pre-gap and a
        3.0 s post-gap.  Default callers keep the strict A/B rules.

    Returns
    -------
    dict
        ``{"remove": [1-based indices], "removed": [records], "suspects":
        [records]}``.  See the module docstring for the exact record schema
        and the auto-removal rules A/B (plus C/D when ``strong_isolation``).
        ``remove`` is sorted ascending; a
        group of short responses is one entry in ``removed``.  Inputs are
        never mutated, and no audio or external file is read.
    """
    items = _coerce_fragments(fragments, short_responses)
    if not items:
        return {"remove": [], "removed": [], "suspects": []}
    piece_list = _coerce_pieces(pieces)

    # Grouping and gap calculation are chronological, but every index in the
    # result is the original 1-based input position carried on each item.
    ordered = sorted(items, key=lambda item: (item["start"], item["end"], item["index"]))
    join_gap = STRONG_GROUP_JOIN_GAP if strong_isolation else GROUP_JOIN_GAP
    groups = _join_short_response_groups(ordered, join_gap)

    removed_records = []
    suspect_records = []
    auto_indices = set()
    covered = set()  # input indices already described by a short-response record

    for first_position, last_position in groups:
        members = ordered[first_position:last_position + 1]
        group_start = min(item["start"] for item in members)
        group_end = max(item["end"] for item in members)
        duration = max(0.0, group_end - group_start)
        chars = sum(item["chars"] for item in members)
        density = _density(chars, duration)
        gap_before, gap_after = _boundary_gaps(
            ordered, first_position, last_position, group_start, group_end, piece_list
        )
        size = len(members)
        member_indices = [item["index"] for item in members]

        rule = None
        if size == 1:
            if (duration <= SINGLE_MAX_DURATION + _EPS
                    and density < SINGLE_MAX_DENSITY - _EPS
                    and gap_before >= SINGLE_MIN_GAP_BEFORE - _EPS
                    and gap_after is not None
                    and gap_after >= SINGLE_MIN_GAP_AFTER - _EPS):
                rule = "A"
        else:
            if (size >= GROUP_MIN_SIZE
                    and density < GROUP_MAX_DENSITY - _EPS
                    and gap_before >= GROUP_MIN_GAP_BEFORE - _EPS
                    and gap_after is not None
                    and gap_after >= GROUP_MIN_GAP_AFTER - _EPS):
                rule = "B"

        if strong_isolation and rule is None:
            if size == 1:
                if (duration <= SINGLE_MAX_DURATION + _EPS
                        and density < STRONG_SINGLE_MAX_DENSITY - _EPS
                        and gap_before >= STRONG_SINGLE_MIN_GAP_BEFORE - _EPS
                        and gap_after is not None
                        and gap_after >= STRONG_SINGLE_MIN_GAP_AFTER - _EPS):
                    rule = "C"
            else:
                if (size >= GROUP_MIN_SIZE
                        and density < STRONG_GROUP_MAX_DENSITY - _EPS
                        and gap_before >= STRONG_GROUP_MIN_GAP_BEFORE - _EPS
                        and gap_after is not None
                        and gap_after >= STRONG_GROUP_MIN_GAP_AFTER - _EPS):
                    rule = "D"

        if rule == "A":
            record = _make_record(
                ordered, first_position, last_position, group_start, group_end,
                chars, density, gap_before, gap_after, "fragment", "A",
                _single_score(gap_before, gap_after, density, duration),
                _auto_reason_rule_a(duration, density, gap_before, gap_after),
            )
            removed_records.append(record)
            auto_indices.update(member_indices)
            covered.update(member_indices)
            continue

        if rule == "B":
            record = _make_record(
                ordered, first_position, last_position, group_start, group_end,
                chars, density, gap_before, gap_after, "group", "B",
                _group_score(gap_before, gap_after, density, size),
                _auto_reason_rule_b(size, density, gap_before, gap_after, duration),
            )
            removed_records.append(record)
            auto_indices.update(member_indices)
            covered.update(member_indices)
            continue

        if rule in ("C", "D"):
            why = (
                "强隔离短应答：短片段前后均有至少 3.0s 非候选音频，密度 %.2f 字/秒"
                % density
                if rule == "C"
                else "强隔离连续短应答组：后侧静默至少 3.0s、组密度 %.2f 字/秒" % density
            )
            record = _make_record(
                ordered, first_position, last_position, group_start, group_end,
                chars, density, gap_before, gap_after,
                "fragment" if size == 1 else "group", rule,
                _single_score(gap_before, gap_after, density, duration)
                if size == 1 else _group_score(gap_before, gap_after, density, size),
                why,
            )
            removed_records.append(record)
            auto_indices.update(member_indices)
            covered.update(member_indices)
            continue

        # Not auto-removed: decide whether it is still worth reviewing.
        if size == 1:
            suspicious = (
                gap_before >= SUSPECT_SINGLE_MIN_GAP - _EPS
                and (gap_after is None or gap_after >= SUSPECT_SINGLE_MIN_GAP - _EPS)
            )
        else:
            suspicious = (
                gap_before >= SUSPECT_GROUP_MIN_GAP_BEFORE - _EPS
                and (gap_after is None or gap_after >= SUSPECT_GROUP_MIN_GAP_AFTER - _EPS)
                and density < SUSPECT_GROUP_MAX_DENSITY - _EPS
            )
        if not suspicious:
            # A dense, context-rich response is left alone; its members are
            # not covered, so the low-density pass may still flag a member
            # that is suspicious for a different, independent reason.
            continue

        if size == 1:
            reason = _suspect_reason_single(duration, density, gap_before, gap_after)
            score = _single_score(gap_before, gap_after, density, duration)
            scope = "fragment"
        else:
            reason = _suspect_reason_group(size, density, gap_before, gap_after)
            score = _group_score(gap_before, gap_after, density, size)
            scope = "group"
        record = _make_record(
            ordered, first_position, last_position, group_start, group_end,
            chars, density, gap_before, gap_after, scope, None, score, reason,
        )
        suspect_records.append(record)
        covered.update(member_indices)

    # Low-density long fragments: review-only, regardless of vocabulary and
    # regardless of how isolated they are.  Already-described fragments are
    # skipped so the same evidence is not reported twice.
    for position, item in enumerate(ordered):
        if item["index"] in covered or item["chars"] <= 0:
            continue
        duration = max(0.0, item["end"] - item["start"])
        if duration + _EPS < LOW_DENSITY_MIN_DURATION:
            continue
        density = _density(item["chars"], duration)
        if density >= LOW_DENSITY_MAX_DENSITY - _EPS:
            continue
        gap_before, gap_after = _boundary_gaps(
            ordered, position, position, item["start"], item["end"], piece_list
        )
        record = _make_record(
            ordered, position, position, item["start"], item["end"],
            item["chars"], density, gap_before, gap_after, "fragment", None,
            _low_density_score(duration, density),
            _low_density_reason(duration, item["chars"], density),
        )
        suspect_records.append(record)
        covered.add(item["index"])

    removed_records.sort(key=lambda rec: (rec["start"], rec["end"], rec["from"]))
    suspect_records.sort(key=lambda rec: (rec["start"], rec["end"], rec["from"]))
    return {
        "remove": sorted(auto_indices),
        "removed": removed_records,
        "suspects": suspect_records,
    }


# A descriptive alias for callers that prefer the explicit name.
detect_non_speech_hallucinations = detect_hallucinations
