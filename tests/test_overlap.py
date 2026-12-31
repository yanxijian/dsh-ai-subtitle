# -*- coding: utf-8 -*-
"""Unit tests for python/overlap.py (ASR rollback / overlapping repeat merging).

Run from the repository root::

    python -m unittest tests.test_overlap -v
"""
import copy
import json
import sys
import unittest
from pathlib import Path

# Assertion diffs contain Chinese/Japanese sample text; keep them printable on
# Windows consoles with a legacy code page without changing normal output.
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        try:
            _stream.reconfigure(errors="backslashreplace")
        except (ValueError, OSError):
            pass

ROOT = Path(__file__).resolve().parents[1]
PYTHON_DIR = ROOT / "python"
if str(PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_DIR))

from overlap import MERGE_REASONS, dedupe_overlapping_fragments, normalize_text  # noqa: E402


def frag(start, end, text):
    return {"start": start, "end": end, "text": text}


class OverlapTestCase(unittest.TestCase):
    def dedupe(self, fragments, **kwargs):
        return dedupe_overlapping_fragments(fragments, **kwargs)

    def assert_fragments(self, actual, expected):
        """Compare fragments as ``(start, end, text)`` triples."""
        self.assertEqual(len(actual), len(expected), "fragment count in %r" % (actual,))
        for got, (start, end, text) in zip(actual, expected):
            self.assertAlmostEqual(got["start"], start, places=6, msg="start of %r" % (got,))
            self.assertAlmostEqual(got["end"], end, places=6, msg="end of %r" % (got,))
            self.assertEqual(got["text"], text, msg="text of %r" % (got,))

    def assert_merges(self, merges, expected):
        """Check a subset of fields for each merge record."""
        self.assertEqual(len(merges), len(expected), "merge count in %r" % (merges,))
        for record, want in zip(merges, expected):
            for field, value in want.items():
                self.assertIn(field, record, msg="missing merge field %s" % field)
                if isinstance(value, float):
                    self.assertAlmostEqual(record[field], value, places=4, msg=field)
                else:
                    self.assertEqual(record[field], value, msg=field)


class NormalizationTests(OverlapTestCase):
    def test_strips_whitespace_and_punctuation(self):
        self.assertEqual(normalize_text(" 今日は、いい天気ですね！\n"), "今日はいい天気ですね")
        self.assertEqual(normalize_text("Hello, world!  ..."), "Helloworld")
        self.assertEqual(normalize_text("ＡＢＣ　１２３"), "ＡＢＣ１２３")
        self.assertEqual(normalize_text("♪ 你好，世界！"), "♪你好世界")
        self.assertEqual(normalize_text("a\u200bb\u200bc"), "abc")
        self.assertEqual(normalize_text("  ... 。。！？…"), "")
        self.assertEqual(normalize_text(""), "")
        self.assertEqual(normalize_text(None), "")

    def test_case_folding_is_optional(self):
        self.assertEqual(normalize_text("Hello World"), "HelloWorld")
        self.assertEqual(normalize_text("Hello World", case_sensitive=False), "helloworld")


class IdenticalSentenceTests(OverlapTestCase):
    def test_identical_sentence_is_folded_into_one_fragment(self):
        fragments = [frag(0.0, 1.5, "今天天气真不错。"), frag(1.2, 2.0, "今天天气真不错。")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 2.0, "今天天气真不错。")])
        self.assert_merges(merges, [{
            "reason": "identical",
            "overlap": 7,
            "overlap_ratio": 1.0,
            "leading": 0,
            "leading_kept": 0,
            "gap": -0.3,
            "start": 0.0,
            "end": 2.0,
            "before_text": "今天天气真不错。",
            "later_text": "今天天气真不错。",
            "after_text": "今天天气真不错。",
            "target_index": 0,
            "absorbed_index": 1,
            "covered_indices": [],
        }])

    def test_identical_after_normalization_keeps_previous_raw_text(self):
        fragments = [frag(0.0, 1.5, "今天天气真不错。"), frag(1.2, 2.0, "今天天气，真不错！")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 2.0, "今天天气真不错。")])
        self.assert_merges(merges, [{
            "reason": "identical",
            "overlap": 7,
            "overlap_ratio": 1.0,
            "before_text": "今天天气真不错。",
            "later_text": "今天天气，真不错！",
            "after_text": "今天天气真不错。",
            "target_index": 0,
            "absorbed_index": 1,
        }])


