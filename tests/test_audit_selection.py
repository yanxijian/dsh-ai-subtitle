# -*- coding: utf-8 -*-
"""Unit tests for the bounded, whole-program audit selection in python/audit.py.

Run from the repository root::

    python -m unittest tests.test_audit_selection -v

The audit used to take the first ``max_suspects`` entries in time order.  On a
long recording that can spend the entire budget in the first few minutes and
leave most suspicious spans unaudited.  These tests pin down the replacement:
collapse near-identical spans (even when one is a low-density fragment and
the other an uncovered gap in the same audio), rank by estimated missing
caption text, take the strongest candidates across the whole timeline, then
return them in chronological order for the review prompt.
"""
import os
import sys
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_PYTHON_DIR = os.path.join(os.path.dirname(_HERE), "python")
if _PYTHON_DIR not in sys.path:
    sys.path.insert(0, _PYTHON_DIR)

import audit  # noqa: E402  (path set above, independent of cwd)


def suspect(identifier, kind, start, end, chars=0, duration=None):
    item = {
        "id": identifier,
        "kind": kind,
        "scope": "gap" if kind == "uncovered_speech" else "fragment",
        "start": float(start),
        "end": float(end),
        "chars": chars,
    }
    if duration is not None:
        item["duration"] = float(duration)
    return item


class SuspectPriorityTests(unittest.TestCase):
    def test_missing_text_seconds_drives_priority(self):
        # 10s of low-density speech with 2 chars contributes ~9 missing seconds.
        low_density = suspect("a", "low_text_density", 0, 10, chars=2)
        uncovered = suspect("b", "uncovered_speech", 0, 9)
        self.assertAlmostEqual(audit.suspect_priority(low_density), 9.0, places=6)
        self.assertAlmostEqual(audit.suspect_priority(uncovered), 9.0, places=6)

    def test_priority_never_goes_negative_and_handles_missing_fields(self):
        self.assertEqual(audit.suspect_priority({"start": 0, "end": 2, "chars": 100}), 0.0)
        self.assertEqual(audit.suspect_priority({"start": 0, "end": 2}), 2.0)
        self.assertEqual(audit.suspect_priority({}), 0.0)


class IgnoredSpansTests(unittest.TestCase):
    def test_reads_cleanup_spans_and_skips_invalid_entries(self):
        diagnostics = {
            "cleanup": {
                "ignoredSpans": [[3, 4.5], ["bad"], [5, 5], [6, "7.25"]],
            },
        }
        self.assertEqual(audit.ignored_spans_from(diagnostics), [[3.0, 4.5], [6.0, 7.25]])
        self.assertEqual(audit.ignored_spans_from({}), [])
        self.assertEqual(audit.ignored_spans_from({"cleanup": {}}), [])


class SelectSuspectsTests(unittest.TestCase):
    def test_prefers_high_value_later_spans_instead_of_the_first_entries(self):
        # The first entries are short/benign; the later ones have much more
        # missing-text evidence.  The old first-N logic picked the wrong ones.
        suspects = [
            suspect("s1", "low_text_density", 0, 3, chars=4),       # 1.0
            suspect("s2", "low_text_density", 60, 63, chars=4),     # 1.0
            suspect("s3", "low_text_density", 120, 123, chars=4),   # 1.0
            suspect("s4", "uncovered_speech", 4000, 4010),          # 10.0
            suspect("s5", "low_text_density", 6000, 6012, chars=2), # 11.0
        ]
        chosen = audit.select_suspects(suspects, 2)
        self.assertEqual([item["id"] for item in chosen], ["s4", "s5"])

    def test_returns_selected_spans_chronologically(self):
        suspects = [
            suspect("late", "low_text_density", 5000, 5020, chars=2),
            suspect("early", "uncovered_speech", 10, 20),
            suspect("middle", "low_text_density", 2500, 2512, chars=2),
        ]
        chosen = audit.select_suspects(suspects, 3)
        self.assertEqual([item["id"] for item in chosen], ["early", "middle", "late"])

    def test_near_identical_same_kind_spans_are_collapsed(self):
        suspects = [
            suspect("first", "low_text_density", 100, 112, chars=2),
            suspect("dup", "low_text_density", 100.2, 112.3, chars=2),
            suspect("other", "low_text_density", 1000, 1004, chars=2),
        ]
        chosen = audit.select_suspects(suspects, 3)
        ids = [item["id"] for item in chosen]
        # Which of the two near-identical spans wins is an implementation
        # detail (the longer one has slightly more evidence); only one may win.
        self.assertEqual(len([item for item in ids if item in ("first", "dup")]), 1)
        self.assertIn("other", ids)

    def test_near_identical_spans_of_different_kinds_are_collapsed(self):
        suspects = [
            suspect("density", "low_text_density", 100, 110, chars=2),
            suspect("gap", "uncovered_speech", 100, 110),
        ]
        chosen = audit.select_suspects(suspects, 2)
        # Same audio, different detector: one review is enough.  The gap has
        # slightly more missing-text evidence, so it is the representative.
        self.assertEqual([item["id"] for item in chosen], ["gap"])

    def test_different_kinds_with_only_partial_overlap_are_kept(self):
        suspects = [
            suspect("density", "low_text_density", 100, 110, chars=2),
            suspect("gap", "uncovered_speech", 108, 112),
        ]
        chosen = audit.select_suspects(suspects, 2)
        self.assertEqual({item["id"] for item in chosen}, {"density", "gap"})

    def test_limit_is_respected_and_small_inputs_are_preserved(self):
        many = [suspect("s%d" % index, "uncovered_speech", index * 60, index * 60 + 5) for index in range(10)]
        self.assertEqual(len(audit.select_suspects(many, 4)), 4)
        self.assertEqual(audit.select_suspects(many, 99), many)
        self.assertEqual(audit.select_suspects([], 10), [])
        self.assertEqual(audit.select_suspects(None, 10), [])
        self.assertEqual(audit.select_suspects(many, 0), [])
        self.assertEqual(audit.select_suspects(many, -3), [])

    def test_input_is_not_mutated_and_results_are_independent_copies(self):
        suspects = [
            suspect("a", "uncovered_speech", 100, 110),
            suspect("b", "low_text_density", 200, 212, chars=2),
        ]
        before = [dict(item) for item in suspects]
        chosen = audit.select_suspects(suspects, 2)
        self.assertEqual(suspects, before)
        chosen[0]["kind"] = "changed"
        self.assertEqual(suspects[0]["kind"], "uncovered_speech")

    def test_deterministic_for_equal_scores(self):
        suspects = [
            suspect("b", "uncovered_speech", 200, 210),
            suspect("a", "uncovered_speech", 100, 110),
            suspect("c", "uncovered_speech", 300, 310),
        ]
        first = audit.select_suspects(suspects, 3)
        second = audit.select_suspects(list(reversed(suspects)), 3)
        self.assertEqual([item["id"] for item in first], ["a", "b", "c"])
        self.assertEqual([item["id"] for item in second], ["a", "b", "c"])

    def test_non_mapping_entries_are_ignored(self):
        chosen = audit.select_suspects(["bad", None, suspect("ok", "uncovered_speech", 10, 20)], 5)
        self.assertEqual([item["id"] for item in chosen], ["ok"])


if __name__ == "__main__":
    unittest.main()
