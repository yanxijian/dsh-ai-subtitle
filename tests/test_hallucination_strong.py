# -*- coding: utf-8 -*-
"""Unit tests for the opt-in strong-isolation hallucination rules.

Run from the repository root:

    python -m unittest tests.test_hallucination_strong -v

``detect_hallucinations(..., strong_isolation=True)`` adds rules C/D on top of
the conservative default A/B rules.  These tests pin down:

* C (single): duration <= 2.0s, density < 2.5 chars/s, gaps >= 3.0s on both
  sides.  It must never fire in a default call.
* D (group): joins <= 1.5s, group density < 1.7 chars/s, gap_before >= 0.5s,
  gap_after >= 3.0s.
* The default call keeps its strict A/B behaviour on the same inputs.
* The bare word "失礼" is not a short response (so "失礼か" cannot be removed),
  a missing post-gap never enables a removal, and VAD anchors only shrink gaps.
"""

import os
import sys
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_PYTHON_DIR = os.path.join(os.path.dirname(_HERE), "python")
if _PYTHON_DIR not in sys.path:
    sys.path.insert(0, _PYTHON_DIR)

import hallucination  # noqa: E402  (path set above, independent of cwd)


def frag(start, end, text):
    return {"start": float(start), "end": float(end), "text": text}


LONG_BEFORE = frag(0.0, 5.0, "今日はいい天気ですね")
LONG_AFTER = frag(13.0, 18.0, "明日も晴れるといいですね")


class StrongSingleTests(unittest.TestCase):
    def test_default_keeps_high_density_isolated_response_but_strong_removes_it(self):
        # "ごめん" is 3 chars over 1.5s -> density exactly 2.0, which is not  # cjk-ok
        # below the default rule A limit.  The 3.0s/3.5s gaps make rule C fire.
        fragments = [LONG_BEFORE, frag(8.0, 9.5, "ごめん"), LONG_AFTER]

        default = hallucination.detect_hallucinations(fragments)
        self.assertEqual(default["remove"], [])
        self.assertTrue(any(2 in record["indices"] for record in default["suspects"]))

        strong = hallucination.detect_hallucinations(fragments, strong_isolation=True)
        self.assertEqual(strong["remove"], [2])
        self.assertEqual(len(strong["removed"]), 1)
        record = strong["removed"][0]
        self.assertEqual(record["rule"], "C")
        self.assertEqual(record["scope"], "fragment")
        self.assertEqual(record["indices"], [2])
        self.assertTrue(record["auto_remove"])
        self.assertEqual(record["kind"], "non_speech_hallucination")

    def test_strong_requires_three_seconds_on_both_sides(self):
        # gap_before = 3.0s, gap_after = 3.0s exactly: rule C accepts >= 3.0.
        fragments = [
            LONG_BEFORE,
            frag(8.0, 9.5, "ごめん"),
            frag(12.5, 17.5, "明日も晴れるといいですね"),
        ]
        strong = hallucination.detect_hallucinations(fragments, strong_isolation=True)
        self.assertIn(2, strong["remove"])

    def test_gap_just_under_three_seconds_blocks_rule_c(self):
        # gap_before = 3.0s, gap_after = 2.99s -> not strongly isolated.
        fragments = [
            LONG_BEFORE,
            frag(8.0, 9.5, "ごめん"),
            frag(12.49, 17.49, "明日も晴れるといいですね"),
        ]
        strong = hallucination.detect_hallucinations(fragments, strong_isolation=True)
        self.assertEqual(strong["remove"], [])

    def test_response_density_above_strong_limit_is_kept(self):
        # "ごめんなさい" = 6 chars over 1.2s -> 5.0 chars/s, too dense to be a  # cjk-ok
        # hallucination even with long silence on both sides.
        fragments = [
            LONG_BEFORE,
            frag(8.0, 9.2, "ごめんなさい"),
            frag(13.0, 18.0, "明日も晴れるといいですね"),
        ]
        strong = hallucination.detect_hallucinations(fragments, strong_isolation=True)
        self.assertEqual(strong["remove"], [])

    def test_strong_mode_does_not_remove_a_long_response(self):
        # duration 2.2s > 2.0s: rule C does not fire.
        fragments = [
            LONG_BEFORE,
            frag(8.0, 10.2, "ごめん"),
            frag(13.5, 18.5, "明日も晴れるといいですね"),
        ]
        strong = hallucination.detect_hallucinations(fragments, strong_isolation=True)
        self.assertEqual(strong["remove"], [])

    def test_missing_post_gap_never_removes_the_last_response(self):
        # The final fragment has no following audio, so gap_after is unknown.
        fragments = [LONG_BEFORE, frag(9.0, 10.5, "ごめん")]
        for strong in (False, True):
            with self.subTest(strong=strong):
                result = hallucination.detect_hallucinations(
                    fragments, strong_isolation=strong
                )
                self.assertEqual(result["remove"], [])
                self.assertTrue(any(2 in item["indices"] for item in result["suspects"]))

    def test_vad_anchor_in_the_silence_blocks_rule_c(self):
        # A speech region at 7.0-7.6s shortens gap_before to 0.4s.
        fragments = [LONG_BEFORE, frag(8.0, 9.5, "ごめん"), LONG_AFTER]
        strong = hallucination.detect_hallucinations(
            fragments, [(7.0, 7.6)], strong_isolation=True
        )
        self.assertEqual(strong["remove"], [])