class PrefixAndContainmentTests(OverlapTestCase):
    def test_half_sentence_followed_by_full_sentence(self):
        fragments = [frag(0.0, 1.0, "今天天气"), frag(0.8, 2.0, "今天天气真不错")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 2.0, "今天天气真不错")])
        self.assert_merges(merges, [{
            "reason": "later_starts_with_previous",
            "overlap": 4,
            "overlap_ratio": 1.0,
            "leading": 0,
            "leading_kept": 0,
            "gap": -0.2,
            "start": 0.0,
            "end": 2.0,
            "before_text": "今天天气",
            "later_text": "今天天气真不错",
            "after_text": "今天天气真不错",
            "target_index": 0,
            "absorbed_index": 1,
            "covered_indices": [],
        }])

    def test_half_sentence_with_punctuation_uses_later_punctuation(self):
        fragments = [frag(0.0, 1.0, "今日はいい天気。"), frag(0.8, 2.0, "今日はいい天気ですね。")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 2.0, "今日はいい天気ですね。")])
        self.assert_merges(merges, [{
            "reason": "later_starts_with_previous",
            "overlap": 7,
            "overlap_ratio": 1.0,
            "before_text": "今日はいい天気。",
            "later_text": "今日はいい天気ですね。",
            "after_text": "今日はいい天気ですね。",
        }])

    def test_later_starts_with_previous_and_adds_new_content(self):
        fragments = [frag(0.0, 2.0, "我们明天去公园散步"), frag(1.8, 3.2, "我们明天去公园散步然后回家")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 3.2, "我们明天去公园散步然后回家")])
        self.assert_merges(merges, [{
            "reason": "later_starts_with_previous",
            "overlap": 9,
            "overlap_ratio": 1.0,
            "leading": 0,
            "leading_kept": 0,
            "gap": -0.2,
            "before_text": "我们明天去公园散步",
            "later_text": "我们明天去公园散步然后回家",
            "after_text": "我们明天去公园散步然后回家",
        }])

    def test_previous_contained_in_later_keeps_cut_off_leading_words(self):
        # "前句只是残句，后句是完整句": the later line starts with the words  # cjk-ok
        # the previous fragment missed, then repeats it fully, then continues.
        fragments = [frag(0.0, 1.8, "去公园散步"), frag(1.5, 3.2, "我们明天去公园散步然后回家")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 3.2, "我们明天去公园散步然后回家")])
        self.assert_merges(merges, [{
            "reason": "previous_contained_in_later",
            "overlap": 5,
            "overlap_ratio": 1.0,
            "leading": 4,
            "leading_kept": 4,
            "gap": -0.3,
            "start": 0.0,
            "end": 3.2,
            "before_text": "去公园散步",
            "later_text": "我们明天去公园散步然后回家",
            "after_text": "我们明天去公园散步然后回家",
            "target_index": 0,
            "absorbed_index": 1,
            "covered_indices": [],
        }])

    def test_previous_contained_in_later_without_tail_keeps_leading_words(self):
        fragments = [frag(0.0, 1.8, "去公园散步"), frag(1.5, 2.6, "我们明天去公园散步")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 2.6, "我们明天去公园散步")])
        self.assert_merges(merges, [{
            "reason": "previous_contained_in_later",
            "overlap": 5,
            "overlap_ratio": 1.0,
            "leading": 4,
            "leading_kept": 4,
            "gap": -0.3,
            "start": 0.0,
            "end": 2.6,
            "before_text": "去公园散步",
            "later_text": "我们明天去公园散步",
            "after_text": "我们明天去公园散步",
        }])

    def test_contained_leading_words_already_emitted_are_dropped(self):
        # The short fragment "我们" already ended the emitted text; the "我们"  # cjk-ok
        # at the start of the last fragment must not be repeated.  The other
        # new characters ("明天") are kept.  # cjk-ok
        fragments = [
            frag(0.0, 1.2, "我们"),
            frag(1.0, 2.4, "去公园散步"),
            frag(2.2, 3.8, "我们明天去公园散步然后回家"),
        ]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [
            (0.0, 1.2, "我们"),
            (1.0, 3.8, "明天去公园散步然后回家"),
        ])
        self.assert_merges(merges, [{
            "reason": "previous_contained_in_later",
            "overlap": 5,
            "overlap_ratio": 1.0,
            "leading": 4,
            "leading_kept": 2,
            "gap": -0.2,
            "start": 1.0,
            "end": 3.8,
            "before_text": "去公园散步",
            "later_text": "我们明天去公园散步然后回家",
            "after_text": "明天去公园散步然后回家",
            "target_index": 1,
            "absorbed_index": 2,
            "covered_indices": [],
        }])

    def test_later_contained_in_previous_is_dropped(self):
        fragments = [frag(0.0, 3.0, "我们明天去公园散步吧"), frag(2.5, 3.4, "去公园散步")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 3.4, "我们明天去公园散步吧")])
        self.assert_merges(merges, [{
            "reason": "later_contained_in_previous",
            "overlap": 5,
            "overlap_ratio": 1.0,
            "leading": 0,
            "leading_kept": 0,
            "gap": -0.5,
            "start": 0.0,
            "end": 3.4,
            "before_text": "我们明天去公园散步吧",
            "later_text": "去公园散步",
            "after_text": "我们明天去公园散步吧",
            "target_index": 0,
            "absorbed_index": 1,
            "covered_indices": [],
        }])

    def test_contained_later_prefix_is_dropped(self):
        fragments = [frag(0.0, 2.0, "今天天气真不错啊"), frag(1.8, 2.5, "今天天气真不错")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 2.5, "今天天气真不错啊")])
        self.assert_merges(merges, [{
            "reason": "later_contained_in_previous",
            "overlap": 7,
            "overlap_ratio": 1.0,
            "gap": -0.2,
            "before_text": "今天天气真不错啊",
            "later_text": "今天天气真不错",
            "after_text": "今天天气真不错啊",
        }])

    def test_contained_later_in_middle_is_dropped(self):
        fragments = [frag(0.0, 3.0, "我们明天一起去公园散步吧"), frag(2.5, 3.4, "一起去公园")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 3.4, "我们明天一起去公园散步吧")])
        self.assert_merges(merges, [{
            "reason": "later_contained_in_previous",
            "overlap": 5,
            "overlap_ratio": 1.0,
            "gap": -0.5,
            "before_text": "我们明天一起去公园散步吧",
            "later_text": "一起去公园",
            "after_text": "我们明天一起去公园散步吧",
        }])


