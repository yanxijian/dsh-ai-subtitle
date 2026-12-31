# -*- coding: utf-8 -*-
"""Fold ASR rollbacks and overlapping repetitions back into one fragment.

Whisper occasionally re-transcribes the end of an earlier chunk at the start of
the next one ("rollback").  The repeated part is usually the previous
fragment's suffix, sometimes after a few extra characters the later fragment
heard first, and sometimes the later fragment repeats the whole previous line
(half sentence + full sentence, or the later line is wholly inside the previous
one).  The audio is the same speech, so the two fragments also overlap in time
or are separated by at most a fraction of a second.

``dedupe_overlapping_fragments`` merges only fragments that are close in time
**and** repeat text.  Identical lines that are far apart are left alone: they
are usually real repetition, emphasis or another speaker.

For automatic cleanup before translation, pass ``rollback_only=True``.  That
mode is deliberately narrower: it folds only adjacent, time-overlapping,
one-to-one rollbacks with no shifted leading words and a long shared region.
Containment, identical short lines and shifted leading words can be real
repetition or a meaningful spoken correction, so they are left for
proofreading and the quality report.  The default mode remains available for
standalone or offline cleanup where a more aggressive pass is acceptable.

The module is deliberately standalone: no project files, model or audio access.
A caller can pass the returned ``merges`` list straight into its diagnostics.

How a merge is built
--------------------
* The previous (target) fragment keeps its text and owns the newly formed
  fragment.  Its time range becomes ``min(start) .. max(end)`` over every
  fragment that was folded into it.
* The later fragment's normalized prefix up to and including the repeated
  region is removed; only the tail after the repeated region is appended to
  the previous text.  Thus half + full yields the full sentence, and
  "previous tail + new content" yields one continuous sentence.
* When text is appended, the target's trailing sentence punctuation/whitespace
  is dropped at the seam, because it was only an ASR chunk boundary.  The
  punctuation that followed the repeated region in the later fragment (or the
  later fragment's own trailing mark) is kept, so ``"今日はいい天気。"`` plus
  ``"いい天気ですね。"`` becomes ``"今日はいい天気ですね。"`` instead of
  ``"今日はいい天気。ですね。"``.  Closing quotes/brackets are not dropped,
  and a closing quote that both sides carry at the seam is emitted once
  (``「我们走吧」`` + ``我们走吧」，然后回家`` -> ``「我们走吧」，然后回家``).
* For a partial suffix repeat that follows extra characters (``lead`` chars,
  at most ``max_leading``), those extra characters are treated as rollback
  lead-in and are dropped, e.g. ``"嗯，公园散步然后回家"`` after
  ``"我们明天去公园散步"`` contributes only ``"然后回家"``.
* Exception for containment: when the whole previous line appears inside the
  later line after extra characters (``"去公园散步"`` -> ``"我们明天去公园散步"``),
  the extra characters are usually the missing beginning of a cut-off
  fragment, so they are kept.  They are only dropped when they are already the
  tail of the text emitted before the target; they are then a rollback of
  earlier fragments and keeping them would duplicate that text.

Safety limits (all keyword-only, defaults in parentheses)
---------------------------------------------------------
``min_chars`` (4)
    A normalized overlap must cover at least this many characters.  Short
    lines such as ``"嗯"`` or ``"好的"`` are never merged with the defaults.
``max_gap`` (0.25)
    The later fragment must overlap the target in time or start at most this
    many seconds after it ends.  A real repeat separated by a longer pause is
    preserved.
``max_leading`` (4)
    At most this many normalized characters may precede the repeated region in
    the later fragment.  A larger leading prefix blocks the merge.
``min_overlap_ratio`` (0.35)
    The overlap must cover at least this share of the shorter of the two
    normalized texts.  Containment always reaches 1.0, so the ratio mainly
    guards partial suffix/prefix matches.
``max_lookback`` (8)
    Only the last this many surviving fragments are considered as merge
    targets.  Older fragments are "near neighbours" only in a loose sense.
``case_sensitive`` (True)
    By default only whitespace, punctuation and control/format characters are
    ignored.  Pass ``case_sensitive=False`` to fold Latin letter case as well.

Near neighbours and suppressed fragments
----------------------------------------
A later fragment is normally folded into the single preceding fragment that it
repeats.  Sometimes a rollback repeats the tail of an older fragment *and*
every fragment in between before continuing (for example region A, region B,
then a chunk that starts with A's tail followed by B's whole text and new
content).  Targets are therefore tried from the earliest surviving fragment
inside the lookback window to the most recent one, and the first valid one is
used.  A target is valid when it matches in time and text, and every fragment
between the target and the later fragment is also re-transcribed by the later
fragment (its normalized text appears in the later text) and is close to it in
time.  Those intervening fragments are removed and reported in
``covered_indices``; a fragment shorter than ``min_chars`` is only suppressed
this way when its text is repeated in the newly appended tail.  If an
intervening fragment is not covered, the earlier target is skipped; a fragment
is never deleted just because a later one repeats some words.

Returned merge record
---------------------
``merges`` has one entry per absorbed later fragment, in input order::

    {
        "reason": "suffix_prefix",       # see MERGE_REASONS
        "overlap": 5,                    # repeated normalized characters
        "overlap_ratio": 0.625,          # overlap / min(len(previous), len(later))
        "leading": 0,                    # normalized chars before the repeat
        "leading_kept": 0,               # of those, chars kept in the merged text
        "gap": -0.2,                     # later.start - target.end before merging
        "start": 0.0,                    # merged time range
        "end": 3.2,
        "before_text": "今天天气真不错",   # target text before this merge
        "later_text": "天气真不错，我们走吧",  # absorbed fragment's text
        "after_text": "今天天气真不错，我们走吧",  # target text after merging
        "target_index": 0,               # input index of the surviving fragment
        "absorbed_index": 1,             # input index of the absorbed fragment
        "covered_indices": [],           # input indices dropped as covered
    }

``len(merges)`` is the number of absorbed later fragments.  The number of
input fragments removed is ``len(merges) + sum(len(m["covered_indices"]) ...)``.
Input fragments are never modified; surviving fragments are new dicts and keep
any extra keys they carried.
"""
import unicodedata
from collections.abc import Mapping

