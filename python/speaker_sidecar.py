# -*- coding: utf-8 -*-
"""Optional speaker-cluster sidecar for subtitle review.

This module is an experimental, read-only analysis pass.  It extracts speaker
embeddings from short windows of audio, clusters them into anonymous voices,
smooths the window sequence, and writes ``speakers.json`` next to the project.
It never changes ``asr.json``, ``cues.json``, SRT files, or character names.

The optional anime-domain backend uses the MIT-licensed
``anime_speaker_embedding`` package (ECAPA-TDNN trained on anime/visual-novel
voices).  The WavLM backend uses the existing transformers/torch stack.  Both
are advisory: clusters are voice-similarity groups, not verified identities.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
import time
import wave
from pathlib import Path
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence

import numpy as np

VERSION = 1
DEFAULT_WINDOW = 2.0
DEFAULT_HOP = 1.0
DEFAULT_ENERGY_DB = -42.0
DEFAULT_ACTIVE_RATIO = 0.35
DEFAULT_SIMILARITY = {"char": 0.22, "va": 0.16, "wavlm": 0.60}
DEFAULT_SMOOTH = {"char": 5, "va": 7, "wavlm": 5}
ANIME_MODEL = "litagin/anime_speaker_embedding_ecapa_tdnn_groupnorm"
ANIME_VA_MODEL = "litagin/anime_speaker_embedding_by_va_ecapa_tdnn_groupnorm"
WAVLM_MODEL = "microsoft/wavlm-base-plus-sv"
NOTES = [
    "匿名声纹簇只表示声音相似，不代表角色或声优身份。",
    "重叠语音、背景音乐、音效和短促附和可能使簇归属不稳定；请结合复听确认。",
    "相似度不是经过校准的概率；中低分或 mixed 片段应保留为待人工判断。",
]


def read_wav(path: str, start: Optional[float] = None, end: Optional[float] = None) -> tuple[np.ndarray, int, float, float]:
    """Read a mono PCM16 WAV, optionally only a time section."""
    with wave.open(str(path), "rb") as handle:
        if handle.getnchannels() != 1 or handle.getsampwidth() != 2:
            raise ValueError("speaker sidecar requires mono PCM16 wav")
        rate = handle.getframerate()
        total = handle.getnframes()
        begin = 0.0 if start is None else max(0.0, float(start))
        finish = total / rate if end is None else min(total / rate, float(end))
        if finish <= begin:
            raise ValueError("empty audio range")
        handle.setpos(int(round(begin * rate)))
        count = min(total - handle.tell(), int(round((finish - begin) * rate)))
        raw = handle.readframes(count)
    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    return audio, rate, begin, finish


def frame_db(samples: np.ndarray, rate: int, frame_seconds: float = 0.02) -> np.ndarray:
    frame = max(1, int(round(frame_seconds * rate)))
    count = len(samples) // frame
    if count <= 0:
        return np.zeros(0, dtype=np.float32)
    matrix = samples[:count * frame].reshape(count, frame)
    rms = np.sqrt(np.mean(matrix.astype(np.float64) ** 2, axis=1))
    return 20.0 * np.log10(np.maximum(rms, 1e-8))


def plan_windows(
    audio: np.ndarray,
    rate: int,
    offset: float,
    *,
    window: float = DEFAULT_WINDOW,
    hop: float = DEFAULT_HOP,
    energy_db: float = DEFAULT_ENERGY_DB,
    active_ratio: float = DEFAULT_ACTIVE_RATIO,
) -> List[Dict[str, float]]:
    """Active analysis windows with absolute timestamps."""
    if window <= 0 or hop <= 0 or hop > window:
        raise ValueError("window must be positive and hop must satisfy 0 < hop <= window")
    total = len(audio) / rate
    windows: List[Dict[str, float]] = []
    position = 0.0
    while position + window <= total + 1e-6:
        begin = int(round(position * rate))
        finish = min(len(audio), int(round((position + window) * rate)))
        chunk = audio[begin:finish]
        db = frame_db(chunk, rate)
        if len(db) > 0:
            active = float(np.mean(db > energy_db))
            if active >= active_ratio:
                windows.append({
                    "start": round(offset + position, 3),
                    "end": round(offset + position + window, 3),
                    "energyDb": round(float(np.median(db)), 1),
                    "activeRatio": round(active, 3),
                })
        position += hop
    return windows


def normalize_rows(matrix: np.ndarray) -> np.ndarray:
    norms = np.linalg.norm(matrix, axis=1, keepdims=True)
    return matrix / np.maximum(norms, 1e-8)


def agglomerate(similarity: np.ndarray, distance_threshold: float) -> np.ndarray:
    """Average-link agglomerative clustering over a cosine-similarity matrix."""
    count = similarity.shape[0]
    if count == 0:
        return np.zeros(0, dtype=int)
    distance = 1.0 - similarity.copy()
    np.fill_diagonal(distance, np.inf)
    clusters = {index: [index] for index in range(count)}
    active = list(range(count))
    while len(active) > 1:
        sub = distance[np.ix_(active, active)]
        row, column = np.unravel_index(np.argmin(sub), sub.shape)
        left, right = active[row], active[column]
        if distance[left, right] >= distance_threshold:
            break
        if left > right:
            left, right = right, left
        size_left, size_right = len(clusters[left]), len(clusters[right])
        for other in active:
            if other in (left, right):
                continue
            merged = (distance[left, other] * size_left + distance[right, other] * size_right) / (size_left + size_right)
            distance[left, other] = distance[other, left] = merged
        clusters[left].extend(clusters[right])
        del clusters[right]
        active.remove(right)
    labels = np.zeros(count, dtype=int)
    for number, members in enumerate(clusters.values()):
        labels[members] = number
    return labels


def smooth_labels(labels: np.ndarray, smooth: int) -> np.ndarray:
    """Temporal mode filter over a window-label sequence."""
    if smooth <= 1:
        return labels.copy()
    half = smooth // 2
    output = labels.copy()
    for index in range(len(labels)):
        window = labels[max(0, index - half):min(len(labels), index + half + 1)]
        values, counts = np.unique(window, return_counts=True)
        output[index] = values[int(np.argmax(counts))]
    return output


def relabel_by_time(labels: np.ndarray) -> np.ndarray:
    """Renumber clusters by first appearance in chronological order."""
    mapping: Dict[int, int] = {}
    output = np.zeros(len(labels), dtype=int)
    for index, label in enumerate(labels):
        key = int(label)
        if key not in mapping:
            mapping[key] = len(mapping)
        output[index] = mapping[key]
    return output


def cluster_scores(
    vectors: np.ndarray,
    labels: np.ndarray,
) -> tuple[Dict[int, np.ndarray], np.ndarray, np.ndarray]:
    """Cosine similarity to the assigned centroid and margin to the runner-up."""
    count = len(labels)
    centroids: Dict[int, np.ndarray] = {}
    for cluster in sorted(set(int(value) for value in labels)):
        members = vectors[labels == cluster]
        centroid = members.mean(axis=0)
        centroids[cluster] = centroid / max(float(np.linalg.norm(centroid)), 1e-8)
    assigned = np.zeros(count, dtype=np.float32)
    margins = np.zeros(count, dtype=np.float32)
    matrix = normalize_rows(vectors)
    for index in range(count):
        cluster = int(labels[index])
        best = float(matrix[index] @ centroids[cluster])
        others = [float(matrix[index] @ centroid) for key, centroid in centroids.items() if key != cluster]
        assigned[index] = best
        margins[index] = best - max(others) if others else best
    return centroids, assigned, margins


def build_turns(
    windows: Sequence[Mapping[str, Any]],
    labels: Sequence[int],
    similarities: Sequence[float],
    margins: Sequence[float],
) -> List[Dict[str, Any]]:
    """Merge consecutive windows with the same cluster into approximate turns."""
    if not windows:
        return []
    runs: List[List[int]] = []
    for index, label in enumerate(labels):
        if not runs or int(labels[runs[-1][-1]]) != int(label):
            runs.append([index])
        else:
            runs[-1].append(index)
    turns: List[Dict[str, Any]] = []
    previous_boundary: Optional[float] = None
    for run_index, run in enumerate(runs):
        first, last = run[0], run[-1]
        start = float(windows[first]["start"]) if previous_boundary is None else previous_boundary
        if run_index + 1 < len(runs):
            next_first = runs[run_index + 1][0]
            boundary = round((float(windows[last]["end"]) + float(windows[next_first]["start"])) / 2.0, 3)
            end = boundary
        else:
            boundary = None
            end = float(windows[last]["end"])
        previous_boundary = boundary
        cluster = int(labels[first])
        turns.append({
            "start": round(start, 3),
            "end": round(end, 3),
            "cluster": cluster,
            "speaker": "S%d" % cluster,
            "windowCount": len(run),
            "meanSimilarity": round(float(np.mean([similarities[i] for i in run])), 3),
            "meanMargin": round(float(np.mean([margins[i] for i in run])), 3),
            "firstFragment": None,
            "lastFragment": None,
        })
    return turns


def assign_fragments(
    fragments: Sequence[Mapping[str, Any]],
    windows: Sequence[Mapping[str, Any]],
    labels: Sequence[int],
    similarities: Sequence[float],
    margins: Sequence[float],
    *,
    mixed_share: float = 0.65,
) -> List[Dict[str, Any]]:
    """Weighted majority vote of overlapping windows for each ASR fragment."""
    if not windows:
        return []
    result: List[Dict[str, Any]] = []
    for position, fragment in enumerate(fragments, 1):
        source_from = int(fragment.get("from", position))
        source_to = int(fragment.get("to", source_from))
        start = float(fragment["start"])
        end = float(fragment["end"])
        overlaps: Dict[int, float] = {}
        chosen: Dict[int, List[int]] = {}
        for index, window in enumerate(windows):
            overlap = min(end, float(window["end"])) - max(start, float(window["start"]))
            if overlap <= 0.02:
                continue
            cluster = int(labels[index])
            overlaps[cluster] = overlaps.get(cluster, 0.0) + overlap
            chosen.setdefault(cluster, []).append(index)
        if not overlaps:
            continue
        total = sum(overlaps.values())
        ordered = sorted(overlaps.items(), key=lambda item: (-item[1], item[0]))
        cluster, best_overlap = ordered[0]
        share = best_overlap / total if total > 0 else 0.0
        indices = chosen.get(cluster, [])
        second = ordered[1][1] / total if len(ordered) > 1 else 0.0
        result.append({
            "from": source_from,
            "to": source_to,
            "start": round(start, 3),
            "end": round(end, 3),
            "cluster": int(cluster),
            "speaker": "S%d" % cluster,
            "share": round(share, 3),
            "secondShare": round(second, 3),
            "meanSimilarity": round(float(np.mean([similarities[i] for i in indices])), 3) if indices else 0.0,
            "meanMargin": round(float(np.mean([margins[i] for i in indices])), 3) if indices else 0.0,
            "mixed": bool(share < mixed_share or second >= 0.25),
        })
    return result


def _extract_anime(audio: np.ndarray, rate: int, windows: Sequence[Mapping[str, Any]], offset: float, variant: str, device: str) -> np.ndarray:
    try:
        import torch
        from anime_speaker_embedding import AnimeSpeakerEmbedding
    except ImportError as exc:
        raise RuntimeError("anime backend requires 'anime_speaker_embedding' and its dependencies") from exc
    model = AnimeSpeakerEmbedding(variant=variant, device=device)
    vectors = []
    with torch.inference_mode():
        for window in windows:
            begin = max(0, int(round((float(window["start"]) - offset) * rate)))
            end = min(len(audio), int(round((float(window["end"]) - offset) * rate)))
            if end <= begin:
                vectors.append(np.zeros(192, dtype=np.float32))
                continue
            tensor = torch.from_numpy(audio[begin:end]).float().unsqueeze(0).to(device)
            vector = model(tensor).squeeze(0).squeeze(0)
            vector = vector / torch.clamp(vector.norm(), min=1e-8)
            vectors.append(vector.detach().cpu().numpy())
    return np.stack(vectors)


def _extract_wavlm(audio: np.ndarray, rate: int, windows: Sequence[Mapping[str, Any]], offset: float, device: str) -> np.ndarray:
    try:
        import torch
        from transformers import AutoFeatureExtractor, WavLMForXVector
    except ImportError as exc:
        raise RuntimeError("wavlm backend requires transformers and torch") from exc
    extractor = AutoFeatureExtractor.from_pretrained(WAVLM_MODEL)
    model = WavLMForXVector.from_pretrained(WAVLM_MODEL).to(device).eval()
    vectors = []
    with torch.inference_mode():
        for start in range(0, len(windows), 32):
            batch = windows[start:start + 32]
            segments = []
            for window in batch:
                begin = max(0, int(round((float(window["start"]) - offset) * rate)))
                end = min(len(audio), int(round((float(window["end"]) - offset) * rate)))
                segments.append(audio[begin:end])
            inputs = extractor(segments, sampling_rate=rate, return_tensors="pt", padding=True)
            inputs = {key: value.to(device) for key, value in inputs.items()}
            embeddings = model(**inputs).embeddings.detach().cpu().numpy()
            vectors.extend(embeddings)
    return np.stack(vectors)


def extract_embeddings(backend: str, audio: np.ndarray, rate: int, windows: Sequence[Mapping[str, Any]], offset: float, *, variant: str = "char", device: str = "cpu") -> np.ndarray:
    if backend == "anime":
        return _extract_anime(audio, rate, windows, offset, variant, device)
    if backend == "wavlm":
        return _extract_wavlm(audio, rate, windows, offset, device)
    raise ValueError("unknown backend: %s" % backend)


def load_fragments(project: Path, start: float, end: float) -> List[Dict[str, Any]]:
    path = project / "asr.json"
    if not path.exists():
        return []
    data = json.loads(path.read_text(encoding="utf-8"))
    fragments = []
    for index, fragment in enumerate(data.get("fragments") or [], 1):
        if float(fragment["end"]) <= start or float(fragment["start"]) >= end:
            continue
        fragments.append({
            "from": index,
            "to": index,
            "start": float(fragment["start"]),
            "end": float(fragment["end"]),
            "text": fragment.get("text", ""),
        })
    return fragments


def analyze(
    project: Path,
    *,
    audio_path: Optional[Path] = None,
    start: Optional[float] = None,
    end: Optional[float] = None,
    backend: str = "auto",
    variant: str = "char",
    device: str = "auto",
    similarity: Optional[float] = None,
    smoothing: Optional[int] = None,
    window: float = DEFAULT_WINDOW,
    hop: float = DEFAULT_HOP,
    energy_db: float = DEFAULT_ENERGY_DB,
    active_ratio: float = DEFAULT_ACTIVE_RATIO,
    windows_only: bool = False,
) -> Dict[str, Any]:
    project = Path(project)
    audio_path = Path(audio_path) if audio_path else project / "audio.wav"
    audio, rate, begin, finish = read_wav(str(audio_path), start, end)
    windows = plan_windows(audio, rate, begin, window=window, hop=hop, energy_db=energy_db, active_ratio=active_ratio)
    if not windows:
        raise ValueError("no active speech windows found")
    if backend == "auto":
        try:
            import anime_speaker_embedding  # noqa: F401
            backend = "anime"
        except ImportError:
            backend = "wavlm"
    if device in (None, "auto"):
        try:
            import torch
            device = "cuda" if torch.cuda.is_available() else "cpu"
        except ImportError:
            device = "cpu"
    if similarity is None:
        similarity = DEFAULT_SIMILARITY.get(variant if backend == "anime" else "wavlm", 0.22)
    if smoothing is None:
        smoothing = DEFAULT_SMOOTH.get(variant if backend == "anime" else "wavlm", 5)
    vectors = normalize_rows(extract_embeddings(backend, audio, rate, windows, begin, variant=variant, device=device))
    matrix = vectors @ vectors.T
    raw_labels = agglomerate(matrix, 1.0 - float(similarity))
    labels = relabel_by_time(smooth_labels(raw_labels, int(smoothing)))
    centroids, window_similarity, window_margin = cluster_scores(vectors, labels)
    clusters = []
    for cluster in sorted(set(int(value) for value in labels)):
        members = np.where(labels == cluster)[0]
        clusters.append({
            "id": int(cluster),
            "speaker": "S%d" % cluster,
            "windows": int(len(members)),
            "meanSimilarity": round(float(np.mean(window_similarity[members])), 3),
            "meanMargin": round(float(np.mean(window_margin[members])), 3),
        })
    turns = build_turns(windows, labels, window_similarity, window_margin)
    fragments = [] if windows_only else assign_fragments(load_fragments(project, begin, finish), windows, labels, window_similarity, window_margin)
    for turn in turns:
        covering = [f for f in fragments if float(f["start"]) >= float(turn["start"]) - 0.05 and float(f["end"]) <= float(turn["end"]) + 0.05]
        turn["firstFragment"] = covering[0]["from"] if covering else None
        turn["lastFragment"] = covering[-1]["to"] if covering else None
    return {
        "version": VERSION,
        "experimental": True,
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "audio": {"file": audio_path.name, "range": [round(begin, 3), round(finish, 3)], "rate": rate},
        "engine": {
            "backend": backend,
            "variant": variant if backend == "anime" else None,
            "model": ANIME_MODEL if backend == "anime" and variant == "char" else ANIME_VA_MODEL if backend == "anime" else WAVLM_MODEL,
            "device": device,
            "similarityThreshold": round(float(similarity), 3),
            "smoothingWindows": int(smoothing),
            "windowSeconds": float(window),
            "hopSeconds": float(hop),
        },
        "notes": NOTES,
        "clusters": clusters,
        "turns": turns,
        "fragments": fragments,
    }


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Build an optional anonymous speaker sidecar (speakers.json).")
    parser.add_argument("--project", required=True, help="Project directory containing audio.wav and asr.json")
    parser.add_argument("--audio", help="Override audio.wav path")
    parser.add_argument("--start", type=float, help="Analyze only from this absolute second")
    parser.add_argument("--end", type=float, help="Analyze only until this absolute second")
    parser.add_argument("--backend", choices=["auto", "anime", "wavlm"], default="auto")
    parser.add_argument("--variant", choices=["char", "va"], default="char", help="Anime backend variant: char or va")
    parser.add_argument("--device", default="auto", help="torch device: auto, cuda, or cpu (default auto)")
    parser.add_argument("--similarity", type=float, help="Cosine similarity threshold; lower groups more")
    parser.add_argument("--smoothing", type=int, help="Odd temporal mode-filter width in windows")
    parser.add_argument("--window", type=float, default=DEFAULT_WINDOW)
    parser.add_argument("--hop", type=float, default=DEFAULT_HOP)
    parser.add_argument("--out", help="Output JSON path (default <project>/speakers.json)")
    parser.add_argument("--windows-only", action="store_true", help="Skip ASR fragment assignment")
    args = parser.parse_args(argv)

    project = Path(args.project)
    audio_path = Path(args.audio) if args.audio else None
    result = analyze(
        project,
        audio_path=audio_path,
        start=args.start,
        end=args.end,
        backend=args.backend,
        variant=args.variant,
        device=args.device,
        similarity=args.similarity,
        smoothing=args.smoothing,
        window=args.window,
        hop=args.hop,
        windows_only=args.windows_only,
    )
    out = Path(args.out) if args.out else project / "speakers.json"
    out.write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({
        "ok": True,
        "out": str(out),
        "backend": result["engine"]["backend"],
        "windows": sum(cluster["windows"] for cluster in result["clusters"]),
        "clusters": len(result["clusters"]),
        "turns": len(result["turns"]),
        "fragments": len(result["fragments"]),
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print("speaker-sidecar error: %s" % exc, file=sys.stderr)
        raise SystemExit(1)