class TailRepeatTests(OverlapTestCase):
    def test_previous_tail_repeated_at_start_of_later(self):
        fragments = [frag(0.0, 2.0, "我们明天去公园散步"), frag(1.7, 3.0, "公园散步然后回家")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 3.0, "我们明天去公园散步然后回家")])
        self.assert_merges(merges, [{
            "reason": "suffix_prefix",
            "overlap": 4,
            "overlap_ratio": 0.5,
            "leading": 0,
            "leading_kept": 0,
            "gap": -0.3,
            "start": 0.0,
            "end": 3.0,
            "before_text": "我们明天去公园散步",
            "later_text": "公园散步然后回家",
            "after_text": "我们明天去公园散步然后回家",
            "target_index": 0,
            "absorbed_index": 1,
            "covered_indices": [],
        }])

    def test_seam_punctuation_is_not_duplicated(self):
        fragments = [frag(0.0, 2.0, "我们明天去公园散步。"), frag(1.7, 3.0, "公园散步，然后回家。")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 3.0, "我们明天去公园散步，然后回家。")])
        self.assert_merges(merges, [{
            "reason": "suffix_prefix",
            "overlap": 4,
            "overlap_ratio": 0.5,
            "before_text": "我们明天去公园散步。",
            "later_text": "公园散步，然后回家。",
            "after_text": "我们明天去公园散步，然后回家。",
        }])

    def test_sentence_punctuation_following_overlap_is_preserved(self):
        fragments = [frag(0.0, 2.0, "今天天气真不错。"), frag(1.7, 3.0, "天气真不错。我们走吧。")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 3.0, "今天天气真不错。我们走吧。")])
        self.assert_merges(merges, [{
            "reason": "suffix_prefix",
            "overlap": 5,
            "overlap_ratio": 0.7143,
            "before_text": "今天天气真不错。",
            "later_text": "天气真不错。我们走吧。",
            "after_text": "今天天气真不错。我们走吧。",
        }])

    def test_closing_quote_is_kept_at_seam(self):
        fragments = [frag(0.0, 2.0, "他说「我们走吧」"), frag(1.7, 3.0, "我们走吧然后回家")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 3.0, "他说「我们走吧」然后回家")])
        self.assert_merges(merges, [{
            "reason": "suffix_prefix",
            "overlap": 4,
            "overlap_ratio": 0.6667,
            "before_text": "他说「我们走吧」",
            "later_text": "我们走吧然后回家",
            "after_text": "他说「我们走吧」然后回家",
        }])

    def test_repeated_closing_quote_is_not_duplicated(self):
        fragments = [frag(0.0, 2.0, "他说「我们走吧」"), frag(1.7, 3.0, "我们走吧」，然后回家")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 3.0, "他说「我们走吧」，然后回家")])
        self.assert_merges(merges, [{
            "reason": "suffix_prefix",
            "overlap": 4,
            "overlap_ratio": 0.6667,
            "before_text": "他说「我们走吧」",
            "later_text": "我们走吧」，然后回家",
            "after_text": "他说「我们走吧」，然后回家",
        }])

    def test_small_leading_extra_is_dropped(self):
        fragments = [frag(0.0, 2.0, "我们明天去公园散步"), frag(1.7, 3.0, "嗯，公园散步然后回家。")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 3.0, "我们明天去公园散步然后回家。")])
        self.assert_merges(merges, [{
            "reason": "suffix_after_leading",
            "overlap": 4,
            "overlap_ratio": 0.4444,
            "leading": 1,
            "leading_kept": 0,
            "gap": -0.3,
            "before_text": "我们明天去公园散步",
            "later_text": "嗯，公园散步然后回家。",
            "after_text": "我们明天去公园散步然后回家。",
        }])

    def test_leading_up_to_max_leading_is_allowed(self):
        fragments = [frag(0.0, 2.0, "我们明天去公园散步"), frag(1.7, 3.0, "那就这样公园散步然后回家")]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 3.0, "我们明天去公园散步然后回家")])
        self.assert_merges(merges, [{
            "reason": "suffix_after_leading",
            "overlap": 4,
            "overlap_ratio": 0.4444,
            "leading": 4,
            "leading_kept": 0,
            "before_text": "我们明天去公园散步",
            "later_text": "那就这样公园散步然后回家",
            "after_text": "我们明天去公园散步然后回家",
        }])

    def test_leading_longer_than_max_leading_is_rejected(self):
        fragments = [frag(0.0, 2.0, "我们明天去公园散步吧"), frag(1.7, 3.0, "那就这样吧公园散步吧然后回家")]
        deduped, merges = self.dedupe(fragments)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

        # The same pair merges once the leading limit allows the 5 extra chars.
        deduped, merges = self.dedupe(fragments, max_leading=5)
        self.assert_fragments(deduped, [(0.0, 3.0, "我们明天去公园散步吧然后回家")])
        self.assert_merges(merges, [{
            "reason": "suffix_after_leading",
            "overlap": 5,
            "overlap_ratio": 0.5,
            "leading": 5,
            "leading_kept": 0,
            "gap": -0.3,
            "before_text": "我们明天去公园散步吧",
            "later_text": "那就这样吧公园散步吧然后回家",
            "after_text": "我们明天去公园散步吧然后回家",
        }])


