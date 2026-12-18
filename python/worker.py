# -*- coding: utf-8 -*-
"""Transcribe one media file into timestamped fragments.

Called by the DSH subtitle plugin with a 16 kHz mono PCM16 wav produced by ffmpeg.
Prints NDJSON events on stdout; the final result is written to --out.

Strategy: split the audio into speech regions with an energy VAD, then transcribe
each region on its own. Fixed-window chunking makes Whisper repeat whole sentences
over silence, which is exactly what a 19-minute talk recording is full of.
"""
import argparse
import gc
import json
import re
import sys
import wave

import numpy as np


def emit(**kwargs):
    print(json.dumps(kwargs, ensure_ascii=False), flush=True)


def read_wav(path):
    with wave.open(path, "rb") as handle:
        if handle.getnchannels() != 1 or handle.getsampwidth() != 2:
            raise SystemExit("expected mono PCM16 wav")
        rate = handle.getframerate()
        data = handle.readframes(handle.getnframes())
    audio = np.frombuffer(data, dtype=np.int16).astype(np.float32) / 32768.0
    return audio, rate


# The quiet tail is a safer noise estimate than p20 when speech is dense. A
# 10% quiet gap still leaves the 5th percentile in the gap, while stationary
# noise has a narrow distribution and stays below this margin.
NOISE_PERCENTILE = 5
NOISE_MULTIPLIER = 1.8


def energy_threshold(rms):
    """Return the frame-RMS threshold separating speech from background."""
    noise = float(np.percentile(rms, NOISE_PERCENTILE))
    loud = float(np.percentile(rms, 95))
    return max(noise * NOISE_MULTIPLIER, loud * 0.06, 1e-4)


def speech_regions(audio, rate=16000, frame_ms=20, min_speech=0.18, min_gap=0.45, pad=0.10):
    """Return [(start_s, end_s)] speech regions using frame energy."""
    frame = int(rate * frame_ms / 1000)
    count = len(audio) // frame
    if count == 0:
        return []
    frames = audio[: count * frame].reshape(count, frame)
    rms = np.sqrt((frames ** 2).mean(axis=1) + 1e-12)

    threshold = energy_threshold(rms)
    active = rms > threshold

    # close short pauses so a sentence does not get torn apart
    gap_frames = int(min_gap * 1000 / frame_ms)
    merged = active.copy()
    run = 0
    for index, value in enumerate(active):
        if value:
            if 0 < run <= gap_frames:
                merged[index - run:index] = True
            run = 0
        else:
            run += 1

    regions = []
    start = None
    for index, value in enumerate(merged):
        if value and start is None:
            start = index
        elif not value and start is not None:
            regions.append((start, index))
            start = None
    if start is not None:
        regions.append((start, len(merged)))

    minimum = min_speech * 1000 / frame_ms
    result = []
    for begin, end in regions:
        if end - begin < minimum:
            continue
        start_s = max(0.0, begin * frame / rate - pad)
        end_s = min(len(audio) / rate, end * frame / rate + pad)
        result.append((start_s, end_s))

    return result


def split_long(audio, start_s, end_s, rate=16000, limit=12.0):
    """Split a region longer than the model window at its quietest frame."""
    if end_s - start_s <= limit:
        return [(start_s, end_s)]
    pieces = []
    cursor = start_s
    while end_s - cursor > limit:
        window_start = cursor + limit * 0.6
        window_end = min(end_s, cursor + limit)
        begin = int(window_start * rate)
        finish = int(window_end * rate)
        if finish - begin < rate:
            break
        chunk = audio[begin:finish]
        frame = int(rate * 0.02)
        count = len(chunk) // frame
        rms = np.sqrt((chunk[: count * frame].reshape(count, frame) ** 2).mean(axis=1) + 1e-12)
        quiet_index = int(np.argmin(rms))
        cut = begin + quiet_index * frame
        pieces.append((cursor, cut / rate))
        cursor = cut / rate
    pieces.append((cursor, end_s))
    return pieces


def build_pipeline(model_id, device, dtype):
    import torch
    from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor, pipeline

    model = AutoModelForSpeechSeq2Seq.from_pretrained(
        model_id,
        torch_dtype=dtype,
        low_cpu_mem_usage=True,
        attn_implementation="eager",
    )
    processor = AutoProcessor.from_pretrained(model_id)
    return pipeline(
        "automatic-speech-recognition",
        model=model,
        tokenizer=processor.tokenizer,
        feature_extractor=processor.feature_extractor,
        device=device,
    )


LEAD_IN = 2.0
LEAD_OUT = 0.4


class PipelineState:
    """The active pipeline and its device; replaced at most once after CUDA inference fails."""

    def __init__(self, pipe, device):
        self.pipe = pipe
        self.device = device


class TranscriptionError(RuntimeError):
    """Base class for failures that should leave the transcription job failed."""


