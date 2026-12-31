# -*- coding: utf-8 -*-
"""Transcribe one media file into timestamped fragments.

Called by the DSH subtitle plugin with a 16 kHz mono PCM16 wav produced by ffmpeg.
Prints NDJSON events on stdout; the final result is written to --out.

Strategy: split the audio into speech regions with an energy VAD, then transcribe
each region on its own. Fixed-window chunking makes Whisper repeat whole sentences
over silence, which is exactly what a 19-minute talk recording is full of.

Checkpoint/resume contract:
  <out>.checkpoint.json (version 1) is written atomically next to --out before
  inference starts and after each completed piece. It contains a signature of
  the audio content, model, language and VAD piece plan; the next piece index;
  the fragments completed so far; the chosen device; and whether CPU fallback
  was already used. A matching checkpoint resumes at "next"; a CPU/fallback
  checkpoint forces CPU so a retry does not probe broken CUDA again. A missing
  checkpoint starts fresh; a corrupt, stale or mismatched one is ignored and
  removed. The checkpoint is removed only after the final asr.json is written
  atomically. On a failed or cancelled process it remains for the next attempt.
  The CLI and output JSON format are unchanged; deleting the checkpoint safely
  forces a fresh run.
"""
import argparse
import gc
import hashlib
import json
import os
import re
import sys
import tempfile
import wave

import numpy as np

from hallucination import detect_hallucinations
from overlap import dedupe_overlapping_fragments
from speaker import detect_speaker_changes


def emit(**kwargs):
    print(json.dumps(kwargs, ensure_ascii=False), flush=True)


def read_wav(path):
    with wave.open(path, "rb") as handle:
        if handle.getnchannels() != 1 or handle.getsampwidth() != 2:
            raise SystemExit("expected mono PCM16 wav")
        rate = handle.getframerate()
        total = handle.getnframes()
        # Convert in small blocks so a long recording never holds both the
        # whole PCM16 byte string and a whole int16 array alongside float32.
        audio = np.empty(total, dtype=np.float32)
        offset = 0
        while offset < total:
            chunk = handle.readframes(min(total - offset, 65536))
            if not chunk:
                break
            values = np.frombuffer(chunk, dtype=np.int16).astype(np.float32)
            count = len(values)
            audio[offset:offset + count] = values / 32768.0
            offset += count
        if offset != total:
            audio = audio[:offset]
    return audio, rate


OVERLAP_STRIP_RE = re.compile(r"[\s、。？！…,.!?]")


def normalized_for_overlap(text):
    """Text used only to compare a repeated chunk and its earlier version."""
    return OVERLAP_STRIP_RE.sub("", text)


def strip_normalized_prefix(text, normalized_length):
    """Remove the original characters covering the first N comparable chars.

    Prefix comparison ignores punctuation and whitespace, so slicing the raw
    string by the previous raw text's length can cut into the kept suffix.
    Count the same characters on the original text instead and let the caller
    strip any remaining leading separators.
    """
    consumed = 0
    position = 0
    while position < len(text) and consumed < normalized_length:
        if not OVERLAP_STRIP_RE.match(text[position]):
            consumed += 1
        position += 1
    return text[position:]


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


AUDIT_LOW_RATE = 1.6
AUDIT_PIECE_LOW_RATE = 2.0
AUDIT_LOW_MIN_DURATION = 2.0
AUDIT_GAP_MIN_SECONDS = 0.5


def caption_chars(text):
    """Count visible characters only; spaces and line breaks are not speech."""
    return len(re.sub(r"\s+", "", text or ""))


