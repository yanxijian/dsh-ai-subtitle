"""Synthetic regression tests for python/worker.py.

Run from the repository root with the subtitle runtime's Python:
    python -B -m unittest discover -s tests -p "test_*.py" -v
"""
import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import types
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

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
            # Relative to the clip, after the 2 s lead-in, so each fake region
            # contributes one new fragment at the planned piece time.
            "chunks": [{"timestamp": (2.0, 2.6), "text": "synthetic words"}],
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


class SequencePipe:
    """Fake pipeline returning one prepared result per call."""

    def __init__(self, outputs):
        self.outputs = list(outputs)
        self.calls = 0

    def __call__(self, clip, **kwargs):
        self.calls += 1
        if self.calls > len(self.outputs):
            raise AssertionError("the fake pipeline was called more times than expected")
        return self.outputs[self.calls - 1]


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


class LeadInDedupeTests(unittest.TestCase):
    def test_strip_normalized_prefix_keeps_suffix_with_punctuation_and_space_mismatch(self):
        prior = "こんにちは、世界"
        current = "こんにちは世界です"
        previous = worker.normalized_for_overlap(prior)
        self.assertTrue(worker.normalized_for_overlap(current).startswith(previous))
        self.assertEqual("です", worker.strip_normalized_prefix(current, len(previous)).strip())

        self.assertEqual(
            "again",
            worker.strip_normalized_prefix("helloworld again", len(worker.normalized_for_overlap("hello, world"))).strip(),
        )
        self.assertEqual(
            "again",
            worker.strip_normalized_prefix("hello, world again", len(worker.normalized_for_overlap("hello world"))).strip(),
        )

    def test_transcribe_keeps_full_suffix_of_a_repeated_chunk(self):
        pipe = SequencePipe([
            {
                "chunks": [{"timestamp": (0.0, 1.5), "text": "こんにちは、世界"}],
                "text": "こんにちは、世界",
            },
            {
                "chunks": [{"timestamp": (0.8, 1.8), "text": "こんにちは世界です"}],
                "text": "こんにちは世界です",
            },
        ])
        audio = np.zeros(4 * RATE, dtype=np.float32)
        fragments = worker.transcribe_pieces(
            audio,
            RATE,
            [(0.0, 2.0), (1.0, 3.0)],
            "ja",
            worker.PipelineState(pipe, -1),
            emit_event=lambda **event: None,
        )
        texts = [fragment["text"] for fragment in fragments]
        self.assertIn("こんにちは、世界", texts)
        self.assertIn("です", texts)
        self.assertNotIn("す", texts)

    def test_all_leadin_chunks_do_not_re_add_result_text(self):
        pipe = SequencePipe([
            {
                "chunks": [{"timestamp": (2.0, 2.6), "text": "first line"}],
                "text": "first line",
            },
            {
                "chunks": [{"timestamp": (0.0, 0.5), "text": "lead in only"}],
                "text": "lead in only",
            },
        ])
        audio = np.zeros(8 * RATE, dtype=np.float32)
        fragments = worker.transcribe_pieces(
            audio,
            RATE,
            [(0.0, 2.0), (5.0, 6.0)],
            "ja",
            worker.PipelineState(pipe, -1),
            emit_event=lambda **event: None,
        )
        self.assertEqual(1, len(fragments))
        self.assertEqual("first line", fragments[0]["text"])

    def test_fully_folded_chunk_does_not_extend_the_prior_fragment(self):
        same = {
            "chunks": [{"timestamp": (0.0, 1.5), "text": "same line"}],
            "text": "same line",
        }
        pipe = SequencePipe([same, same])
        audio = np.zeros(4 * RATE, dtype=np.float32)
        fragments = worker.transcribe_pieces(
            audio,
            RATE,
            [(0.0, 2.0), (1.0, 3.0)],
            "ja",
            worker.PipelineState(pipe, -1),
            emit_event=lambda **event: None,
        )
        self.assertEqual(1, len(fragments))
        self.assertEqual(1.5, fragments[0]["end"])


class CheckpointTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.audio = np.zeros(int(24.0 * RATE), dtype=np.float32)
        self.pieces = [(0.0, 0.9), (5.0, 5.9), (10.0, 10.9), (15.0, 15.9)]
        self.out = os.path.join(self.tmp.name, "asr.json")
        self.path = worker.checkpoint_path(self.out)
        self.signature = worker.build_checkpoint_signature(
            self.audio, RATE, "synthetic-model", "ja", self.pieces
        )

    def emit_event(self, **event):
        return None

    def test_failed_run_checkpoints_then_resume_skips_completed_pieces(self):
        first = FakePipe(fail_calls={3})
        first_state = worker.PipelineState(first, -1)
        with self.assertRaises(worker.TranscriptionIncompleteError):
            worker.transcribe_pieces_checkpointed(
                self.audio,
                RATE,
                self.pieces,
                "ja",
                first_state,
                self.signature,
                self.path,
                emit_event=self.emit_event,
            )
        self.assertEqual(4, first.calls)
        self.assertTrue(os.path.exists(self.path))

        with open(self.path, "r", encoding="utf-8") as handle:
            saved = json.load(handle)
        self.assertEqual(worker.CHECKPOINT_VERSION, saved["version"])
        self.assertEqual(self.signature, saved["signature"])
        self.assertEqual(2, saved["next"])
        self.assertEqual(2, len(saved["fragments"]))
        self.assertEqual("cpu", saved["device"])
        self.assertIs(False, saved["fallback_used"])

        resume = worker.load_resume(self.path, self.signature, len(self.pieces))
        self.assertEqual(2, resume["next"])
        self.assertEqual(2, len(resume["fragments"]))
        self.assertTrue(resume["force_cpu"])
        self.assertIs(False, resume["fallback_used"])

        second = FakePipe()
        second_state = worker.PipelineState(second, -1, resume["fallback_used"])
        result = worker.transcribe_pieces_checkpointed(
            self.audio,
            RATE,
            self.pieces,
            "ja",
            second_state,
            self.signature,
            self.path,
            start_index=resume["next"],
            fragments=resume["fragments"],
            emit_event=self.emit_event,
        )
        self.assertEqual(2, second.calls)
        self.assertEqual(4, len(result))

        payload = {"ok": True, "device": "cpu", "fragments": result}
        worker.atomic_write_json(self.out, payload)
        worker.remove_checkpoint(self.path)
        with open(self.out, "r", encoding="utf-8") as handle:
            self.assertEqual(result, json.load(handle)["fragments"])
        self.assertFalse(os.path.exists(self.path))

    def test_mismatched_model_audio_and_corrupt_checkpoint_are_ignored_and_removed(self):
        fragments = [{"start": 0.0, "end": 1.0, "text": "saved"}]
        worker.save_checkpoint(self.path, self.signature, 2, fragments, "cuda", False)
        other_model = worker.build_checkpoint_signature(
            self.audio, RATE, "another-model", "ja", self.pieces
        )
        resume = worker.load_resume(self.path, other_model, len(self.pieces))
        self.assertEqual(0, resume["next"])
        self.assertEqual([], resume["fragments"])
        self.assertFalse(os.path.exists(self.path))

        worker.save_checkpoint(self.path, self.signature, 2, fragments, "cuda", False)
        other_audio = self.audio.copy()
        other_audio[0] = 0.25
        other_audio_signature = worker.build_checkpoint_signature(
            other_audio, RATE, "synthetic-model", "ja", self.pieces
        )
        resume = worker.load_resume(self.path, other_audio_signature, len(self.pieces))
        self.assertEqual(0, resume["next"])
        self.assertFalse(os.path.exists(self.path))

        with open(self.path, "w", encoding="utf-8") as handle:
            handle.write("{not valid json")
        resume = worker.load_resume(self.path, self.signature, len(self.pieces))
        self.assertEqual(0, resume["next"])
        self.assertFalse(os.path.exists(self.path))

    def test_cpu_fallback_checkpoint_forces_cpu_without_probing_cuda(self):
        cuda = FakePipe(fail=True)
        cpu = FakePipe(fail=True)
        state = worker.PipelineState(cuda, 0)
        with self.assertRaises(worker.TranscriptionIncompleteError):
            worker.transcribe_pieces_checkpointed(
                self.audio,
                RATE,
                self.pieces,
                "ja",
                state,
                self.signature,
                self.path,
                fallback_factory=lambda error: cpu,
                emit_event=self.emit_event,
            )
        with open(self.path, "r", encoding="utf-8") as handle:
            saved = json.load(handle)
        self.assertEqual("cpu", saved["device"])
        self.assertIs(True, saved["fallback_used"])
        self.assertEqual(0, saved["next"])
        self.assertEqual([], saved["fragments"])

        resume = worker.load_resume(self.path, self.signature, len(self.pieces))
        self.assertTrue(resume["force_cpu"])
        self.assertTrue(resume["fallback_used"])
        probe = Mock(side_effect=AssertionError("CUDA probe must not run"))
        self.assertEqual(-1, worker.choose_device("cuda", probe, resume["force_cpu"]))
        probe.assert_not_called()

    def test_failed_cpu_rebuild_still_checkpoints_cpu_fallback(self):
        cuda = FakePipe(fail=True)
        state = worker.PipelineState(cuda, 0)

        def broken_fallback(error):
            raise RuntimeError("cannot load CPU weights")

        with self.assertRaises(worker.CpuFallbackError):
            worker.transcribe_pieces_checkpointed(
                self.audio,
                RATE,
                self.pieces,
                "ja",
                state,
                self.signature,
                self.path,
                fallback_factory=broken_fallback,
                emit_event=self.emit_event,
            )
        with open(self.path, "r", encoding="utf-8") as handle:
            saved = json.load(handle)
        self.assertEqual("cpu", saved["device"])
        self.assertIs(True, saved["fallback_used"])
        self.assertEqual(0, saved["next"])
        self.assertTrue(worker.load_resume(self.path, self.signature, len(self.pieces))["force_cpu"])

    def test_transcribe_torch_resumes_a_cpu_checkpoint_without_probing_cuda(self):
        worker.save_checkpoint(
            self.path,
            self.signature,
            1,
            [{"start": 0.0, "end": 0.4, "text": "saved first"}],
            "cpu",
            True,
        )
        fake_cuda = types.SimpleNamespace(
            is_available=Mock(side_effect=AssertionError("CUDA probe must not run")),
            empty_cache=Mock(),
        )
        fake_torch = types.SimpleNamespace(float16="float16", float32="float32", cuda=fake_cuda)
        builds = []
        pipe = FakePipe()

        def fake_build(model_id, device, dtype):
            builds.append((model_id, device, dtype))
            return pipe

        args = SimpleNamespace(model="synthetic-model", language="ja", device="cuda", out=self.out)
        with patch.object(worker, "plan_pieces", return_value=self.pieces), patch.object(
            worker, "build_pipeline", side_effect=fake_build
        ), patch.dict(sys.modules, {"torch": fake_torch}):
            with contextlib.redirect_stdout(io.StringIO()):
                fragments, device, granularity = worker.transcribe_torch(args, self.audio, RATE)

        self.assertEqual([("synthetic-model", -1, "float32")], builds)
        self.assertEqual(3, pipe.calls)
        self.assertEqual(4, len(fragments))
        self.assertEqual("cpu", device)
        self.assertEqual("vad", granularity)
        fake_cuda.is_available.assert_not_called()

    def test_atomic_write_keeps_previous_target_when_replace_fails(self):
        target = os.path.join(self.tmp.name, "atomic.json")
        worker.atomic_write_json(target, {"value": 1})
        with patch.object(worker.os, "replace", side_effect=OSError("synthetic replace failure")):
            with self.assertRaises(OSError):
                worker.atomic_write_json(target, {"value": 2})
        with open(target, "r", encoding="utf-8") as handle:
            self.assertEqual(1, json.load(handle)["value"])
        self.assertEqual([], [name for name in os.listdir(self.tmp.name) if name.endswith(".tmp")])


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