class RealRepetitionTests(OverlapTestCase):
    def test_real_repetition_beyond_max_gap_is_preserved(self):
        fragments = [frag(0.0, 1.0, "我明白了"), frag(1.5, 2.5, "我明白了")]
        deduped, merges = self.dedupe(fragments)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

    def test_real_repetition_after_another_utterance_is_preserved(self):
        fragments = [
            frag(0.0, 1.0, "我明白了"),
            frag(1.05, 2.0, "我们走吧"),
            frag(1.9, 2.8, "我明白了"),
        ]
        deduped, merges = self.dedupe(fragments)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

    def test_time_overlap_without_repeated_text_is_preserved(self):
        fragments = [frag(0.0, 2.2, "今天天气真不错"), frag(2.0, 3.0, "我们去公园散步吧")]
        deduped, merges = self.dedupe(fragments)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

    def test_gap_boundary_is_inclusive(self):
        touching_limit = [frag(0.0, 1.0, "今天天气真不错"), frag(1.25, 2.0, "今天天气真不错")]
        deduped, merges = self.dedupe(touching_limit)
        self.assert_fragments(deduped, [(0.0, 2.0, "今天天气真不错")])
        self.assert_merges(merges, [{"reason": "identical", "gap": 0.25, "start": 0.0, "end": 2.0}])

        beyond_limit = [frag(0.0, 1.0, "今天天气真不错"), frag(1.26, 2.0, "今天天气真不错")]
        deduped, merges = self.dedupe(beyond_limit)
        self.assertEqual(deduped, beyond_limit)
        self.assertEqual(merges, [])

    def test_touching_fragments_merge_with_zero_max_gap(self):
        touching = [frag(0.0, 1.0, "今天天气真不错"), frag(1.0, 2.0, "今天天气真不错")]
        deduped, merges = self.dedupe(touching, max_gap=0.0)
        self.assert_fragments(deduped, [(0.0, 2.0, "今天天气真不错")])
        self.assert_merges(merges, [{"reason": "identical", "gap": 0.0}])

        apart = [frag(0.0, 1.0, "今天天气真不错"), frag(1.01, 2.0, "今天天气真不错")]
        deduped, merges = self.dedupe(apart, max_gap=0.0)
        self.assertEqual(deduped, apart)
        self.assertEqual(merges, [])

    def test_max_gap_can_be_relaxed(self):
        fragments = [frag(0.0, 1.5, "今天天气真不错"), frag(2.0, 3.0, "今天天气真不错")]
        deduped, merges = self.dedupe(fragments)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

        deduped, merges = self.dedupe(fragments, max_gap=0.5)
        self.assert_fragments(deduped, [(0.0, 3.0, "今天天气真不错")])
        self.assert_merges(merges, [{"reason": "identical", "gap": 0.5, "start": 0.0, "end": 3.0}])


class SafetyLimitTests(OverlapTestCase):
    def test_min_chars_blocks_short_identical_and_prefix_lines(self):
        cases = [
            [frag(0.0, 0.5, "嗯"), frag(0.4, 1.0, "嗯")],            # 1-char identical
            [frag(0.0, 0.6, "好的"), frag(0.5, 1.1, "好的")],        # 2-char identical
            [frag(0.0, 0.6, "好的"), frag(0.5, 1.5, "好的我们走吧")],  # 2-char prefix
        ]
        for fragments in cases:
            with self.subTest(fragments=fragments):
                deduped, merges = self.dedupe(fragments, min_chars=4)
                self.assertEqual(deduped, fragments)
                self.assertEqual(merges, [])

    def test_min_chars_can_be_lowered(self):
        deduped, merges = self.dedupe(
            [frag(0.0, 0.6, "好的"), frag(0.5, 1.5, "好的我们走吧")], min_chars=2
        )
        self.assert_fragments(deduped, [(0.0, 1.5, "好的我们走吧")])
        self.assert_merges(merges, [{
            "reason": "later_starts_with_previous",
            "overlap": 2,
            "overlap_ratio": 1.0,
        }])

        deduped, merges = self.dedupe([frag(0.0, 0.5, "嗯"), frag(0.4, 1.0, "嗯")], min_chars=1)
        self.assert_fragments(deduped, [(0.0, 1.0, "嗯")])
        self.assert_merges(merges, [{"reason": "identical", "overlap": 1, "overlap_ratio": 1.0}])

    def test_overlap_shorter_than_min_chars_is_rejected(self):
        fragments = [frag(0.0, 2.0, "明天去公园散步吧"), frag(1.7, 3.0, "散步吧然后回家")]
        deduped, merges = self.dedupe(fragments)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

        deduped, merges = self.dedupe(fragments, min_chars=3)
        self.assert_fragments(deduped, [(0.0, 3.0, "明天去公园散步吧然后回家")])
        self.assert_merges(merges, [{
            "reason": "suffix_prefix",
            "overlap": 3,
            "overlap_ratio": 0.4286,
            "gap": -0.3,
        }])

    def test_overlap_ratio_too_low_is_rejected(self):
        fragments = [
            frag(0.0, 4.0, "我们明天早上八点在学校门口集合然后一起去公园散步"),
            frag(3.6, 5.0, "公园散步吧，不过今天可能下雨"),
        ]
        # 4-char overlap over a 13-char shorter text: 0.3077 < 0.35.
        deduped, merges = self.dedupe(fragments)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

        deduped, merges = self.dedupe(fragments, min_overlap_ratio=0.3)
        self.assert_fragments(deduped, [(
            0.0,
            5.0,
            "我们明天早上八点在学校门口集合然后一起去公园散步吧，不过今天可能下雨",
        )])
        self.assert_merges(merges, [{
            "reason": "suffix_prefix",
            "overlap": 4,
            "overlap_ratio": 0.3077,
            "gap": -0.4,
            "start": 0.0,
            "end": 5.0,
        }])

    def test_max_leading_zero_rejects_shifted_overlap(self):
        fragments = [frag(0.0, 2.0, "我们明天去公园散步"), frag(1.7, 3.0, "嗯，公园散步然后回家。")]
        deduped, merges = self.dedupe(fragments, max_leading=0)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

    def test_invalid_parameters_raise(self):
        bad_values = [
            {"min_chars": 0},
            {"max_gap": -0.1},
            {"max_leading": -1},
            {"min_overlap_ratio": -0.1},
            {"min_overlap_ratio": 1.1},
            {"max_lookback": 0},
        ]
        for kwargs in bad_values:
            with self.subTest(kwargs=kwargs):
                with self.assertRaises(ValueError):
                    self.dedupe([], **kwargs)


