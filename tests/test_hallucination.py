# -*- coding: utf-8 -*-
"""Unit tests for python/hallucination.py.

Run from the repository root:

    python -m unittest tests.test_hallucination -v

The tests are pure data tests: no audio, no project files, no network, no
third-party packages.  They pin down the 1-based index convention, the rule
A/B thresholds, the review-only behaviour for everything else, and the
"never auto-remove ordinary dialogue" guarantees.

Thresholds under test (kept as literals on purpose so a constant change shows
up as a failing expectation):

* Rule A (single short response): duration <= 2.0s, density < 2.0 chars/s,
  gap_before >= 1.5s, gap_after >= 1.5s.
* Rule B (group of >= 2 short responses): consecutive, join gap <= 0.75s,
  gap_before >= 0.4s, gap_after >= 2.0s, group density < 1.6 chars/s.
* Suspects only: low-density long fragments (duration >= 2.0s,
  density < 2.0 chars/s) and insufficiently isolated short responses.
"""

import copy
import json
import os
import sys
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_PYTHON_DIR = os.path.join(os.path.dirname(_HERE), "python")
if _PYTHON_DIR not in sys.path:
    sys.path.insert(0, _PYTHON_DIR)

import hallucination  # noqa: E402  (path set above, independent of cwd)

REMOVE_KEYS = {"remove", "removed", "suspects"}
RECORD_KEYS = {
    "kind", "scope", "from", "to", "indices", "start", "end", "duration",
    "chars", "density", "gap_before", "gap_after", "current", "reason",
    "score", "rule", "auto_remove",
}


def frag(start, end, text):
    """Build an input fragment."""
    return {"start": start, "end": end, "text": text}


class HallucinationTestCase(unittest.TestCase):
    """Shared schema checks; every test also validates the result shape."""

    def assert_result_shape(self, result):
        self.assertEqual(set(result), REMOVE_KEYS)
        self.assertIsInstance(result["remove"], list)
        self.assertIsInstance(result["removed"], list)
        self.assertIsInstance(result["suspects"], list)
        self.assertEqual(result["remove"], sorted(result["remove"]))
        self.assertEqual(len(result["remove"]), len(set(result["remove"])))
        for index in result["remove"]:
            self.assertIsInstance(index, int)
            self.assertGreaterEqual(index, 1)

        flattened = sorted(
            index for record in result["removed"] for index in record["indices"]
        )
        self.assertEqual(result["remove"], flattened,
                         "remove must be the flattened 1-based removed indices")
        self.assertEqual(len(flattened), len(set(flattened)))

        removed_indices = set(flattened)
        suspect_indices = set()
        for record in result["removed"]:
            self.assert_record(record, auto=True, result=result)
        for record in result["suspects"]:
            self.assert_record(record, auto=False, result=result)
            suspect_indices.update(record["indices"])
        self.assertFalse(removed_indices & suspect_indices,
                         "a fragment must not be both removed and a suspect")
        for index in result["remove"]:
            self.assertNotIn(index, suspect_indices)

        # Evidence is reported in chronological order.
        starts = [(record["start"], record["end"], record["from"])
                  for record in result["removed"]]
        self.assertEqual(starts, sorted(starts))
        starts = [(record["start"], record["end"], record["from"])
                  for record in result["suspects"]]
        self.assertEqual(starts, sorted(starts))

    def assert_record(self, record, auto, result):
        self.assertEqual(set(record), RECORD_KEYS)
        self.assertEqual(record["kind"], "non_speech_hallucination")
        self.assertIn(record["scope"], ("fragment", "group"))
        self.assertIsInstance(record["from"], int)
        self.assertIsInstance(record["to"], int)
        self.assertIsInstance(record["indices"], list)
        self.assertTrue(record["indices"])
        self.assertTrue(all(isinstance(index, int) for index in record["indices"]))
        self.assertEqual(record["indices"], sorted(record["indices"]))
        self.assertEqual(record["from"], record["indices"][0])
        self.assertEqual(record["to"], record["indices"][-1])
        self.assertLessEqual(record["start"], record["end"])
        self.assertGreaterEqual(record["duration"], 0.0)
        self.assertAlmostEqual(record["duration"],
                               record["end"] - record["start"], places=2)
        self.assertIsInstance(record["chars"], int)
        self.assertGreaterEqual(record["chars"], 0)
        if record["density"] is not None:
            self.assertIsInstance(record["density"], float)
            self.assertGreaterEqual(record["density"], 0.0)
        self.assertIsInstance(record["gap_before"], float)
        self.assertGreaterEqual(record["gap_before"], 0.0)
        if record["gap_after"] is not None:
            self.assertIsInstance(record["gap_after"], float)
            self.assertGreaterEqual(record["gap_after"], 0.0)
        self.assertIsInstance(record["current"], str)
        self.assertTrue(record["current"].strip())
        self.assertIsInstance(record["reason"], str)
        self.assertTrue(record["reason"].strip())
        self.assertIsInstance(record["score"], float)
        self.assertGreater(record["score"], 0.0)
        self.assertLessEqual(record["score"], 1.0)
        self.assertEqual(record["auto_remove"], auto)
        if auto:
            self.assertIn(record["rule"], ("A", "B"))
            self.assertIn(record["rule"], record["reason"])
            self.assertIn(record["from"], result["remove"])
            self.assertIn(record["to"], result["remove"])
            for index in record["indices"]:
                self.assertIn(index, result["remove"])
        else:
            self.assertIsNone(record["rule"])
            for index in record["indices"]:
                self.assertNotIn(index, result["remove"])
        if record["scope"] == "group":
            self.assertGreaterEqual(len(record["indices"]), 2)
        else:
            self.assertEqual(len(record["indices"]), 1)

    def detect(self, fragments, pieces=None, **kwargs):
        """Call the module and validate the common result shape."""
        result = hallucination.detect_hallucinations(fragments, pieces, **kwargs)
        self.assert_result_shape(result)
        return result


# ---------------------------------------------------------------------------
# Empty / single input
# ---------------------------------------------------------------------------