__all__ = ["MERGE_REASONS", "dedupe_overlapping_fragments", "normalize_text"]

#: Values that can appear in ``merges[i]["reason"]``.
MERGE_REASONS = (
    "identical",                    # same line after normalization
    "later_starts_with_previous",   # later = previous + new content
    "suffix_prefix",                # previous suffix == later prefix
    "suffix_after_leading",         # previous suffix repeats after extra leading chars
    "previous_contained_in_later",  # whole previous line inside the later line
    "later_contained_in_previous",  # whole later line inside the previous line
)

_EPSILON = 1e-9
_QUOTE_CHARS = frozenset("\"'")


def _is_ignorable(char):
    """True for whitespace, punctuation and control/format characters."""
    if char.isspace():
        return True
    return unicodedata.category(char)[0] in ("P", "Z", "C")


def _normalize_with_positions(text, case_sensitive):
    """Return ``(normalized, positions)``; ``positions[i]`` indexes ``text``."""
    chars = []
    positions = []
    for index, char in enumerate(text):
        if _is_ignorable(char):
            continue
        folded = char if case_sensitive else char.lower()
        for normalized_char in folded:
            chars.append(normalized_char)
            positions.append(index)
    return "".join(chars), positions


def normalize_text(text, *, case_sensitive=True):
    """Return ``text`` with whitespace, punctuation and control chars removed.

    This is the comparison form used to find repeated speech.  It never
    changes the text that ends up in the merged fragment.  Pass
    ``case_sensitive=False`` to also fold Latin letter case.
    """
    source = "" if text is None else str(text)
    normalized, _ = _normalize_with_positions(source, case_sensitive)
    return normalized


def _within_gap(first_start, first_end, second_start, second_end, max_gap):
    """True when two time ranges overlap or are at most ``max_gap`` apart."""
    return (
        second_start - first_end <= max_gap + _EPSILON
        and first_start - second_end <= max_gap + _EPSILON
    )


