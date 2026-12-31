# -*- coding: utf-8 -*-
"""Re-listen suspicious ASR spans and write review candidates.

The worker already flags captions with unusually low text density and speech
energy not covered by any caption. This helper loads the same Whisper model,
clips a few overlapping windows around each suspect, and records every distinct
hypothesis. It never edits the transcript: an LLM/human review decides what to
accept so a lower-confidence guess cannot silently replace correct dialogue.
"""
import argparse
import json
import os
import sys
import time

import numpy as np

import worker


AUDIT_VERSION = 1
MAX_SUSPECTS = 24


def normalize_text(text):
    return " ".join(str(text or "").split()).strip()


def _suspect_duration(suspect):
    try:
        value = float(suspect.get("duration"))
    except (TypeError, ValueError, AttributeError):
        value = 0.0
    if value > 0:
        return value
    try:
        return max(0.0, float(suspect.get("end", 0)) - float(suspect.get("start", 0)))
    except (TypeError, ValueError, AttributeError):
        return 0.0


def suspect_priority(suspect):
    """Estimated seconds of speech with no matching caption text.

    A normal caption has roughly two visible characters per second.  A long
    low-density span therefore has evidence proportional to
    ``duration - chars / 2``; an uncovered gap has no chars at all.  This is a
    ranking heuristic, not a truth score: the re-listen/review step still
    decides whether anything is actually missing.
    """
    try:
        chars = float(suspect.get("chars") or 0)
    except (TypeError, ValueError, AttributeError):
        chars = 0.0
    return max(0.0, _suspect_duration(suspect) - chars / 2.0)


def select_suspects(suspects, max_count=MAX_SUSPECTS):
    """Choose a bounded, whole-program audit set.

    Taking the first N suspects biases a long recording toward its opening:
    on a two-hour program the first 24 spans can all sit in the first minutes,
    leaving every later suspicious span unaudited.  Instead, collapse
    near-identical spans, rank by missing-text evidence, and take the
    strongest candidates across the whole timeline.  Overlap is checked
    regardless of kind: a long low-density span and an uncovered gap usually
    point at the same audio, and reviewing both wastes budget and can produce
    two conflicting edits.  The returned copies are ordered chronologically
    for the review prompt.
    """
    limit = max(0, int(max_count))
    if limit == 0:
        return []
    items = [item for item in (suspects or []) if isinstance(item, dict)]
    ranked = sorted(items, key=lambda item: (-suspect_priority(item), float(item.get("start", 0) or 0)))
    chosen = []
    for candidate in ranked:
        if len(chosen) >= limit:
            break
        duplicate = False
        candidate_start = float(candidate.get("start", 0) or 0)
        candidate_end = float(candidate.get("end", 0) or 0)
        candidate_duration = max(0.0, candidate_end - candidate_start)
        for kept in chosen:
            kept_start = float(kept.get("start", 0) or 0)
            kept_end = float(kept.get("end", 0) or 0)
            overlap = min(kept_end, candidate_end) - max(kept_start, candidate_start)
            shorter = min(max(0.0, kept_end - kept_start), candidate_duration)
            if shorter > 0 and overlap >= 0.6 * shorter:
                duplicate = True
                break
        if not duplicate:
            chosen.append(candidate)
    chosen.sort(key=lambda item: (float(item.get("start", 0) or 0), float(item.get("end", 0) or 0)))
    return [dict(item) for item in chosen]


def ignored_spans_from(diagnostics):
    """Intervals intentionally removed by cleanup; keep them out of gap checks."""
    cleanup = diagnostics.get("cleanup") if isinstance(diagnostics, dict) else None
    raw = cleanup.get("ignoredSpans") if isinstance(cleanup, dict) else None
    spans = []
    for span in raw or []:
        try:
            begin, end = float(span[0]), float(span[1])
        except (TypeError, ValueError, IndexError):
            continue
        if end > begin:
            spans.append([begin, end])
    return spans


def windows_for(suspect, audio_end):
    """Several views of the suspect audio: tight, right-shifted and wider."""
    start = float(suspect["start"])
    end = float(suspect["end"])
    specs = [
        ("tight", start - 0.2, end + 0.2),
        ("right", start + 0.8, end + 0.8),
        ("wide", start - 1.2, end + 1.2),
        ("right_wide", start + 1.4, end + 1.4),
    ]
    seen = set()
    windows = []
    for label, begin, finish in specs:
        begin = max(0.0, round(begin, 3))
        finish = min(audio_end, round(finish, 3))
        if finish - begin < 0.5:
            continue
        key = (begin, finish)
        if key in seen:
            continue
        seen.add(key)
        windows.append({"label": label, "start": begin, "end": finish})
    return windows


def surrounding_fragments(fragments, start, end, limit=2):
    before = [fragment for fragment in fragments if fragment["end"] <= start + 0.08][-limit:]
    after = [fragment for fragment in fragments if fragment["start"] >= end - 0.08][:limit]
    return {
        "before": [{"start": fragment["start"], "end": fragment["end"], "text": fragment["text"]} for fragment in before],
        "after": [{"start": fragment["start"], "end": fragment["end"], "text": fragment["text"]} for fragment in after],
    }