class EmptyAndSingleInputTests(HallucinationTestCase):
    def test_empty_input_returns_empty_result(self):
        empty = {"remove": [], "removed": [], "suspects": []}
        self.assertEqual(self.detect([]), empty)
        self.assertEqual(self.detect([], pieces=[]), empty)
        self.assertEqual(self.detect(None), empty)
        self.assertEqual(self.detect(None, pieces=None), empty)
        # A fragment with no text has nothing to review or remove.
        self.assertEqual(self.detect([{"start": 0.0, "end": 2.0, "text": None}]), empty)
        self.assertEqual(self.detect([frag(0.0, 2.0, "   ")]), empty)

    def test_single_isolated_short_response_is_only_a_suspect(self):
        # With no following fragment the post-gap is unknown, so even a
        # stretched lone "ごめん" must not be auto-removed.  It is reported.  # cjk-ok
        fragments = [frag(2.0, 3.6, "ごめん")]
        snapshot = copy.deepcopy(fragments)
        result = self.detect(fragments)
        self.assertEqual(fragments, snapshot)
        self.assertEqual(result["remove"], [])
        self.assertEqual(result["removed"], [])
        self.assertEqual(len(result["suspects"]), 1)
        suspect = result["suspects"][0]
        self.assertEqual(suspect["scope"], "fragment")
        self.assertEqual(suspect["from"], 1)
        self.assertEqual(suspect["to"], 1)
        self.assertEqual(suspect["indices"], [1])
        self.assertEqual(suspect["current"], "ごめん")
        self.assertAlmostEqual(suspect["start"], 2.0)
        self.assertAlmostEqual(suspect["end"], 3.6)
        self.assertAlmostEqual(suspect["duration"], 1.6)
        self.assertEqual(suspect["chars"], 3)
        self.assertAlmostEqual(suspect["density"], 3 / 1.6, places=3)
        self.assertAlmostEqual(suspect["gap_before"], 2.0)  # measured from media start
        self.assertIsNone(suspect["gap_after"])
        self.assertIn("缺少后续语音间隔", suspect["reason"])
        self.assertGreater(suspect["score"], 0.0)

    def test_single_normal_fragment_yields_nothing(self):
        result = self.detect([frag(2.0, 3.0, "今日はいい天気ですね")])
        self.assertEqual(result, {"remove": [], "removed": [], "suspects": []})

    def test_single_low_density_long_fragment_is_only_a_suspect(self):
        # 10 seconds and 14 visible characters with nothing before or after:
        # suspicious, but never auto-removed (no rule covers long fragments).
        fragments = [frag(10.0, 20.0, "あの、その、えっと、待ってください")]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [])
        self.assertEqual(result["removed"], [])
        self.assertEqual(len(result["suspects"]), 1)
        suspect = result["suspects"][0]
        self.assertEqual(suspect["scope"], "fragment")
        self.assertEqual(suspect["from"], 1)
        self.assertEqual(suspect["chars"], 14)
        self.assertAlmostEqual(suspect["density"], 1.4, places=2)
        self.assertAlmostEqual(suspect["gap_before"], 10.0)
        self.assertIsNone(suspect["gap_after"])
        self.assertIn("仅作为可疑项", suspect["reason"])
        self.assertIn("密度", suspect["reason"])
        self.assertIsNone(suspect["rule"])
        self.assertFalse(suspect["auto_remove"])


# ---------------------------------------------------------------------------
# Rule A: isolated single short response
# ---------------------------------------------------------------------------