def detect_suspects(audio, rate, fragments, pieces=None, ignored_spans=None):
    """Flag captions or audio spans that may contain missed or misheard speech.

    The checks are deliberately conservative: a long caption with very few
    characters, a long multi-caption piece with low text density, and speech
    energy not covered by any caption. These are review candidates, not facts.

    ``ignored_spans`` marks intervals intentionally removed by the automatic
    cleanup pass. They still count as covered here; otherwise removing a
    music-only fragment would make the same region look like missing speech.
    """
    ordered = sorted(fragments, key=lambda item: (item["start"], item["end"]))
    if pieces is None:
        pieces = plan_pieces(audio, rate)
    ignored = []
    for span in ignored_spans or []:
        try:
            begin, end = float(span[0]), float(span[1])
        except (TypeError, ValueError, IndexError):
            continue
        if end > begin:
            ignored.append((begin, end))
    suspects = []

    for index, fragment in enumerate(ordered, 1):
        duration = max(0.0, float(fragment["end"]) - float(fragment["start"]))
        chars = caption_chars(fragment.get("text", ""))
        chars_per_second = chars / duration if duration > 0 else 0.0
        if duration >= AUDIT_LOW_MIN_DURATION and chars > 0 and chars_per_second < AUDIT_LOW_RATE:
            suspects.append({
                "kind": "low_text_density",
                "scope": "fragment",
                "from": index,
                "to": index,
                "start": round(float(fragment["start"]), 3),
                "end": round(float(fragment["end"]), 3),
                "duration": round(duration, 3),
                "chars": chars,
                "rate": round(chars_per_second, 2),
                "current": fragment.get("text", ""),
                "reason": "语音区间较长但字幕字数很少，可能漏句或误听",
            })

    for index, (begin, end) in enumerate(pieces, 1):
        duration = max(0.0, end - begin)
        if duration < 5.0:
            continue
        if any(begin >= a - 0.05 and end <= b + 0.05 for a, b in ignored):
            continue
        members = [
            (position, fragment)
            for position, fragment in enumerate(ordered, 1)
            if begin - 0.05 <= (float(fragment["start"]) + float(fragment["end"])) / 2 < end + 0.05
        ]
        if not members:
            continue
        chars = sum(caption_chars(fragment.get("text", "")) for _, fragment in members)
        chars_per_second = chars / duration
        if chars_per_second >= AUDIT_PIECE_LOW_RATE:
            continue
        if any(
            item["scope"] == "fragment"
            and item["start"] >= begin - 0.05
            and item["end"] <= end + 0.05
            for item in suspects
        ):
            continue
        suspects.append({
            "kind": "low_text_density",
            "scope": "piece",
            "from": members[0][0],
            "to": members[-1][0],
            "start": round(begin, 3),
            "end": round(end, 3),
            "duration": round(duration, 3),
            "chars": chars,
            "rate": round(chars_per_second, 2),
            "current": "".join(fragment.get("text", "") for _, fragment in members),
            "reason": "整个语音片段的字幕密度偏低，可能漏掉了一段话",
        })

    frame = int(rate * 0.02)
    count = len(audio) // frame
    if count > 0:
        frames = audio[: count * frame].reshape(count, frame)
        rms = np.sqrt((frames ** 2).mean(axis=1) + 1e-12)
        active = rms > energy_threshold(rms)
        covered = np.zeros(count, dtype=bool)
        for fragment in ordered:
            start_frame = max(0, int(float(fragment["start"]) / 0.02) - 1)
            end_frame = min(count, int(np.ceil(float(fragment["end"]) / 0.02)) + 1)
            covered[start_frame:end_frame] = True
        for begin, end in ignored:
            start_frame = max(0, int(begin / 0.02) - 1)
            end_frame = min(count, int(np.ceil(end / 0.02)) + 1)
            covered[start_frame:end_frame] = True
        uncovered = active & ~covered
        minimum = int(round(AUDIT_GAP_MIN_SECONDS / 0.02))
        run_start = None
        for position, value in enumerate(uncovered):
            if value and run_start is None:
                run_start = position
            elif not value and run_start is not None:
                if position - run_start >= minimum:
                    start = max(0.0, run_start * 0.02 - 0.15)
                    end = min(len(audio) / rate, position * 0.02 + 0.15)
                    suspects.append({
                        "kind": "uncovered_speech",
                        "scope": "gap",
                        "from": None,
                        "to": None,
                        "start": round(start, 3),
                        "end": round(end, 3),
                        "duration": round(position * 0.02 - run_start * 0.02, 3),
                        "chars": 0,
                        "rate": 0.0,
                        "current": "",
                        "reason": "这里有语音能量但没有字幕覆盖，可能漏了一句",
                    })
                run_start = None
        if run_start is not None and count - run_start >= minimum:
            start = max(0.0, run_start * 0.02 - 0.15)
            end = min(len(audio) / rate, count * 0.02 + 0.15)
            suspects.append({
                "kind": "uncovered_speech",
                "scope": "gap",
                "from": None,
                "to": None,
                "start": round(start, 3),
                "end": round(end, 3),
                "duration": round((count - run_start) * 0.02, 3),
                "chars": 0,
                "rate": 0.0,
                "current": "",
                "reason": "这里有语音能量但没有字幕覆盖，可能漏了一句",
            })

    suspects.sort(key=lambda item: (item["start"], item["end"], item["kind"]))
    for index, item in enumerate(suspects, 1):
        item["id"] = "s%d" % index
    return suspects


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

    def __init__(self, pipe, device, fallback_used=False):
        self.pipe = pipe
        self.device = device
        self.fallback_used = bool(fallback_used)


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