class NoSpeechDetectedError(TranscriptionError):
    pass


class TranscriptionIncompleteError(TranscriptionError):
    pass


class CpuFallbackError(TranscriptionError):
    pass


class _RegionInferenceError(Exception):
    pass


def plan_pieces(audio, rate):
    regions = speech_regions(audio, rate)
    pieces = []
    for begin, end in regions:
        pieces.extend(split_long(audio, begin, end, rate))
    return pieces


def _pipe_kwargs(language):
    return {
        "return_timestamps": True,
        "generate_kwargs": {"language": language, "temperature": 0.0},
        "batch_size": 1,
    }


def _invoke_pipe(state, clip, language, fallback_factory, emit_event, fallback_used):
    """Run one region, rebuilding on the CPU once if CUDA inference itself fails."""
    first_error = None
    try:
        return state.pipe(clip, **_pipe_kwargs(language)), fallback_used
    except Exception as exc:
        # Keep only the message. An exception object retains its traceback
        # frames, which may keep the failed pipeline alive during the rebuild.
        first_error = str(exc)[:160]

    if state.device != 0 or fallback_used or fallback_factory is None:
        raise _RegionInferenceError(first_error)
    emit_event(
        type="info",
        msg="cuda inference failed (%s); falling back to cpu" % first_error,
    )
    # Drop the last reference before rebuilding so the failed CUDA
    # pipeline can release its model weights and allocations.
    state.pipe = None
    gc.collect()
    build_error = None
    new_pipe = None
    try:
        new_pipe = fallback_factory(first_error)
    except Exception as exc:
        build_error = str(exc)[:160]
    if build_error is not None:
        raise CpuFallbackError(
            "cuda inference failed (%s); cpu fallback could not be built: %s"
            % (first_error, build_error)
        )
    state.pipe = new_pipe
    state.device = -1
    fallback_used = True
    retry_error = None
    try:
        return state.pipe(clip, **_pipe_kwargs(language)), fallback_used
    except Exception as exc:
        retry_error = str(exc)[:160]
    raise _RegionInferenceError(retry_error)


def transcribe_pieces(audio, rate, pieces, language, state, fallback_factory=None, emit_event=emit):
    """Transcribe planned regions and fail rather than return a silently partial transcript."""
    if not pieces:
        raise NoSpeechDetectedError("no speech detected: the energy VAD found no speech regions")

    total = len(pieces)

    fragments = []
    failed = []
    fallback_used = False
    for index, (begin, end) in enumerate(pieces):
        # Whisper loops when a clip starts in the middle of a sentence; give it a
        # little of the preceding audio, then drop whatever it re-transcribes from
        # that lead-in so nothing is duplicated.
        clip_start = max(0.0, begin - LEAD_IN)
        clip_end = min(len(audio) / rate, end + LEAD_OUT)
        clip = audio[int(clip_start * rate): int(clip_end * rate)]
        result = None
        if len(clip) >= rate * 0.2:
            try:
                result, fallback_used = _invoke_pipe(
                    state, clip, language, fallback_factory, emit_event, fallback_used
                )
            except _RegionInferenceError as exc:
                failed.append((index + 1, begin, end, str(exc)[:160]))
                emit_event(type="info", msg="region %.1f-%.1fs failed: %s" % (begin, end, str(exc)[:120]))
        if result is not None:
            # Whisper returns sentence-level chunks with timestamps relative to the
            # clip; emitting one fragment per chunk gives real times instead of
            # spreading the VAD region's span over the text.
            chunks = result.get("chunks") or []
            added = 0
            span = clip_end - clip_start
            for chunk in chunks:
                stamp = chunk.get("timestamp") or (None, None)
                chunk_start, chunk_end = stamp
                chunk_text = " ".join((chunk.get("text") or "").split())
                if not chunk_text:
                    continue
                start_s = clip_start + (0.0 if chunk_start is None else max(0.0, float(chunk_start)))
                end_s = clip_start + (span if chunk_end is None else min(span, float(chunk_end)))
                # Content that lies entirely in the lead-in was already transcribed by
                # the previous region; skip it, and clamp a straddling chunk to begin.
                if end_s <= begin + 0.05:
                    continue
                if start_s < begin:
                    start_s = begin
                if end_s <= start_s:
                    end_s = min(end, start_s + 0.3)
                # Regions can overlap slightly (VAD padding plus the lead-in), so a chunk
                # may repeat text that already exists nearby. Drop it against any of the
                # last few fragments whose time range overlaps.
                folded = False
                if fragments:
                    for prior in reversed(fragments[-6:]):
                        if start_s > prior["end"] + 0.3:
                            continue
                        previous = re.sub(r"[\s、。？！…,.!?]", "", prior["text"])
                        current = re.sub(r"[\s、。？！…,.!?]", "", chunk_text)
                        if previous and current == previous:
                            prior["end"] = max(prior["end"], round(end_s, 3))
                            folded = True
                            break
                        if previous and current.startswith(previous):
                            chunk_text = chunk_text.strip()
                            chunk_text = re.sub(r"^[、。？！…,.!?\s]+", "", chunk_text[len(prior["text"]):]).strip()
                            if not chunk_text:
                                prior["end"] = max(prior["end"], round(end_s, 3))
                                folded = True
                            break
                if folded:
                    continue
                fragments.append({
                    "start": round(start_s, 3),
                    "end": round(end_s, 3),
                    "text": chunk_text,
                })
                added += 1
            if added == 0:
                text = " ".join((result.get("text") or "").split())
                if text:
                    fragments.append({"start": round(begin, 3), "end": round(end, 3), "text": text})
        if index % 5 == 0 or index == total - 1:
            emit_event(
                type="progress",
                pct=12 + 80 * (index + 1) / total,
                msg="region %d/%d" % (index + 1, total),
            )

    if failed:
        details = "; ".join(
            "region %d/%d %.1f-%.1fs: %s" % (index, total, begin, end, error)
            for index, begin, end, error in failed[:3]
        )
        if len(failed) > 3:
            details += "; ..."
        raise TranscriptionIncompleteError(
            "transcription failed: %d of %d speech regions failed: %s"
            % (len(failed), total, details)
        )

    if not fragments:
        raise NoSpeechDetectedError(
            "no speech detected: %d speech region(s) produced no text" % total
        )

    # Regions can overlap by a fraction of a second, so the same line can be
    # appended twice. Clean the list as a whole: fold a fragment into a nearby
    # one with identical text when their time ranges overlap.
    cleaned = []
    for frag in fragments:
        duplicate = None
        for prior in reversed(cleaned[-8:]):
            if frag["start"] >= prior["end"] + 0.2:
                break
            if frag["text"].strip() == prior["text"].strip():
                duplicate = prior
                break
        if duplicate is not None:
            duplicate["end"] = max(duplicate["end"], frag["end"])
            continue
        cleaned.append(frag)
    fragments = cleaned

    emit_event(type="info", msg="fragments=%d" % len(fragments))
    return fragments


