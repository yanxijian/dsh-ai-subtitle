"""Synthetic regression tests for python/worker.py.

Run from the repository root with the subtitle runtime's Python:
    python -B -m unittest discover -s tests -p "test_*.py" -v
"""
import importlib.util
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np


WORKER_PATH = Path(__file__).resolve().parents[1] / "python" / "worker.py"
SPEC = importlib.util.spec_from_file_location("subtitle_worker_under_test", WORKER_PATH)
worker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)

RATE = 16000
FRAME = 320


def synthetic_audio(amplitudes, seed):
    """Build one noisy frame per amplitude using deterministic synthetic data."""
    rng = np.random.default_rng(seed)
    audio = np.empty(len(amplitudes) * FRAME, dtype=np.float32)
    for index, amplitude in enumerate(amplitudes):
        start = index * FRAME
        audio[start:start + FRAME] = rng.standard_normal(FRAME).astype(np.float32) * np.float32(amplitude)
    return audio


def frame_rms(audio):
    frames = audio[: len(audio) // FRAME * FRAME].reshape(-1, FRAME)
    return np.sqrt((frames ** 2).mean(axis=1) + 1e-12)


class FakePipe:
    """Callable pipeline fake that records calls and can fail selected calls."""

    def __init__(self, output=None, fail=False, fail_calls=()):
        self.output = output if output is not None else {
            "chunks": [{"timestamp": (0.0, 0.8), "text": "synthetic words"}],
            "text": "synthetic words",
        }
        self.fail = fail
        self.fail_calls = set(fail_calls)
        self.calls = 0

    def __call__(self, clip, **kwargs):
        self.calls += 1
        if self.fail or self.calls in self.fail_calls:
            raise RuntimeError("CUDA out of memory")
        return self.output


class VadTests(unittest.TestCase):
    def test_dense_speech_with_ten_percent_quiet_gaps_is_detected(self):
        count = 1500
        rng = np.random.default_rng(20261219)
        amplitudes = rng.uniform(0.24, 0.36, count).astype(np.float32)
        amplitudes[::10] = rng.uniform(0.02, 0.05, len(amplitudes[::10])).astype(np.float32)
        audio = synthetic_audio(amplitudes, seed=101)

        rms = frame_rms(audio)
        p20 = float(np.percentile(rms, 20))
        p95 = float(np.percentile(rms, 95))
        # The old threshold (2.5 * p20) would reject every frame in this clip.
        self.assertLess(p95, p20 * 2.5)

        regions = worker.speech_regions(audio, RATE)
        self.assertGreater(len(regions), 0)
        self.assertGreater(sum(end - start for start, end in regions), 20.0)

    def test_sparse_speech_is_detected_when_p95_is_still_noise(self):
        count = 1500
        amplitudes = np.full(count, 0.003, dtype=np.float32)
        for start in (120, 420, 720, 1020, 1320):
            amplitudes[start:start + 12] = 0.22
        audio = synthetic_audio(amplitudes, seed=202)

        rms = frame_rms(audio)
        self.assertLess(float(np.percentile(rms, 95)), 0.02)
        regions = worker.speech_regions(audio, RATE)
        self.assertGreaterEqual(len(regions), 4)
        self.assertLess(sum(end - start for start, end in regions), 5.0)

    def test_silence_has_no_regions_and_no_planned_pieces(self):
        audio = np.zeros(5 * RATE, dtype=np.float32)
        self.assertEqual([], worker.speech_regions(audio, RATE))
        self.assertEqual([], worker.plan_pieces(audio, RATE))

    def test_stationary_noise_is_not_treated_as_speech(self):
        for amplitude in (0.0005, 0.003, 0.03, 0.2):
            with self.subTest(amplitude=amplitude):
                audio = synthetic_audio(np.full(1500, amplitude, dtype=np.float32), seed=303)
                self.assertEqual([], worker.speech_regions(audio, RATE))


class FailureHandlingTests(unittest.TestCase):
    def setUp(self):
        self.audio = np.zeros(int(17.0 * RATE), dtype=np.float32)
        self.pieces = [(0.0, 1.0), (5.0, 6.0), (10.0, 11.0)]
        self.events = []

    def emit_event(self, **event):
        self.events.append(event)

    def test_cuda_inference_failure_rebuilds_once_and_retries_on_cpu(self):
        cuda = FakePipe(fail=True)
        cpu = FakePipe()
        fallback_calls = []

        def fallback(error):
            fallback_calls.append(str(error))
            return cpu

        state = worker.PipelineState(cuda, 0)
        fragments = worker.transcribe_pieces(
            self.audio,
            RATE,
            self.pieces,
            "ja",
            state,
            fallback_factory=fallback,
            emit_event=self.emit_event,
        )

        self.assertEqual(1, len(fallback_calls))
        self.assertEqual(1, cuda.calls)
        self.assertEqual(3, cpu.calls)
        self.assertEqual(-1, state.device)
        self.assertIs(cpu, state.pipe)
        self.assertEqual(3, len(fragments))
        self.assertTrue(any("falling back to cpu" in event.get("msg", "") for event in self.events))

    def test_all_regions_failing_after_cpu_fallback_raises(self):
        cuda = FakePipe(fail=True)
        cpu = FakePipe(fail=True)
        state = worker.PipelineState(cuda, 0)

        with self.assertRaises(worker.TranscriptionIncompleteError) as caught:
            worker.transcribe_pieces(
                self.audio,
                RATE,
                self.pieces,
                "ja",
                state,
                fallback_factory=lambda error: cpu,
                emit_event=self.emit_event,
            )

        message = str(caught.exception)
        self.assertIn("3 of 3 speech regions failed", message)
        self.assertIn("region 1/3", message)
        self.assertEqual(1, cuda.calls)
        self.assertEqual(3, cpu.calls)
        self.assertEqual(-1, state.device)

    def test_partial_failure_raises_with_counts_instead_of_returning_partial_text(self):
        cuda = FakePipe(fail=True)
        cpu = FakePipe(fail_calls={2})
        state = worker.PipelineState(cuda, 0)

        with self.assertRaises(worker.TranscriptionIncompleteError) as caught:
            worker.transcribe_pieces(
                self.audio,
                RATE,
                self.pieces,
                "ja",
                state,
                fallback_factory=lambda error: cpu,
                emit_event=self.emit_event,
            )

        message = str(caught.exception)
        self.assertIn("1 of 3 speech regions failed", message)
        self.assertIn("region 2/3", message)
        self.assertEqual(1, cuda.calls)
        self.assertEqual(3, cpu.calls)
        self.assertEqual(-1, state.device)

    def test_cpu_failure_never_calls_the_cuda_fallback_factory(self):
        pipe = FakePipe(fail=True)
        fallback_calls = []
        state = worker.PipelineState(pipe, -1)

        with self.assertRaises(worker.TranscriptionIncompleteError) as caught:
            worker.transcribe_pieces(
                self.audio,
                RATE,
                self.pieces[:2],
                "ja",
                state,
                fallback_factory=lambda error: fallback_calls.append(error),
                emit_event=self.emit_event,
            )

        self.assertIn("2 of 2 speech regions failed", str(caught.exception))
        self.assertEqual([], fallback_calls)
        self.assertEqual(2, pipe.calls)
        self.assertEqual(-1, state.device)

    def test_failed_cpu_rebuild_is_fatal_and_does_not_retry_cuda(self):
        cuda = FakePipe(fail=True)
        fallback_calls = []

        def broken_fallback(error):
            fallback_calls.append(str(error))
            raise RuntimeError("cannot load CPU weights")

        state = worker.PipelineState(cuda, 0)
        with self.assertRaises(worker.CpuFallbackError) as caught:
            worker.transcribe_pieces(
                self.audio,
                RATE,
                self.pieces,
                "ja",
                state,
                fallback_factory=broken_fallback,
                emit_event=self.emit_event,
            )

        message = str(caught.exception)
        self.assertIn("cpu fallback could not be built", message)
        self.assertIn("cannot load CPU weights", message)
        self.assertEqual(1, cuda.calls)
        self.assertEqual(1, len(fallback_calls))

    def test_zero_regions_raises_no_speech_detected_without_calling_the_model(self):
        pipe = FakePipe()
        state = worker.PipelineState(pipe, -1)
        with self.assertRaises(worker.NoSpeechDetectedError) as caught:
            worker.transcribe_pieces(
                self.audio,
                RATE,
                [],
                "ja",
                state,
                emit_event=self.emit_event,
            )
        self.assertIn("no speech detected", str(caught.exception))
        self.assertEqual(0, pipe.calls)

    def test_transcribe_torch_rejects_no_speech_before_model_loading(self):
        calls = []

        def fake_build(*args, **kwargs):
            calls.append((args, kwargs))
            return FakePipe()

        args = SimpleNamespace(model="synthetic-model", device="cpu", language="ja")
        silence = np.zeros(5 * RATE, dtype=np.float32)
        with patch.object(worker, "build_pipeline", fake_build):
            with self.assertRaises(worker.NoSpeechDetectedError) as caught:
                worker.transcribe_torch(args, silence, RATE)
        self.assertIn("no speech detected", str(caught.exception))
        self.assertEqual([], calls)

    def test_regions_with_no_text_raise_no_speech_detected(self):
        pipe = FakePipe(output={"chunks": [], "text": ""})
        state = worker.PipelineState(pipe, -1)
        with self.assertRaises(worker.NoSpeechDetectedError) as caught:
            worker.transcribe_pieces(
                self.audio,
                RATE,
                self.pieces[:1],
                "ja",
                state,
                emit_event=self.emit_event,
            )
        message = str(caught.exception)
        self.assertIn("no speech detected", message)
        self.assertIn("produced no text", message)
        self.assertEqual(1, pipe.calls)


if __name__ == "__main__":
    unittest.main()
