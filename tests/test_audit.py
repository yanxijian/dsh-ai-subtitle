# -*- coding: utf-8 -*-
"""Synthetic tests for the recognition audit helpers."""
import sys
import unittest
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "python") not in sys.path:
    sys.path.insert(0, str(ROOT / "python"))

import audit  # noqa: E402
import worker  # noqa: E402

RATE = 16000


def noise(seconds, amplitude=0.08, seed=3):
    rng = np.random.default_rng(seed)
    return (rng.standard_normal(int(seconds * RATE)) * amplitude).astype(np.float32)


class DetectSuspectsTests(unittest.TestCase):
    def test_flags_low_density_caption_and_uncovered_speech(self):
        audio = np.concatenate([
            noise(4.0), np.zeros(RATE, dtype=np.float32), noise(2.0), np.zeros(RATE, dtype=np.float32),
        ])
        fragments = [{"start": 0.0, "end": 4.0, "text": "あ"}]
        suspects = worker.detect_suspects(audio, RATE, fragments)
        kinds = {(item["kind"], item.get("scope")) for item in suspects}
        self.assertIn(("low_text_density", "fragment"), kinds)
        self.assertIn(("uncovered_speech", "gap"), kinds)
        low = next(item for item in suspects if item["kind"] == "low_text_density")
        self.assertEqual(low["chars"], 1)
        self.assertAlmostEqual(low["rate"], 0.25)
        gap = next(item for item in suspects if item["kind"] == "uncovered_speech")
        self.assertGreater(gap["end"], 4.8)
        self.assertLess(gap["start"], 5.2)

    def test_normal_dense_caption_has_no_suspect(self):
        audio = noise(4.0)
        fragments = [{"start": 0.0, "end": 4.0, "text": "これは普通の長さの字幕です"}]
        self.assertEqual([], worker.detect_suspects(audio, RATE, fragments))

    def test_caption_chars_ignores_whitespace(self):
        self.assertEqual(worker.caption_chars(" あ い\nう "), 3)


class RelistenTests(unittest.TestCase):
    def test_windows_are_bounded_and_cover_the_suspect(self):
        suspect = {"start": 350.68, "end": 354.48}
        windows = audit.windows_for(suspect, 1590.71)
        self.assertGreaterEqual(len(windows), 3)
        for window in windows:
            self.assertGreaterEqual(window["start"], 0.0)
            self.assertLessEqual(window["end"], 1590.71)
            self.assertGreater(window["end"], window["start"])

    def test_relisten_keeps_distinct_hypotheses(self):
        replies = iter(["だいこんだいこん", "だいこんだわ", "大騒動だわ", "大騒動だわ"])

        class FakePipe:
            def __init__(self):
                self.calls = 0

            def __call__(self, clip, **kwargs):
                self.calls += 1
                text = next(replies)
                return {"text": text, "chunks": [{"timestamp": (0.1, 0.8), "text": text}]}

        pipe = FakePipe()
        audio = np.zeros(RATE * 400, dtype=np.float32)
        hypotheses = audit.relisten_suspect(
            audio, RATE, pipe, {"id": "s1", "start": 350.68, "end": 354.48}, "ja", 400.0,
        )
        self.assertEqual([item["text"] for item in hypotheses], ["だいこんだいこん", "だいこんだわ", "大騒動だわ"])
        self.assertEqual(pipe.calls, 4)

    def test_surrounding_fragments_excludes_overlap(self):
        fragments = [
            {"start": 1.0, "end": 2.0, "text": "前"},
            {"start": 2.0, "end": 3.0, "text": "现在"},
            {"start": 3.0, "end": 4.0, "text": "后"},
            {"start": 4.0, "end": 5.0, "text": "更后"},
        ]
        context = audit.surrounding_fragments(fragments, 2.0, 3.0)
        self.assertEqual([item["text"] for item in context["before"]], ["前"])
        self.assertEqual([item["text"] for item in context["after"]], ["后", "更后"])


if __name__ == "__main__":
    unittest.main()