class ConsecutiveMergeTests(OverlapTestCase):
    def test_consecutive_tail_merges_collapse_into_one_fragment(self):
        fragments = [
            frag(0.0, 1.8, "我们明天去公园散步"),
            frag(1.5, 2.6, "公园散步然后吃饭"),
            frag(2.3, 3.4, "然后吃饭然后回家睡觉"),
            frag(3.1, 4.2, "回家睡觉吧明天见"),
        ]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 4.2, "我们明天去公园散步然后吃饭然后回家睡觉吧明天见")])

        expected = [
            (1, "公园散步然后吃饭", "我们明天去公园散步", 2.6, 0.5),
            (2, "然后吃饭然后回家睡觉", "我们明天去公园散步然后吃饭", 3.4, 0.4),
            (3, "回家睡觉吧明天见", "我们明天去公园散步然后吃饭然后回家睡觉", 4.2, 0.5),
        ]
        self.assertEqual(len(merges), 3)
        for record, (absorbed, later_text, before_text, end, ratio) in zip(merges, expected):
            self.assertEqual(record["reason"], "suffix_prefix")
            self.assertEqual(record["overlap"], 4)
            self.assertEqual(record["leading"], 0)
            self.assertEqual(record["leading_kept"], 0)
            self.assertEqual(record["target_index"], 0)
            self.assertEqual(record["absorbed_index"], absorbed)
            self.assertEqual(record["covered_indices"], [])
            self.assertEqual(record["later_text"], later_text)
            self.assertEqual(record["before_text"], before_text)
            self.assertAlmostEqual(record["overlap_ratio"], ratio, places=4)
            self.assertAlmostEqual(record["gap"], -0.3, places=3)
            self.assertAlmostEqual(record["start"], 0.0, places=6)
            self.assertAlmostEqual(record["end"], end, places=6)
        self.assertEqual(merges[-1]["after_text"], deduped[0]["text"])

    def test_consecutive_prefix_merges_collapse_into_one_fragment(self):
        fragments = [
            frag(0.0, 1.0, "今天天气"),
            frag(0.8, 2.0, "今天天气真不错"),
            frag(1.8, 3.0, "今天天气真不错啊"),
            frag(2.7, 3.8, "今天天气真不错啊我们出去玩吧"),
        ]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 3.8, "今天天气真不错啊我们出去玩吧")])

        expected = [
            (1, "今天天气真不错", "今天天气", 4, 2.0, -0.2),
            (2, "今天天气真不错啊", "今天天气真不错", 7, 3.0, -0.2),
            (3, "今天天气真不错啊我们出去玩吧", "今天天气真不错啊", 8, 3.8, -0.3),
        ]
        self.assertEqual(len(merges), 3)
        for record, (absorbed, later_text, before_text, overlap, end, gap) in zip(merges, expected):
            self.assertEqual(record["reason"], "later_starts_with_previous")
            self.assertEqual(record["overlap"], overlap)
            self.assertEqual(record["overlap_ratio"], 1.0)
            self.assertEqual(record["leading"], 0)
            self.assertEqual(record["leading_kept"], 0)
            self.assertEqual(record["target_index"], 0)
            self.assertEqual(record["absorbed_index"], absorbed)
            self.assertEqual(record["covered_indices"], [])
            self.assertEqual(record["later_text"], later_text)
            self.assertEqual(record["before_text"], before_text)
            self.assertAlmostEqual(record["gap"], gap, places=3)
            self.assertAlmostEqual(record["start"], 0.0, places=6)
            self.assertAlmostEqual(record["end"], end, places=6)
        self.assertEqual(merges[-1]["after_text"], deduped[0]["text"])