CHECKPOINT_VERSION = 1
CHECKPOINT_SUFFIX = ".checkpoint.json"
CHECKPOINT_VAD_VERSION = "energy-p5x1.8-1"


def checkpoint_path(out_path):
    return str(out_path) + CHECKPOINT_SUFFIX


def atomic_write_json(path, payload):
    """Write JSON through a same-directory temp file, fsync, and os.replace."""
    target = os.path.abspath(path)
    directory = os.path.dirname(target)
    fd, temp = tempfile.mkstemp(prefix=os.path.basename(target) + ".", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=1)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, target)
        temp = None
    finally:
        if temp is not None:
            try:
                os.remove(temp)
            except FileNotFoundError:
                pass


def remove_checkpoint(path):
    """Delete a checkpoint if present; a missing file is not an error."""
    try:
        os.remove(path)
        return True
    except FileNotFoundError:
        return False


def build_checkpoint_signature(audio, rate, model, language, pieces):
    """Identify the exact audio/model/language/VAD plan a checkpoint belongs to."""
    contiguous = np.ascontiguousarray(audio, dtype=np.float32)
    audio_digest = hashlib.sha256(memoryview(contiguous).cast("B")).hexdigest()
    piece_bytes = json.dumps(
        [[float(start), float(end)] for start, end in pieces],
        separators=(",", ":"),
        ensure_ascii=True,
    ).encode("utf-8")
    return {
        "audio_sha256": audio_digest,
        "audio_samples": int(len(audio)),
        "sample_rate": int(rate),
        "model": str(model),
        "language": str(language),
        "piece_count": int(len(pieces)),
        "pieces_sha256": hashlib.sha256(piece_bytes).hexdigest(),
        "vad_version": CHECKPOINT_VAD_VERSION,
        "lead_in": LEAD_IN,
        "lead_out": LEAD_OUT,
    }


def _valid_fragment(value):
    if not isinstance(value, dict):
        return False
    for key in ("start", "end"):
        number = value.get(key)
        if isinstance(number, bool) or not isinstance(number, (int, float)):
            return False
    return isinstance(value.get("text"), str)


def _discard_checkpoint(path):
    try:
        os.remove(path)
    except OSError:
        pass


def load_checkpoint(path, signature, total):
    """Return a validated matching checkpoint, otherwise discard it and return None."""
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except FileNotFoundError:
        return None
    except (OSError, ValueError, UnicodeError):
        _discard_checkpoint(path)
        return None

    valid = isinstance(data, dict)
    if valid:
        valid = (
            data.get("version") == CHECKPOINT_VERSION
            and data.get("signature") == signature
            and isinstance(data.get("next"), int)
            and not isinstance(data.get("next"), bool)
            and 0 <= data["next"] <= total
            and isinstance(data.get("fragments"), list)
            and all(_valid_fragment(fragment) for fragment in data["fragments"])
            and data.get("device") in ("cuda", "cpu")
            and isinstance(data.get("fallback_used"), bool)
        )
    if not valid:
        _discard_checkpoint(path)
        return None
    if data["next"] == 0 and data["fragments"]:
        _discard_checkpoint(path)
        return None
    if data["fallback_used"] and data["device"] != "cpu":
        _discard_checkpoint(path)
        return None
    return data