def transcribe_torch(args, audio, rate):
    pieces = plan_pieces(audio, rate)
    if not pieces:
        raise NoSpeechDetectedError("no speech detected: the energy VAD found no speech regions")

    import torch

    want_cuda = args.device != "cpu" and torch.cuda.is_available()
    device = 0 if want_cuda else -1
    dtype = torch.float16 if want_cuda else torch.float32

    emit(type="stage", pct=5, msg="loading %s" % args.model)
    build_error = None
    pipe = None
    try:
        pipe = build_pipeline(args.model, device, dtype)
    except Exception as exc:
        if device == -1:
            raise
        # Only the message is kept; the exception's traceback could retain
        # partially constructed CUDA model objects during the rebuild.
        build_error = str(exc)[:160]
    if build_error is not None:
        emit(type="info", msg="cuda failed (%s); falling back to cpu" % build_error)
        device, dtype = -1, torch.float32
        gc.collect()
        try:
            torch.cuda.empty_cache()
        except Exception:
            pass
        pipe = build_pipeline(args.model, device, dtype)

    emit(type="stage", pct=12, msg="%d speech regions" % len(pieces))
    state = PipelineState(pipe, device)
    del pipe

    def cpu_fallback(cause):
        # The old pipeline has already been dropped by _invoke_pipe.
        try:
            torch.cuda.empty_cache()
        except Exception:
            pass
        return build_pipeline(args.model, -1, torch.float32)

    fragments = transcribe_pieces(
        audio,
        rate,
        pieces,
        args.language,
        state,
        fallback_factory=cpu_fallback,
    )
    return fragments, ("cuda" if state.device == 0 else "cpu"), "vad"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["transcribe"])
    parser.add_argument("--audio", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--model", default="kotoba-tech/kotoba-whisper-v2.0")
    parser.add_argument("--language", default="ja")
    parser.add_argument("--device", default="cuda")
    args = parser.parse_args()

    audio, rate = read_wav(args.audio)
    if rate != 16000:
        raise SystemExit("expected 16 kHz wav, got %d" % rate)
    fragments, device, granularity = transcribe_torch(args, audio, rate)

    payload = {
        "audio": args.audio,
        "model": args.model,
        "device": device,
        "language": args.language,
        "granularity": granularity,
        "fragments": fragments,
    }
    with open(args.out, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False, indent=1)

    emit(type="stage", pct=100, msg="done")
    print(json.dumps({"ok": True, "fragments": len(fragments)}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:
        print("worker error: %s" % exc, file=sys.stderr)
        raise