def _trim_merge_seam(text):
    """Drop the target's closing punctuation where the later text continues.

    Chunks from ASR often end with a sentence mark that is not really the end
    of the sentence.  When the later fragment continues past the repeated
    region, its own punctuation (the mark right after the overlap, or its
    final mark) is the better one.  Closing quotes/brackets are kept so a
    quoted phrase stays balanced.
    """
    end = len(text)
    while end > 0:
        char = text[end - 1]
        if not _is_ignorable(char):
            break
        category = unicodedata.category(char)
        if category in ("Ps", "Pe", "Pi", "Pf") or char in _QUOTE_CHARS:
            break
        end -= 1
    return text[:end]


def _drop_repeated_closing_quote(target_part, remainder):
    """Avoid ``」」`` when both sides carry the same closing quote at the seam."""
    if not target_part or not remainder or remainder[0] != target_part[-1]:
        return remainder
    char = remainder[0]
    if char in _QUOTE_CHARS or unicodedata.category(char) in ("Pe", "Pf"):
        return remainder[1:]
    return remainder


def _best_overlap(previous, later, max_leading):
    """Find the strongest repeated region between two normalized lines.

    Returns ``(overlap, leading, reason)`` or ``None``.  ``overlap`` is the
    number of normalized characters that are repeated; ``leading`` is how many
    characters of ``later`` precede that repeat.  Only a suffix of ``previous``
    that reappears in ``later`` (at the start or after at most ``max_leading``
    extra characters) and full containment of either line in the other count.
    A match that stops in the middle of both lines is not enough evidence for a
    rollback and is ignored.
    """
    previous_len = len(previous)
    later_len = len(later)
    if previous_len == 0 or later_len == 0:
        return None

    best = None  # ((overlap, -leading), overlap, leading)

    def consider(overlap, leading):
        nonlocal best
        if overlap <= 0:
            return
        key = (overlap, -leading)
        if best is None or key > best[0]:
            best = (key, overlap, leading)

    # The whole previous line at the start of the later one (or identical).
    if later.startswith(previous):
        consider(previous_len, 0)

    # The whole previous line inside the later one, after a few extra chars.
    if previous_len < later_len:
        scan = min(max_leading, later_len - previous_len)
        for leading in range(1, scan + 1):
            if later[leading:leading + previous_len] == previous:
                consider(previous_len, leading)
                break

    # The whole later line is contained in the previous one.
    if later_len <= previous_len and later in previous:
        consider(later_len, 0)

    # A suffix of the previous line that matches the later line, either at its
    # start or after at most max_leading extra characters.
    for leading in range(0, min(max_leading, later_len - 1) + 1):
        limit = min(previous_len, later_len - leading)
        for overlap in range(limit, 0, -1):
            if previous[previous_len - overlap:] == later[leading:leading + overlap]:
                consider(overlap, leading)
                break

    if best is None:
        return None
    _, overlap, leading = best
    if leading == 0:
        if overlap == previous_len and overlap == later_len:
            reason = "identical"
        elif overlap == previous_len:
            reason = "later_starts_with_previous"
        elif overlap == later_len:
            reason = "later_contained_in_previous"
        else:
            reason = "suffix_prefix"
    elif overlap == previous_len:
        reason = "previous_contained_in_later"
    else:
        reason = "suffix_after_leading"
    return overlap, leading, reason