class NearNeighbourTests(OverlapTestCase):
    def test_rollback_covering_intervening_fragments_folds_into_earliest_one(self):
        # The last fragment repeats the tail of the first one and the whole
        # middle fragment, then continues with new content.
        fragments = [
            frag(0.0, 2.5, "今天天气真不错"),
            frag(2.2, 2.8, "我们走吧"),
            frag(2.5, 3.6, "天气真不错我们走吧然后回家"),
        ]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 3.6, "今天天气真不错我们走吧然后回家")])
        self.assert_merges(merges, [{
            "reason": "suffix_prefix",
            "overlap": 5,
            "overlap_ratio": 0.7143,
            "leading": 0,
            "leading_kept": 0,
            "gap": 0.0,
            "start": 0.0,
            "end": 3.6,
            "before_text": "今天天气真不错",
            "later_text": "天气真不错我们走吧然后回家",
            "after_text": "今天天气真不错我们走吧然后回家",
            "target_index": 0,
            "absorbed_index": 2,
            "covered_indices": [1],
        }])

    def test_intervening_fragment_not_repeated_blocks_rollback_merge(self):
        fragments = [
            frag(0.0, 2.5, "今天天气真不错"),
            frag(2.2, 2.8, "我们走吧"),
            frag(2.5, 3.6, "天气真不错然后回家"),
        ]
        deduped, merges = self.dedupe(fragments)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

    def test_intervening_fragment_far_in_time_blocks_rollback_merge(self):
        # Text-wise the last fragment covers the middle one, but that middle
        # fragment ended long before the last fragment began, so it is not a
        # re-transcription of the same audio and must be kept.
        fragments = [
            frag(0.0, 2.6, "今天天气真不错"),
            frag(1.0, 1.5, "我们走吧"),
            frag(2.7, 3.8, "天气真不错我们走吧然后回家"),
        ]
        deduped, merges = self.dedupe(fragments)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

    def test_shared_tail_intervening_fragment_is_folded(self):
        # The middle fragment overlaps the first one by fewer than min_chars
        # characters, so it survives on its own; the last fragment covers the
        # first one and the middle one, which lets everything collapse.
        fragments = [
            frag(0.0, 2.5, "今天天气真不错"),
            frag(2.2, 2.9, "真不错啊我们走吧"),
            frag(2.7, 4.0, "今天天气真不错啊我们走吧然后回家"),
        ]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 4.0, "今天天气真不错啊我们走吧然后回家")])
        self.assert_merges(merges, [{
            "reason": "later_starts_with_previous",
            "overlap": 7,
            "overlap_ratio": 1.0,
            "leading": 0,
            "leading_kept": 0,
            "gap": 0.2,
            "start": 0.0,
            "end": 4.0,
            "before_text": "今天天气真不错",
            "later_text": "今天天气真不错啊我们走吧然后回家",
            "after_text": "今天天气真不错啊我们走吧然后回家",
            "target_index": 0,
            "absorbed_index": 2,
            "covered_indices": [1],
        }])

    def test_rollback_covering_intervening_fragments_into_earliest_target(self):
        fragments = [
            frag(0.0, 2.6, "前文内容"),
            frag(1.8, 2.9, "我们明天去公园散步"),
            frag(2.7, 4.0, "前文内容我们明天去公园散步然后回家"),
        ]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [(0.0, 4.0, "前文内容我们明天去公园散步然后回家")])
        self.assert_merges(merges, [{
            "reason": "later_starts_with_previous",
            "overlap": 4,
            "overlap_ratio": 1.0,
            "leading": 0,
            "leading_kept": 0,
            "gap": 0.1,
            "start": 0.0,
            "end": 4.0,
            "before_text": "前文内容",
            "later_text": "前文内容我们明天去公园散步然后回家",
            "after_text": "前文内容我们明天去公园散步然后回家",
            "target_index": 0,
            "absorbed_index": 2,
            "covered_indices": [1],
        }])

    def test_containment_leading_words_already_emitted_are_dropped(self):
        # Earliest target is out of range in time, so the middle fragment is the
        # target.  Its leading "前文内容" is already the previous fragment's  # cjk-ok
        # text; keeping it would duplicate the emitted words.
        fragments = [
            frag(0.0, 2.0, "前文内容"),
            frag(1.8, 2.9, "我们明天去公园散步"),
            frag(2.7, 4.0, "前文内容我们明天去公园散步然后回家"),
        ]
        deduped, merges = self.dedupe(fragments)
        self.assert_fragments(deduped, [
            (0.0, 2.0, "前文内容"),
            (1.8, 4.0, "我们明天去公园散步然后回家"),
        ])
        self.assert_merges(merges, [{
            "reason": "previous_contained_in_later",
            "overlap": 9,
            "overlap_ratio": 1.0,
            "leading": 4,
            "leading_kept": 0,
            "gap": -0.2,
            "start": 1.8,
            "end": 4.0,
            "before_text": "我们明天去公园散步",
            "later_text": "前文内容我们明天去公园散步然后回家",
            "after_text": "我们明天去公园散步然后回家",
            "target_index": 1,
            "absorbed_index": 2,
            "covered_indices": [],
        }])

    def test_lookback_window_controls_earliest_target(self):
        fragments = [
            frag(0.0, 2.6, "前文内容"),
            frag(1.8, 2.9, "我们明天去公园散步"),
            frag(2.7, 4.0, "前文内容我们明天去公园散步然后回家"),
        ]
        # Only the immediately previous fragment is inspected: it is the target
        # and the "前文内容" lead-in is dropped because it was already emitted.  # cjk-ok
        deduped, merges = self.dedupe(fragments, max_lookback=1)
        self.assert_fragments(deduped, [
            (0.0, 2.6, "前文内容"),
            (1.8, 4.0, "我们明天去公园散步然后回家"),
        ])
        self.assert_merges(merges, [{
            "reason": "previous_contained_in_later",
            "overlap": 9,
            "leading": 4,
            "leading_kept": 0,
            "target_index": 1,
            "absorbed_index": 2,
            "covered_indices": [],
        }])

        # With two fragments in the window the earliest target wins and the
        # middle fragment is folded in as covered.
        deduped, merges = self.dedupe(fragments, max_lookback=2)
        self.assert_fragments(deduped, [(0.0, 4.0, "前文内容我们明天去公园散步然后回家")])
        self.assert_merges(merges, [{
            "reason": "later_starts_with_previous",
            "overlap": 4,
            "overlap_ratio": 1.0,
            "target_index": 0,
            "absorbed_index": 2,
            "covered_indices": [1],
        }])