def load_resume(path, signature, total):
    """Load the resumable state, defaulting to a fresh run when no usable file exists."""
    data = load_checkpoint(path, signature, total)
    if data is None:
        return {
            "next": 0,
            "fragments": [],
            "force_cpu": False,
            "fallback_used": False,
            "device": None,
        }
    return {
        "next": data["next"],
        "fragments": [dict(fragment) for fragment in data["fragments"]],
        # Any checkpoint that already ran on CPU stays on CPU. This is more
        # conservative than only checking fallback_used, and guarantees a
        # fallback checkpoint never probes broken CUDA again.
        "force_cpu": data["device"] == "cpu" or data["fallback_used"],
        "fallback_used": data["fallback_used"],
        "device": data["device"],
    }


def save_checkpoint(path, signature, next_index, fragments, device, fallback_used):
    payload = {
        "version": CHECKPOINT_VERSION,
        "signature": signature,
        "next": int(next_index),
        "fragments": fragments,
        "device": device,
        "fallback_used": bool(fallback_used),
    }
    atomic_write_json(path, payload)


def choose_device(requested_device, cuda_probe, force_cpu=False):
    """Resolve the initial device without touching CUDA when a checkpoint forces CPU."""
    if force_cpu or requested_device == "cpu":
        return -1
    return 0 if cuda_probe() else -1


def _pipe_kwargs(language):
    return {
        "return_timestamps": True,
        "generate_kwargs": {"language": language, "temperature": 0.0},
        "batch_size": 1,
    }


def _invoke_pipe(state, clip, language, fallback_factory, emit_event):
    """Run one region, rebuilding on the CPU once if CUDA inference itself fails."""
    first_error = None
    try:
        return state.pipe(clip, **_pipe_kwargs(language))
    except Exception as exc:
        # Keep only the message. An exception object retains its traceback
        # frames, which may keep the failed pipeline alive during the rebuild.
        first_error = str(exc)[:160]

    if state.device != 0 or state.fallback_used or fallback_factory is None:
        raise _RegionInferenceError(first_error)
    emit_event(
        type="info",
        msg="cuda inference failed (%s); falling back to cpu" % first_error,
    )
    # Drop the last reference before rebuilding so the failed CUDA
    # pipeline can release its model weights and allocations.
    state.pipe = None
    state.device = -1
    state.fallback_used = True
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
    retry_error = None
    try:
        return state.pipe(clip, **_pipe_kwargs(language))
    except Exception as exc:
        retry_error = str(exc)[:160]
    raise _RegionInferenceError(retry_error)


def transcribe_pieces(
    audio,
    rate,
    pieces,
    language,
    state,
    fallback_factory=None,
    emit_event=emit,
    start_index=0,
    fragments=None,
    on_checkpoint=None,
):
    """Transcribe remaining regions and fail rather than return a silently partial transcript.

    ``start_index`` and ``fragments`` are restored checkpoint state. After each
    contiguous successful piece ``on_checkpoint(next_index, fragments)`` is
    called; after the first failed piece the checkpoint is not advanced past it.
    """
    if not pieces:
        raise NoSpeechDetectedError("no speech detected: the energy VAD found no speech regions")
    if not isinstance(start_index, int) or isinstance(start_index, bool) or not 0 <= start_index <= len(pieces):
        raise ValueError("start_index is outside the piece list")

    total = len(pieces)

    fragments = list(fragments or [])
    failed = []
    completed_index = start_index
    checkpoint_blocked = False
    for index in range(start_index, total):
        begin, end = pieces[index]
        # Whisper loops when a clip starts in the middle of a sentence; give it a
        # little of the preceding audio, then drop whatever it re-transcribes from
        # that lead-in so nothing is duplicated.
        clip_start = max(0.0, begin - LEAD_IN)
        clip_end = min(len(audio) / rate, end + LEAD_OUT)
        clip = audio[int(clip_start * rate): int(clip_end * rate)]
        result = None
        region_failed = False
        if len(clip) >= rate * 0.2:
            try:
                result = _invoke_pipe(state, clip, language, fallback_factory, emit_event)
            except _RegionInferenceError as exc:
                region_failed = True
                failed.append((index + 1, begin, end, str(exc)[:160]))
                emit_event(type="info", msg="region %.1f-%.1fs failed: %s" % (begin, end, str(exc)[:120]))
            except CpuFallbackError:
                if not checkpoint_blocked and on_checkpoint:
                    on_checkpoint(completed_index, fragments)
                raise
        if result is not None:
            # Whisper returns sentence-level chunks with timestamps relative to the
            # clip; emitting one fragment per chunk gives real times instead of
            # spreading the VAD region's span over the text.
            chunks = result.get("chunks") or []
            saw_text_chunk = False
            span = clip_end - clip_start
            for chunk in chunks:
                stamp = chunk.get("timestamp") or (None, None)
                chunk_start, chunk_end = stamp
                chunk_text = " ".join((chunk.get("text") or "").split())
                if not chunk_text:
                    continue
                saw_text_chunk = True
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
                        previous = normalized_for_overlap(prior["text"])
                        current = normalized_for_overlap(chunk_text)
                        if previous and current == previous:
                            prior["end"] = max(prior["end"], round(end_s, 3))
                            folded = True
                            break
                        if previous and current.startswith(previous):
                            chunk_text = strip_normalized_prefix(chunk_text, len(previous))
                            chunk_text = re.sub(r"^[、。？！…,.!?\s]+", "", chunk_text).strip()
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
            if not saw_text_chunk:
                text = " ".join((result.get("text") or "").split())
                if text:
                    fragments.append({"start": round(begin, 3), "end": round(end, 3), "text": text})
        if region_failed:
            # Persist a device change (for example CPU fallback) without
            # advancing past the failed piece. Later regions may still be
            # attempted for error reporting, but they are not checkpointed.
            if not checkpoint_blocked and on_checkpoint:
                on_checkpoint(completed_index, fragments)
            checkpoint_blocked = True
        elif not checkpoint_blocked:
            completed_index = index + 1
            if on_checkpoint:
                on_checkpoint(completed_index, fragments)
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