def _find_merge(output, start, end, norm, *, min_chars, max_gap, max_leading,
                min_overlap_ratio, max_lookback, rollback_only=False):
    """Return the merge candidate for a later fragment, or ``None``.

    Targets are tried from the earliest surviving fragment inside the lookback
    window to the most recent one; the first fully valid target wins so that a
    rollback covering several fragments collapses into a single fragment.
    """
    if not norm:
        return None
    lowest = max(0, len(output) - max_lookback)
    for target_pos in range(lowest, len(output)):
        target = output[target_pos]
        target_fragment = target["fragment"]
        previous_norm = target["norm"]
        if not previous_norm:
            continue
        if not _within_gap(target_fragment["start"], target_fragment["end"], start, end, max_gap):
            continue
        match = _best_overlap(previous_norm, norm, max_leading)
        if match is None:
            continue
        overlap, leading, reason = match
        if overlap < min_chars:
            continue
        shorter = min(len(previous_norm), len(norm))
        overlap_ratio = overlap / shorter
        if overlap_ratio + _EPSILON < min_overlap_ratio:
            continue
        gap = start - target_fragment["end"]

        # Automatic transcription cleanup must not erase a line break or a
        # genuinely repeated utterance.  Restrict it to one-to-one rollbacks
        # where both fragments carry unique content, the repeated tail starts
        # exactly at the later fragment's first character, the overlap is long
        # enough to be unlikely to be a shared grammatical ending (e.g. two
        # similar quiz questions), and the audio times actually overlap.
        # Containment ("お願いします" after "よろしくお願いします") and shifted  # cjk-ok
        # leading words are left for proofreading because they are often real
        # repetitions or carry a meaningful correction.
        if rollback_only:
            if leading != 0 or reason not in ("suffix_prefix", "later_starts_with_previous"):
                continue
            if reason == "suffix_prefix":
                if overlap < max(min_chars, 8) or overlap_ratio + _EPSILON < 0.6:
                    continue
            if gap >= -_EPSILON:
                continue
            if target_pos + 1 < len(output):
                continue

        remainder_norm = norm[leading + overlap:]
        between = output[target_pos + 1:]
        covered = []
        for record in between:
            record_norm = record["norm"]
            if not record_norm or record_norm not in norm:
                break
            # Very short fragments are only suppressed when the later text
            # repeats them in the new tail; otherwise min_chars protects them.
            if len(record_norm) < min_chars and record_norm not in remainder_norm:
                break
            record_fragment = record["fragment"]
            if not _within_gap(record_fragment["start"], record_fragment["end"], start, end, max_gap):
                break
            covered.append(record)
        if len(covered) != len(between):
            continue

        return {
            "target_pos": target_pos,
            "overlap": overlap,
            "leading": leading,
            "reason": reason,
            "overlap_ratio": overlap_ratio,
            "gap": gap,
            "covered": covered,
        }
    return None


def _copy_fragment(fragment, start, end, text):
    copy = dict(fragment)
    copy["start"] = start
    copy["end"] = end
    copy["text"] = text
    return copy


