# dsh-subtitle

**English** · [简体中文](README.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

[![hygiene](https://github.com/yanxijian/dsh-subtitle/actions/workflows/hygiene.yml/badge.svg)](https://github.com/yanxijian/dsh-subtitle/actions/workflows/hygiene.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node-22%2B-brightgreen.svg)](https://nodejs.org/)

<!-- translated-from: README.md sha256:fde2e5b592ac -->

A DeepSeek Harness plugin that turns **Japanese video into bilingual JP/zh
subtitles**, and installs every dependency it needs — no Python, no ffmpeg, no
model download by hand.

```
video/audio ──ffmpeg──▶ 16 kHz wav ──energy VAD + Whisper──▶ asr.json (one line per utterance)
            ──cues──▶ cues.json (fragment ranges, editable by hand) ──validate──▶ subtitles.srt
```

## What it does

| Capability | State |
|---|---|
| Self-installing runtime: static ffmpeg, CPython 3.12, venv, PyTorch (CUDA 12.8), transformers | ✅ |
| Download-source probe: domestic mirror and global source measured, global only when 1.5× faster | ✅ |
| Choose the runtime directory, move it later, delete a single component | ✅ |
| Japanese ASR (`kotoba-whisper-v2.0`, energy VAD regions, CUDA→CPU fallback) | ✅ |
| Background jobs: progress, log tail, **cancel** (kills the process tree) | ✅ |
| Projects: pin, hide, delete as reference or delete the files | ✅ |
| Cue editing: text, **split**, **merge with next**, ±0.1 s edges, reset timing | ✅ |
| Bilingual SRT export with fragment-coverage validation | ✅ |
| File browser for the media path (quick places, remembers the last folder) | ✅ |
| Glossary, automatic translation, ASS export | ⬜ not implemented |

## Install

This repository is a DSH bundle (`dsh.bundle.patch` in `package.json` plus
`cordis.patch.yml`).

- GUI: **Plugins → Add plugin**, pick this directory;
- Or from a DSH session: `plugin_manager` with `install_bundle`, `target` set to the
  absolute path of this directory.

The plugin id is `dsh-subtitle`; a "字幕工作台 / Subtitle studio" entry appears in the
left navigation.

## The panel

Registered on `main` + `sidebar.panellist` (the same seat the QQ bot uses), plus a
settings section and a right-sidebar tab. Top to bottom:

- **Status** — runtime directory, readiness, one badge per component (green = installed
  by this plugin, blue = external path, amber = missing). Click a badge to reinstall or
  point it at an existing directory; components installed here carry `×` to remove them.
- **Runtime** (collapsed by default) — install/repair, model download, migration, and
  the download sources with their measured speed (re-probe on demand).
- **Transcribe** — media path plus **Browse**, then start.
- **Tasks** — progress, phase, log tail, and a **Cancel** button while running.
- **Projects** — pin ★, show hidden, delete (reference only or with the files); opening a
  project shows a dialog with SRT export, `cues.json` import, cue editing and a preview.

## Data and routes

The panel reads a local JSON API under `/dsh-subtitle/api/…`: `status`, `job`,
`job/cancel`, `projects`, `project`, `install`, `transcribe`, `pin`, `restore`, `delete`,
`import-cues`, `save-cues`, `export`, `fs/list`, `fs/places`, `fs/pick`,
`runtime/probe`, `runtime/remove`, `runtime/use-path`, `runtime/clear-path`,
`runtime/migrate`, `debug`. These are plain HTTP routes on localhost, outside the `/api`
peer authentication — **local use only**.

> The client bundle graph is composed when DSH starts and `/plugins/<package>/client.js`
> is served `immutable` (revision from file mtime/size). After editing `client.js`,
> reload the plugin (`remove_bundle` + `install_bundle`) or restart DSH; a browser refresh
> alone keeps the old bundle. The `ui-…` build tag in the panel header shows what is
> running.

## Agent tools

| Tool | Purpose |
|---|---|
| `subtitle_status` | runtime directory, component readiness, recent jobs |
| `subtitle_install` | install or repair the runtime (`installDir`, `withModel`) |
| `subtitle_transcribe` | transcribe a video/audio file into `asr.json` |
| `subtitle_job` | poll a job, optionally blocking (`waitSeconds`) |
| `subtitle_export` | build the bilingual SRT from `asr.json` + cue files |

## Runtime directory

Default `%LOCALAPPDATA%\DshSubtitle`; any directory can be chosen at install time.

```
<root>/
  bin/          ffmpeg.exe  ffprobe.exe
  python/       CPython 3.12 from the official installer
  venv/         virtual environment (torch, transformers)
  models/       Hugging Face cache (HF_HOME)
  projects/     one directory per transcription: audio.wav, asr.json, meta.json, cues.json, subtitles.srt
  cache/        download cache
  logs/         client.log (panel diagnostics)
  state.json    download sources, backend, CUDA probe, path overrides, last project
  registry.json project pin/hide state
  runtime.json  "installed by this plugin" marker
```

Everything large lives inside `<root>`, so deleting it uninstalls the runtime. The
plugin does not write the DSH profile and does not touch an existing Python
installation. A migration leaves a pointer at
`%LOCALAPPDATA%\DshSubtitle.location.json`.

## Command-line helpers

`scripts/` works outside DSH:

- `install-cli.js` — `node scripts/install-cli.js [root] [--with-model]` runs the installer;
- `build_srt.js` / `qa_cues.js` — export or check an SRT from `asr.json` + cue files;
- `split_fragments.py` — slice fragments into chunks for batch proofreading;
- `patch_cues.js` — deterministic deletions/edits driven by a `patch.json`, keeping
  project text out of the code;
- `check-client.mjs` — syntax plus a top-level declaration snapshot for `client.js`
  (a deleted declaration blanks the panel).

## Limitations

- **Windows only** — the ffmpeg package and path handling assume Windows.
- **Segment timestamps** — `return_timestamps="word"` raises `IndexError` with
  transformers 5.x and this model, so a cue has start/end but no per-word timing.
- **No automatic translation or glossary** — the Chinese side is proofread by a model in
  the session and written back to `cues.json`.
- The first install downloads roughly 3 GB (CUDA build plus model).

## License

MIT. Runtime components keep their own licenses: ffmpeg (npm-mirror static build or
gyan.dev), CPython (PSF), PyTorch (BSD-3), transformers (Apache-2.0). The default model
[`kotoba-tech/kotoba-whisper-v2.0`](https://huggingface.co/kotoba-tech/kotoba-whisper-v2.0)
is covered by its model card.
