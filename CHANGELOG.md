# Changelog

All notable changes to dsh-ai-subtitle are documented here. Entries are grouped by
release; the "Decisions" section records why something is the way it is, because
the reasoning is the part that does not survive in the code.

## [Unreleased]

### Added

- `subtitle_review`: a batch review workflow. `status` reports progress, `next` returns
  one batch as `from-to|jp|zh` lines, `apply` writes the returned lines back with
  contiguous-range, coverage and glossary validation, and `report` lists per-batch state
  with length and terminology outliers. Applying twice is idempotent and keeps a
  `cues.json.bak` copy.
- Skipped ranges: `from-to|<skip>` marks opening music or sound effects. The cue keeps
  covering its fragments, `buildRows` drops it from the SRT, and the editor shows it as
  "跳过".
- `glossary.json`: per-project `terms` (required Chinese rendering), `corrections`
  (deterministic Japanese rewrites for misheard names) and a `strict` mode.
- `subtitle_glossary`: `show`, `export` (CSV with `type,jp,zh,note`, UTF-8 BOM for Excel) and
  `import` from a file or an http(s) URL, merging by Japanese key so the glossary can
  live in a spreadsheet or an online document.
- Unit tests for the review and glossary modules, run by `npm test` and in CI.

## [0.2.0] - 2026-12-02

### Added

- Published to npm as `dsh-ai-subtitle`. The READMEs carry an npm badge and document
  `dsh plugin --profile <profile> add dsh-ai-subtitle` alongside the directory install.
- Package metadata for distribution: `repository`, `homepage`, `bugs`, `keywords`,
  `engines` (node and dsh) and an explicit `files` whitelist.

### Changed

- Renamed the package and the repository from `dsh-subtitle` to `dsh-ai-subtitle`: the
  former name is registered on npm by an unrelated project. The plugin row id, the client
  module id and the local API prefix (`/dsh-ai-subtitle/api`) follow the new name, so an
  existing installation must be removed and installed again.
- The four READMEs were rewritten for a consistent, repository-focused voice: unrelated
  comparisons were removed and the feature list now matches what the plugin ships.
- The default `README.md` is now Simplified Chinese; English moved to `README.en.md`, and
  the site card and GitHub About text follow that order.
- The tarball no longer ships `python/__pycache__` or the vendored checker: `files` lists
  `python/worker.py` and the user-facing scripts instead of whole directories.

## [0.1.0] - 2026-12-02

First public release. The repository was recreated from a private working tree, so
this is a single initial commit; the history below describes the work that led to
it, not a diff.

### Added

- Self-installing runtime under one directory: static ffmpeg/ffprobe, official
  CPython 3.12, a venv, PyTorch (CUDA 12.8) and transformers. Deleting the
  directory uninstalls everything.
- Download-source probe: ffmpeg, Python, PyPI and the model host are each measured
  (512 KB range request, timed after the first byte) and the fastest reachable
  candidate wins.
- Japanese ASR through `kotoba-tech/kotoba-whisper-v2.0`, with an energy VAD that
  cuts speech regions first and transcribes them one by one.
- Project model based on `cues.json`: a cue covers a fragment range, so editing
  text never touches the timeline.
- Studio panel registered as a left-nav page (`main` + `sidebar.panellist`), a
  settings section and a right-sidebar tab.
- Per-cue editing: split, merge with the next cue, ±0.1 s nudges on either edge,
  and a reset back to derived timing.
- Bilingual SRT export with coverage validation (UTF-8 BOM, CRLF).
- Job cancellation that kills the whole process tree, plus cancellation of every
  running job when the plugin unloads.
- In-app file browser with quick places and a remembered directory.

### Decisions

- **No `uv` and no GitHub dependency.** The original plan used `uv`; on the target
  network GitHub is unreachable, so the installer drives the official CPython
  installer and npm-mirror tarballs directly, and every fallback is a plain HTTPS
  download.
- **Source selection is measured, not hard-coded.** Domestic mirrors used to be
  tried first unconditionally. They are still the default, but a probe runs before
  every install and the global source is only taken when it is at least 1.5× faster
  — a hysteresis band, so the choice does not flap on a noisy network.
- **torch comes from the CUDA index with `--no-deps`.** Its dependencies come from
  the package mirror, but torch itself must not: pip happily prefers a newer CPU
  wheel and the GPU silently disappears.
- **Segment timestamps, not word timestamps.** `return_timestamps="word"` raises
  `IndexError` in the decoder's token-timestamp path with transformers 5.x and this
  vocab. Fixed 30-second chunking was also rejected: Whisper repeats whole
  sentences over silence, so an energy VAD decides the regions instead.
- **The cue file stores coverage, not time.** A cue is a fragment range; timing is
  derived by character share for split runs. The editor can pin explicit
  `start`/`end`, which the exporter honours, and "reset" drops them again.
- **Only the torch backend.** The faster-whisper/CTranslate2 path was never
  verified on this GPU and its readiness check disagreed with the installer, so it
  was removed rather than left half-supported.
- **Hover and press are React state, not CSS.** Inline styles survive the host's
  stylesheet and theme scoping; the only CSS left is what state cannot express
  (focus ring, disabled state, dialogs' animations).
- **The Host is a plain Node process.** `electron.dialog` is unavailable there, so
  the panel cannot open a native file dialog; a system dialog would have to come
  from a DSH-level seam. The in-app browser is the portable answer, and it also
  works when DSH is opened in a normal browser.
- **A button component must never call itself.** A batch replacement once turned
  the button helper into `return h(B, …)`, which recursed on every render and froze
  the whole page while looking like a performance problem. `scripts/check-client.mjs`
  now compares the bundle's top-level declarations against a snapshot before load.

### Fixed

- `resolveDefaultRoot` referenced `existsSync` without importing it, so a moved
  runtime silently fell back to the default directory.
- An aborted or failed download left a truncated archive in the cache.
- The project-root check accepted sibling directories sharing a prefix
  (`…\projects-old`).
- Cancelling during the Python installer step did not interrupt it.

[Unreleased]: https://github.com/yanxijian/dsh-ai-subtitle/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/yanxijian/dsh-ai-subtitle/releases/tag/v0.2.0
[0.1.0]: https://github.com/yanxijian/dsh-ai-subtitle/releases/tag/v0.1.0