def dedupe_overlapping_fragments(
    fragments,
    *,
    min_chars=4,
    max_gap=0.25,
    max_leading=4,
    min_overlap_ratio=0.35,
    max_lookback=8,
    case_sensitive=True,
    rollback_only=False,
):
    """Merge time-adjacent ASR fragments that repeat each other's text.

    ``fragments`` is an iterable of mappings with ``start`` (float seconds),
    ``end`` (float seconds) and ``text`` (str), normally in chronological
    order; the input is never modified.  See the module docstring for the
    merge rules, the keyword-only safety limits and the shape of each entry in
    the returned ``merges`` list.

    Returns ``(deduped, merges)`` where ``deduped`` is a new list of fragment
    dicts in input order (a later fragment is folded into an earlier target) and
    ``merges`` describes every fold for diagnostics.

    With ``rollback_only=True`` the pass is deliberately narrower, for an
    automatic pre-translation cleanup where changing line breaks or deleting a
    real repeated response is costly.  It only folds a one-to-one pair when:

    * the repeated region starts at the later fragment's first character
      (``leading == 0``);
    * the reason is ``suffix_prefix`` (both sides have unique content) with at
      least 8 overlapping characters and an overlap ratio of 0.6, or
      ``later_starts_with_previous`` (the earlier fragment is an incomplete
      prefix of the later one);
    * the later fragment starts before the earlier one ends (real time overlap);
    * no fragment lies between the pair, so nothing else is absorbed.

    Identical fragments, containment (``later_contained_in_previous`` /
    ``previous_contained_in_later``) and shifted leading words are kept.  They
    can be genuine repetition or a meaningful spoken correction and are better
    handled by proofreading or the quality report.
    """
    min_chars = int(min_chars)
    max_leading = int(max_leading)
    max_lookback = int(max_lookback)
    max_gap = float(max_gap)
    min_overlap_ratio = float(min_overlap_ratio)
    if min_chars < 1:
        raise ValueError("min_chars must be at least 1")
    if max_leading < 0:
        raise ValueError("max_leading must be >= 0")
    if max_gap < 0:
        raise ValueError("max_gap must be >= 0")
    if not 0.0 <= min_overlap_ratio <= 1.0:
        raise ValueError("min_overlap_ratio must be between 0 and 1")
    if max_lookback < 1:
        raise ValueError("max_lookback must be at least 1")

    items = [] if fragments is None else list(fragments)
    output = []
    merges = []

    for index, fragment in enumerate(items):
        if not isinstance(fragment, Mapping):
            raise TypeError("fragment %d must be a mapping with start/end/text" % index)
        try:
            start = float(fragment["start"])
            end = float(fragment["end"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError("fragment %d needs numeric start and end" % index) from exc
        raw_text = fragment.get("text")
        text = "" if raw_text is None else str(raw_text)
        norm, positions = _normalize_with_positions(text, case_sensitive)

        candidate = _find_merge(
            output,
            start,
            end,
            norm,
            min_chars=min_chars,
            max_gap=max_gap,
            max_leading=max_leading,
            min_overlap_ratio=min_overlap_ratio,
            max_lookback=max_lookback,
            rollback_only=rollback_only,
        )
        if candidate is None:
            output.append({
                "fragment": _copy_fragment(fragment, start, end, text),
                "norm": norm,
                "index": index,
            })
            continue

        target = output[candidate["target_pos"]]
        target_fragment = target["fragment"]
        before_text = target_fragment["text"]
        overlap = candidate["overlap"]
        leading = candidate["leading"]
        consumed = leading + overlap

        # Raw tail of the later fragment after the repeated region.  When the
        # repeat reaches the end of its normalized text, all of the later text
        # is repeated (including trailing punctuation) and nothing is appended.
        remainder = ""
        if consumed < len(norm):
            remainder = text[positions[consumed - 1] + 1:]

        # Extras before a fully contained previous line are the missing
        # beginning of a cut-off fragment and are kept, unless they are already
        # the tail of the text emitted before the target (a rollback of earlier
        # fragments), in which case keeping them would duplicate that text.
        extras_kept = ""
        leading_kept = 0
        if candidate["reason"] == "previous_contained_in_later" and leading > 0:
            extras_norm = norm[:leading]
            before_norm = "".join(record["norm"] for record in output[:candidate["target_pos"]])
            already_emitted = 0
            for size in range(min(len(extras_norm), len(before_norm)), 0, -1):
                if extras_norm[:size] == before_norm[-size:]:
                    already_emitted = size
                    break
            if already_emitted < leading:
                raw_begin = positions[already_emitted - 1] + 1 if already_emitted > 0 else 0
                extras_kept = text[raw_begin:positions[leading]]
                leading_kept = leading - already_emitted

        if remainder:
            target_part = _trim_merge_seam(before_text)
            remainder = _drop_repeated_closing_quote(target_part, remainder)
            merged_text = extras_kept + target_part + remainder
        elif extras_kept:
            merged_text = extras_kept + before_text
        else:
            merged_text = before_text

        covered = candidate["covered"]
        merged_start = min(
            [target_fragment["start"], start] + [record["fragment"]["start"] for record in covered]
        )
        merged_end = max(
            [target_fragment["end"], end] + [record["fragment"]["end"] for record in covered]
        )
        covered_indices = [record["index"] for record in covered]

        target_fragment["text"] = merged_text
        target_fragment["start"] = merged_start
        target_fragment["end"] = merged_end
        target["norm"] = normalize_text(merged_text, case_sensitive=case_sensitive)
        if covered:
            del output[candidate["target_pos"] + 1:]

        merges.append({
            "reason": candidate["reason"],
            "overlap": overlap,
            "overlap_ratio": round(candidate["overlap_ratio"], 4),
            "leading": leading,
            "leading_kept": leading_kept,
            "gap": round(candidate["gap"], 3),
            "start": merged_start,
            "end": merged_end,
            "before_text": before_text,
            "later_text": text,
            "after_text": merged_text,
            "target_index": target["index"],
            "absorbed_index": index,
            "covered_indices": covered_indices,
        })

    return [record["fragment"] for record in output], merges