class ReadWavTests(unittest.TestCase):
    def test_streamed_read_matches_direct_pcm_conversion(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "synthetic.wav")
            samples = ((np.arange(70000) % 65536) - 32768).astype("<i2")
            with wave.open(path, "wb") as handle:
                handle.setnchannels(1)
                handle.setsampwidth(2)
                handle.setframerate(RATE)
                handle.writeframes(samples.tobytes())
            audio, rate = worker.read_wav(path)
        self.assertEqual(RATE, rate)
        self.assertEqual(samples.size, len(audio))
        np.testing.assert_array_equal(audio, samples.astype(np.float32) / np.float32(32768.0))


class MainTests(unittest.TestCase):
    def test_main_propagates_a_transcription_error_without_writing_output(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, "asr.json")
            argv = ["worker.py", "transcribe", "--audio", "synthetic.wav", "--out", out]
            with patch.object(
                worker,
                "read_wav",
                return_value=(np.zeros(5 * RATE, dtype=np.float32), RATE),
            ), patch.object(
                worker,
                "transcribe_torch",
                side_effect=RuntimeError("synthetic transcription failure"),
            ), patch.object(sys, "argv", argv):
                with self.assertRaisesRegex(RuntimeError, "synthetic transcription failure"):
                    worker.main()
            self.assertFalse(os.path.exists(out))
            self.assertFalse(os.path.exists(worker.checkpoint_path(out)))


if __name__ == "__main__":
    unittest.main()
