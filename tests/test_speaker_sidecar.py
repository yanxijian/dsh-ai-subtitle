# -*- coding: utf-8 -*-
"""Unit tests for the optional speaker sidecar (no embedding model required)."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

_HERE = os.path.dirname(os.path.abspath(__file__))
_PYTHON_DIR = os.path.join(os.path.dirname(_HERE), "python")
if _PYTHON_DIR not in sys.path:
    sys.path.insert(0, _PYTHON_DIR)

import speaker_sidecar  # noqa: E402


class WindowPlanTests(unittest.TestCase):
    def test_plans_active_windows_with_absolute_times(self):
        audio = np.full(16000 * 4, 0.1, dtype=np.float32)
        windows = speaker_sidecar.plan_windows(audio, 16000, 10.0, window=2.0, hop=1.0)
        self.assertEqual([(item["start"], item["end"]) for item in windows], [(10.0, 12.0), (11.0, 13.0), (12.0, 14.0)])
        self.assertGreater(windows[0]["activeRatio"], 0.9)

    def test_silence_is_dropped(self):
        audio = np.zeros(16000 * 4, dtype=np.float32)
        self.assertEqual(speaker_sidecar.plan_windows(audio, 16000, 0.0), [])


class ClusteringTests(unittest.TestCase):
    def test_two_well_separated_groups_are_found(self):
        similarity = np.array([
            [1.00, 0.95, 0.10, 0.10],
            [0.95, 1.00, 0.10, 0.10],
            [0.10, 0.10, 1.00, 0.96],
            [0.10, 0.10, 0.96, 1.00],
        ])
        labels = speaker_sidecar.agglomerate(similarity, 0.20)
        self.assertEqual(len(set(labels.tolist())), 2)
        self.assertEqual(labels[0], labels[1])
        self.assertEqual(labels[2], labels[3])
        self.assertNotEqual(labels[0], labels[2])

    def test_mode_smoothing_removes_a_single_outlier(self):
        labels = np.array([0, 0, 1, 0, 0, 2, 2, 2])
        smoothed = speaker_sidecar.smooth_labels(labels, 3)
        self.assertEqual(smoothed.tolist(), [0, 0, 0, 0, 0, 2, 2, 2])

    def test_relabel_follows_first_appearance(self):
        labels = np.array([4, 4, 9, 4, 2, 9])
        self.assertEqual(speaker_sidecar.relabel_by_time(labels).tolist(), [0, 0, 1, 0, 2, 1])


class TurnAndFragmentTests(unittest.TestCase):
    def _windows(self):
        return [
            {"start": 0.0, "end": 2.0},
            {"start": 1.0, "end": 3.0},
            {"start": 2.0, "end": 4.0},
            {"start": 3.0, "end": 5.0},
        ]

    def test_turns_are_contiguous_and_merge_same_cluster_windows(self):
        turns = speaker_sidecar.build_turns(
            self._windows(),
            [0, 0, 1, 1],
            [0.8, 0.7, 0.9, 0.6],
            [0.2, 0.1, 0.3, 0.2],
        )
        self.assertEqual(len(turns), 2)
        self.assertEqual((turns[0]["start"], turns[0]["end"]), (0.0, 2.5))
        self.assertEqual((turns[1]["start"], turns[1]["end"]), (2.5, 5.0))
        self.assertEqual([turn["speaker"] for turn in turns], ["S0", "S1"])

    def test_fragment_vote_preserves_source_index_and_flags_mixed(self):
        windows = self._windows()
        fragments = [
            {"from": 7, "to": 7, "start": 0.5, "end": 1.5},
            {"from": 8, "to": 8, "start": 2.5, "end": 3.0},
        ]
        rows = speaker_sidecar.assign_fragments(
            fragments,
            windows,
            [0, 1, 1, 1],
            [0.8, 0.7, 0.7, 0.7],
            [0.2, 0.1, 0.1, 0.1],
        )
        self.assertEqual((rows[0]["from"], rows[0]["to"]), (7, 7))
        self.assertEqual(rows[0]["cluster"], 0)
        self.assertTrue(rows[0]["mixed"])
        self.assertEqual((rows[1]["from"], rows[1]["to"]), (8, 8))
        self.assertEqual(rows[1]["cluster"], 1)
        self.assertFalse(rows[1]["mixed"])

    def test_fragment_without_windows_is_omitted(self):
        rows = speaker_sidecar.assign_fragments(
            [{"from": 1, "to": 1, "start": 100.0, "end": 101.0}],
            [{"start": 0.0, "end": 2.0}],
            [0],
            [0.8],
            [0.2],
        )
        self.assertEqual(rows, [])

    def test_load_fragments_keeps_original_asr_indices(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            (project / "asr.json").write_text(json.dumps({
                "fragments": [
                    {"start": 10, "end": 11, "text": "before"},
                    {"start": 20, "end": 21, "text": "inside"},
                    {"start": 30, "end": 31, "text": "after"},
                ],
            }), encoding="utf-8")
            rows = speaker_sidecar.load_fragments(project, 19.5, 21.5)
            self.assertEqual(len(rows), 1)
            self.assertEqual((rows[0]["from"], rows[0]["to"]), (2, 2))


if __name__ == "__main__":
    unittest.main()
