# -*- coding: utf-8 -*-
"""Tests for python/speaker.py using only deterministic synthetic audio.

The test signals are harmonic "pseudo-speakers": a fundamental shaped by a few
Gaussian formant resonances with a slow syllabic amplitude envelope.  They are
not real speech, but they exercise the same code paths: autocorrelation F0,
log-mel/MFCC features, voiced-activity gates, window distances and the
change-point / boundary decisions.

Run from the repository root::

    python -m unittest tests.test_speaker -v
"""
import copy
import math
import os
import sys
import unittest

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PYTHON_DIR = os.path.join(ROOT, "python")
if PYTHON_DIR not in sys.path:
    sys.path.insert(0, PYTHON_DIR)

import speaker  # noqa: E402

RATE = 16000

# Two synthetic speaker profiles: (F0 in Hz, [(formant centre Hz, width Hz, gain), ...]).
SPEAKER_A = (110.0, ((420.0, 120.0, 3.0), (1050.0, 180.0, 2.0), (2400.0, 250.0, 1.0)))
SPEAKER_B = (235.0, ((700.0, 130.0, 3.0), (1900.0, 200.0, 2.0), (3100.0, 300.0, 1.0)))
# Same F0 as A, different vocal-tract resonances: timbre changes, pitch does not.
SPEAKER_C = (110.0, ((800.0, 130.0, 3.0), (1900.0, 200.0, 2.0), (3100.0, 300.0, 1.0)))


# ---------------------------------------------------------------------------
# Synthetic signal helpers
# ---------------------------------------------------------------------------


def formant_tone(f0, formants, seconds, rate=RATE, seed=0):
    """Deterministic harmonic tone shaped by Gaussian formants and slow AM."""
    rng = np.random.default_rng(seed)
    t = np.arange(int(round(seconds * rate)), dtype=np.float64) / rate
    signal = np.zeros_like(t)
    harmonic = 1
    while harmonic * f0 < min(rate / 2.0 - 100.0, 5000.0):
        freq = harmonic * f0
        amplitude = 1.0 / harmonic ** 0.4
        for centre, width, gain in formants:
            amplitude *= 1.0 + gain * math.exp(-0.5 * ((freq - centre) / width) ** 2)
        signal += amplitude * np.sin(2.0 * math.pi * freq * t + rng.uniform(0.0, 2.0 * math.pi))
        harmonic += 1
    signal *= 0.7 + 0.3 * np.sin(2.0 * math.pi * 3.1 * t + 0.4)
    signal /= np.max(np.abs(signal)) + 1e-9
    return (0.35 * signal).astype(np.float32)


def pure_tone(freq, seconds, rate=RATE, amplitude=0.25):
    t = np.arange(int(round(seconds * rate)), dtype=np.float64) / rate
    return (amplitude * np.sin(2.0 * math.pi * freq * t)).astype(np.float32)


def speaker_tone(spec, seconds, seed=0):
    return formant_tone(spec[0], spec[1], seconds, seed=seed)


def silence(seconds):
    return np.zeros(int(round(seconds * RATE)), dtype=np.float32)


def join(*parts):
    return np.concatenate(parts).astype(np.float32)


def noise(seconds, seed=0, scale=0.2):
    rng = np.random.default_rng(seed)
    return (scale * rng.standard_normal(int(round(seconds * RATE)))).astype(np.float32)


def frag(start, end, text="台词"):
    return {"start": float(start), "end": float(end), "text": text}


def detect(audio, fragments, rate=RATE, **kwargs):
    return speaker.detect_speaker_changes(fragments, audio, rate, **kwargs)


def make_window(mfcc_mean, mfcc_std, f0, begin=0.0, end=1.0):
    mean = np.asarray(mfcc_mean, dtype=np.float64)
    std = np.asarray(mfcc_std, dtype=np.float64)
    return speaker.WindowFeatures(
        begin=begin,
        end=end,
        mfcc_mean=mean,
        mfcc_std=std,
        f0_median=float(f0),
        f0_spread=1.0,
        active_seconds=1.0,
        voiced_seconds=1.0,
        frame_count=100,
    )


def boundary_audio():
    """1.6 s of speaker A followed by 1.6 s of speaker B."""
    return join(speaker_tone(SPEAKER_A, 1.6), speaker_tone(SPEAKER_B, 1.6))


# ---------------------------------------------------------------------------
# Feature extraction
# ---------------------------------------------------------------------------


