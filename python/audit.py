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
        suspects = worker.detect_suspects(audio, rate, fragments)
    selected = []
    for suspect in suspects[:max_suspects]:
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
        "truncated": max(0, len(suspects) - len(selected)),
        "stats": {
            "total": len(suspects),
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
        suspects = worker.detect_suspects(audio, rate, fragments)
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
            "stats": {"total": 0, "audited": 0, "with_candidates": 0},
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