def transcribe_pieces_checkpointed(
    audio,
    rate,
    pieces,
    language,
    state,
    signature,
    checkpoint_file,
    start_index=0,
    fragments=None,
    fallback_factory=None,
    emit_event=emit,
):
    """Transcribe pieces and atomically save the resumable state after each one."""
    fragments = list(fragments or [])

    def save(next_index, current_fragments):
        save_checkpoint(
            checkpoint_file,
            signature,
            next_index,
            current_fragments,
            "cuda" if state.device == 0 else "cpu",
            state.fallback_used,
        )

    # Record the initial device choice too, so a build-time CPU fallback (or a
    # resume that must stay on CPU) survives a crash before the first piece.
    save(start_index, fragments)
    return transcribe_pieces(
        audio,
        rate,
        pieces,
        language,
        state,
        fallback_factory=fallback_factory,
        emit_event=emit_event,
        start_index=start_index,
        fragments=fragments,
        on_checkpoint=save,
    )


def transcribe_torch(args, audio, rate):
    pieces = plan_pieces(audio, rate)
    if not pieces:
        out_path = getattr(args, "out", None)
        if out_path:
            try:
                remove_checkpoint(checkpoint_path(out_path))
            except OSError:
                pass
        raise NoSpeechDetectedError("no speech detected: the energy VAD found no speech regions")

    checkpoint_file = checkpoint_path(args.out)
    signature = build_checkpoint_signature(audio, rate, args.model, args.language, pieces)
    resume = load_resume(checkpoint_file, signature, len(pieces))
    start_index = resume["next"]
    fragments = resume["fragments"]
    if start_index >= len(pieces):
        # Every piece was checkpointed before a crash or cancellation. Finish
        # from the saved fragments without loading the model again.
        emit(type="info", msg="resuming after region %d/%d; finalizing" % (start_index, len(pieces)))
        cleaned = transcribe_pieces(
            audio,
            rate,
            pieces,
            args.language,
            PipelineState(None, -1, resume["fallback_used"]),
            start_index=start_index,
            fragments=fragments,
        )
        return cleaned, ("cuda" if resume["device"] == "cuda" else "cpu"), "vad"
    if start_index:
        emit(type="info", msg="resuming at region %d/%d" % (start_index + 1, len(pieces)))

    import torch

    device = choose_device(args.device, torch.cuda.is_available, resume["force_cpu"])
    dtype = torch.float16 if device == 0 else torch.float32
    fallback_used = bool(resume["fallback_used"])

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
        fallback_used = True
        gc.collect()
        try:
            torch.cuda.empty_cache()
        except Exception:
            pass
        pipe = build_pipeline(args.model, device, dtype)

    emit(type="stage", pct=12, msg="%d speech regions" % len(pieces))
    state = PipelineState(pipe, device, fallback_used)
    del pipe

    def cpu_fallback(cause):
        # The old pipeline has already been dropped by _invoke_pipe.
        try:
            torch.cuda.empty_cache()
        except Exception:
            pass
        return build_pipeline(args.model, -1, torch.float32)

    fragments = transcribe_pieces_checkpointed(
        audio,
        rate,
        pieces,
        args.language,
        state,
        signature,
        checkpoint_file,
        start_index=start_index,
        fragments=fragments,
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
    parser.add_argument("--no-auto-cleanup", action="store_true",
                        help="keep raw fragments: skip rollback merging and hallucination cleanup")
    parser.add_argument("--no-strong-isolation", action="store_true",
                        help="disable the extra strong-isolation hallucination rules C/D (A/B remain active)")
    parser.add_argument("--no-speaker-check", action="store_true",
                        help="skip the advisory speaker-change analysis")
    args = parser.parse_args()

    audio, rate = read_wav(args.audio)
    if rate != 16000:
        raise SystemExit("expected 16 kHz wav, got %d" % rate)
    fragments, device, granularity = transcribe_torch(args, audio, rate)

    overlap_merges = []
    auto_removed = []
    ignored_spans = []
    if not args.no_auto_cleanup:
        # Keep line boundaries and real repeated responses: only clear
        # one-to-one rollbacks (with real time overlap) are folded before
        # translation.  The broader dedupe remains available to callers and
        # for the quality report.  --no-auto-cleanup keeps the raw transcript.
        fragments, overlap_merges = dedupe_overlapping_fragments(fragments, rollback_only=True)
        if overlap_merges:
            emit(type="info", msg="overlap cleanup: merged %d fragment(s)" % len(overlap_merges))

        hallucinations = detect_hallucinations(fragments, strong_isolation=not args.no_strong_isolation)
        if hallucinations["remove"]:
            remove_indices = set(hallucinations["remove"])
            auto_removed = hallucinations["removed"]
            ignored_spans = [
                (item["start"], item["end"]) for item in auto_removed
                if isinstance(item, dict) and item.get("end", 0) > item.get("start", 0)
            ]
            fragments = [
                fragment for index, fragment in enumerate(fragments, 1)
                if index not in remove_indices
            ]
            emit(
                type="info",
                msg="hallucination cleanup: removed %d fragment(s) in %d span(s)"
                % (len(remove_indices), len(auto_removed)),
            )

    if not fragments:
        raise NoSpeechDetectedError("no speech detected: every fragment was removed as non-speech")

    pieces = plan_pieces(audio, rate)
    suspects = detect_suspects(audio, rate, fragments, pieces=pieces, ignored_spans=ignored_spans)
    if suspects:
        emit(type="info", msg="recognition audit: %d suspicious span(s)" % len(suspects))

    speaker_changes = []
    if not args.no_speaker_check:
        try:
            speaker_changes = detect_speaker_changes(fragments, audio, rate)
            if speaker_changes:
                emit(type="info", msg="speaker change candidates: %d" % len(speaker_changes))
        except Exception as exc:
            # Speaker hints are advisory; a failed screening pass must not turn
            # a successful transcription into a failed job.
            emit(type="info", msg="speaker change analysis skipped: %s" % str(exc)[:160])
            speaker_changes = []

    payload = {
        "audio": args.audio,
        "model": args.model,
        "device": device,
        "language": args.language,
        "granularity": granularity,
        "fragments": fragments,
        "diagnostics": {
            "version": 2,
            "suspects": suspects,
            "cleanup": {
                "overlapMerges": overlap_merges,
                "autoRemoved": auto_removed,
                "ignoredSpans": [list(span) for span in ignored_spans],
                "speakerChanges": speaker_changes,
                "indexBasis": {
                    "overlapMerges": "0-based indices in the pre-merge fragment list",
                    "autoRemoved": "1-based indices in the post-merge fragment list",
                },
            },
        },
    }
    atomic_write_json(args.out, payload)
    try:
        remove_checkpoint(checkpoint_path(args.out))
    except OSError as exc:
        emit(type="info", msg="could not remove checkpoint: %s" % str(exc)[:160])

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