class TestFrameFeatures(unittest.TestCase):
    def test_f0_tracks_steady_synthetic_pitches(self):
        for f0 in (80.0, 110.0, 180.0, 250.0, 320.0):
            with self.subTest(f0=f0):
                audio = formant_tone(f0, ((800.0, 160.0, 2.0),), 1.2)
                features = speaker.extract_frame_features(audio, RATE)
                self.assertEqual(features.f0.shape, features.times.shape)
                self.assertEqual(features.voiced.dtype, np.bool_)
                voiced = features.f0[features.voiced]
                self.assertGreater(voiced.size, 80)
                self.assertGreater(float(features.voiced.mean()), 0.9)
                median = float(np.median(voiced))
                self.assertLess(abs(median - f0) / f0, 0.02)
                # Unvoiced frames carry F0 == 0, never a stale estimate.
                self.assertTrue(np.all(features.f0[~features.voiced] == 0.0))

    def test_white_noise_is_not_voiced(self):
        features = speaker.extract_frame_features(noise(1.5, seed=7), RATE)
        self.assertLess(float(features.voiced.mean()), 0.2)
        self.assertTrue(np.all(features.f0[~features.voiced] == 0.0))
        self.assertIsNone(speaker.summarize_window(features, 0.0, 1.5))

    def test_frame_geometry_and_shapes(self):
        options = speaker.DEFAULT_OPTIONS
        frame_len = int(round(RATE * options.frame_ms / 1000.0))
        hop = int(round(RATE * options.hop_ms / 1000.0))
        audio = speaker_tone(SPEAKER_A, 2.0)
        features = speaker.extract_frame_features(audio, RATE)
        expected = 1 + int(math.ceil((audio.size - frame_len) / hop))
        self.assertEqual(expected, 199)
        self.assertEqual(features.times.size, expected)
        self.assertEqual(features.energy_db.shape, (expected,))
        self.assertEqual(features.mfcc.shape, (expected, options.n_mfcc))
        self.assertEqual(features.f0.shape, (expected,))
        self.assertEqual(features.voiced.shape, (expected,))
        self.assertAlmostEqual(float(features.times[0]), 0.0125, places=6)
        self.assertTrue(np.allclose(np.diff(features.times), 0.01))
        self.assertAlmostEqual(features.hop_seconds, 0.01, places=9)
        self.assertAlmostEqual(features.frame_seconds, 0.025, places=9)
        self.assertEqual(features.rate, float(RATE))
        self.assertTrue(np.isfinite(features.energy_db).all())
        self.assertTrue(np.isfinite(features.mfcc).all())
        self.assertTrue(np.isfinite(features.f0).all())

    def test_silence_has_floor_energy_and_no_voiced_frames(self):
        features = speaker.extract_frame_features(silence(0.6), RATE)
        self.assertGreater(features.times.size, 0)
        self.assertLess(float(np.max(features.energy_db)), -100.0)
        self.assertFalse(bool(features.voiced.any()))
        self.assertTrue(np.all(features.f0 == 0.0))
        self.assertTrue(np.isfinite(features.mfcc).all())
        self.assertIsNone(speaker.summarize_window(features, 0.0, 0.6))

    def test_energy_is_peak_normalised_dbfs(self):
        # A 0.2-amplitude sine peaks at 0.2; after internal peak normalisation
        # its RMS is 1/sqrt(2), i.e. about -3 dBFS, independent of input gain.
        quiet = speaker.extract_frame_features(pure_tone(300.0, 0.6, amplitude=0.2), RATE)
        loud = speaker.extract_frame_features(pure_tone(300.0, 0.6, amplitude=0.8), RATE)
        self.assertGreater(float(np.median(quiet.energy_db)), -4.5)
        self.assertLess(float(np.median(quiet.energy_db)), -1.5)
        self.assertTrue(np.allclose(quiet.energy_db, loud.energy_db, atol=1e-6))

    def test_mel_filterbank_layout(self):
        n_fft = 512
        bank = speaker.mel_filterbank(RATE, n_mels=24, n_fft=n_fft)
        self.assertEqual(bank.shape, (24, n_fft // 2 + 1))
        self.assertTrue(np.isfinite(bank).all())
        self.assertTrue((bank >= 0.0).all())
        self.assertTrue((bank.sum(axis=1) > 0.0).all())
        freqs = np.fft.rfftfreq(n_fft, 1.0 / RATE)
        peaks = freqs[np.argmax(bank, axis=1)]
        self.assertTrue(np.all(np.diff(peaks) > 0.0), "mel filters must move upward in frequency")
        limited = speaker.mel_filterbank(RATE, n_mels=16, n_fft=n_fft, fmin=100.0, fmax=2000.0)
        self.assertAlmostEqual(float(limited[:, freqs > 2000.0 + 40.0].sum()), 0.0, places=6)
        self.assertAlmostEqual(float(limited[:, freqs < 100.0 - 40.0].sum()), 0.0, places=6)
        with self.assertRaises(ValueError):
            speaker.mel_filterbank(RATE, n_mels=8, n_fft=256, fmin=3000.0, fmax=2000.0)

    def test_log_mel_and_mfcc_locate_tone_frequency(self):
        low = speaker.log_mel_spectrogram(pure_tone(300.0, 1.0), RATE)
        high = speaker.log_mel_spectrogram(pure_tone(3000.0, 1.0), RATE)
        self.assertEqual(low.ndim, 2)
        self.assertEqual(low.shape[1], 32)
        self.assertEqual(low.shape[0], high.shape[0])

        bank = speaker.mel_filterbank(RATE, n_mels=32, n_fft=1024)
        freqs = np.fft.rfftfreq(1024, 1.0 / RATE)
        centres = (bank * freqs).sum(axis=1) / bank.sum(axis=1)
        low_band = int(np.argmax(low.mean(axis=0)))
        high_band = int(np.argmax(high.mean(axis=0)))
        self.assertLess(abs(float(centres[low_band]) - 300.0), 200.0)
        self.assertLess(abs(float(centres[high_band]) - 3000.0), 700.0)
        self.assertGreater(high_band, low_band + 5)

        mfcc_low = speaker.mfcc_spectrogram(pure_tone(300.0, 1.0), RATE)
        mfcc_high = speaker.mfcc_spectrogram(pure_tone(3000.0, 1.0), RATE)
        self.assertEqual(mfcc_low.shape[1], 12)
        self.assertEqual(mfcc_low.shape[0], mfcc_high.shape[0])
        self.assertGreater(float(np.linalg.norm(mfcc_low.mean(axis=0) - mfcc_high.mean(axis=0))), 5.0)

    def test_mfcc_spectrogram_matches_frame_features(self):
        audio = speaker_tone(SPEAKER_A, 1.2)
        features = speaker.extract_frame_features(audio, RATE)
        np.testing.assert_allclose(speaker.mfcc_spectrogram(audio, RATE), features.mfcc, atol=1e-5)

    def test_extract_does_not_modify_audio(self):
        audio = speaker_tone(SPEAKER_A, 1.0)
        snapshot = audio.copy()
        features = speaker.extract_frame_features(audio, RATE)
        self.assertGreater(features.times.size, 0)
        self.assertTrue(np.array_equal(audio, snapshot))
        self.assertEqual(audio.dtype, np.float32)


# ---------------------------------------------------------------------------
# Window summaries and pure feature distance
# ---------------------------------------------------------------------------


class TestWindowSummaryAndDistance(unittest.TestCase):
    def test_summarize_window_reports_voiced_speech_amounts(self):
        features = speaker.extract_frame_features(speaker_tone(SPEAKER_A, 1.6), RATE)
        window = speaker.summarize_window(features, 0.0, 1.5)
        self.assertIsNotNone(window)
        self.assertEqual(window.begin, 0.0)
        self.assertEqual(window.end, 1.5)
        self.assertGreater(window.frame_count, 130)
        self.assertGreaterEqual(window.active_seconds, 1.3)
        self.assertLessEqual(window.active_seconds, 1.5)
        self.assertGreaterEqual(window.voiced_seconds, 1.2)
        self.assertLessEqual(window.voiced_seconds, window.active_seconds)
        self.assertAlmostEqual(window.f0_median, 110.0, delta=2.0)
        self.assertLess(window.f0_spread, 2.0)
        self.assertEqual(window.mfcc_mean.shape, (12,))
        self.assertEqual(window.mfcc_std.shape, (12,))
        self.assertTrue(np.isfinite(window.mfcc_mean).all())
        self.assertTrue(np.isfinite(window.mfcc_std).all())

    def test_summarize_window_requires_enough_speech(self):
        tone = speaker.extract_frame_features(speaker_tone(SPEAKER_A, 2.0), RATE)
        self.assertIsNone(speaker.summarize_window(tone, 0.0, 0.4))  # fewer than 0.65 s voiced
        self.assertIsNone(speaker.summarize_window(tone, 1.0, 1.6))  # 0.59 s voiced
        self.assertIsNotNone(speaker.summarize_window(tone, 0.0, 0.75))  # 0.74 s voiced

        sparse = speaker.extract_frame_features(join(speaker_tone(SPEAKER_A, 0.4), silence(1.2)), RATE)
        self.assertIsNone(speaker.summarize_window(sparse, 0.0, 1.6))

        noisy = speaker.extract_frame_features(noise(1.5, seed=11), RATE)
        self.assertIsNone(speaker.summarize_window(noisy, 0.0, 1.5))

    def test_summarize_window_rejects_empty_or_invalid_ranges(self):
        features = speaker.extract_frame_features(speaker_tone(SPEAKER_A, 1.2), RATE)
        self.assertIsNone(speaker.summarize_window(features, 1.0, 1.0))
        self.assertIsNone(speaker.summarize_window(features, 2.0, 1.0))
        self.assertIsNone(speaker.summarize_window(features, float("nan"), 1.0))
        self.assertIsNone(speaker.summarize_window(features, 50.0, 51.0))
        with self.assertRaises(TypeError):
            speaker.summarize_window({"times": features.times}, 0.0, 1.0)

    def test_feature_distance_hand_computed(self):
        left = make_window([1.0, 2.0, 3.0, 4.0], [1.0, 1.0, 1.0, 1.0], 110.0)
        right = make_window([4.0, 0.0, 3.0, 4.0], [1.0, 1.0, 1.0, 1.0], 220.0)
        options = {
            "mfcc_std_floor": 1.0,
            "mfcc_full_scale": 2.0,
            "f0_full_scale": 12.0,
            "mfcc_weight": 0.5,
        }
        result = speaker.feature_distance(left, right, options=options)
        delta = np.array([3.0, -2.0, 0.0, 0.0])
        expected_mfcc = float(np.sqrt(np.mean((delta / math.sqrt(1.0 + 1.0)) ** 2)))
        expected_score = 0.5 * (expected_mfcc / 2.0) + 0.5 * 1.0
        self.assertAlmostEqual(result["mfcc_distance"], expected_mfcc, places=9)
        self.assertAlmostEqual(result["mfcc_distance"], 1.2747548783981962, places=9)
        self.assertAlmostEqual(result["mfcc_score"], 0.6373774391990981, places=9)
        self.assertAlmostEqual(result["f0_semitones"], 12.0, places=9)
        self.assertEqual(result["f0_score"], 1.0)
        self.assertAlmostEqual(result["score"], expected_score, places=9)
        self.assertAlmostEqual(result["score"], 0.818688719599549, places=9)

    def test_feature_distance_matches_weighting_formula(self):
        features = speaker.extract_frame_features(boundary_audio(), RATE)
        left = speaker.summarize_window(features, 0.0, 1.6)
        right = speaker.summarize_window(features, 1.6, 3.2)
        self.assertIsNotNone(left)
        self.assertIsNotNone(right)
        result = speaker.feature_distance(left, right)
        weight = speaker.DEFAULT_OPTIONS.mfcc_weight
        self.assertAlmostEqual(
            result["score"],
            weight * result["mfcc_score"] + (1.0 - weight) * result["f0_score"],
            places=9,
        )
        self.assertAlmostEqual(result["mfcc_score"], min(1.0, result["mfcc_distance"] / 1.5), places=9)
        self.assertAlmostEqual(result["f0_score"], min(1.0, result["f0_semitones"] / 10.0), places=9)

    def test_feature_distance_separates_different_speakers(self):
        features = speaker.extract_frame_features(boundary_audio(), RATE)
        left = speaker.summarize_window(features, 0.0, 1.6)
        right = speaker.summarize_window(features, 1.6, 3.2)
        different = speaker.feature_distance(left, right)
        self.assertGreater(different["mfcc_distance"], 1.0)
        self.assertAlmostEqual(different["f0_semitones"], 12.0 * math.log2(235.0 / 110.0), delta=0.4)
        self.assertGreater(different["score"], 0.8)

        same_audio = speaker.extract_frame_features(speaker_tone(SPEAKER_A, 2.4), RATE)
        first = speaker.summarize_window(same_audio, 0.0, 1.2)
        second = speaker.summarize_window(same_audio, 1.2, 2.4)
        same = speaker.feature_distance(first, second)
        self.assertLess(same["mfcc_distance"], 0.2)
        self.assertLess(same["f0_semitones"], 0.5)
        self.assertLess(same["score"], 0.2)
        self.assertGreater(different["score"], same["score"] + 0.5)

    def test_feature_distance_is_symmetric(self):
        features = speaker.extract_frame_features(boundary_audio(), RATE)
        left = speaker.summarize_window(features, 0.0, 1.6)
        right = speaker.summarize_window(features, 1.6, 3.2)
        forward = speaker.feature_distance(left, right)
        backward = speaker.feature_distance(right, left)
        for key in ("score", "mfcc_distance", "mfcc_score", "f0_semitones", "f0_score"):
            self.assertAlmostEqual(forward[key], backward[key], places=12, msg=key)

    def test_feature_distance_missing_f0_uses_mfcc_only(self):
        left = make_window([0.0, 0.0, 0.0, 0.0], [1.0, 1.0, 1.0, 1.0], 110.0)
        right = make_window([3.0, 0.0, 0.0, 0.0], [1.0, 1.0, 1.0, 1.0], 0.0)
        result = speaker.feature_distance(
            left, right, mfcc_std_floor=1.0, mfcc_full_scale=2.0, mfcc_weight=0.6
        )
        self.assertIsNone(result["f0_semitones"])
        self.assertEqual(result["f0_score"], 0.0)
        self.assertGreater(result["mfcc_distance"], 1.0)
        self.assertAlmostEqual(result["score"], 0.6 * result["mfcc_score"], places=9)

        both_missing = speaker.feature_distance(
            make_window([0.0, 0.0], [1.0, 1.0], 0.0),
            make_window([2.0, 0.0], [1.0, 1.0], 0.0),
            mfcc_std_floor=1.0,
            mfcc_full_scale=2.0,
            mfcc_weight=0.6,
        )
        self.assertIsNone(both_missing["f0_semitones"])
        self.assertAlmostEqual(both_missing["score"], 0.6 * both_missing["mfcc_score"], places=9)

    def test_feature_distance_captures_timbre_at_equal_pitch(self):
        # A and C share F0 = 110 Hz but have different formant resonances, so the
        # spectral-envelope (MFCC) distance must react while F0 does not.
        features = speaker.extract_frame_features(
            join(speaker_tone(SPEAKER_A, 1.6), speaker_tone(SPEAKER_C, 1.6)), RATE
        )
        left = speaker.summarize_window(features, 0.0, 1.6)
        right = speaker.summarize_window(features, 1.6, 3.2)
        result = speaker.feature_distance(left, right)
        self.assertLess(result["f0_semitones"], 0.5)
        self.assertLess(result["f0_score"], 0.05)
        self.assertGreater(result["mfcc_distance"], 0.8)
        self.assertLess(result["mfcc_distance"], 1.5)
        self.assertGreater(result["mfcc_score"], 0.5)

    def test_feature_distance_rejects_bad_windows(self):
        good = make_window([0.0, 0.0], [1.0, 1.0], 100.0)
        with self.assertRaises(ValueError):
            speaker.feature_distance(good, make_window([0.0, 0.0, 0.0], [1.0, 1.0, 1.0], 100.0))
        with self.assertRaises(ValueError):
            speaker.feature_distance(
                make_window([float("nan"), 0.0], [1.0, 1.0], 100.0), good
            )
        with self.assertRaises(TypeError):
            speaker.feature_distance({"mfcc_mean": [0.0, 0.0]}, good)


# ---------------------------------------------------------------------------
# Options
# ---------------------------------------------------------------------------


class TestOptions(unittest.TestCase):
    def test_defaults_are_conservative(self):
        options = speaker.DEFAULT_OPTIONS
        self.assertGreaterEqual(options.min_voiced_seconds, 0.6)
        self.assertGreaterEqual(options.min_active_seconds, 0.6)
        self.assertGreaterEqual(options.min_score, 0.7)
        self.assertGreaterEqual(options.min_mfcc_distance, 1.0)
        self.assertGreater(options.intra_min_seconds, 2.5)
        self.assertLessEqual(options.boundary_max_gap, 2.0)
        self.assertLessEqual(options.intra_window_seconds, 2.0)

    def test_invalid_option_values_raise_value_error(self):
        invalid = [
            {"frame_ms": 0.0},
            {"hop_ms": -1.0},
            {"n_mels": 2},
            {"n_mfcc": 32},
            {"n_mfcc": 0},
            {"f0_min": 500.0, "f0_max": 400.0},
            {"f0_min": 0.0},
            {"voicing_threshold": 1.0},
            {"min_score": 1.5},
            {"min_voiced_ratio": 1.5},
            {"mfcc_std_floor": 0.0},
            {"mfcc_weight": 2.0},
            {"intra_prominence_ratio": 0.5},
            {"boundary_max_gap": -1.0},
            {"intra_cut_step": 0.0},
        ]
        for kwargs in invalid:
            with self.subTest(kwargs=kwargs):
                with self.assertRaises(ValueError):
                    speaker.SpeakerOptions(**kwargs)

    def test_options_are_frozen(self):
        with self.assertRaises(Exception):
            speaker.DEFAULT_OPTIONS.min_score = 0.1  # type: ignore[misc]


# ---------------------------------------------------------------------------
# Change detection core
# ---------------------------------------------------------------------------


class TestIntraFragmentDetection(unittest.TestCase):
    def test_speaker_change_inside_one_fragment_is_reported(self):
        audio = boundary_audio()
        candidates = detect(audio, [frag(0.0, 3.2, "前半と後半")])
        self.assertEqual(len(candidates), 1)
        candidate = candidates[0]
        self.assertEqual(candidate["scope"], "fragment")
        self.assertEqual(candidate["from"], 1)
        self.assertEqual(candidate["to"], 1)
        self.assertAlmostEqual(candidate["start"], 0.0)
        self.assertAlmostEqual(candidate["end"], 3.2)
        self.assertAlmostEqual(candidate["changeAt"], 1.6, delta=0.15)
        self.assertGreaterEqual(candidate["score"], 0.85)
        self.assertGreaterEqual(candidate["score"], speaker.DEFAULT_OPTIONS.min_score)
        self.assertLessEqual(candidate["score"], 1.0)
        self.assertIsInstance(candidate["reason"], str)
        self.assertIn("片段内", candidate["reason"])

        evidence = candidate["evidence"]
        self.assertGreater(evidence["mfccDistance"], 1.2)
        self.assertAlmostEqual(evidence["f0Semitones"], 12.0 * math.log2(235.0 / 110.0), delta=0.4)
        self.assertGreaterEqual(evidence["leftVoicedSeconds"], 0.65)
        self.assertGreaterEqual(evidence["rightVoicedSeconds"], 0.65)
        self.assertGreaterEqual(evidence["prominence"], 0.08)
        self.assertGreaterEqual(evidence["contrast"], 0.0)
        self.assertAlmostEqual(evidence["cutOffset"], candidate["changeAt"] - candidate["start"], delta=0.002)
        self.assertAlmostEqual(evidence["cutOffset"], 1.6, delta=0.15)
        # The cut must sit in the middle, not at a fragment edge.
        self.assertGreater(evidence["cutOffset"], speaker.DEFAULT_OPTIONS.intra_edge_margin)
        self.assertLess(evidence["cutOffset"], 3.2 - speaker.DEFAULT_OPTIONS.intra_edge_margin)

    def test_single_speaker_fragment_is_not_reported(self):
        cases = {
            "steady": speaker_tone(SPEAKER_A, 3.2),
            "phase_variant": join(speaker_tone(SPEAKER_A, 1.6, seed=1), speaker_tone(SPEAKER_A, 1.6, seed=2)),
            "mild_pitch_drift": join(
                formant_tone(110.0, SPEAKER_A[1], 1.6), formant_tone(116.0, SPEAKER_A[1], 1.6)
            ),
            "larger_pitch_drift": join(
                formant_tone(110.0, SPEAKER_A[1], 1.6), formant_tone(125.0, SPEAKER_A[1], 1.6)
            ),
        }
        for name, audio in cases.items():
            with self.subTest(case=name):
                self.assertEqual(detect(audio, [frag(0.0, 3.2)]), [])

    def test_short_or_sparsely_voiced_fragments_are_skipped(self):
        cases = {
            "too_short_mixed": join(speaker_tone(SPEAKER_A, 0.7), speaker_tone(SPEAKER_B, 0.7)),
            "just_below_minimum": join(speaker_tone(SPEAKER_A, 1.4), speaker_tone(SPEAKER_B, 1.4)),
            "long_pause_gap": join(
                speaker_tone(SPEAKER_A, 1.15), silence(0.9), speaker_tone(SPEAKER_B, 1.15)
            ),
            "silence": silence(3.2),
            "white_noise": noise(3.2, seed=5),
        }
        durations = {
            "too_short_mixed": 1.4,
            "just_below_minimum": 2.8,
            "long_pause_gap": 3.2,
            "silence": 3.2,
            "white_noise": 3.2,
        }
        for name, audio in cases.items():
            with self.subTest(case=name):
                self.assertEqual(detect(audio, [frag(0.0, durations[name])]), [])

    def test_noise_and_music_like_non_speech_is_not_reported(self):
        first = noise(1.6, seed=1)
        second = noise(1.6, seed=2, scale=0.35)
        audio = join(first, second)
        # Inside one fragment: different noise spectra, but no voiced speech.
        self.assertEqual(detect(audio, [frag(0.0, 3.2)]), [])
        # Across a boundary: same gate must keep the pair out.
        self.assertEqual(detect(audio, [frag(0.0, 1.6, "a"), frag(1.6, 3.2, "b")]), [])


class TestBoundaryDetection(unittest.TestCase):
    def test_speaker_change_between_adjacent_fragments_is_reported(self):
        audio = boundary_audio()
        candidates = detect(audio, [frag(0.0, 1.6, "a"), frag(1.6, 3.2, "b")])
        self.assertEqual(len(candidates), 1)
        candidate = candidates[0]
        self.assertEqual(candidate["scope"], "boundary")
        self.assertEqual(candidate["from"], 1)
        self.assertEqual(candidate["to"], 2)
        self.assertAlmostEqual(candidate["start"], 0.0)
        self.assertAlmostEqual(candidate["end"], 3.2)
        self.assertAlmostEqual(candidate["changeAt"], 1.6, delta=0.05)
        self.assertGreaterEqual(candidate["score"], 0.85)
        self.assertIn("相邻片段", candidate["reason"])
        evidence = candidate["evidence"]
        self.assertAlmostEqual(evidence["gap"], 0.0, delta=1e-3)
        self.assertGreater(evidence["mfccDistance"], 1.2)
        self.assertAlmostEqual(evidence["f0Semitones"], 12.0 * math.log2(235.0 / 110.0), delta=0.4)
        self.assertGreaterEqual(evidence["leftVoicedSeconds"], 0.65)
        self.assertGreaterEqual(evidence["rightVoicedSeconds"], 0.65)
        self.assertEqual(
            set(candidate),
            {"from", "to", "start", "end", "changeAt", "score", "reason", "scope", "evidence"},
        )

    def test_gap_between_fragments_is_allowed_and_change_at_is_mid_gap(self):
        audio = join(speaker_tone(SPEAKER_A, 1.5), silence(0.3), speaker_tone(SPEAKER_B, 1.5))
        candidates = detect(audio, [frag(0.0, 1.5, "a"), frag(1.8, 3.3, "b")])
        self.assertEqual(len(candidates), 1)
        candidate = candidates[0]
        self.assertEqual(candidate["scope"], "boundary")
        self.assertEqual((candidate["from"], candidate["to"]), (1, 2))
        self.assertAlmostEqual(candidate["start"], 0.0)
        self.assertAlmostEqual(candidate["end"], 3.3)
        self.assertAlmostEqual(candidate["changeAt"], 1.65, delta=0.02)
        self.assertAlmostEqual(candidate["evidence"]["gap"], 0.3, delta=1e-3)

    def test_same_speaker_between_adjacent_fragments_is_not_reported(self):
        cases = {
            "same_tone": join(speaker_tone(SPEAKER_A, 1.6, seed=1), speaker_tone(SPEAKER_A, 1.6, seed=2)),
            "mild_pitch_drift": join(
                formant_tone(110.0, SPEAKER_A[1], 1.6), formant_tone(116.0, SPEAKER_A[1], 1.6)
            ),
        }
        for name, audio in cases.items():
            with self.subTest(case=name):
                self.assertEqual(detect(audio, [frag(0.0, 1.6, "a"), frag(1.6, 3.2, "b")]), [])

    def test_boundary_requires_time_adjacency(self):
        # Too far apart: gap 3.4 s exceeds boundary_max_gap.
        far_audio = join(speaker_tone(SPEAKER_A, 1.6), silence(3.4), speaker_tone(SPEAKER_B, 1.6))
        self.assertEqual(detect(far_audio, [frag(0.0, 1.6, "a"), frag(5.0, 6.6, "b")]), [])

        # A speechless fragment in between breaks adjacency; A and B are not compared.
        middle_audio = join(speaker_tone(SPEAKER_A, 1.6), silence(0.2), speaker_tone(SPEAKER_B, 1.6))
        self.assertEqual(
            detect(
                middle_audio,
                [frag(0.0, 1.6, "a"), frag(1.6, 1.8, "x"), frag(1.8, 3.4, "b")],
            ),
            [],
        )

        # An empty-text fragment with speech still occupies time: by default the
        # pair (2, 3) is skipped because fragment 2 has no text to split.
        between_audio = join(
            speaker_tone(SPEAKER_A, 1.6, seed=1),
            speaker_tone(SPEAKER_A, 1.6, seed=2),
            speaker_tone(SPEAKER_B, 1.6),
        )
        between = [frag(0.0, 1.6, "a"), frag(1.6, 3.2, "   "), frag(3.2, 4.8, "b")]
        self.assertEqual(detect(between_audio, between), [])

        # With ignore_empty_text=False the empty-text fragment takes part, and the
        # real change between fragments 2 and 3 is reported.
        candidates = detect(between_audio, between, ignore_empty_text=False)
        self.assertEqual(len(candidates), 1)
        candidate = candidates[0]
        self.assertEqual(candidate["scope"], "boundary")
        self.assertEqual((candidate["from"], candidate["to"]), (2, 3))
        self.assertAlmostEqual(candidate["changeAt"], 3.2, delta=0.05)
        self.assertAlmostEqual(candidate["start"], 1.6)
        self.assertAlmostEqual(candidate["end"], 4.8)

    def test_unsorted_fragments_keep_original_input_indices(self):
        # Fragment 2 (earlier) is A, fragment 1 (later) is B.
        audio = boundary_audio()
        fragments = [frag(1.6, 3.2, "b"), frag(0.0, 1.6, "a")]
        candidates = detect(audio, fragments)
        self.assertEqual(len(candidates), 1)
        candidate = candidates[0]
        self.assertEqual(candidate["scope"], "boundary")
        self.assertEqual(candidate["from"], 2)
        self.assertEqual(candidate["to"], 1)
        self.assertAlmostEqual(candidate["changeAt"], 1.6, delta=0.05)
        self.assertAlmostEqual(candidate["start"], 0.0)
        self.assertAlmostEqual(candidate["end"], 3.2)

    def test_multiple_boundaries_are_sorted_by_change_at(self):
        audio = join(
            speaker_tone(SPEAKER_A, 1.5, seed=1),
            speaker_tone(SPEAKER_B, 1.5, seed=2),
            speaker_tone(SPEAKER_A, 1.5, seed=3),
        )
        candidates = detect(
            audio,
            [frag(0.0, 1.5, "a"), frag(1.5, 3.0, "b"), frag(3.0, 4.5, "c")],
        )
        self.assertEqual(len(candidates), 2)
        self.assertEqual([c["scope"] for c in candidates], ["boundary", "boundary"])
        self.assertEqual([(c["from"], c["to"]) for c in candidates], [(1, 2), (2, 3)])
        self.assertAlmostEqual(candidates[0]["changeAt"], 1.5, delta=0.05)
        self.assertAlmostEqual(candidates[1]["changeAt"], 3.0, delta=0.05)
        self.assertLess(candidates[0]["changeAt"], candidates[1]["changeAt"])
        for candidate in candidates:
            self.assertGreaterEqual(candidate["score"], speaker.DEFAULT_OPTIONS.min_score)


class TestDetectionOptionsAndRobustness(unittest.TestCase):
    def test_thresholds_are_adjustable(self):
        audio = boundary_audio()
        fragments = [frag(0.0, 1.6, "a"), frag(1.6, 3.2, "b")]
        self.assertEqual(len(detect(audio, fragments)), 1)
        # Stricter gates suppress the candidate...
        self.assertEqual(detect(audio, fragments, min_mfcc_distance=99.0), [])
        self.assertEqual(detect(audio, fragments, min_score=1.0), [])
        self.assertEqual(detect(audio, fragments, options={"min_mfcc_distance": 99.0}), [])
        self.assertEqual(detect(audio, fragments, options={"min_score": 1.0}), [])
        # ...while explicit options objects and mappings are both accepted.
        self.assertEqual(len(detect(audio, fragments, options=speaker.SpeakerOptions())), 1)
        self.assertEqual(
            len(detect(audio, fragments, options=speaker.SpeakerOptions(min_mfcc_distance=0.5))), 1
        )
        self.assertEqual(len(detect(audio, fragments, options={"min_mfcc_distance": 0.5})), 1)
        # Keyword overrides take precedence over the options object.
        self.assertEqual(
            detect(
                audio,
                fragments,
                options=speaker.SpeakerOptions(min_mfcc_distance=0.5),
                min_mfcc_distance=99.0,
            ),
            [],
        )

    def test_relaxed_options_can_analyse_a_short_mixed_fragment(self):
        # Defaults deliberately skip fragments shorter than ~2.9 s.
        audio = join(speaker_tone(SPEAKER_A, 1.0), speaker_tone(SPEAKER_B, 1.0))
        fragments = [frag(0.0, 2.0, "a")]
        self.assertEqual(detect(audio, fragments), [])
        relaxed = {
            "min_active_seconds": 0.3,
            "min_voiced_seconds": 0.3,
            "intra_min_seconds": 1.5,
            "intra_edge_margin": 0.2,
            "intra_prominence_radius": 0.2,
            "intra_window_seconds": 0.85,
        }
        candidates = detect(audio, fragments, **relaxed)
        self.assertEqual(len(candidates), 1)
        candidate = candidates[0]
        self.assertEqual(candidate["scope"], "fragment")
        self.assertEqual((candidate["from"], candidate["to"]), (1, 1))
        self.assertAlmostEqual(candidate["changeAt"], 1.0, delta=0.1)
        self.assertAlmostEqual(candidate["start"], 0.0)
        self.assertAlmostEqual(candidate["end"], 2.0)

    def test_unknown_or_invalid_overrides_raise(self):
        audio = boundary_audio()
        fragments = [frag(0.0, 1.6, "a"), frag(1.6, 3.2, "b")]
        with self.assertRaises(TypeError):
            detect(audio, fragments, min_scor=0.5)
        with self.assertRaises(TypeError):
            detect(audio, fragments, options={"not_a_real_option": 1})
        with self.assertRaises(TypeError):
            detect(audio, fragments, options=[("min_score", 0.5)])
        with self.assertRaises(ValueError):
            detect(audio, fragments, min_score=2.0)
        with self.assertRaises(ValueError):
            detect(audio, fragments, frame_ms=-5.0)

    def test_inputs_are_never_modified(self):
        audio = boundary_audio()
        fragments = [frag(0.0, 1.6, "a"), frag(1.6, 3.2, "b")]
        fragments_snapshot = copy.deepcopy(fragments)
        audio_snapshot = audio.copy()
        options = speaker.SpeakerOptions()
        candidates = detect(audio, fragments, options=options)
        self.assertEqual(len(candidates), 1)
        self.assertEqual(fragments, fragments_snapshot)
        self.assertTrue(np.array_equal(audio, audio_snapshot))
        self.assertEqual(audio.dtype, np.float32)
        self.assertEqual(options, speaker.SpeakerOptions())

    def test_empty_inputs_return_empty_list(self):
        self.assertEqual(detect(speaker_tone(SPEAKER_A, 1.0), []), [])
        self.assertEqual(detect(np.zeros(0, dtype=np.float32), [frag(0.0, 1.0, "a")]), [])
        self.assertEqual(detect(silence(2.0), []), [])
        self.assertEqual(detect(silence(2.0), [frag(0.0, 1.0, "a")]), [])

    def test_invalid_audio_or_rate_raises_value_error(self):
        fragments = [frag(0.0, 0.5, "a")]
        audio = speaker_tone(SPEAKER_A, 0.5)
        for bad_rate in (0, -8000, float("nan"), float("inf"), "not-a-rate"):
            with self.subTest(rate=bad_rate):
                with self.assertRaises(ValueError):
                    detect(audio, fragments, rate=bad_rate)
        stereo = np.stack([audio, audio], axis=1)
        with self.assertRaises(ValueError):
            detect(stereo, fragments)
        with self.assertRaises(ValueError):
            detect(np.array(0.1, dtype=np.float32), fragments)
        with self.assertRaises(ValueError):
            detect(np.array(["a", "b"]), fragments)

    def test_column_vector_and_non_finite_audio_are_tolerated(self):
        audio = boundary_audio()
        fragments = [frag(0.0, 1.6, "a"), frag(1.6, 3.2, "b")]
        column = detect(audio.reshape(-1, 1), fragments)
        self.assertEqual(len(column), 1)
        self.assertEqual(column[0]["scope"], "boundary")

        dirty = audio.copy()
        dirty[0] = np.nan
        dirty[10] = np.inf
        cleaned = detect(dirty, fragments)
        self.assertEqual(len(cleaned), 1)
        self.assertEqual(cleaned[0]["scope"], "boundary")
        self.assertAlmostEqual(cleaned[0]["changeAt"], 1.6, delta=0.05)

    def test_invalid_fragments_are_skipped_and_indices_still_map_to_input(self):
        audio = boundary_audio()
        fragments = [
            frag(2.0, 2.0, "zero-length"),  # ignored: end <= start
            {"start": "bad", "end": 1.0, "text": "non-numeric"},  # ignored
            frag(0.0, 1.6, "a"),
            frag(1.6, 3.2, "b"),
        ]
        candidates = detect(audio, fragments)
        self.assertEqual(len(candidates), 1)
        candidate = candidates[0]
        self.assertEqual(candidate["scope"], "boundary")
        self.assertEqual((candidate["from"], candidate["to"]), (3, 4))
        self.assertAlmostEqual(candidate["changeAt"], 1.6, delta=0.05)

        out_of_range = detect(
            audio,
            [frag(10.0, 12.0, "beyond audio"), frag(0.0, 1.6, "a"), frag(1.6, 3.2, "b")],
        )
        self.assertEqual(len(out_of_range), 1)
        self.assertEqual((out_of_range[0]["from"], out_of_range[0]["to"]), (2, 3))

        with self.assertRaises(TypeError):
            detect(audio, ["not-a-mapping"])

    def test_fragments_without_usable_text_are_not_candidates(self):
        audio = boundary_audio()
        self.assertEqual(
            detect(audio, [frag(0.0, 1.6, "  "), frag(1.6, 3.2, "")]),
            [],
        )
        self.assertEqual(
            detect(audio, [{"start": 0.0, "end": 1.6}, {"start": 1.6, "end": 3.2}]),
            [],
        )
        # With the text filter disabled the same pair is judged on audio alone.
        candidates = detect(
            audio,
            [{"start": 0.0, "end": 1.6}, {"start": 1.6, "end": 3.2}],
            ignore_empty_text=False,
        )
        self.assertEqual(len(candidates), 1)
        self.assertEqual((candidates[0]["from"], candidates[0]["to"]), (1, 2))


if __name__ == "__main__":
    unittest.main()