class ContractAndBoundaryTests(OverlapTestCase):
    def test_empty_input_returns_empty_results(self):
        self.assertEqual(self.dedupe([]), ([], []))
        self.assertEqual(self.dedupe(None), ([], []))
        self.assertEqual(self.dedupe(iter(())), ([], []))

    def test_single_fragment_is_returned_unchanged(self):
        fragments = [frag(1.0, 2.0, "今天天气真不错")]
        deduped, merges = self.dedupe(fragments)
        self.assertEqual(deduped, fragments)
        self.assertIsNot(deduped[0], fragments[0])
        self.assertEqual(merges, [])

    def test_empty_and_punctuation_only_fragments_pass_through(self):
        fragments = [
            frag(0.0, 0.6, ""),
            frag(0.5, 1.0, "……"),
            frag(0.9, 1.4, "！！"),
            frag(1.3, 1.8, "   "),
        ]
        deduped, merges = self.dedupe(fragments)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

    def test_missing_or_none_text_is_treated_as_empty(self):
        fragments = [
            {"start": 0.0, "end": 1.0},
            {"start": 0.9, "end": 1.5, "text": None},
            {"start": 1.4, "end": 2.0, "text": "好的"},
        ]
        deduped, merges = self.dedupe(fragments)
        self.assertEqual([item["text"] for item in deduped], ["", "", "好的"])
        self.assert_fragments(deduped, [(0.0, 1.0, ""), (0.9, 1.5, ""), (1.4, 2.0, "好的")])
        for item in deduped:
            self.assertIn("start", item)
            self.assertIn("end", item)
            self.assertIn("text", item)
        self.assertEqual(merges, [])

    def test_empty_fragment_between_repeats_blocks_merge(self):
        fragments = [
            frag(0.0, 1.5, "今天天气真不错"),
            frag(1.4, 1.6, ""),
            frag(1.0, 2.0, "今天天气真不错"),
        ]
        deduped, merges = self.dedupe(fragments)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

    def test_input_is_not_mutated_and_outputs_are_new_objects(self):
        fragments = [
            {"start": 0.0, "end": 2.0, "text": "我们明天去公园散步", "id": "a"},
            {"start": 1.7, "end": 3.0, "text": "公园散步然后回家", "id": "b"},
            {"start": 3.2, "end": 4.0, "text": "我们走吧", "id": "c"},
        ]
        snapshot = copy.deepcopy(fragments)
        deduped, merges = self.dedupe(fragments)
        self.assertEqual(fragments, snapshot)

        self.assertEqual(len(deduped), 2)
        self.assertIsNot(deduped[0], fragments[0])
        self.assertIsNot(deduped[1], fragments[2])
        self.assertEqual(merges[0]["later_text"], "公园散步然后回家")

        # Mutating the returned fragments must not leak back into the input.
        deduped[0]["text"] = "changed"
        deduped[0]["start"] = 99.0
        self.assertEqual(fragments, snapshot)

    def test_extra_keys_are_preserved_on_surviving_fragment(self):
        fragments = [
            {"start": 0.0, "end": 2.0, "text": "今天天气真不错", "id": "a", "speaker": "A"},
            {"start": 1.7, "end": 3.0, "text": "天气真不错我们走吧", "id": "b", "speaker": "B"},
        ]
        deduped, _ = self.dedupe(fragments)
        self.assertEqual(len(deduped), 1)
        self.assertEqual(deduped[0]["id"], "a")
        self.assertEqual(deduped[0]["speaker"], "A")
        self.assertEqual(deduped[0]["text"], "今天天气真不错我们走吧")
        self.assertEqual(fragments[0], {
            "start": 0.0,
            "end": 2.0,
            "text": "今天天气真不错",
            "id": "a",
            "speaker": "A",
        })

    def test_merge_record_exposes_diagnostics(self):
        fragments = [frag(0.0, 2.0, "我们明天去公园散步"), frag(1.7, 3.0, "公园散步然后回家")]
        _, merges = self.dedupe(fragments)
        self.assertEqual(len(merges), 1)
        record = merges[0]
        self.assertEqual(set(record), {
            "reason",
            "overlap",
            "overlap_ratio",
            "leading",
            "leading_kept",
            "gap",
            "start",
            "end",
            "before_text",
            "later_text",
            "after_text",
            "target_index",
            "absorbed_index",
            "covered_indices",
        })
        self.assertIn(record["reason"], MERGE_REASONS)
        self.assertIsInstance(record["overlap"], int)
        self.assertIsInstance(record["leading"], int)
        self.assertIsInstance(record["leading_kept"], int)
        self.assertIsInstance(record["overlap_ratio"], float)
        self.assertIsInstance(record["gap"], float)
        self.assertIsInstance(record["start"], float)
        self.assertIsInstance(record["end"], float)
        self.assertIsInstance(record["covered_indices"], list)
        self.assertIsInstance(record["target_index"], int)
        self.assertIsInstance(record["absorbed_index"], int)
        # The worker should be able to dump the list as JSON diagnostics.
        json.dumps(merges, ensure_ascii=False)

    def test_case_sensitive_by_default_and_optional(self):
        fragments = [frag(0.0, 1.0, "Hello World"), frag(0.8, 2.0, "hello world again")]
        deduped, merges = self.dedupe(fragments)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

        deduped, merges = self.dedupe(fragments, case_sensitive=False)
        self.assert_fragments(deduped, [(0.0, 2.0, "Hello World again")])
        self.assert_merges(merges, [{
            "reason": "later_starts_with_previous",
            "overlap": 10,
            "overlap_ratio": 1.0,
            "leading": 0,
            "leading_kept": 0,
            "gap": -0.2,
            "before_text": "Hello World",
            "later_text": "hello world again",
            "after_text": "Hello World again",
        }])

    def test_invalid_fragment_inputs_raise(self):
        with self.assertRaises(TypeError):
            self.dedupe(["not a mapping"])
        with self.assertRaises(ValueError):
            self.dedupe([{"end": 1.0, "text": "没有开始时间"}])
        with self.assertRaises(ValueError):
            self.dedupe([{"start": "abc", "end": 1.0, "text": "坏时间"}])
        with self.assertRaises(TypeError):
            self.dedupe([{"start": 0.0, "end": 1.0, "text": "好的"}, "not a mapping"])