def relisten_suspect(audio, rate, pipe, suspect, language, audio_end):
    hypotheses = []
    seen = set()
    for window in windows_for(suspect, audio_end):
        clip = audio[int(window["start"] * rate): int(window["end"] * rate)]
        if len(clip) < rate * 0.2:
            continue
        try:
            result = pipe(
                clip,
                return_timestamps=True,
                generate_kwargs={"language": language, "temperature": 0.0},
                batch_size=1,
            )
        except Exception as exc:  # a failed window must not abort the whole audit
            hypotheses.append({
                "label": window["label"],
                "start": window["start"],
                "end": window["end"],
                "text": "",
                "error": str(exc)[:160],
            })
            continue
        text = normalize_text(result.get("text", ""))
        if not text:
            continue
        chunks = []
        for chunk in result.get("chunks") or []:
            stamp = chunk.get("timestamp") or (None, None)
            begin = window["start"] + (0.0 if stamp[0] is None else float(stamp[0]))
            finish = window["start"] + (0.0 if stamp[1] is None else float(stamp[1]))
            chunks.append({
                "start": round(begin, 3),
                "end": round(finish, 3),
                "text": normalize_text(chunk.get("text", "")),
            })
        key = normalize_text(text)
        if key in seen:
            continue
        seen.add(key)
        hypotheses.append({
            "label": window["label"],
            "start": window["start"],
            "end": window["end"],
            "text": text,
            "chunks": chunks,
        })
    return hypotheses


def build_payload(audio, rate, asr, pipe, language, model, device, max_suspects=MAX_SUSPECTS):
    fragments = sorted(asr.get("fragments") or [], key=lambda item: (item["start"], item["end"]))
    diagnostics = asr.get("diagnostics") or {}
    suspects = diagnostics.get("suspects")
    if not isinstance(suspects, list) or not suspects:
        suspects = worker.detect_suspects(audio, rate, fragments, ignored_spans=ignored_spans_from(diagnostics))
    available = len(select_suspects(suspects, len(suspects)))
    selected = []
    for suspect in select_suspects(suspects, max_suspects):
        item = dict(suspect)
        item["context"] = surrounding_fragments(fragments, item["start"], item["end"])
        item["hypotheses"] = relisten_suspect(audio, rate, pipe, item, language, len(audio) / rate)
        item["candidates"] = []
        for hypothesis in item["hypotheses"]:
            text = normalize_text(hypothesis.get("text", ""))
            if text and text not in item["candidates"]:
                item["candidates"].append(text)
        selected.append(item)
    return {
        "version": AUDIT_VERSION,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "model": model,
        "language": language,
        "device": device,
        "source": "relisten",
        "suspects": selected,
        "truncated": max(0, available - len(selected)),
        "stats": {
            "total": len(suspects),
            "available": available,
            "audited": len(selected),
            "with_candidates": sum(1 for item in selected if item.get("candidates")),
        },
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", nargs="?", default="audit", choices=["audit"])
    parser.add_argument("--audio", required=True)
    parser.add_argument("--asr", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--model", default="kotoba-tech/kotoba-whisper-v2.0")
    parser.add_argument("--language", default="ja")
    parser.add_argument("--device", default="cuda")
    parser.add_argument("--max-suspects", type=int, default=MAX_SUSPECTS)
    args = parser.parse_args()

    audio, rate = worker.read_wav(args.audio)
    with open(args.asr, "r", encoding="utf-8") as handle:
        asr = json.load(handle)
    fragments = sorted(asr.get("fragments") or [], key=lambda item: (item["start"], item["end"]))
    diagnostics = asr.get("diagnostics") or {}
    suspects = diagnostics.get("suspects")
    if not isinstance(suspects, list) or not suspects:
        suspects = worker.detect_suspects(audio, rate, fragments, ignored_spans=ignored_spans_from(diagnostics))
    if not suspects:
        worker.atomic_write_json(args.out, {
            "version": AUDIT_VERSION,
            "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "model": args.model,
            "language": args.language,
            "device": args.device,
            "source": "relisten",
            "suspects": [],
            "truncated": 0,
            "stats": {"total": 0, "available": 0, "audited": 0, "with_candidates": 0},
        })
        print(json.dumps({"ok": True, "suspects": 0}, ensure_ascii=False))
        return

    import torch
    device = 0 if args.device == "cuda" and torch.cuda.is_available() else -1
    dtype = torch.float16 if device == 0 else torch.float32
    pipe = worker.build_pipeline(args.model, device, dtype)
    chosen = "cuda" if device == 0 else "cpu"
    payload = build_payload(audio, rate, asr, pipe, args.language, args.model, chosen, args.max_suspects)
    worker.atomic_write_json(args.out, payload)
    print(json.dumps({"ok": True, "suspects": len(payload["suspects"]), "stats": payload["stats"]}, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print("audit error: %s" % exc, file=sys.stderr)
        raise