class RuleATests(HallucinationTestCase):
    def test_isolated_short_word_in_music_section_is_removed(self):
        # Real speech ends at 5.0, the word sits in a music gap, real speech
        # resumes at 14.0.  "ごめん" is stretched to 1.8s => 1.67 chars/s.  # cjk-ok
        fragments = [
            frag(4.0, 5.0, "前の台詞です"),
            frag(10.0, 11.8, "ごめん"),
            frag(14.0, 15.0, "次の台詞です"),
        ]
        snapshot = copy.deepcopy(fragments)
        result = self.detect(fragments)
        self.assertEqual(fragments, snapshot, "input fragments must not be mutated")
        self.assertEqual(result["remove"], [2])
        self.assertEqual(result["suspects"], [])
        self.assertEqual(len(result["removed"]), 1)
        record = result["removed"][0]
        self.assertEqual(record["scope"], "fragment")
        self.assertEqual(record["rule"], "A")
        self.assertTrue(record["auto_remove"])
        self.assertEqual(record["from"], 2)
        self.assertEqual(record["to"], 2)
        self.assertEqual(record["indices"], [2])
        self.assertEqual(record["current"], "ごめん")
        self.assertAlmostEqual(record["start"], 10.0)
        self.assertAlmostEqual(record["end"], 11.8)
        self.assertAlmostEqual(record["duration"], 1.8)
        self.assertEqual(record["chars"], 3)
        self.assertAlmostEqual(record["density"], 3 / 1.8, places=2)
        self.assertAlmostEqual(record["gap_before"], 5.0)   # 10.0 - 5.0
        self.assertAlmostEqual(record["gap_after"], 2.2)    # 14.0 - 11.8
        self.assertIn("规则A", record["reason"])
        self.assertGreater(record["score"], 0.7)

    def test_isolated_short_word_at_recording_head_is_removed(self):
        # Opening-music case: no fragment before the word, so the pre-gap is
        # measured from media time 0 (6.0s of music/silence).
        fragments = [
            frag(6.0, 7.8, "ごめん"),
            frag(10.0, 11.0, "最初の台詞です"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [1])
        record = result["removed"][0]
        self.assertEqual(record["rule"], "A")
        self.assertAlmostEqual(record["gap_before"], 6.0)
        self.assertAlmostEqual(record["gap_after"], 2.2)
        self.assertEqual(record["indices"], [1])

    def test_rule_a_gap_thresholds_are_inclusive(self):
        # gap_before == 1.5 and gap_after == 1.5 exactly -> still removed.
        fragments = [
            frag(4.0, 5.0, "前の台詞です"),      # ends 5.0
            frag(6.5, 8.3, "ごめん"),            # starts 6.5 => pre 1.5; 3/1.8 = 1.67
            frag(9.8, 10.8, "次の台詞です"),      # starts 9.8 => post 1.5
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [2])
        record = result["removed"][0]
        self.assertAlmostEqual(record["gap_before"], 1.5)
        self.assertAlmostEqual(record["gap_after"], 1.5)

    def test_rule_a_just_below_a_gap_threshold_is_suspect_only(self):
        with self.subTest(side="before"):
            # pre = 6.5 - 5.01 = 1.49; post = 1.5.
            fragments = [
                frag(4.0, 5.01, "前の台詞です"),
                frag(6.5, 8.3, "ごめん"),
                frag(9.8, 10.8, "次の台詞です"),
            ]
            result = self.detect(fragments)
            self.assertEqual(result["remove"], [])
            self.assertEqual(result["removed"], [])
            self.assertEqual(len(result["suspects"]), 1)
            suspect = result["suspects"][0]
            self.assertEqual(suspect["scope"], "fragment")
            self.assertAlmostEqual(suspect["gap_before"], 1.49)
            self.assertAlmostEqual(suspect["gap_after"], 1.5)
            self.assertIn("前间隔<1.5s", suspect["reason"])
            self.assertIsNone(suspect["rule"])
            self.assertFalse(suspect["auto_remove"])
        with self.subTest(side="after"):
            # pre = 1.5; post = 9.79 - 8.3 = 1.49.
            fragments = [
                frag(4.0, 5.0, "前の台詞です"),
                frag(6.5, 8.3, "ごめん"),
                frag(9.79, 10.8, "次の台詞です"),
            ]
            result = self.detect(fragments)
            self.assertEqual(result["remove"], [])
            self.assertEqual(result["removed"], [])
            self.assertEqual(len(result["suspects"]), 1)
            suspect = result["suspects"][0]
            self.assertAlmostEqual(suspect["gap_after"], 1.49)
            self.assertIn("后间隔<1.5s", suspect["reason"])
            self.assertFalse(suspect["auto_remove"])

    def test_short_response_adjacent_to_real_speech_is_not_removed(self):
        # Two short responses close to a speech fragment: the nearby fragment
        # is a non-group fragment for each and keeps the gap small.
        fragments = [
            frag(10.0, 11.0, "本当にごめんなさい"),
            frag(11.05, 11.45, "いや"),
            frag(16.0, 17.0, "次の場面です"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [])
        self.assertEqual(result["removed"], [])
        self.assertEqual(result["suspects"], [])

    def test_rule_a_duration_boundary(self):
        with self.subTest(duration="exactly_2.0"):
            # duration == 2.0s (inclusive), 3/2.0 = 1.5 chars/s.
            fragments = [
                frag(4.0, 5.0, "前の台詞です"),
                frag(10.0, 12.0, "ごめん"),
                frag(15.0, 16.0, "次の台詞です"),
            ]
            result = self.detect(fragments)
            self.assertEqual(result["remove"], [2])
            record = result["removed"][0]
            self.assertAlmostEqual(record["duration"], 2.0)
            self.assertAlmostEqual(record["density"], 1.5)
        with self.subTest(duration="2.01"):
            # duration > 2.0s: rule A must not fire; it stays a suspect.
            fragments = [
                frag(4.0, 5.0, "前の台詞です"),
                frag(10.0, 12.01, "ごめん"),
                frag(15.0, 16.0, "次の台詞です"),
            ]
            result = self.detect(fragments)
            self.assertEqual(result["remove"], [])
            self.assertEqual(result["removed"], [])
            self.assertEqual(len(result["suspects"]), 1)
            suspect = result["suspects"][0]
            self.assertIn("时长>2.0s", suspect["reason"])
            self.assertFalse(suspect["auto_remove"])

    def test_rule_a_density_boundary(self):
        with self.subTest(density="exactly_2.0"):
            # "ごめん" = 3 chars over 1.5s = 2.0 chars/s -> not < 2.0.  # cjk-ok
            fragments = [
                frag(8.0, 9.0, "前の台詞です"),
                frag(11.0, 12.5, "ごめん"),
                frag(15.0, 16.0, "次の台詞です"),
            ]
            result = self.detect(fragments)
            self.assertEqual(result["remove"], [])
            self.assertEqual(result["removed"], [])
            self.assertEqual(len(result["suspects"]), 1)
            suspect = result["suspects"][0]
            self.assertAlmostEqual(suspect["density"], 2.0)
            self.assertIn("密度≥2.0字/秒", suspect["reason"])
            self.assertFalse(suspect["auto_remove"])
        with self.subTest(density="just_below_2.0"):
            # 3 chars over 1.6s = 1.875 chars/s -> auto-removed.
            fragments = [
                frag(8.0, 9.0, "前の台詞です"),
                frag(11.0, 12.6, "ごめん"),
                frag(15.0, 16.0, "次の台詞です"),
            ]
            result = self.detect(fragments)
            self.assertEqual(result["remove"], [2])
            record = result["removed"][0]
            self.assertAlmostEqual(record["density"], 1.875)

    def test_rule_a_does_not_fire_at_tail_without_following_speech(self):
        fragments = [
            frag(4.0, 5.0, "前の台詞です"),
            frag(10.0, 11.8, "ごめん"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [])
        self.assertEqual(result["removed"], [])
        self.assertEqual(len(result["suspects"]), 1)
        suspect = result["suspects"][0]
        self.assertIsNone(suspect["gap_after"])
        self.assertIn("缺少后续语音间隔", suspect["reason"])


# ---------------------------------------------------------------------------
# Rule B: group of short responses
# ---------------------------------------------------------------------------


class RuleBTests(HallucinationTestCase):
    def test_consecutive_short_responses_are_removed_as_one_group(self):
        fragments = [
            frag(15.0, 16.0, "前の台詞です"),        # 1
            frag(16.1, 17.0, "まだ続いています"),    # 2, ends 17.0
            frag(18.0, 19.2, "はい"),               # 3, pre = 1.0
            frag(19.5, 20.7, "うん"),               # 4, gap 0.3
            frag(21.0, 22.2, "そう"),               # 5, gap 0.3
            frag(25.0, 26.0, "次の台詞です"),        # 6, post = 2.8
        ]
        snapshot = copy.deepcopy(fragments)
        result = self.detect(fragments)
        self.assertEqual(fragments, snapshot)
        self.assertEqual(result["remove"], [3, 4, 5])
        self.assertEqual(result["suspects"], [])
        self.assertEqual(len(result["removed"]), 1, "a group is one decision")
        record = result["removed"][0]
        self.assertEqual(record["scope"], "group")
        self.assertEqual(record["rule"], "B")
        self.assertTrue(record["auto_remove"])
        self.assertEqual(record["from"], 3)
        self.assertEqual(record["to"], 5)
        self.assertEqual(record["indices"], [3, 4, 5])
        self.assertEqual(record["current"], "はい うん そう")
        self.assertEqual(record["chars"], 6)
        self.assertAlmostEqual(record["start"], 18.0)
        self.assertAlmostEqual(record["end"], 22.2)
        self.assertAlmostEqual(record["duration"], 4.2)
        self.assertAlmostEqual(record["density"], 6 / 4.2, places=2)  # ~1.43
        self.assertAlmostEqual(record["gap_before"], 1.0)
        self.assertAlmostEqual(record["gap_after"], 2.8)
        self.assertIn("规则B", record["reason"])
        self.assertIn("3条", record["reason"])

    def test_rule_b_thresholds_are_inclusive(self):
        # gap_before == 0.4, gap_after == 2.0, density 6/3.78 ~= 1.587 < 1.6.
        fragments = [
            frag(8.0, 9.6, "前の台詞です"),          # ends 9.6
            frag(10.0, 11.64, "ごめん"),            # starts 10.0 => pre 0.4
            frag(12.14, 13.78, "ごめん"),            # gap 0.5
            frag(15.78, 16.8, "次の台詞です"),        # starts 15.78 => post 2.0
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [2, 3])
        self.assertEqual(len(result["removed"]), 1)
        record = result["removed"][0]
        self.assertEqual(record["scope"], "group")
        self.assertEqual(record["rule"], "B")
        self.assertAlmostEqual(record["gap_before"], 0.4)
        self.assertAlmostEqual(record["gap_after"], 2.0)
        self.assertAlmostEqual(record["duration"], 3.78)
        self.assertAlmostEqual(record["density"], 6 / 3.78, places=2)

    def test_rule_b_pre_gap_below_threshold_is_suspect_only(self):
        # pre = 10.0 - 9.61 = 0.39 < 0.4; post = 2.0; density ~1.587.
        fragments = [
            frag(8.0, 9.61, "前の台詞です"),
            frag(10.0, 11.64, "ごめん"),
            frag(12.14, 13.78, "ごめん"),
            frag(15.78, 16.8, "次の台詞です"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [])
        self.assertEqual(result["removed"], [])
        self.assertEqual(len(result["suspects"]), 1)
        suspect = result["suspects"][0]
        self.assertEqual(suspect["scope"], "group")
        self.assertEqual(suspect["indices"], [2, 3])
        self.assertEqual(suspect["current"], "ごめん ごめん")
        self.assertAlmostEqual(suspect["gap_before"], 0.39)
        self.assertAlmostEqual(suspect["gap_after"], 2.0)
        self.assertLess(suspect["density"], 1.6)
        self.assertIn("组前间隔<0.4s", suspect["reason"])
        self.assertIsNone(suspect["rule"])
        self.assertFalse(suspect["auto_remove"])

    def test_rule_b_post_gap_below_threshold_is_suspect_only(self):
        # pre = 0.4; post = 15.77 - 13.78 = 1.99 < 2.0.
        fragments = [
            frag(8.0, 9.6, "前の台詞です"),
            frag(10.0, 11.64, "ごめん"),
            frag(12.14, 13.78, "ごめん"),
            frag(15.77, 16.8, "次の台詞です"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [])
        self.assertEqual(result["removed"], [])
        self.assertEqual(len(result["suspects"]), 1)
        suspect = result["suspects"][0]
        self.assertEqual(suspect["scope"], "group")
        self.assertEqual(suspect["indices"], [2, 3])
        self.assertAlmostEqual(suspect["gap_before"], 0.4)
        self.assertAlmostEqual(suspect["gap_after"], 1.99)
        self.assertIn("组后间隔<2.0s", suspect["reason"])
        self.assertFalse(suspect["auto_remove"])

    def test_rule_b_density_boundary(self):
        with self.subTest(density="exactly_1.6"):
            # Group span 10.0..13.75 = 3.75s, 6 chars => 1.6 chars/s exactly.
            fragments = [
                frag(8.0, 9.0, "前の台詞です"),
                frag(10.0, 11.625, "ごめん"),
                frag(12.125, 13.75, "ごめん"),
                frag(16.0, 17.0, "次の台詞です"),
            ]
            result = self.detect(fragments)
            self.assertEqual(result["remove"], [])
            self.assertEqual(result["removed"], [])
            self.assertEqual(len(result["suspects"]), 1)
            suspect = result["suspects"][0]
            self.assertEqual(suspect["scope"], "group")
            self.assertAlmostEqual(suspect["density"], 1.6)
            self.assertAlmostEqual(suspect["gap_before"], 1.0)
            self.assertAlmostEqual(suspect["gap_after"], 2.25)
            self.assertIn("组密度≥1.6字/秒", suspect["reason"])
            self.assertFalse(suspect["auto_remove"])
        with self.subTest(density="just_below_1.6"):
            # Group span 10.0..13.78 = 3.78s, 6 chars => 1.587 chars/s.
            fragments = [
                frag(8.0, 9.0, "前の台詞です"),
                frag(10.0, 11.64, "ごめん"),
                frag(12.14, 13.78, "ごめん"),
                frag(16.0, 17.0, "次の台詞です"),
            ]
            result = self.detect(fragments)
            self.assertEqual(result["remove"], [2, 3])
            record = result["removed"][0]
            self.assertEqual(record["scope"], "group")
            self.assertAlmostEqual(record["density"], 6 / 3.78, places=3)
            self.assertAlmostEqual(record["gap_after"], 2.22, places=2)

    def test_group_density_uses_the_whole_group_span(self):
        # Two 1.2s words 0.6s apart: span 3.0s => 4/3.0 = 1.33 (< 1.6).
        # Summing only the spoken durations (2.4s) would give 1.67 and miss it.
        fragments = [
            frag(8.5, 9.5, "前の台詞です"),      # ends 9.5
            frag(10.0, 11.2, "はい"),            # pre 0.5
            frag(11.8, 13.0, "うん"),            # join gap 0.6 <= 0.75
            frag(16.0, 17.0, "次の台詞です"),      # post 3.0
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [2, 3])
        record = result["removed"][0]
        self.assertEqual(record["scope"], "group")
        self.assertEqual(record["rule"], "B")
        self.assertAlmostEqual(record["start"], 10.0)
        self.assertAlmostEqual(record["end"], 13.0)
        self.assertAlmostEqual(record["duration"], 3.0)
        self.assertEqual(record["chars"], 4)
        self.assertAlmostEqual(record["density"], 4 / 3.0, places=2)
        self.assertAlmostEqual(record["gap_before"], 0.5)
        self.assertAlmostEqual(record["gap_after"], 3.0)

    def test_group_join_gap_boundary(self):
        with self.subTest(join_gap="0.75_joins"):
            # 12.39 - 11.64 = 0.75 exactly; group span 4.03s => 1.489 chars/s.
            fragments = [
                frag(8.5, 9.6, "前の台詞です"),      # pre 0.4
                frag(10.0, 11.64, "ごめん"),
                frag(12.39, 14.03, "ごめん"),
                frag(16.5, 17.5, "次の台詞です"),      # post 2.47
            ]
            result = self.detect(fragments)
            self.assertEqual(result["remove"], [2, 3])
            record = result["removed"][0]
            self.assertEqual(record["scope"], "group")
            self.assertEqual(record["indices"], [2, 3])
            self.assertAlmostEqual(record["density"], 6 / 4.03, places=2)
        with self.subTest(join_gap="0.76_does_not_join"):
            # 0.76 > 0.75: each fragment is a separate single.  Each is
            # adjacent to the other (0.76s), so neither is isolated enough
            # for rule A, and nothing may be auto-removed.
            fragments = [
                frag(8.5, 9.6, "前の台詞です"),
                frag(10.0, 11.64, "ごめん"),
                frag(12.40, 14.04, "ごめん"),
                frag(16.5, 17.5, "次の台詞です"),
            ]
            result = self.detect(fragments)
            self.assertEqual(result["remove"], [])
            self.assertEqual(result["removed"], [])
            self.assertTrue(all(not item["auto_remove"] for item in result["suspects"]))

    def test_group_is_broken_by_a_non_short_fragment(self):
        # If "はい" and "うん" were treated as one group (ignoring the line in  # cjk-ok
        # between), the group density would be 4/3.6 = 1.11 and rule B would
        # fire.  The non-short fragment between them must break the group.
        fragments = [
            frag(4.0, 5.0, "前の台詞です"),          # ends 5.0
            frag(10.0, 11.5, "はい"),               # single: post 0.1
            frag(11.6, 12.0, "ちょっと待って"),      # non-short, breaks the run
            frag(12.1, 13.6, "うん"),               # single: pre 0.1, post 2.4
            frag(16.0, 17.0, "次の台詞です"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result, {"remove": [], "removed": [], "suspects": []})

    def test_tail_group_without_following_speech_is_suspect_only(self):
        # pre = 1.0, join gap 0.3, group density 4/2.7 = 1.48, but gap_after
        # is unknown because nothing follows the group.
        fragments = [
            frag(8.0, 9.0, "前の台詞です"),
            frag(10.0, 11.2, "はい"),
            frag(11.5, 12.7, "うん"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [])
        self.assertEqual(result["removed"], [])
        self.assertEqual(len(result["suspects"]), 1)
        suspect = result["suspects"][0]
        self.assertEqual(suspect["scope"], "group")
        self.assertEqual(suspect["indices"], [2, 3])
        self.assertAlmostEqual(suspect["density"], 4 / 2.7, places=2)
        self.assertIsNone(suspect["gap_after"])
        self.assertIn("缺少组后语音间隔", suspect["reason"])
        self.assertFalse(suspect["auto_remove"])

    def test_fast_consecutive_apologies_with_pause_are_not_removed(self):
        # Real rapid "ごめん" "ごめん": 0.7s each, 0.2s apart => group density  # cjk-ok
        # 6/1.6 = 3.75 chars/s, far above 1.6.  Even with pre 0.5 and post
        # 2.5, rule B must not fire and the group is too dense to be a suspect.
        fragments = [
            frag(8.0, 9.0, "前の台詞です"),
            frag(9.5, 10.2, "ごめん"),
            frag(10.4, 11.1, "ごめん"),
            frag(13.6, 14.6, "次の台詞です"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result, {"remove": [], "removed": [], "suspects": []})


# ---------------------------------------------------------------------------
# Dialogue safety: real short responses must never be auto-removed
# ---------------------------------------------------------------------------


class DialogueSafetyTests(HallucinationTestCase):
    def test_dense_dialogue_backchannels_are_left_alone(self):
        fragments = [
            frag(10.0, 11.0, "ねえ、聞いてる？"),
            frag(11.1, 11.5, "うん"),          # pre 0.1, post 0.1
            frag(11.6, 12.6, "ちょっと待って"),
            frag(12.7, 13.1, "はい"),          # pre 0.1, post 0.1
            frag(13.2, 14.4, "今行くから"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result, {"remove": [], "removed": [], "suspects": []})

    def test_dialogue_short_response_after_a_pause_is_only_a_suspect(self):
        # A perfectly normal answer after a 1.6s pause, followed by a 1.5s
        # pause.  It is spoken at 2/0.7 = 2.86 chars/s (not stretched), so
        # rule A's density criterion fails: kept, and reported for review.
        fragments = [
            frag(10.0, 11.0, "もう行くの？"),
            frag(12.6, 13.3, "うん"),          # pre 1.6, post 1.5, dur 0.7
            frag(14.8, 16.0, "それじゃあ、元気でね"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [])
        self.assertEqual(result["removed"], [])
        self.assertEqual(len(result["suspects"]), 1)
        suspect = result["suspects"][0]
        self.assertEqual(suspect["scope"], "fragment")
        self.assertEqual(suspect["current"], "うん")
        self.assertAlmostEqual(suspect["gap_before"], 1.6)
        self.assertAlmostEqual(suspect["gap_after"], 1.5)
        self.assertAlmostEqual(suspect["duration"], 0.7)
        self.assertAlmostEqual(suspect["density"], 2 / 0.7, places=2)
        self.assertIn("密度≥2.0字/秒", suspect["reason"])
        self.assertIsNone(suspect["rule"])
        self.assertFalse(suspect["auto_remove"])

    def test_dialogue_short_response_tightly_adjacent_to_speech_is_not_flagged(self):
        # "いや" answers an apology and is followed, 0.05s later, by the next  # cjk-ok
        # sentence.  It has context on the left, so it is neither removed nor
        # reported as a suspect even though there is a long pause afterwards.
        fragments = [
            frag(10.0, 11.0, "本当にごめんなさい"),
            frag(11.05, 11.45, "いや"),        # pre 0.05, post 0.05
            frag(11.5, 13.0, "顔を上げてください"),
            frag(16.0, 17.0, "次の場面です"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result, {"remove": [], "removed": [], "suspects": []})

    def test_real_dialogue_group_is_not_removed_or_flagged(self):
        # "ごめん" + "うん" are a real two-line exchange inside dialogue:  # cjk-ok
        # pre gap 0.2s, post gap 0.2s; group density 5/1.6 = 3.13.  Rule B
        # fails on both gaps, and the group is not isolated enough to flag.
        fragments = [
            frag(10.0, 11.0, "本当にすみませんでした"),
            frag(11.2, 12.0, "ごめん"),
            frag(12.2, 12.8, "うん"),
            frag(13.0, 14.5, "次は気をつけます"),
            frag(18.0, 19.0, "それじゃあ行こうか"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result, {"remove": [], "removed": [], "suspects": []})

    def test_real_short_response_tight_after_a_question_is_not_flagged(self):
        # "はい" answers the question before it, then a 2.25s pause follows.  # cjk-ok
        # The preceding speech is 0.05s away, so the answer has context.
        fragments = [
            frag(10.0, 11.0, "もういいの？"),
            frag(11.05, 12.05, "はい"),        # pre 0.05, post 2.25, 2.0 chars/s
            frag(14.3, 15.0, "では、次に参ります"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result, {"remove": [], "removed": [], "suspects": []})

    def test_stretched_answer_attached_to_speech_is_only_a_suspect(self):
        # A long, slow "はい" right after a question: duration 2.2s > 2.0s so  # cjk-ok
        # rule A cannot fire; pre-gap 0.05s rules out the isolation suspect
        # gate, but the low-density rule reports it for review only.
        fragments = [
            frag(10.0, 11.0, "もういいの？"),
            frag(11.05, 13.25, "はい"),        # dur 2.2, density 2/2.2 = 0.91
            frag(15.25, 16.0, "では、次に参ります"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [])
        self.assertEqual(result["removed"], [])
        self.assertEqual(len(result["suspects"]), 1)
        suspect = result["suspects"][0]
        self.assertEqual(suspect["scope"], "fragment")
        self.assertEqual(suspect["indices"], [2])
        self.assertEqual(suspect["current"], "はい")
        self.assertAlmostEqual(suspect["duration"], 2.2)
        self.assertAlmostEqual(suspect["density"], 2 / 2.2, places=2)
        self.assertAlmostEqual(suspect["gap_before"], 0.05)
        self.assertAlmostEqual(suspect["gap_after"], 2.0)
        self.assertIn("仅作为可疑项", suspect["reason"])
        self.assertIsNone(suspect["rule"])
        self.assertFalse(suspect["auto_remove"])

    def test_stretched_short_response_over_two_seconds_is_only_a_suspect(self):
        # Even with enormous gaps (5.0s / 6.0s), a 4.0s "ごめん" is not  # cjk-ok
        # auto-removed because rule A requires duration <= 2.0s.  It remains
        # a short-response suspect (not a low-density duplicate).
        fragments = [
            frag(4.0, 5.0, "前の台詞です"),
            frag(10.0, 14.0, "ごめん"),
            frag(20.0, 21.0, "次の台詞です"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [])
        self.assertEqual(result["removed"], [])
        self.assertEqual(len(result["suspects"]), 1)
        suspect = result["suspects"][0]
        self.assertEqual(suspect["scope"], "fragment")
        self.assertEqual(suspect["indices"], [2])
        self.assertAlmostEqual(suspect["duration"], 4.0)
        self.assertAlmostEqual(suspect["density"], 0.75)
        self.assertAlmostEqual(suspect["gap_before"], 5.0)
        self.assertAlmostEqual(suspect["gap_after"], 6.0)
        self.assertIn("时长>2.0s", suspect["reason"])
        self.assertFalse(suspect["auto_remove"])


# ---------------------------------------------------------------------------
# Low-density long sentences: review only
# ---------------------------------------------------------------------------


class LowDensityTests(HallucinationTestCase):
    LONG_TEXT = "あの、その、えっと、待ってください"  # 14 visible characters

    def test_low_density_long_sentence_is_only_a_suspect(self):
        # 14 chars over 12.0s = 1.17 chars/s (< 2.0).  It sits between two
        # normal lines with a 1.0s pre-gap and a 6.0s post-gap, yet must not
        # be auto-removed: no rule covers long fragments.
        fragments = [
            frag(8.0, 9.0, "普通の台詞です"),
            frag(10.0, 22.0, self.LONG_TEXT),
            frag(28.0, 29.0, "次の台詞です"),
        ]
        snapshot = copy.deepcopy(fragments)
        result = self.detect(fragments)
        self.assertEqual(fragments, snapshot)
        self.assertEqual(result["remove"], [])
        self.assertEqual(result["removed"], [])
        self.assertEqual(len(result["suspects"]), 1)
        suspect = result["suspects"][0]
        self.assertEqual(suspect["scope"], "fragment")
        self.assertEqual(suspect["from"], 2)
        self.assertEqual(suspect["to"], 2)
        self.assertEqual(suspect["indices"], [2])
        self.assertEqual(suspect["current"], self.LONG_TEXT)
        self.assertAlmostEqual(suspect["start"], 10.0)
        self.assertAlmostEqual(suspect["end"], 22.0)
        self.assertAlmostEqual(suspect["duration"], 12.0)
        self.assertEqual(suspect["chars"], 14)
        self.assertAlmostEqual(suspect["density"], 14 / 12.0, places=3)
        self.assertAlmostEqual(suspect["gap_before"], 1.0)
        self.assertAlmostEqual(suspect["gap_after"], 6.0)
        self.assertIn("仅作为可疑项", suspect["reason"])
        self.assertIn("不自动移除", suspect["reason"])
        self.assertIsNone(suspect["rule"])
        self.assertFalse(suspect["auto_remove"])
        self.assertGreater(suspect["score"], 0.5)

    def test_low_density_fragment_inside_tight_dialogue_is_still_only_a_suspect(self):
        # Same sparse long fragment, tightly surrounded by real speech.  The
        # low-density review rule is independent of isolation, but it never
        # places anything in remove.
        fragments = [
            frag(10.0, 11.0, "普通の台詞です"),
            frag(11.05, 23.05, self.LONG_TEXT),
            frag(23.1, 24.0, "次の台詞です"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [])
        self.assertEqual(result["removed"], [])
        self.assertEqual(len(result["suspects"]), 1)
        suspect = result["suspects"][0]
        self.assertEqual(suspect["indices"], [2])
        self.assertAlmostEqual(suspect["gap_before"], 0.05)
        self.assertAlmostEqual(suspect["gap_after"], 0.05)
        self.assertFalse(suspect["auto_remove"])

    def test_exactly_two_chars_per_second_is_not_low_density(self):
        # 4 visible chars over 2.0s = 2.0 chars/s exactly; the low-density
        # threshold is strict (< 2.0), and this text is not a short response.
        fragments = [frag(10.0, 12.0, "行きます")]
        result = self.detect(fragments)
        self.assertEqual(result, {"remove": [], "removed": [], "suspects": []})


# ---------------------------------------------------------------------------
# Optional VAD pieces
# ---------------------------------------------------------------------------


class VadPieceTests(HallucinationTestCase):
    BASE = [
        frag(4.0, 5.0, "前の台詞です"),
        frag(10.0, 11.8, "ごめん"),
        frag(14.0, 15.0, "次の台詞です"),
    ]

    def test_tight_vad_pieces_keep_the_rule_a_removal(self):
        # The word's own region (9.9, 11.9) overlaps it and is ignored; the
        # padded regions of the real speech become the nearest anchors:
        # pre = 10.0 - 5.1 = 4.9, post = 13.9 - 11.8 = 2.1.
        pieces = [(3.9, 5.1), (9.9, 11.9), (13.9, 15.1)]
        snapshot_fragments = copy.deepcopy(self.BASE)
        snapshot_pieces = copy.deepcopy(pieces)
        result = self.detect(self.BASE, pieces)
        self.assertEqual(self.BASE, snapshot_fragments)
        self.assertEqual(pieces, snapshot_pieces)
        self.assertEqual(result["remove"], [2])
        record = result["removed"][0]
        self.assertEqual(record["rule"], "A")
        self.assertAlmostEqual(record["gap_before"], 4.9)
        self.assertAlmostEqual(record["gap_after"], 2.1)

    def test_vad_pieces_accept_mappings_with_start_or_begin(self):
        pieces = [
            {"begin": 3.9, "end": 5.1},
            {"start": 9.9, "end": 11.9},
            {"start": 13.9, "end": 15.1},
        ]
        snapshot = copy.deepcopy(pieces)
        result = self.detect(self.BASE, pieces)
        self.assertEqual(pieces, snapshot)
        self.assertEqual(result["remove"], [2])
        record = result["removed"][0]
        self.assertAlmostEqual(record["gap_before"], 4.9)
        self.assertAlmostEqual(record["gap_after"], 2.1)

    def test_nearby_vad_speech_activity_downgrades_removal_to_suspect(self):
        # A VAD region at 13.0-13.5 (untranscribed speech activity) is only
        # 1.2s after the word: pre 5.0s, post 1.2s.  Rule A needs post >= 1.5s,
        # so the word is no longer auto-removed; it is still isolated enough
        # (pre >= 1.0, post >= 1.0) to be reported as a suspect.
        pieces = [(9.9, 11.9), (13.0, 13.5)]
        result = self.detect(self.BASE, pieces)
        self.assertEqual(result["remove"], [])
        self.assertEqual(result["removed"], [])
        self.assertEqual(len(result["suspects"]), 1)
        suspect = result["suspects"][0]
        self.assertEqual(suspect["scope"], "fragment")
        self.assertEqual(suspect["indices"], [2])
        self.assertAlmostEqual(suspect["gap_before"], 5.0)
        self.assertAlmostEqual(suspect["gap_after"], 1.2)
        self.assertIn("后间隔<1.5s", suspect["reason"])
        self.assertIsNone(suspect["rule"])
        self.assertFalse(suspect["auto_remove"])

    def test_vad_piece_for_the_candidate_itself_is_not_an_anchor(self):
        # Only the word's own (overlapping) region is given.  It must be
        # ignored, otherwise gap_before/gap_after would both become 0 and
        # rule A could never fire for any VAD-segmented fragment.
        pieces = [(9.9, 11.9)]
        result = self.detect(self.BASE, pieces)
        self.assertEqual(result["remove"], [2])
        record = result["removed"][0]
        self.assertAlmostEqual(record["gap_before"], 5.0)
        self.assertAlmostEqual(record["gap_after"], 2.2)

    def test_vad_piece_cannot_enable_a_tail_removal(self):
        # The word is the last fragment; a later VAD region (e.g. music
        # misclassified as speech) must not create a finite post-gap.
        # Without pieces this is a suspect; with pieces it must stay one.
        fragments = [
            frag(4.0, 5.0, "前の台詞です"),
            frag(10.0, 11.8, "ごめん"),
        ]
        pieces = [(9.9, 11.9), (15.0, 16.0)]
        result = self.detect(fragments, pieces)
        self.assertEqual(result["remove"], [])
        self.assertEqual(result["removed"], [])
        self.assertEqual(len(result["suspects"]), 1)
        suspect = result["suspects"][0]
        self.assertEqual(suspect["indices"], [2])
        self.assertIsNone(suspect["gap_after"])
        self.assertFalse(suspect["auto_remove"])


# ---------------------------------------------------------------------------
# Index convention, schema, mixed transcript
# ---------------------------------------------------------------------------


class IndexAndSchemaTests(HallucinationTestCase):
    def test_indices_are_one_based_positions_in_the_original_input(self):
        # Input deliberately out of chronological order; the isolated word is
        # at input position 2 (not position 1 in time order).
        fragments = [
            frag(14.0, 15.0, "次の台詞です"),   # input index 1 (latest)
            frag(10.0, 11.8, "ごめん"),          # input index 2 (removed)
            frag(4.0, 5.0, "前の台詞です"),      # input index 3 (earliest)
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [2])
        record = result["removed"][0]
        self.assertEqual(record["from"], 2)
        self.assertEqual(record["to"], 2)
        self.assertEqual(record["indices"], [2])
        self.assertEqual(record["current"], "ごめん")
        self.assertAlmostEqual(record["gap_before"], 5.0)
        self.assertAlmostEqual(record["gap_after"], 2.2)

    def test_group_indices_refer_to_original_input_positions(self):
        fragments = [
            frag(25.0, 26.0, "次の台詞です"),   # input index 1
            frag(18.0, 19.2, "はい"),           # input index 2
            frag(15.0, 16.0, "前の台詞です"),   # input index 3
            frag(21.0, 22.2, "そう"),           # input index 4
            frag(19.5, 20.7, "うん"),           # input index 5
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [2, 4, 5])
        self.assertEqual(len(result["removed"]), 1)
        record = result["removed"][0]
        self.assertEqual(record["scope"], "group")
        self.assertEqual(record["rule"], "B")
        self.assertEqual(record["indices"], [2, 4, 5])
        self.assertEqual(record["from"], 2)
        self.assertEqual(record["to"], 5)
        # current is in chronological order, not input order.
        self.assertEqual(record["current"], "はい うん そう")
        self.assertAlmostEqual(record["gap_before"], 2.0)   # 18.0 - 16.0
        self.assertAlmostEqual(record["gap_after"], 2.8)    # 25.0 - 22.2

    def test_suspects_have_the_documented_review_fields(self):
        fragments = [
            frag(10.0, 11.0, "もう行くの？"),
            frag(12.6, 13.3, "うん"),
            frag(14.8, 16.0, "気をつけてね"),
        ]
        result = self.detect(fragments)
        suspect = result["suspects"][0]
        for key in ("kind", "start", "end", "current", "reason", "score", "scope"):
            self.assertIn(key, suspect)
        self.assertEqual(suspect["kind"], "non_speech_hallucination")
        self.assertEqual(suspect["current"], "うん")
        self.assertEqual(suspect["start"], 12.6)
        self.assertEqual(suspect["end"], 13.3)
        self.assertEqual(suspect["scope"], "fragment")
        self.assertIsNone(suspect["rule"])
        self.assertFalse(suspect["auto_remove"])

    def test_mixed_transcript_removes_only_high_confidence_items(self):
        long_text = LowDensityTests.LONG_TEXT
        fragments = [
            frag(0.5, 1.0, "前の台詞です"),            # 1
            frag(10.0, 11.8, "ごめん"),                # 2 -> rule A
            frag(14.0, 15.0, "お願いします"),          # 3 -> real response
            frag(15.1, 15.5, "うん"),                  # 4 -> real response
            frag(15.6, 17.0, "ちょっと待って"),        # 5 -> real speech
            frag(20.0, 21.2, "はい"),                  # 6 -> rule B group
            frag(21.5, 22.7, "うん"),                  # 7 -> rule B group
            frag(25.5, 26.5, "次の台詞です"),          # 8 -> real speech
            frag(30.0, 42.0, long_text),               # 9 -> low-density suspect
            frag(47.0, 48.0, "終わりの台詞です"),      # 10
        ]
        snapshot = copy.deepcopy(fragments)
        result = self.detect(fragments)
        self.assertEqual(fragments, snapshot)
        self.assertEqual(result["remove"], [2, 6, 7])
        self.assertEqual(
            [(record["rule"], record["indices"]) for record in result["removed"]],
            [("A", [2]), ("B", [6, 7])],
        )
        self.assertEqual(len(result["suspects"]), 1)
        suspect = result["suspects"][0]
        self.assertEqual(suspect["indices"], [9])
        self.assertEqual(suspect["scope"], "fragment")
        self.assertIsNone(suspect["rule"])
        self.assertFalse(suspect["auto_remove"])
        self.assertIn("仅作为可疑项", suspect["reason"])
        # Real dialogue around the removed items is untouched.
        for kept_index in (1, 3, 4, 5, 8, 10):
            self.assertNotIn(kept_index, result["remove"])

    def test_does_not_mutate_inputs(self):
        fragments = copy.deepcopy(VadPieceTests.BASE)
        pieces = [(3.9, 5.1), (9.9, 11.9), (13.9, 15.1)]
        snapshot_fragments = copy.deepcopy(fragments)
        snapshot_pieces = copy.deepcopy(pieces)
        self.detect(fragments, pieces)
        self.assertEqual(fragments, snapshot_fragments)
        self.assertEqual(pieces, snapshot_pieces)
        # The caller's inner dicts/lists must not have been replaced either.
        for original, snapshot in zip(fragments, snapshot_fragments):
            self.assertIsInstance(original, dict)
            self.assertEqual(original.keys(), snapshot.keys())

    def test_short_responses_override_replaces_the_default_vocabulary(self):
        fragments = [
            frag(4.0, 5.0, "前の台詞です"),
            frag(10.0, 11.8, "ごめん"),
            frag(14.0, 15.0, "次の台詞です"),
        ]
        self.assertEqual(self.detect(fragments)["remove"], [2])
        # With a vocabulary that does not contain "ごめん", it is an ordinary  # cjk-ok
        # fragment: no removal, no short-response suspect.
        custom = self.detect(fragments, short_responses=("はい",))
        self.assertEqual(custom, {"remove": [], "removed": [], "suspects": []})

    def test_zero_duration_short_response_is_not_removed_and_output_is_json_safe(self):
        # A malformed zero-length fragment has undefined (infinite) density;
        # it must not satisfy rule A's density < 2.0, and the result must stay
        # JSON-serialisable (density is reported as None, never Infinity).
        fragments = [
            frag(4.0, 5.0, "前の台詞です"),
            frag(10.0, 10.0, "ごめん"),
            frag(14.0, 15.0, "次の台詞です"),
        ]
        result = self.detect(fragments)
        self.assertEqual(result["remove"], [])
        self.assertEqual(result["removed"], [])
        self.assertEqual(len(result["suspects"]), 1)
        suspect = result["suspects"][0]
        self.assertEqual(suspect["duration"], 0.0)
        self.assertIsNone(suspect["density"])
        self.assertFalse(suspect["auto_remove"])
        json.dumps(result, ensure_ascii=False, allow_nan=False)
        # The same zero-duration word at the head has no isolation evidence.
        head = self.detect([frag(0.0, 0.0, "ごめん")])
        self.assertEqual(head, {"remove": [], "removed": [], "suspects": []})


# ---------------------------------------------------------------------------
# Vocabulary / matching helpers
# ---------------------------------------------------------------------------


class ShortResponseMatchingTests(unittest.TestCase):
    REQUIRED_WORDS = (
        "ごめん", "ごめんなさい", "すみません", "はい", "うん", "ええ", "いや",
        "いいや", "そう", "ああ", "ありがとう", "ありがとうございます",
        "お願いします", "すごい", "やばい", "なるほど", "大丈夫", "お疲れ様",
        "失礼します", "どうも", "バイバイ",
    )

    def test_required_short_response_words_match(self):
        for word in self.REQUIRED_WORDS:
            with self.subTest(word=word):
                self.assertTrue(hallucination.is_short_response(word))

    def test_punctuation_katakana_elongation_and_repetition_variants(self):
        variants = (
            "ごめん。", "ごめん！", " ごめん ", "ゴメン", "ごめーん", "ごめんね",
            "うんうん", "うんうんうん", "はーい", "ありがとー", "ありがとね",
            "お願いします！", "オッケー", "OK", "ありがとうございますっ",
            "そうそう", "いやいや", "お疲れ様です", "おつかれさま",
            "大丈夫です", "バイバイ", "またね", "おやすみなさい",
        )
        for word in variants:
            with self.subTest(word=word):
                self.assertTrue(hallucination.is_short_response(word))

    def test_sentences_containing_a_short_word_do_not_match(self):
        sentences = (
            "ごめん、今行く",
            "ごめんね、ちょっと待って",
            "そうですね、わかりました",
            "はい、そうです",
            "ありがとうございます、助かりました",
            "うん、でもちょっと待って",
            "そういえば明日は",
            "はいはいはい、わかった",
            "大丈夫ですか、怪我はありませんか",
            "すごいね、本当に",
        )
        for sentence in sentences:
            with self.subTest(sentence=sentence):
                self.assertFalse(hallucination.is_short_response(sentence))

    def test_empty_and_non_text_values_are_not_short_responses(self):
        for value in ("", "   ", "…", "。", None, 0):
            with self.subTest(value=value):
                self.assertFalse(hallucination.is_short_response(value))

    def test_count_chars_ignores_whitespace_and_punctuation(self):
        self.assertEqual(hallucination.count_chars("ごめん。"), 3)
        self.assertEqual(hallucination.count_chars(" はい！ "), 2)
        self.assertEqual(hallucination.count_chars("あの、その、えっと、待ってください"), 14)
        self.assertEqual(hallucination.count_chars("……"), 0)
        self.assertEqual(hallucination.count_chars(None), 0)

    def test_custom_word_list_can_be_checked(self):
        self.assertTrue(hallucination.is_short_response("なるほど", words=["なるほど"]))
        self.assertFalse(hallucination.is_short_response("はい", words=["なるほど"]))


if __name__ == "__main__":
    unittest.main()