class RollbackOnlyTests(OverlapTestCase):
    """The conservative mode used by the automatic transcription pipeline.

    The default mode is intentionally thorough and useful for offline cleanup.
    Before translation, however, a wrong merge can erase a real repeated
    response or join two captions the proofreading stage would have kept
    separate.  These tests pin the narrower contract: only clear, adjacent,
    time-overlapping rollbacks with no shifted leading words are folded.
    """

    def test_clear_long_suffix_rollback_is_folded(self):
        fragments = [
            frag(0.0, 2.0, "昨日の夜に新しい映画を見た"),
            frag(1.8, 3.8, "新しい映画を見たあとで友達と話した"),
        ]
        deduped, merges = self.dedupe(fragments, rollback_only=True)
        self.assert_fragments(deduped, [(0.0, 3.8, "昨日の夜に新しい映画を見たあとで友達と話した")])
        self.assert_merges(merges, [{
            "reason": "suffix_prefix",
            "overlap": 8,
            "overlap_ratio": 8 / 13,
            "leading": 0,
            "gap": -0.2,
            "target_index": 0,
            "absorbed_index": 1,
            "covered_indices": [],
        }])

    def test_incomplete_prefix_rollback_is_folded(self):
        fragments = [
            frag(0.0, 1.2, "今日はいい天気"),
            frag(1.0, 2.2, "今日はいい天気ですね"),
        ]
        deduped, merges = self.dedupe(fragments, rollback_only=True)
        self.assert_fragments(deduped, [(0.0, 2.2, "今日はいい天気ですね")])
        self.assert_merges(merges, [{
            "reason": "later_starts_with_previous",
            "overlap": 7,
            "overlap_ratio": 1.0,
            "leading": 0,
            "gap": -0.2,
        }])

    def test_parallel_questions_are_not_folded(self):
        # Shared grammatical ending, different key content.  The default mode
        # sees a shifted suffix overlap; before translation that would merge two
        # separate quiz questions into one.
        fragments = [
            frag(0.0, 1.8, "次はCだと思う方"),
            frag(1.7, 3.4, "次はBだと思う方"),
            frag(3.5, 5.0, "正解はBです"),
        ]
        default, default_merges = self.dedupe(fragments)
        self.assertEqual(len(default_merges), 1)
        self.assertEqual(default_merges[0]["reason"], "suffix_after_leading")
        self.assertEqual(default_merges[0]["leading"], 3)

        deduped, merges = self.dedupe(fragments, rollback_only=True)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

    def test_meaningful_leading_words_are_not_dropped(self):
        # The later line starts with the answer word "料金は" and then repeats  # cjk-ok
        # the previous tail.  Whole-fragment merging would drop "料金は" and the  # cjk-ok
        # second line; conservative mode leaves both for proofreading.
        fragments = [
            frag(0.0, 1.5, "お金かかってないんですね"),
            frag(1.4, 2.6, "料金はかかってないんですね"),
        ]
        default, default_merges = self.dedupe(fragments)
        self.assertEqual(len(default_merges), 1)
        self.assertEqual(default_merges[0]["reason"], "suffix_after_leading")
        self.assertEqual(default_merges[0]["leading"], 3)
        self.assertNotIn("料金は", default[0]["text"])

        deduped, merges = self.dedupe(fragments, rollback_only=True)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

    def test_contained_repetitions_are_preserved(self):
        cases = {
            # Later response echoed inside the earlier line.
            "later_contained": [
                frag(0.0, 2.0, "いやいやそんなことないよ"),
                frag(1.85, 3.0, "そんなことないよ"),
            ],
            # Emphatic repetition: earlier text appears inside the later one
            # after a short leading word.
            "previous_contained": [
                frag(0.0, 2.0, "そんなありますか?"),
                frag(1.85, 3.0, "そんなそんなありますか?"),
            ],
        }
        for label, fragments in cases.items():
            with self.subTest(case=label):
                default, default_merges = self.dedupe(fragments)
                self.assertEqual(len(default_merges), 1)
                deduped, merges = self.dedupe(fragments, rollback_only=True)
                self.assertEqual(deduped, fragments)
                self.assertEqual(merges, [])

    def test_identical_replies_are_preserved(self):
        fragments = [
            frag(0.0, 1.2, "ありがとう"),
            frag(1.0, 2.0, "ありがとう"),
        ]
        default, default_merges = self.dedupe(fragments)
        self.assertEqual(default_merges[0]["reason"], "identical")
        deduped, merges = self.dedupe(fragments, rollback_only=True)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

    def test_short_shared_ending_is_not_automatically_folded(self):
        fragments = [
            frag(0.0, 1.5, "えっどういうこと?"),
            frag(1.4, 2.5, "どういうことですか?"),
        ]
        default, default_merges = self.dedupe(fragments)
        self.assertEqual(len(default_merges), 1)
        deduped, merges = self.dedupe(fragments, rollback_only=True)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

    def test_low_overlap_ratio_is_not_automatically_folded(self):
        fragments = [
            frag(0.0, 2.0, "今日はみんなで朝から公園へ行ってお弁当を食べた"),
            frag(1.8, 3.5, "公園へ行ってお弁当を食べたあとで友達と話した"),
        ]
        default, default_merges = self.dedupe(fragments)
        self.assertEqual(len(default_merges), 1)
        self.assertLess(default_merges[0]["overlap_ratio"], 0.6)
        deduped, merges = self.dedupe(fragments, rollback_only=True)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

    def test_no_time_overlap_keeps_the_rollback_for_proofreading(self):
        fragments = [
            frag(0.0, 2.0, "昨日の夜に新しい映画を見た"),
            frag(2.1, 4.0, "新しい映画を見たあとで友達と話した"),
        ]
        default, default_merges = self.dedupe(fragments)
        self.assertEqual(len(default_merges), 1)
        deduped, merges = self.dedupe(fragments, rollback_only=True)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])

    def test_multi_fragment_rollback_leaves_intervening_fragments_intact(self):
        fragments = [
            frag(0.0, 1.5, "今日はみんなで公園へ行って"),
            frag(1.4, 2.3, "お弁当を食べた"),
            frag(1.7, 3.4, "公園へ行ってお弁当を食べたあとで"),
        ]
        default, default_merges = self.dedupe(fragments)
        self.assertEqual(len(default_merges), 1)
        self.assertEqual(default_merges[0]["covered_indices"], [1])
        self.assertEqual(len(default), 1)

        deduped, merges = self.dedupe(fragments, rollback_only=True)
        self.assertEqual(deduped, fragments)
        self.assertEqual(merges, [])


if __name__ == "__main__":
    unittest.main()
