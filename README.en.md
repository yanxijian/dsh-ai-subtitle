# dsh-ai-subtitle

**English** · [简体中文](README.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

[![hygiene](https://github.com/yanxijian/dsh-ai-subtitle/actions/workflows/hygiene.yml/badge.svg)](https://github.com/yanxijian/dsh-ai-subtitle/actions/workflows/hygiene.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/dsh-ai-subtitle.svg)](https://www.npmjs.com/package/dsh-ai-subtitle)
[![Node](https://img.shields.io/badge/Node-22%2B-brightgreen.svg)](https://nodejs.org/)

<!-- translated-from: README.md sha256:c399e32c7af6 -->

A subtitle plugin for DeepSeek Harness (DSH) that turns Japanese video into bilingual
Japanese/Chinese SRT files. The plugin installs every runtime component it needs
(ffmpeg, CPython, PyTorch, transformers) into one directory; no preinstalled Python,
ffmpeg or model is required.

```
video/audio ──ffmpeg──▶ 16 kHz wav ──energy VAD + Whisper──▶ asr.json (one entry per utterance, with start and end)
            ──segmentation──▶ cues.json (fragment ranges, editable) ──coverage check──▶ subtitles.srt
```

## Features

- **Self-contained runtime**: static ffmpeg and ffprobe, CPython 3.12, a virtual
  environment, PyTorch (CUDA 12.8) and transformers, all inside one directory. Deleting
  that directory uninstalls everything.
- **Measured download sources**: ffmpeg, Python, PyPI and the model host are probed once
  per install. A global source is used only when it is at least 1.5× faster; otherwise
  the domestic mirror is kept.
- **Japanese ASR**: kotoba-whisper-v2.0 with energy-VAD segmentation. CUDA falls back to
  CPU when unavailable, and the log records why. After transcription, evidence-backed
  rollback repeats are merged and isolated short hallucinations can be removed; details
  are written to `asr.json` → `diagnostics.cleanup`.
- **Background jobs**: progress, phase and a log tail. A running job can be cancelled,
  which terminates the whole process tree.
- **Projects**: pin, hide, and delete either the reference or the local files.
- **Cue editing**: edit the Japanese and Chinese text, split a cue, merge it with the
  next one, adjust either edge in 0.1 s steps, or restore derived timing.
- **SRT export**: UTF-8 BOM with CRLF line endings, validated against fragment coverage.
- **Automatic translation**: batches go to the model already configured in DSH, with the glossary and your notes; a manual paste path remains when no model is available.
- **Background and glossary**: project-level tags and a note join every translation prompt; the
  glossary imports and exports as CSV and rewrites misheard names deterministically.
- **Japanese proofreading**: an optional pass corrects ASR errors (homophones, dropped words,
  broken sentences) before translating and reports how many lines changed.
- **Whole-program overview**: optionally the model first reads the entire transcript and saves a synopsis, people, works, terms, topics, tone and uncertain ASR spots to `overview.json` / `overview.md`; every proofreading batch then uses that context. No Japanese knowledge is needed, and “AI overview” can also be run separately from the toolbar.
- **AI recognition audit**: low-density, long low-density and uncovered-speech spans are re-listened in several windows and reviewed by the model with the overview. The default 24 spans can be raised to 60 with `maxSuspects`; whole-program priority selection avoids auditing only the opening minutes, and overlapping suggestions are resolved by confidence and time.
- **Projects folder**: defaults to Documents, can be moved with the existing projects, and opens
  in the file manager from the panel.
- **Recent files**: the media picker expands into recent files and folders.
- **Line deletion**: deleting a cue marks it as skipped, so coverage and export stay valid.
- **File browser**: in-app picker with quick locations that remembers the last directory.
- **Cross-project glossary**: names, terms and background presets live in a shared library and merge into every project; project entries win.
- **Quality report**: lists empty, too short or too long lines, kana inside Chinese, odd length ratios, near-simultaneous duplicates, adjacent tail overlaps and strong speaker-change candidates. If the optional `speakers.json` sidecar exists, mixed anonymous-cluster fragments are flagged as `speaker_mix` with details.
- **Tidy and smart split**: "Tidy" merges short lines and splits long ones, preferring punctuation and word boundaries; "Smart split" asks the model to re-segment by meaning and speaker turns, using speaker-change candidates as hints.
- **Speaker hints (experimental)**: an optional, read-only sidecar (`python/speaker_sidecar.py`) clusters anonymous voices into `speakers.json`; the panel can show clusters/turns and store manual names. It never assigns identities automatically or changes subtitles.
- **Export next to the video**: same name as the video; an existing subtitle is renamed to `(1)`, `(2)` first.
- **Save disk space**: delete the project's `audio.wav` after transcription; transcript and subtitles stay.

Not implemented yet: ASS export with styling.

## Getting started

The panel has a **Usage** button at the bottom that opens the same walkthrough; for a
first run:

1. **Install the runtime** (once): ffmpeg, Python and PyTorch, about 3 GB. CUDA is used
   automatically when an NVIDIA GPU is present, otherwise CPU. Optionally download the
   Whisper model at the same time (about 1.6 GB).
2. **Transcribe**: pick a video or audio file and start. The task card shows progress and
   can be cancelled; the project appears in the list when done.
3. **Translate**: open the project, pick a model, then **Translate this batch** or
   **Translate all remaining**. Keep **AI reads the whole program, then proofreads the Japanese**
   checked (default): if no overview exists, the model reads the transcript first and then
   proofreads and translates each batch with its synopsis, people and names. **Concurrent
   translation** is off by default; turn it on for speed.
4. **Review**: **Edit cues** changes Japanese or Chinese text, splits and merges cues, nudges
   timing by 0.1 s and deletes lines you do not want; notes attached to a cue or a batch
   are re-applied with **Save notes and retranslate**.
5. **Export**: **Export subtitles** writes a `.srt` named after the video.

**Background and glossary** in the same dialog carries tags and a note into every
translation prompt — names, works and tone belong there. The glossary imports pasted CSV
and exports the same format. The toolbar’s **AI overview** button can generate or refresh
`overview.md` separately.

### Notes

- Windows only, DSH 0.2.1 or newer;
- transcription runs locally; translation sends only the selected subtitle text to the
  model service you chose in DSH;
- the plugin stores no API keys — DSH owns the credentials;
- projects default to `Documents\\DshSubtitle\\projects` and can be changed or opened from
  the panel;
- hour-long videos take a while to transcribe; transcribe first, then translate in batches;
- the panel API accepts only same-origin requests from the DSH page; another program calling
  it directly is refused;
- deleting a project offers "remove from list" or "delete the local files"; the second
  cannot be undone.

## Installation

```sh
dsh plugin --profile <profile> add dsh-ai-subtitle
```

Desktop users can also install it from **Plugins → Add plugin**. The plugin id is `dsh-ai-subtitle`;
after installation the "字幕工作台" entry appears in the left navigation.

To install from a local checkout:

```sh
dsh plugin --profile <profile> add link:/path/to/dsh-ai-subtitle
```

This repository is also a DSH bundle, declared by `dsh.bundle.patch` in `package.json` and
`cordis.patch.yml`.
## Panel

The panel is registered as a DSH main panel and a left-navigation entry, and also
provides a settings section and a right-sidebar tab. From top to bottom:

- **Status**: runtime directory, readiness, and one badge per component (green installed
  by this plugin, blue external path, amber missing). Clicking a badge reinstalls the
  component or points it at an existing directory; components installed by this plugin
  carry `×` and can be removed individually.
- **Runtime** (collapsed by default): install and repair, optional model download,
  migration, and the download sources with their measured speed (re-probe on demand).
- **Transcribe**: media path with a **Browse** button, then start. The “post-transcription” switches control automatic cleanup, strong isolation (extra removal of isolated short responses) and advisory speaker-change screening; all default to on.
- **Tasks**: progress bar, phase, log tail, and a **Cancel** button while running.
- **Projects**: pin, show removed, change or open the projects folder, delete (reference only or with the local files). Opening
  a project shows a dialog for SRT export, `cues.json` import, cue editing and preview.
- **Speakers (experimental)**: the toolbar’s “Speakers” dialog reads `speakers.json`, shows anonymous clusters and turns, and lets you store manual names for that project only.

## Agent tools

| Tool | Purpose |
|---|---|
| `subtitle_status` | runtime directory, component state, recent jobs |
| `subtitle_install` | install or repair the runtime (`installDir`, `withModel`) |
| `subtitle_transcribe` | transcribe a video or audio file into `asr.json` |
| `subtitle_job` | job progress and result (`waitSeconds` blocks) |
| `subtitle_export` | build the bilingual SRT from `asr.json` and cue files (coverage validated) |
| `subtitle_review` | batch review: take a batch, apply the returned lines, validate coverage and glossary ([docs/REVIEW.md](docs/REVIEW.md)) |
| `subtitle_glossary` | glossary: show, export to CSV, import and merge from a file or an online URL |

## Data and routes

The panel reads a local JSON API under `/dsh-ai-subtitle/api/…`: `status`, `job`,
`job/cancel`, `projects`, `project`, `install`, `transcribe`, `pin`, `restore`, `delete`,
`import-cues`, `save-cues`, `export`, `fs/list`, `fs/places`, `fs/pick`, `runtime/probe`,
`runtime/remove`, `runtime/use-path`, `runtime/clear-path`, `runtime/migrate`, `debug`.
These routes listen on localhost only and bypass the DSH `/api` peer authentication, so
they are intended for local use.

## Runtime directory

The default is `%LOCALAPPDATA%\DshSubtitle`; another directory can be chosen at install
time.

```
<root>/
  bin/          ffmpeg.exe  ffprobe.exe
  python/       CPython 3.12 installed by the official installer
  venv/         virtual environment (torch, transformers)
  models/       Hugging Face cache (HF_HOME)
  projects/     one directory per transcription: audio.wav, asr.json, meta.json, cues.json, subtitles.srt
  cache/        download cache
  logs/         client.log (panel diagnostics)
  state.json    download sources, backend, CUDA probe, path overrides, last project
  registry.json project pin and hide state
  runtime.json  marker set by this plugin
```

All large dependencies live inside `<root>`, so deleting that directory uninstalls the
runtime. The plugin does not write the DSH profile and does not modify an existing Python
installation. A migration leaves a pointer to the new location at
`%LOCALAPPDATA%\DshSubtitle.location.json`.

## Command-line helpers

`scripts/` contains helpers that work outside DSH:

- `install-cli.js`: `node scripts/install-cli.js [root] [--with-model]` runs the installer;
- `build_srt.js`, `qa_cues.js`: export or check an SRT from `asr.json` and cue files;
- `split_fragments.py`: slice fragments into chunks for batch proofreading;
- `patch_cues.js`: deterministic edits driven by a `patch.json`, keeping project text out
  of the code;
- `check-client.mjs`: checks `client.js` syntax and compares its top-level declarations
  against a snapshot, so a removed declaration cannot silently break the panel.

## Limitations

- **Windows only**: the ffmpeg package and path handling assume Windows.
- **Segment timestamps**: `return_timestamps="word"` raises `IndexError` with
  transformers 5.x and this model, so each fragment has a start and end but no per-word
  timing.
- **Translation uses the configured model**: the plugin calls the DSH model service, so no extra
  API key is needed; a manual paste path remains when no model is available.
- **Cleanup is text/time only**: short-hallucination rules do not read audio confidence. The
  default strong-isolation mode adds C/D rules (a single short response with ≥3.0 s of
  non-candidate audio on both sides, or a short-response group with ≥3.0 s after it). Use
  `autoCleanup:false` to disable all cleanup or `strongIsolation:false` to keep only A/B;
  the panel switches and `--no-auto-cleanup` / `--no-strong-isolation` do the same.
- **Recognition audit is evidence, not truth**: re-listening can still be affected by music,
  laughter, character voices and window choice. Only high-confidence fixes are applied
  automatically; review medium-confidence replacements and insertions one by one.
- **Speaker hints are candidates**: MFCC/pitch/energy screening can miss or over-report; it
  only appears in the quality report and smart-split hints, never edits text. The optional
  sidecar is experimental and needs its own dependencies (`requirements-speaker.txt`).
- **Panel language**: the panel ships in Simplified Chinese only; the plugin entry title and
  description are translated (English and Chinese).
- The first install downloads about 3 GB (the CUDA build and the model) and needs a stable
  network.

## Development

`/plugins/<package>/client.js` is served with an immutable cache whose revision comes from
the file mtime and size, so after editing `client.js` the plugin must be reloaded
(`remove_bundle` + `install_bundle`, or a DSH restart); a browser refresh alone keeps the
old bundle. The `ui-…` tag in the panel header shows which build is running.

The roadmap is in [docs/PLAN.md](docs/PLAN.md).

Quality and proofreading guidance is in [docs/QA_GUIDELINES.md](docs/QA_GUIDELINES.md).

The cleanup/detection modules and the restored runtime, installer, API, storage and client
regression suites do not need a model or real project audio. Python:
`python -m unittest tests.test_audit tests.test_worker tests.test_overlap tests.test_hallucination tests.test_hallucination_strong tests.test_speaker tests.test_audit_selection tests.test_speaker_sidecar`.
Node:
`node --test tests/api.test.mjs tests/audit.test.mjs tests/client-lifecycle.test.mjs tests/client.test.mjs tests/cues.test.mjs tests/installer.test.mjs tests/overview.test.mjs tests/punct.test.mjs tests/resplit.test.mjs tests/resume.test.mjs tests/review.test.mjs tests/runtime.test.mjs tests/storage.test.mjs tests/test_audit_apply.mjs tests/test_cues.mjs tests/test_quality.mjs tests/test_resplit.mjs tests/test_overview.mjs tests/test_prompt.mjs tests/test_speakers.mjs`.

## License

MIT. Runtime components keep their own licenses: ffmpeg (npm-mirror static package or
gyan.dev), CPython (PSF), PyTorch (BSD-3), transformers (Apache-2.0). The default model
[`kotoba-tech/kotoba-whisper-v2.0`](https://huggingface.co/kotoba-tech/kotoba-whisper-v2.0)
is covered by its model card.