class StrongGroupTests(unittest.TestCase):
    def group_fragments(self):
        # はい 8.0-8.8; ごめん 10.18-11.08 (join 1.38s); ごめん 11.9-12.78  # cjk-ok
        # (join 0.82s).  Group span 4.78s, 8 chars -> density 1.674 chars/s,
        # which is above the default B limit (1.6) but below the D limit (1.7).
        return [
            LONG_BEFORE,
            frag(8.0,8.8, "はい"),
            frag(10.18, 11.08, "ごめん"),
            frag(11.9, 12.78, "ごめん"),
            frag(16.0, 21.0, "明日も晴れるといいですね"),
        ]

    def test_default_does_not_group_across_a_1_38s_gap(self):
        strong = hallucination.detect_hallucinations(
            self.group_fragments(), strong_isolation=True
        )
        self.assertEqual(strong["remove"], [2, 3, 4])
        self.assertEqual(len(strong["removed"]), 1)
        record = strong["removed"][0]
        self.assertEqual(record["rule"], "D")
        self.assertEqual(record["scope"], "group")
        self.assertEqual(record["indices"], [2, 3, 4])

        default = hallucination.detect_hallucinations(self.group_fragments())
        self.assertEqual(default["remove"], [])

    def test_strong_join_at_exactly_1_5s(self):
        # はい 8.0-8.8, ごめん 10.3-11.2: join 1.5s exactly.  Group density is  # cjk-ok
        # 5/3.2 = 1.5625 chars/s, so the existing rule B threshold applies.
        fragments = [
            LONG_BEFORE,
            frag(8.0, 8.8, "はい"),
            frag(10.3, 11.2, "ごめん"),
            frag(14.8, 19.8, "明日も晴れるといいですね"),
        ]
        strong = hallucination.detect_hallucinations(fragments, strong_isolation=True)
        self.assertEqual(strong["remove"], [2, 3])

    def test_strong_join_above_1_5s_does_not_group(self):
        # Join 1.51s > 1.5s: both responses stay separate and are not
        # strongly isolated on both sides.
        fragments = [
            LONG_BEFORE,
            frag(8.0, 8.8, "はい"),
            frag(10.31, 11.21, "ごめん"),
            frag(14.8, 19.8, "明日も晴れるといいですね"),
        ]
        strong = hallucination.detect_hallucinations(fragments, strong_isolation=True)
        self.assertEqual(strong["remove"], [])

    def test_strong_group_needs_three_seconds_after(self):
        # Same group as above but the next fragment starts only 2.5s later.
        fragments = self.group_fragments()
        fragments[-1] = frag(15.28, 20.28, "明日も晴れるといいですね")
        strong = hallucination.detect_hallucinations(fragments, strong_isolation=True)
        self.assertEqual(strong["remove"], [])


class StrongVocabularyTests(unittest.TestCase):
    def test_bare_shitsurei_is_not_a_short_response(self):
        # Bare "失礼" was removed from the vocabulary because it also matches  # cjk-ok
        # phrases like "失礼か"; only the standalone courtesy forms remain.  # cjk-ok
        self.assertFalse(hallucination.is_short_response("失礼か"))
        self.assertFalse(hallucination.is_short_response("失礼"))
        self.assertTrue(hallucination.is_short_response("失礼します"))
        self.assertTrue(hallucination.is_short_response("失礼しました"))

    def test_shitsurei_ka_is_not_auto_removed_even_when_isolated(self):
        # If "失礼か" were classified as a short response, rule C would remove  # cjk-ok
        # it (3 chars over 1.5s, gaps 3.0s/3.5s).  It must stay.
        fragments = [LONG_BEFORE, frag(8.0, 9.5, "失礼か"), LONG_AFTER]
        strong = hallucination.detect_hallucinations(fragments, strong_isolation=True)
        self.assertEqual(strong["remove"], [])


if __name__ == "__main__":
    unittest.main()
