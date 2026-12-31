# -*- coding: utf-8 -*-
"""Conservative speaker-change candidates from mono audio, using NumPy only.

This module is a *screening* helper for subtitle review.  It answers one
question: "does this caption, or this caption boundary, contain an acoustic
change that looks like a different speaker?"  It never edits text and never
assigns a definitive speaker identity.

Inputs
------
``fragments``
    Iterable of mappings with ``start`` / ``end`` (seconds) and ``text``.
    Inputs are only read, never modified.  Fragment indices in the output are
    1-based positions in the *input* sequence, so unsorted input still maps
    back to the caller's list.
``audio``
    Mono float array (converted to ``float32``; peak-normalised internally for
    analysis only, the caller's array is untouched).
``rate``
    Sample rate in Hz.

Output
------
A list of candidate dicts, ordered by ``changeAt``::

    {
        "from": 12,            # 1-based input index
        "to": 12,              # equal to "from" for scope "fragment"
        "start": 41.2,         # evidence span (fragment, or pair of fragments)
        "end": 49.8,
        "changeAt": 45.31,     # estimated change time in seconds
        "score": 0.87,         # 0..1 evidence strength
        "reason": "...",       # short human-readable evidence (Chinese)
        "scope": "fragment",   # or "boundary"
        "evidence": {...},     # numeric diagnostics for review UIs
    }

``scope == "boundary"`` compares two *time-adjacent* fragments (consecutive
after sorting; the gap must be within ``boundary_max_gap`` and the overlap
within ``boundary_max_overlap``).  ``changeAt`` is the midpoint of the gap or
overlap.  ``scope == "fragment"`` looks for a change point *inside* one
fragment; at most the single strongest change per fragment is reported, and
only when both sides around the cut contain enough voiced speech and the peak
stands out from the rest of the fragment's score curve.

Method
------
* Framing: 25 ms frames, 10 ms hop.  Per frame: RMS energy (dBFS, mean removed,
  peak-normalised), 32-band log-mel spectrum, MFCC c1..c12 (DCT-II of log-mel,
  c0 dropped), and F0 from the unbiased autocorrelation peak (60-400 Hz,
  parabolic interpolation).  A frame is voiced when the autocorrelation peak
  passes ``voicing_threshold`` and the frame is above ``abs_gate_db``.
* Speech activity: adaptive per-window energy gate (loud vs. noise percentile,
  with a fallback for windows without silence), plus a minimum voiced ratio.
  Both sides of a comparison need ``min_active_seconds`` active and
  ``min_voiced_seconds`` voiced frames.  This is what keeps music, noise and
  short back-channels from being reported.
* Distance between two windows: RMS of the per-coefficient standardized MFCC
  mean difference (pooled within-window standard deviation, floored by
  ``mfcc_std_floor``) plus the median-F0 difference in semitones.  Both are
  saturated by ``mfcc_full_scale`` / ``f0_full_scale`` and blended with
  ``mfcc_weight``.  A candidate needs a high blended score *and* a minimum
  MFCC distance; a small F0 shift must be backed by a stronger MFCC change.
* Inside a fragment: cuts are scanned with ``intra_cut_step`` in the middle
  region (``intra_edge_margin`` from both ends).  The left/right windows are
  anchored at the cut (``intra_window_seconds`` each, clipped to the fragment).
  The best cut must beat the strongest cut at least ``intra_prominence_radius``
  away by ``intra_prominence_margin`` and ``intra_prominence_ratio``; changes
  close to the fragment edges are left to boundary detection.

Tuning
------
All knobs live in :class:`SpeakerOptions`.  Pass an options instance or keyword
overrides to any public function, e.g.::

    detect_speaker_changes(fragments, audio, rate, min_score=0.70)

The defaults are deliberately conservative.  Calibrate them on material from
your own recording setup before trusting recall.

Limitations
-----------
* No speaker embedding or clustering: two speakers with similar pitch and
  vocal-tract colour, fast interruptions, and very short fragments can be
  missed.  Conversely a strong within-speaker stylistic shift (shouting,
  whispering, singing, character voice) can still produce a candidate.
* Pure-tone or sustained harmonic music can look "voiced"; percussive/noisy
  music usually fails the voiced/activity gates, but a melodic solo instrument
  is not reliably rejected.  Candidates are hints for review, not proof.
* Singing or speech over loud music, and heavy channel changes between
  fragments, are not modelled.
* Only the strongest change per fragment is reported; multiple changes inside
  one long fragment are not enumerated.
* F0 is only searched between 60 and 400 Hz and only where enough voiced
  speech exists; whispered speech yields no candidates.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, fields, replace
from typing import Any, Iterable, Mapping, Optional, Sequence

import numpy as np

__all__ = [
    "SpeakerOptions",
    "FrameFeatures",
    "WindowFeatures",
    "DEFAULT_OPTIONS",
    "mel_filterbank",
    "log_mel_spectrogram",
    "mfcc_spectrogram",
    "extract_frame_features",
    "summarize_window",
    "feature_distance",
    "detect_speaker_changes",
]


# ---------------------------------------------------------------------------
# Options
# ---------------------------------------------------------------------------


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


@dataclass(frozen=True)
class SpeakerOptions:
    """Every tunable used by the detector.  The defaults are conservative."""

    # --- frame analysis ---------------------------------------------------
    frame_ms: float = 25.0
    hop_ms: float = 10.0
    n_mels: int = 32
    n_mfcc: int = 12
    mel_fmin: float = 60.0
    mel_fmax: Optional[float] = None  # None -> rate / 2
    f0_min: float = 60.0
    f0_max: float = 400.0
    voicing_threshold: float = 0.45

    # --- speech activity gate (dBFS after peak normalisation) -------------
    abs_gate_db: float = -50.0
    energy_span_db: float = 12.0
    energy_margin_db: float = 6.0
    energy_margin_frac: float = 0.35
    energy_floor_db: float = 24.0

    # --- minimum speech on each side of a comparison ----------------------
    # Real-audio calibration: 0.65 s of voiced speech per side keeps expressive
    # single-speaker speech mostly out; shorter material is simply not judged.
    min_active_seconds: float = 0.65
    min_voiced_seconds: float = 0.65
    min_voiced_ratio: float = 0.30

    # --- distance between two windows -------------------------------------
    mfcc_std_floor: float = 1.5
    mfcc_full_scale: float = 1.5
    f0_full_scale: float = 10.0
    mfcc_weight: float = 0.65

    # --- decision thresholds ----------------------------------------------
    # Conservative defaults: a candidate needs a high blended score AND a clear
    # MFCC shift; a small F0 shift is only accepted together with a very strong
    # spectral-envelope change (and vice versa).
    min_score: float = 0.75
    min_mfcc_distance: float = 1.2
    min_f0_semitones: float = 4.0
    strong_mfcc_distance: float = 1.7

    # --- change point inside a fragment -----------------------------------
    intra_window_seconds: float = 1.25
    intra_edge_margin: float = 0.75
    intra_cut_step: float = 0.05
    intra_prominence_radius: float = 0.7
    intra_prominence_margin: float = 0.08
    intra_prominence_ratio: float = 1.2
    intra_min_seconds: float = 2.9

    # --- adjacent fragments ------------------------------------------------
    boundary_max_gap: float = 1.5
    boundary_max_overlap: float = 0.5

    # --- misc --------------------------------------------------------------
    ignore_empty_text: bool = True

    def __post_init__(self) -> None:
        _require(
            math.isfinite(self.frame_ms) and self.frame_ms > 0,
            "frame_ms must be a positive finite number",
        )
        _require(
            math.isfinite(self.hop_ms) and self.hop_ms > 0,
            "hop_ms must be a positive finite number",
        )
        _require(isinstance(self.n_mels, int) and self.n_mels >= 4, "n_mels must be >= 4")
        _require(
            isinstance(self.n_mfcc, int) and 1 <= self.n_mfcc < self.n_mels,
            "n_mfcc must satisfy 1 <= n_mfcc < n_mels",
        )
        _require(math.isfinite(self.mel_fmin) and self.mel_fmin >= 0, "mel_fmin must be >= 0")
        if self.mel_fmax is not None:
            _require(
                math.isfinite(self.mel_fmax) and self.mel_fmax > self.mel_fmin,
                "mel_fmax must be greater than mel_fmin (or None)",
            )
        _require(
            math.isfinite(self.f0_min) and self.f0_min > 0 and self.f0_min < self.f0_max,
            "f0_min must be positive and smaller than f0_max",
        )
        _require(
            math.isfinite(self.voicing_threshold) and 0 < self.voicing_threshold < 1,
            "voicing_threshold must be in (0, 1)",
        )
        _require(math.isfinite(self.abs_gate_db), "abs_gate_db must be finite")
        _require(self.energy_span_db > 0, "energy_span_db must be > 0")
        _require(self.energy_margin_db >= 0, "energy_margin_db must be >= 0")
        _require(0 <= self.energy_margin_frac <= 1, "energy_margin_frac must be in [0, 1]")
        _require(self.energy_floor_db > 0, "energy_floor_db must be > 0")
        _require(self.min_active_seconds >= 0, "min_active_seconds must be >= 0")
        _require(self.min_voiced_seconds >= 0, "min_voiced_seconds must be >= 0")
        _require(0 <= self.min_voiced_ratio <= 1, "min_voiced_ratio must be in [0, 1]")
        _require(self.mfcc_std_floor > 0, "mfcc_std_floor must be > 0")
        _require(self.mfcc_full_scale > 0, "mfcc_full_scale must be > 0")
        _require(self.f0_full_scale > 0, "f0_full_scale must be > 0")
        _require(0 <= self.mfcc_weight <= 1, "mfcc_weight must be in [0, 1]")
        _require(0 <= self.min_score <= 1, "min_score must be in [0, 1]")
        _require(self.min_mfcc_distance >= 0, "min_mfcc_distance must be >= 0")
        _require(self.min_f0_semitones >= 0, "min_f0_semitones must be >= 0")
        _require(self.strong_mfcc_distance >= 0, "strong_mfcc_distance must be >= 0")
        _require(self.intra_window_seconds > 0, "intra_window_seconds must be > 0")
        _require(self.intra_edge_margin >= 0, "intra_edge_margin must be >= 0")
        _require(self.intra_cut_step > 0, "intra_cut_step must be > 0")
        _require(self.intra_prominence_radius > 0, "intra_prominence_radius must be > 0")
        _require(self.intra_prominence_margin >= 0, "intra_prominence_margin must be >= 0")
        _require(self.intra_prominence_ratio >= 1, "intra_prominence_ratio must be >= 1")
        _require(self.intra_min_seconds > 0, "intra_min_seconds must be > 0")
        _require(self.boundary_max_gap >= 0, "boundary_max_gap must be >= 0")
        _require(self.boundary_max_overlap >= 0, "boundary_max_overlap must be >= 0")


DEFAULT_OPTIONS = SpeakerOptions()


def _as_options(options: Any) -> SpeakerOptions:
    if options is None:
        return DEFAULT_OPTIONS
    if isinstance(options, SpeakerOptions):
        return options
    if isinstance(options, Mapping):
        return SpeakerOptions(**dict(options))
    raise TypeError("options must be a SpeakerOptions instance, a mapping, or None")


def _resolve_options(options: Any = None, overrides: Optional[Mapping[str, Any]] = None) -> SpeakerOptions:
    base = _as_options(options)
    if not overrides:
        return base
    known = {field.name for field in fields(SpeakerOptions)}
    unknown = sorted(set(overrides) - known)
    if unknown:
        raise TypeError("unknown speaker option(s): " + ", ".join(unknown))
    return replace(base, **overrides)


# ---------------------------------------------------------------------------
# Feature containers
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class FrameFeatures:
    """Frame-level analysis of a whole recording.

    ``times`` holds frame-centre timestamps, ``energy_db`` is the mean-removed
    RMS energy in dBFS after peak normalisation, ``mfcc`` has shape
    ``(frames, n_mfcc)`` with coefficients c1..cN, ``f0`` is in Hz and 0 for
    unvoiced frames, and ``voiced`` is the per-frame voicing decision.
    """

    times: np.ndarray
    energy_db: np.ndarray
    mfcc: np.ndarray
    f0: np.ndarray
    voiced: np.ndarray
    rate: float
    hop_seconds: float
    frame_seconds: float


@dataclass(frozen=True)
class WindowFeatures:
    """Summary of the active/voiced frames inside one time window."""

    begin: float
    end: float
    mfcc_mean: np.ndarray
    mfcc_std: np.ndarray
    f0_median: float  # Hz, 0 when no voiced frame
    f0_spread: float  # inter-quartile range of log2(F0), in semitones
    active_seconds: float
    voiced_seconds: float
    frame_count: int


# ---------------------------------------------------------------------------
# Small numeric helpers
# ---------------------------------------------------------------------------


def _next_power_of_two(value: int) -> int:
    return 1 << (int(value) - 1).bit_length()


def _hann_periodic(length: int) -> np.ndarray:
    return np.hanning(length + 1)[:-1].astype(np.float32)


def _hz_to_mel(freq: Any) -> Any:
    return 2595.0 * np.log10(1.0 + np.asarray(freq, dtype=np.float64) / 700.0)


def _mel_to_hz(mel: Any) -> Any:
    return 700.0 * (10.0 ** (np.asarray(mel, dtype=np.float64) / 2595.0) - 1.0)


def _coerce_audio(audio: Any, rate: Any) -> tuple[np.ndarray, float]:
    try:
        rate_f = float(rate)
    except (TypeError, ValueError):
        raise ValueError("rate must be a positive number") from None
    if not math.isfinite(rate_f) or rate_f <= 0:
        raise ValueError("rate must be a positive number")
    array = np.asarray(audio)
    if array.ndim == 0:
        raise ValueError("audio must be a 1-D mono array")
    if array.ndim > 1:
        if 1 in array.shape:
            array = array.reshape(-1)
        else:
            raise ValueError("audio must be mono (1-D); got shape %r" % (array.shape,))
    if array.dtype.kind not in "biuf":
        raise ValueError("audio must be numeric")
    array = np.asarray(array, dtype=np.float32)
    if array.size and not np.isfinite(array).all():
        # A stray NaN/Inf sample must not poison every frame; replace with 0
        # on a private copy.
        array = np.nan_to_num(array, copy=True, nan=0.0, posinf=0.0, neginf=0.0)
    return array, rate_f


def _frame_geometry(rate: float, options: SpeakerOptions) -> tuple[int, int, int, int, int]:
    frame_len = int(round(rate * options.frame_ms / 1000.0))
    hop = max(1, int(round(rate * options.hop_ms / 1000.0)))
    _require(frame_len >= 16, "frame_ms is too short for this sample rate")
    _require(options.f0_max < rate / 2.0, "f0_max must be below the Nyquist frequency")
    lag_min = max(2, int(math.ceil(rate / options.f0_max)))
    lag_max = min(int(round(rate / options.f0_min)) + 1, frame_len - 2)
    _require(lag_max > lag_min + 1, "frame_ms is too short for the configured F0 range")
    n_fft = _next_power_of_two(frame_len + lag_max + 2)
    return frame_len, hop, n_fft, lag_min, lag_max


def _frame_count(length: int, frame_len: int, hop: int) -> int:
    if length <= 0:
        return 0
    if length <= frame_len:
        return 1
    return 1 + int(math.ceil((length - frame_len) / hop))


def _take_frames(signal: np.ndarray, start_frame: int, count: int, frame_len: int, hop: int) -> np.ndarray:
    """Copy ``count`` frames (first at ``start_frame * hop``) with zero padding."""
    frames = np.zeros((count, frame_len), dtype=np.float32)
    if count <= 0:
        return frames
    offsets = (start_frame + np.arange(count, dtype=np.int64)) * hop
    full_limit = signal.size - frame_len + 1
    first = int(offsets[0])
    full = 0
    if first < full_limit:
        full = min(count, (full_limit - 1 - first) // hop + 1)
        index = offsets[:full, None] + np.arange(frame_len, dtype=np.int64)[None, :]
        frames[:full] = signal[index]
    if full < count:
        offset = int(offsets[full])
        piece = signal[offset : offset + frame_len]
        frames[full, : piece.size] = piece
    return frames


def mel_filterbank(
    rate: float = 16000.0,
    n_mels: int = 32,
    n_fft: int = 512,
    fmin: float = 60.0,
    fmax: Optional[float] = None,
) -> np.ndarray:
    """Return a ``(n_mels, n_fft // 2 + 1)`` triangular mel filterbank."""
    rate = float(rate)
    n_fft = int(n_fft)
    n_mels = int(n_mels)
    _require(math.isfinite(rate) and rate > 0, "rate must be > 0")
    _require(n_fft >= 8, "n_fft must be >= 8")
    _require(n_mels >= 1, "n_mels must be >= 1")
    nyquist = rate / 2.0
    high = nyquist if fmax is None else float(fmax)
    high = min(high, nyquist)
    low = max(0.0, float(fmin))
    _require(low < high, "fmin must be below fmax (and below Nyquist)")
    mel_points = np.linspace(float(_hz_to_mel(low)), float(_hz_to_mel(high)), n_mels + 2)
    hz_points = _mel_to_hz(mel_points)
    freqs = np.fft.rfftfreq(n_fft, 1.0 / rate)
    bank = np.zeros((n_mels, freqs.size), dtype=np.float32)
    for index in range(n_mels):
        left, centre, right = hz_points[index], hz_points[index + 1], hz_points[index + 2]
        rising = (freqs - left) / max(centre - left, 1e-9)
        falling = (right - freqs) / max(right - centre, 1e-9)
        bank[index] = np.maximum(0.0, np.minimum(rising, falling)).astype(np.float32)
    return bank


def _dct_matrix(n_mels: int, n_mfcc: int) -> np.ndarray:
    """Orthonormal DCT-II rows for coefficients c1..cN (c0 is dropped)."""
    k = np.arange(1, n_mfcc + 1, dtype=np.float64)[:, None]
    n = np.arange(n_mels, dtype=np.float64)[None, :]
    matrix = np.cos(math.pi / n_mels * (n + 0.5) * k) * math.sqrt(2.0 / n_mels)
    return matrix.astype(np.float32)


# ---------------------------------------------------------------------------
# Frame-level features
# ---------------------------------------------------------------------------


def _log_mel_batch(
    frames: np.ndarray, window: np.ndarray, bank: np.ndarray, n_fft: int
) -> tuple[np.ndarray, np.ndarray]:
    spectrum = np.fft.rfft(frames * window[None, :], n=n_fft, axis=1)
    power = (spectrum.real * spectrum.real + spectrum.imag * spectrum.imag).astype(np.float32, copy=False)
    mel = power @ bank.T
    log_mel = np.log(mel + np.float32(1e-10)).astype(np.float32, copy=False)
    return log_mel, power


def _f0_batch(
    frames: np.ndarray,
    energy_db: np.ndarray,
    rate: float,
    frame_len: int,
    n_fft: int,
    lag_min: int,
    lag_max: int,
    options: SpeakerOptions,
) -> tuple[np.ndarray, np.ndarray]:
    """Autocorrelation F0 for raw (unwindowed, mean-removed) frames.

    The autocorrelation of a zero-padded frame is attenuated by
    ``(frame_len - lag) / frame_len``; dividing it out gives an unbiased
    normalised correlation whose peak height is comparable across low and high
    pitches.  Peaks at multiples of the true period follow; the smallest local
    peak within 90% of the strongest one is taken to avoid octave-down errors.
    """
    count = frames.shape[0]
    if count == 0:
        return np.zeros(0, dtype=np.float64), np.zeros(0, dtype=bool)
    spectrum = np.fft.rfft(frames, n=n_fft, axis=1)
    power = spectrum.real * spectrum.real + spectrum.imag * spectrum.imag
    ac = np.fft.irfft(power, n=n_fft, axis=1)[:, : lag_max + 2].astype(np.float64, copy=False)
    lags = np.arange(lag_max + 2, dtype=np.float64)
    correction = frame_len / np.maximum(frame_len - lags, 1.0)
    ac0 = ac[:, :1]
    acn = ac * correction[None, :] / np.maximum(ac0, 1e-20)

    mid = acn[:, lag_min : lag_max + 1]
    left = acn[:, lag_min - 1 : lag_max]
    right = acn[:, lag_min + 1 : lag_max + 2]
    is_peak = (mid > left) & (mid >= right) & np.isfinite(mid)
    peaks = np.where(is_peak, mid, -np.inf)
    max_peak = peaks.max(axis=1)
    has_peak = np.isfinite(max_peak)
    reference = np.where(has_peak, max_peak, 1.0)
    rows = np.arange(count)
    chosen = np.argmax(peaks >= 0.9 * reference[:, None], axis=1)
    peak_value = peaks[rows, chosen]
    lag = lag_min + chosen

    a = acn[rows, lag - 1]
    b = acn[rows, lag]
    c = acn[rows, lag + 1]
    denom = a - 2.0 * b + c
    safe_denom = np.where(denom < -1e-12, denom, -1.0)
    delta = np.where(denom < -1e-12, 0.5 * (a - c) / safe_denom, 0.0)
    delta = np.clip(delta, -0.5, 0.5)
    lag_refined = np.maximum(lag + delta, 1.0)
    f0 = rate / lag_refined
    voiced = has_peak & (peak_value >= options.voicing_threshold) & (energy_db >= options.abs_gate_db)
    f0 = np.where(voiced, f0, 0.0)
    return f0.astype(np.float64), voiced.astype(bool)


def _spectral_pass(
    signal: np.ndarray, rate: float, options: SpeakerOptions
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, int, int, int]:
    """Run framing, MFCC and F0 over the whole signal in bounded chunks."""
    frame_len, hop, n_fft, lag_min, lag_max = _frame_geometry(rate, options)
    n_frames = _frame_count(int(signal.size), frame_len, hop)
    hop_seconds = hop / rate
    if n_frames == 0:
        return (
            np.zeros((0, options.n_mels), dtype=np.float32),
            np.zeros(0, dtype=np.float64),
            np.zeros(0, dtype=np.float64),
            np.zeros(0, dtype=bool),
            frame_len,
            hop,
            n_frames,
        )
    peak = float(np.max(np.abs(signal))) if signal.size else 0.0
    window = _hann_periodic(frame_len)
    bank = mel_filterbank(rate, n_mels=options.n_mels, n_fft=n_fft, fmin=options.mel_fmin, fmax=options.mel_fmax)
    dct = _dct_matrix(options.n_mels, options.n_mfcc)

    log_mel = np.empty((n_frames, options.n_mels), dtype=np.float32)
    energy_db = np.empty(n_frames, dtype=np.float64)
    f0 = np.empty(n_frames, dtype=np.float64)
    voiced = np.empty(n_frames, dtype=bool)
    chunk = max(256, int(round(8.0 / max(hop_seconds, 1e-6))))
    for start in range(0, n_frames, chunk):
        count = min(chunk, n_frames - start)
        frames = _take_frames(signal, start, count, frame_len, hop)
        frames -= frames.mean(axis=1, keepdims=True)
        if peak > 0:
            frames /= np.float32(peak)
        energy = 10.0 * np.log10(np.mean(frames * frames, axis=1) + 1e-12)
        batch_log_mel, _ = _log_mel_batch(frames, window, bank, n_fft)
        batch_f0, batch_voiced = _f0_batch(frames, energy, rate, frame_len, n_fft, lag_min, lag_max, options)
        log_mel[start : start + count] = batch_log_mel
        energy_db[start : start + count] = energy
        f0[start : start + count] = batch_f0
        voiced[start : start + count] = batch_voiced
    return log_mel, energy_db, f0, voiced, frame_len, hop, n_frames


def _frames_to_features(
    signal: np.ndarray,
    rate: float,
    options: SpeakerOptions,
    log_mel: np.ndarray,
    energy_db: np.ndarray,
    f0: np.ndarray,
    voiced: np.ndarray,
    frame_len: int,
    hop: int,
    n_frames: int,
) -> FrameFeatures:
    dct = _dct_matrix(options.n_mels, options.n_mfcc)
    mfcc = (log_mel @ dct.T).astype(np.float32, copy=False) if n_frames else np.zeros((0, options.n_mfcc), dtype=np.float32)
    times = (np.arange(n_frames, dtype=np.float64) * hop + frame_len * 0.5) / rate
    return FrameFeatures(
        times=times,
        energy_db=np.asarray(energy_db, dtype=np.float64),
        mfcc=mfcc,
        f0=np.asarray(f0, dtype=np.float64),
        voiced=np.asarray(voiced, dtype=bool),
        rate=float(rate),
        hop_seconds=hop / rate,
        frame_seconds=frame_len / rate,
    )


def extract_frame_features(
    audio: Any,
    rate: float = 16000.0,
    options: Any = None,
    **overrides: Any,
) -> FrameFeatures:
    """Return :class:`FrameFeatures` for a mono signal (input is not modified)."""
    opts = _resolve_options(options, overrides)
    signal, rate_f = _coerce_audio(audio, rate)
    log_mel, energy_db, f0, voiced, frame_len, hop, n_frames = _spectral_pass(signal, rate_f, opts)
    return _frames_to_features(signal, rate_f, opts, log_mel, energy_db, f0, voiced, frame_len, hop, n_frames)


def log_mel_spectrogram(audio: Any, rate: float = 16000.0, options: Any = None, **overrides: Any) -> np.ndarray:
    """Return log-mel energies, shape ``(frames, n_mels)``, float32."""
    opts = _resolve_options(options, overrides)
    signal, rate_f = _coerce_audio(audio, rate)
    log_mel, _, _, _, _, _, _ = _spectral_pass(signal, rate_f, opts)
    return log_mel


def mfcc_spectrogram(audio: Any, rate: float = 16000.0, options: Any = None, **overrides: Any) -> np.ndarray:
    """Return MFCC c1..cN, shape ``(frames, n_mfcc)``, float32."""
    opts = _resolve_options(options, overrides)
    signal, rate_f = _coerce_audio(audio, rate)
    log_mel, _, _, _, _, _, n_frames = _spectral_pass(signal, rate_f, opts)
    if n_frames == 0:
        return np.zeros((0, opts.n_mfcc), dtype=np.float32)
    return (log_mel @ _dct_matrix(opts.n_mels, opts.n_mfcc).T).astype(np.float32, copy=False)


# ---------------------------------------------------------------------------
# Window summaries and distance
# ---------------------------------------------------------------------------


def _active_mask(energy_db: np.ndarray, options: SpeakerOptions) -> np.ndarray:
    """Adaptive energy gate for a single window.

    Silence at the bottom and speech/voice at the top give a wide dynamic
    range: require the frame to sit a margin above the noise floor.  Windows
    without such a range (continuous speech, steady tone) fall back to a level
    relative to the loud percentile, so they are not discarded wholesale.
    """
    energy = np.asarray(energy_db, dtype=np.float64)
    if energy.size == 0:
        return np.zeros(0, dtype=bool)
    loud = float(np.percentile(energy, 90))
    if not math.isfinite(loud) or loud < options.abs_gate_db:
        return np.zeros(energy.shape, dtype=bool)
    noise = float(np.percentile(energy, 10))
    span = loud - noise
    if span >= options.energy_span_db:
        threshold = noise + max(options.energy_margin_db, options.energy_margin_frac * span)
    else:
        threshold = loud - options.energy_floor_db
    threshold = max(threshold, options.abs_gate_db)
    return energy >= threshold


def summarize_window(
    features: FrameFeatures,
    begin: float,
    end: float,
    options: Any = None,
    **overrides: Any,
) -> Optional[WindowFeatures]:
    """Summarise voiced speech inside ``[begin, end]`` (seconds).

    Returns ``None`` when the window holds too little active or voiced speech
    (see ``min_active_seconds``, ``min_voiced_seconds``, ``min_voiced_ratio``)
    or no frames at all.  Frame selection uses frame-centre times.
    """
    if not isinstance(features, FrameFeatures):
        raise TypeError("features must be a FrameFeatures instance")
    opts = _resolve_options(options, overrides)
    begin_f = float(begin)
    end_f = float(end)
    if not (math.isfinite(begin_f) and math.isfinite(end_f)) or end_f < begin_f:
        return None
    times = features.times
    if times.size == 0:
        return None
    low = int(np.searchsorted(times, begin_f - 1e-6, side="left"))
    high = int(np.searchsorted(times, end_f + 1e-6, side="right"))
    if high <= low:
        return None
    energy = features.energy_db[low:high]
    active = _active_mask(energy, opts)
    if not active.any():
        return None
    hop = float(features.hop_seconds)
    active_seconds = float(np.count_nonzero(active)) * hop
    if active_seconds + 1e-9 < opts.min_active_seconds:
        return None
    voiced_mask = features.voiced[low:high] & active
    voiced_seconds = float(np.count_nonzero(voiced_mask)) * hop
    if voiced_seconds + 1e-9 < opts.min_voiced_seconds:
        return None
    if voiced_seconds + 1e-9 < opts.min_voiced_ratio * active_seconds:
        return None
    mfcc_active = features.mfcc[low:high][active].astype(np.float64, copy=False)
    mfcc_mean = mfcc_active.mean(axis=0)
    mfcc_std = mfcc_active.std(axis=0)
    f0 = features.f0[low:high][voiced_mask]
    f0 = f0[np.isfinite(f0) & (f0 > 0)]
    if f0.size == 0:
        return None
    log_f0 = np.log2(f0)
    f0_median = float(2.0 ** float(np.median(log_f0)))
    q75, q25 = np.percentile(log_f0, [75.0, 25.0])
    f0_spread = float(12.0 * (q75 - q25))
    return WindowFeatures(
        begin=begin_f,
        end=end_f,
        mfcc_mean=mfcc_mean,
        mfcc_std=mfcc_std,
        f0_median=f0_median,
        f0_spread=f0_spread,
        active_seconds=active_seconds,
        voiced_seconds=voiced_seconds,
        frame_count=int(high - low),
    )


def feature_distance(
    left: WindowFeatures,
    right: WindowFeatures,
    options: Any = None,
    **overrides: Any,
) -> dict[str, Any]:
    """Compare two :class:`WindowFeatures` summaries.

    Returns ``score`` in [0, 1] plus its components:

    * ``mfcc_distance``: RMS over coefficients of
      ``|mean_L - mean_R| / sqrt((var_L + var_R) / 2 + mfcc_std_floor**2)``.
    * ``f0_semitones``: ``|12 * log2(f0_R / f0_L)|`` (``None`` when either side
      has no F0).
    * ``mfcc_score`` / ``f0_score``: components saturated at
      ``mfcc_full_scale`` / ``f0_full_scale``.

    The blended score is ``mfcc_weight * mfcc_score + (1 - mfcc_weight) *
    f0_score``.  The caller still applies the decision gates
    (``min_score``, ``min_mfcc_distance``, ``min_f0_semitones`` /
    ``strong_mfcc_distance``), e.g. via :func:`detect_speaker_changes`.
    """
    if not isinstance(left, WindowFeatures) or not isinstance(right, WindowFeatures):
        raise TypeError("left and right must be WindowFeatures instances")
    opts = _resolve_options(options, overrides)
    mean_left = np.asarray(left.mfcc_mean, dtype=np.float64)
    mean_right = np.asarray(right.mfcc_mean, dtype=np.float64)
    std_left = np.asarray(left.mfcc_std, dtype=np.float64)
    std_right = np.asarray(right.mfcc_std, dtype=np.float64)
    if mean_left.shape != mean_right.shape or mean_left.shape != std_left.shape or mean_left.shape != std_right.shape:
        raise ValueError("left and right window features must have matching MFCC shapes")
    if mean_left.ndim != 1 or mean_left.size == 0:
        raise ValueError("window features must contain at least one MFCC coefficient")
    if not (
        np.isfinite(mean_left).all()
        and np.isfinite(mean_right).all()
        and np.isfinite(std_left).all()
        and np.isfinite(std_right).all()
    ):
        raise ValueError("window MFCC statistics must be finite")
    pooled_var = 0.5 * (std_left * std_left + std_right * std_right)
    effect = np.abs(mean_left - mean_right) / np.sqrt(pooled_var + opts.mfcc_std_floor * opts.mfcc_std_floor)
    mfcc_distance = float(np.sqrt(np.mean(effect * effect)))

    f0_left = float(left.f0_median)
    f0_right = float(right.f0_median)
    if math.isfinite(f0_left) and math.isfinite(f0_right) and f0_left > 0 and f0_right > 0:
        f0_semitones: Optional[float] = float(abs(12.0 * math.log2(f0_right / f0_left)))
    else:
        f0_semitones = None

    mfcc_score = min(1.0, mfcc_distance / opts.mfcc_full_scale)
    f0_score = 0.0 if f0_semitones is None else min(1.0, f0_semitones / opts.f0_full_scale)
    score = opts.mfcc_weight * mfcc_score + (1.0 - opts.mfcc_weight) * f0_score
    score = max(0.0, min(1.0, float(score)))
    return {
        "score": score,
        "mfcc_distance": mfcc_distance,
        "mfcc_score": float(mfcc_score),
        "f0_semitones": f0_semitones,
        "f0_score": float(f0_score),
    }


def _is_significant(distance: Mapping[str, Any], options: SpeakerOptions) -> bool:
    if distance["score"] < options.min_score:
        return False
    if distance["mfcc_distance"] < options.min_mfcc_distance:
        return False
    f0_semitones = distance["f0_semitones"]
    if f0_semitones is None:
        return distance["mfcc_distance"] >= options.strong_mfcc_distance
    if f0_semitones >= options.min_f0_semitones:
        return True
    return distance["mfcc_distance"] >= options.strong_mfcc_distance


# ---------------------------------------------------------------------------
# Detector internals
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class _Fragment:
    index: int  # 1-based input index
    start: float
    end: float
    ignored: bool


def _prepare_fragments(fragments: Iterable[Mapping[str, Any]], options: SpeakerOptions) -> list[_Fragment]:
    entries: list[_Fragment] = []
    if fragments is None:
        return entries
    try:
        items = list(fragments)
    except TypeError:
        raise TypeError("fragments must be an iterable of mappings") from None
    for position, item in enumerate(items):
        if not isinstance(item, Mapping):
            raise TypeError("fragment %d is not a mapping" % (position + 1))
        try:
            start = float(item["start"])
            end = float(item["end"])
        except (KeyError, TypeError, ValueError):
            continue
        if not (math.isfinite(start) and math.isfinite(end)) or end <= start:
            continue
        text = item.get("text", "")
        text = "" if text is None else str(text)
        ignored = bool(options.ignore_empty_text and not text.strip())
        entries.append(_Fragment(index=position + 1, start=start, end=end, ignored=ignored))
    return entries


def _f0_phrase(distance: Mapping[str, Any]) -> str:
    f0 = distance["f0_semitones"]
    return "基频不可用" if f0 is None else "基频差 %.1f 半音" % f0


def _round(value: Optional[float], digits: int = 3) -> Optional[float]:
    return None if value is None else round(float(value), digits)


def _detect_intra(features: FrameFeatures, entry: _Fragment, options: SpeakerOptions) -> Optional[dict[str, Any]]:
    start, end = entry.start, entry.end
    duration = end - start
    minimum = max(
        options.intra_min_seconds,
        2.0 * options.intra_edge_margin + 2.0 * options.intra_prominence_radius,
    )
    if duration + 1e-9 < minimum:
        return None
    # The fragment as a whole must contain usable speech before scanning cuts.
    if summarize_window(features, start, end, options) is None:
        return None
    low = start + options.intra_edge_margin
    high = end - options.intra_edge_margin
    if high - low < options.intra_cut_step * 0.5:
        return None
    count = int(math.floor((high - low) / options.intra_cut_step + 1e-9)) + 1
    cuts = low + np.arange(count, dtype=np.float64) * options.intra_cut_step

    evaluated: list[tuple[float, dict[str, Any], WindowFeatures, WindowFeatures]] = []
    for cut in cuts:
        cut_f = float(cut)
        left = summarize_window(features, max(start, cut_f - options.intra_window_seconds), cut_f, options)
        if left is None:
            continue
        right = summarize_window(features, cut_f, min(end, cut_f + options.intra_window_seconds), options)
        if right is None:
            continue
        evaluated.append((cut_f, feature_distance(left, right, options), left, right))
    if not evaluated:
        return None

    scores = np.array([item[1]["score"] for item in evaluated], dtype=np.float64)
    best = int(np.argmax(scores))
    cut_best, distance, left, right = evaluated[best]
    peak = float(distance["score"])

    far = [
        item[1]["score"]
        for item in evaluated
        if abs(item[0] - cut_best) >= options.intra_prominence_radius - 1e-9
    ]
    if far:
        contrast = float(max(far))
    else:
        # Too few cuts to measure contrast: fall back to the best *other* cut.
        others = [float(scores[i]) for i in range(len(evaluated)) if i != best]
        contrast = max(others) if others else peak
    if peak - contrast + 1e-12 < options.intra_prominence_margin:
        return None
    if peak + 1e-12 < options.intra_prominence_ratio * contrast:
        return None
    if not _is_significant(distance, options):
        return None

    change_at = min(max(cut_best, start), end)
    margin = peak - contrast
    mfcc = float(distance["mfcc_distance"])
    reason = (
        "片段内声学突变：MFCC 距离 %.2f、%s，切点 %.2fs（距片段起点 %.2fs），"
        "左右浊音 %.2fs/%.2fs，峰值对比 %.2f，评分 %.2f"
        % (
            mfcc,
            _f0_phrase(distance),
            change_at,
            change_at - start,
            left.voiced_seconds,
            right.voiced_seconds,
            margin,
            peak,
        )
    )
    return {
        "from": entry.index,
        "to": entry.index,
        "start": round(start, 3),
        "end": round(end, 3),
        "changeAt": round(change_at, 3),
        "score": round(peak, 3),
        "reason": reason,
        "scope": "fragment",
        "evidence": {
            "mfccDistance": round(mfcc, 4),
            "f0Semitones": _round(distance["f0_semitones"], 2),
            "leftVoicedSeconds": round(left.voiced_seconds, 3),
            "rightVoicedSeconds": round(right.voiced_seconds, 3),
            "contrast": round(contrast, 4),
            "prominence": round(margin, 4),
            "cutOffset": round(change_at - start, 3),
        },
    }


def _detect_boundary(
    features: FrameFeatures, previous: _Fragment, following: _Fragment, options: SpeakerOptions
) -> Optional[dict[str, Any]]:
    gap = following.start - previous.end
    if gap > options.boundary_max_gap + 1e-9:
        return None
    if gap < -options.boundary_max_overlap - 1e-9:
        return None
    left = summarize_window(features, previous.start, previous.end, options)
    if left is None:
        return None
    right = summarize_window(features, following.start, following.end, options)
    if right is None:
        return None
    distance = feature_distance(left, right, options)
    if not _is_significant(distance, options):
        return None

    change_at = 0.5 * (previous.end + following.start)
    change_at = min(max(change_at, min(previous.start, following.start)), max(previous.end, following.end))
    overlap = max(0.0, -gap)
    gap_phrase = "间隔 %.2fs" % gap if gap >= 0 else "重叠 %.2fs" % overlap
    mfcc = float(distance["mfcc_distance"])
    peak = float(distance["score"])
    reason = (
        "相邻片段声学差异显著（%s）：MFCC 距离 %.2f、%s，左右浊音 %.2fs/%.2fs，评分 %.2f"
        % (
            gap_phrase,
            mfcc,
            _f0_phrase(distance),
            left.voiced_seconds,
            right.voiced_seconds,
            peak,
        )
    )
    return {
        "from": previous.index,
        "to": following.index,
        "start": round(min(previous.start, following.start), 3),
        "end": round(max(previous.end, following.end), 3),
        "changeAt": round(change_at, 3),
        "score": round(peak, 3),
        "reason": reason,
        "scope": "boundary",
        "evidence": {
            "mfccDistance": round(mfcc, 4),
            "f0Semitones": _round(distance["f0_semitones"], 2),
            "leftVoicedSeconds": round(left.voiced_seconds, 3),
            "rightVoicedSeconds": round(right.voiced_seconds, 3),
            "gap": round(gap, 3),
        },
    }


# ---------------------------------------------------------------------------
# Public detector
# ---------------------------------------------------------------------------


def detect_speaker_changes(
    fragments: Sequence[Mapping[str, Any]],
    audio: Any,
    rate: float = 16000.0,
    options: Any = None,
    **overrides: Any,
) -> list[dict[str, Any]]:
    """Return conservative speaker-change candidates.

    Parameters
    ----------
    fragments:
        Captions with ``start`` / ``end`` in seconds and ``text``.  Never
        modified.  Invalid entries (missing/non-numeric times, ``end <= start``)
        are ignored.  With ``ignore_empty_text=True`` (default) fragments whose
        text is empty/whitespace are not candidates themselves, but they still
        count as time neighbours so two captions separated by one are not
        treated as adjacent.
    audio:
        Mono audio samples; any numeric array-like is converted to float32 on
        a private array.
    rate:
        Sample rate in Hz.
    options:
        Optional :class:`SpeakerOptions` instance or mapping of option values.
    **overrides:
        Option values replacing those in ``options``.  Unknown names raise
        ``TypeError``; invalid values raise ``ValueError``.

    Returns
    -------
    list of candidate dicts (see the module docstring for keys), sorted by
    ``changeAt``.  An empty list means "no clear acoustic change found" - it
    does not prove that a single speaker is talking.
    """
    opts = _resolve_options(options, overrides)
    signal, rate_f = _coerce_audio(audio, rate)
    entries = _prepare_fragments(fragments, opts)
    if not entries or signal.size == 0:
        return []
    active_entries = [entry for entry in entries if not entry.ignored]
    if not active_entries:
        return []

    features = extract_frame_features(signal, rate_f, opts)
    if features.times.size == 0:
        return []

    candidates: list[dict[str, Any]] = []

    # Adjacency is judged on the full time-sorted list; ignored (empty-text)
    # fragments still occupy time and therefore break adjacency.
    ordered = sorted(entries, key=lambda entry: (entry.start, entry.end, entry.index))
    for previous, following in zip(ordered, ordered[1:]):
        if previous.ignored or following.ignored:
            continue
        result = _detect_boundary(features, previous, following, opts)
        if result is not None:
            candidates.append(result)

    for entry in active_entries:
        result = _detect_intra(features, entry, opts)
        if result is not None:
            candidates.append(result)

    candidates.sort(key=lambda item: (item["changeAt"], item["from"], item["to"], item["scope"]))
    return candidates
