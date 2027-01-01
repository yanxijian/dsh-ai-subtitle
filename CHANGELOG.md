# Changelog

All notable changes to dsh-ai-subtitle are documented here. Entries are grouped by
release; the "Decisions" section records why something is the way it is, because
the reasoning is the part that does not survive in the code.

## [Unreleased]

## [0.6.0] - 2027-01-02

### Added

- Audio clip audition for human review: audit suggestions, subtitle editor rows and the preview list have a `▶ 试听` button that plays the corresponding original audio. `/audio/clip` slices the project's PCM16 `audio.wav` directly (with byte-range support and 0.8 s padding), or falls back to extracting a 16 kHz clip from the original media through runtime ffmpeg when the project audio was deleted. A shared player offers native controls, 0.75×/1× speed and looping.
- The transcribe card now exposes the three post-transcription switches:
  automatic cleanup, strong isolation (extra removal of isolated short
  responses), and advisory speaker-change screening. All default to on and are
  sent explicitly by the panel. The options stay collapsed by default behind a
  right-aligned toggle on the same row as Start transcription.
- Restored the removed runtime, installer, API, storage, client-lifecycle,
  review, resume and worker-checkpoint regression suites with synthetic
  fixtures, and added them back to the CI test job.
- Conservative post-ASR cleanup: rollback-only overlap merging, short
  non-speech/hallucination cleanup, and advisory speaker-change candidates.
  Cleanup details are stored in `asr.json.diagnostics.cleanup`; the
  transcription tool exposes `autoCleanup`, `strongIsolation` and
  `speakerCheck` switches.
- Recognition audit now selects suspicious spans across the whole program by
  estimated missing-caption seconds instead of taking the first N entries, and
  collapses overlapping candidates from the same audio region. `maxSuspects`
  is configurable up to 60; an explicit increase also refreshes an existing
  smaller audit.
- Overview generation can reuse a previous overview as candidate spellings
  while re-checking the current transcript. Proofreading adds a full-program
  proper-name quick reference with an explicit no-insertion rule.
- Tests for overlap merging, hallucination rules, speaker-change screening,
  audit selection/application, cue splitting, overview and prompt assembly.
- Experimental optional speaker sidecar (`speaker_sidecar.py`) that extracts
  window embeddings, clusters anonymous voices, smooths the sequence, and
  writes a read-only `speakers.json` with turns, fragment vote shares and
  mixed/low-confidence hints. The anime-domain backend requires the optional
  `requirements-speaker.txt`; WavLM can use the existing transformers stack.
  It does not assign character names or alter subtitles.
- The quality report now reads an optional `speakers.json` sidecar and adds
  `speaker_mix` hints for cues that span anonymous clusters or contain mixed
  fragment votes. The panel also shows each quality item's detail line.
- The project toolbar gains an experimental "说话人" dialog that lists anonymous
  clusters and turns and lets the user store manual names in `speakers.json`.
  Names are user notes only; no identity is inferred from audio.

### Changed

- Audit application now resolves overlapping suggestions by confidence and
  time, skips conflicting edits in both batch and single-item panel flows,
  is idempotent, trims captions quoted from neighbours, and absorbs
  time-overlapping near-duplicate fragments.
- Long-cue splitting prefers punctuation clauses and word boundaries, keeps
  leading punctuation, avoids punctuation-only cues, and no longer forces
  character-level cuts inside Latin tokens or numbers at high split counts.
- Quality hints now include adjacent-caption tail overlap and high-confidence
  speaker-change candidates, scoped to the cue that actually covers the
  reported fragment(s).

### Fixed

- Entering and leaving cue editing no longer leaves toolbar buttons with a
  thick bright border: mouse clicks clear hover/focus state while keyboard
  focus is preserved, base buttons reset `borderColor`/`fontWeight` explicitly,
  and the toolbar buttons have stable keys so `刷新` does not reuse `保存修改`'s
  component state.
- Audition no longer reflows the caption/audit lists while a clip is loading:
  every `▶ 试听` label keeps its width, only the clicked button is temporarily
  disabled, and the loading state lives in the fixed bottom player.
- The `/project/audio` delete route imported and now calls its `removeProjectAudio` helper instead of raising a ReferenceError.
- Panel, modal and sidebar scrollbars now derive their thumb colour from the
  current DSH text colour with a neutral fallback, use a transparent track and
  a thin rounded thumb, instead of the browser's fixed grey scrollbar.
- Sentence-final Chinese 呢 is treated as a question only in wh-questions and
  short tag questions, so ordinary statements such as "我还以为…呢" no longer
  keep a model-added question mark; `呢` questions such as "你在做什么呢" do.
- The subtitle-workbench main panel now owns a vertical scroll area instead of
  being clipped by the fixed-height host column. The "术语库" and "使用说明"
  actions moved from the footer into the top-right of the page header, so they
  stay reachable while the project list fills the page. The first-run hint now
  sits inside the runtime status card instead of a separate footer.
- The project-detail modal now leaves breathing room between its scrollable
  body and the vertical scrollbar.
- Speaker-change analysis is advisory: a failure now logs a warning instead of
  failing the whole transcription, and can be disabled independently.
- Recomputing audit suspects for a transcript with cleanup spans keeps those
  spans excluded from uncovered-speech checks.
- The panel reports skipped or empty audit applications instead of claiming
  success.

## [0.5.0] - 2026-12-29

### Added

- Recognition audit after transcription: the worker writes
  `asr.json.diagnostics.suspects` for low-text-density captions, long
  low-density pieces and energy-active gaps without captions. The new `audit`
  action re-listens each suspect in several overlapping windows, stores
  hypotheses in `recognition-audit.json`, asks the model to review them with
  the whole-program overview (`recognition-audit-review.json`), and can apply
  only high-confidence transcript fixes to raw `asr.json` before cues exist.
  Low-confidence items stay as candidates rather than silently rewriting speech.
  The panel now has an `AI识别复核` action and a confirmation section where
  each candidate can be edited and accepted or ignored; accepted items are
  written before translation while no cues exist yet.
- Whole-program overview before proofreading: the model reads the full
  transcript first and saves `overview.json` / `overview.md` (synopsis, people,
  works, terms, topics, tone and uncertain ASR spots), then every proofreading
  batch receives that context. It is generated automatically when proofreading
  is enabled without an overview, can be refreshed from the panel/tool, and
  very long transcripts are read in chunks and synthesized without truncation.
  `overview: false` on a proofreading call disables the context for controlled
  before/after comparisons. Unverified `tricky` guesses stay in the saved
  overview for human reference only and are never sent to the proofreading
  prompt; proofreading receives only the synopsis, people, works, terms, topics
  and tone.

### Fixed

- The package whitelist now includes python/audit.py, so recognition audit works
  from an installed build. The audit tool action passes the ASR model rather than
  the LLM route to the re-listen pass, and the merge tool action applies the
  same quiet-span trim as the panel.
- Proofreading now regenerates a whole-program overview whose transcript has changed
  (after audit corrections or a new transcription), and falls back to running
  without the overview when the summary call fails instead of aborting the job.
- Chinese lines ending in 呢 keep their question mark again.
- Merging two short cues no longer joins them with a full stop: the clauses are
  joined with a comma, because a subtitle line is read in one breath and the
  sentence ASR split should not be cut in half by a period.
- Audit application no longer treats a few hundredths of a second of VAD
  padding overlap as the whole adjacent caption: a replacement must cover at
  least half of the shorter span. This prevents accepting a gap/replacement
  from swallowing the preceding or following subtitle. `auditApplied` now
  accumulates instead of being overwritten by the latest accepted item.
- Audit confirmation shows the neighbouring captions and warns that low/medium
  confidence suggestions should not be accepted blindly; review suggestions are
  instructed not to repeat text already present in adjacent cues.
- Runtime installation now detects an existing per-user Python 3.12 and adopts
  a verified 64-bit interpreter through `overrides.python`, instead of running
  the official installer in place and silently upgrading that interpreter.
- Cancelling an installation now aborts child processes and stops later build
  stages. A per-root guard rejects duplicate installs and conflicting removals,
  path changes or migrations until the active install settles.
- Runtime migration rebases paths inside the old root, preserves registry
  entries for projects that did not move, and updates `pyvenv.cfg` so the moved
  venv can start again. Removing managed components can no longer delete files
  that belong to an external venv override.
- The quality report and smart split routes now import and call their
  implementations. Smart split resolves the configured model route, reports
  partial failures instead of claiming success, and rejects a reply whose
  pieces do not reconstruct the original text.
- Duplicate POST body reads that could stall merge, split, smart-split and
  audio-removal routes were removed.
- Coverage validation rejects a missing opening and out-of-range fragment
  indices. Minimum-duration padding no longer creates overlapping subtitle rows.
- Saving inline cue edits preserves `skip` flags and only writes explicit
  `start`/`end` times for cues whose timing was actually fixed. Nudging,
  splitting and merging mark their times fixed, and resetting times keeps skip.
- Automatic translation now requires one reply row per existing cue, keeps
  manual timing and skip flags, and no longer accepts a model reply that merges
  or splits cue ranges.
- The worker retries a failed CUDA transcription region once on CPU, fails the
  job on incomplete or empty transcription instead of reporting success, and
  uses a quieter-tail energy floor that handles dense speech with short gaps.
- Project edits now carry a cue revision: a stale save or import is rejected
  with `CUES_CHANGED`, automatic translation refuses a batch whose cues changed
  while the model was running, and smart split checks the revision before its
  final write. Concurrent batches of one translation job keep independent,
  valid snapshots.
- Project writes go through temp-file + fsync + rename with rotating backups.
  Cue imports are parsed and validated before replacing `cues.json`; route,
  hints, feedback, glossary, library, registry and state JSON use the same
  atomic writer.
- Moving the projects directory into its own subtree or into an ancestor is
  rejected before creating or moving anything.
- The panel guards project responses with generation tokens, prevents
  double-submit actions, keeps long-running jobs attached across transient
  poll failures, keeps the runtime-directory input as a draft until committed,
  and restores the saved per-project model route.
- The runtime installer follows a pinned recipe (Python 3.12.10, torch 2.11.0,
  transformers 5.27.1, numpy 2.5.5), selects CUDA only when `nvidia-smi`
  reports an NVIDIA GPU (or CPU via `DSH_SUBTITLE_TORCH`), verifies actual
  versions after installation and uses the alternate PyPI mirror on failure.
- Downloads now resume with validated HTTP Range requests, retry transient
  failures, enforce idle/overall timeouts and Content-Length/Content-Range
  completeness, and verify pinned size/SHA-256 before promoting a `.part`
  file. The cached Python installer is verified before it is executed.
- Installer output is line-buffered with bounded memory and written to a
  persistent `logs/install-*.log`; errors and `lastInstall` receipts include
  the log path, and torch dependency/download phases report clearer progress.
- Worker overlap cleanup now aligns normalized prefixes with the original
  text and never re-adds the full result when timestamped chunks existed but
  were filtered. Transcription checkpoints are written atomically after each
  piece; a matching retry resumes from the next piece (forcing CPU after a
  CUDA fallback), and the final `asr.json` is atomic. Reading PCM16 converts
  in blocks to avoid a second full-audio copy.
- `transcribe` reuses the newest unfinished checkpointed project for the same
  media path, so retrying a failed or cancelled long transcription resumes
  instead of starting over.
- Batch prompts now restate the exact expected row count and forbid merging
  even short adjacent fragments; proofreading mode also requires a Chinese
  column. This was validated against a real 26-minute two-speaker video where
  a weaker first prompt caused the model to merge subtitle rows.
- Terminal punctuation now strips model-added question marks from statements
  and fillers, normalizes Japanese half-width `?`/`!`, removes trailing full
  stops, and keeps question marks only for actual questions.
- Chinese tag questions such as “对吧？” and “是吧？” keep their question mark
  even when the Japanese line no longer ends in a question particle.

## [0.4.3] - 2026-12-06

### Added

- Named glossary sets. One default set applies to every project; custom sets are
  selected per project, and each set carries terms, background presets and ASR
  corrections. Terms and presets can be edited in place.

### Changed

- Corrections run before the model sees a batch, so a misheard name reaches the
  Chinese line in its corrected form.
- Short interjections stay on their own line instead of being merged into the
  next sentence.
- The panel stops polling while it is hidden and skips unchanged status updates.

### Fixed

- A short line that spans a long silent stretch is trimmed, so one word no longer
  stays on screen for half a minute.

### Decisions

- The unit tests were removed: their fixtures referenced a specific project, and
  the repository should not carry project vocabulary.

## [0.4.2] - 2026-12-06

### Fixed

- Long speech regions were cut into twenty-second pieces, and Whisper could
  collapse the tail of one into a single hallucinated line, dropping every
  utterance after it. Pieces are now at most twelve seconds, which keeps the
  decode stable; the two-second lead-in continues to supply context.

## [0.4.1] - 2026-12-06

### Fixed

- Export notices printed two absolute paths, which widened the panel and shifted
  the layout when the message appeared. They now show file names only, and the
  notice row keeps its height so a new message cannot move the page.

## [0.4.0] - 2026-12-06

### Added

- A shared glossary library for names, terms and background presets, merged into every
  project at translation time with project entries taking precedence.
- A quality report that lists empty, very short or very long lines, kana inside Chinese,
  odd length ratios and near-simultaneous duplicates.
- "Tidy" (merge short lines, split long ones) and "Smart split" (the model re-segments a
  long passage by meaning and speaker turns).
- Export next to the video: same file name, and an existing subtitle is renamed with the
  Windows `(1)`, `(2)` suffix first.
- Deleting a project's extracted audio, keeping the transcript and subtitles.
- An optional concurrent translation mode. It is off by default; when enabled the model
  calls run in parallel while writes stay in batch order.

### Changed

- Transcription uses sentence timestamps and re-reads two seconds before each region, which
  fixes the repeated-question loops and the dialogue that was skipped mid-conversation.
- Merging short lines no longer folds repeated speech, and both languages get punctuation
  at the joint when it is needed.
- The translation prompt asks for spoken, subtitle-style Chinese and gives short examples;
  names follow the glossary even when the kana differ.

### Fixed

- A `<skip>` marker written in the Chinese column leaked into the subtitle as text.
- Concurrent writes could leave a gap in the cue file; the writer now applies batches in order.

### Decisions

- Word-level timestamps are not enabled: the current transformers pipeline cannot emit them
  for this model, and switching the ASR backend is a separate change.
- Concurrency stays opt-in because providers may rate-limit aggressive parallel requests.

## [0.3.3] - 2026-12-05

### Fixed

- Translation no longer dies on a model that wraps its answer in prose or a numbered list:
  the reply is salvaged down to the rows before validation, and a reply with no rows reports
  the model plus the first 200 characters instead of a bare "no cue lines were returned".
- The project dialog shows that failure inline under the translation buttons; the panel notice
  sits behind the modal, which made a failed batch look like a click that did nothing.

### Decisions

- Salvage before validation, not instead of it: coverage, ordering and glossary checks still
  reject a reply that is merely close.

## [0.3.2] - 2026-12-05

### Fixed

- The panel's HTTP routes now require the Host's connection admission
  (`ctx.connection.requestRejection`): same-origin requests from the DSH page carry the
  auth cookie, while another program, or a page on another origin, is refused before it
  can reach a route that changes files. Compositions without the service fall back to
  refusing cross-site and foreign-origin requests.

### Decisions

- The guard defers to the Host instead of inventing a token: DSH already owns browser
  authentication, and a second credential would only add a place to leak it.

## [0.3.1] - 2026-12-03

### Added

- A Usage guide in the panel (footer button, full workflow and caveats) and a Getting
  started section in all four READMEs.

## [0.3.0] - 2026-12-02

### Added

- A guided project flow in the panel: a stepper (transcribe → translate → export), translation
  progress on every project row, and Start / Continue / Export actions that follow the state.
- Automatic translation through the DSH model service: one batch, every remaining batch as a
  background job, or a re-translation steered by feedback. The provider and model choice is
  stored per project in `translate.json`, so the next run reuses it.
- Feedback notes (`feedback.json`): per-cue and per-batch comments that join the next
  translation prompt for that batch.
- Project hints (`hints.json`): background tags and a free-form note injected into every
  translation prompt, so names, programs and tone travel with the project.
- Glossary panel: list entries, paste CSV or import from a path or an http(s) URL, export CSV.
- `glossary.json` with `terms` (required Chinese rendering), `corrections` (deterministic
  rewrites for misheard names) and `strict`, plus `subtitle_glossary` `show`/`export`/`import`.
- Japanese proofreading: an optional pass that corrects ASR errors (homophones, dropped words,
  broken sentences) before translating, and reports how many lines changed.
- Cue deletion in the editor: the line is marked as a skip range instead of leaving a hole, so
  coverage stays contiguous and the line disappears from the SRT.
- Projects folder: defaults to `Documents\DshSubtitle\projects`, can be changed (with optional
  migration of the existing projects) and opened in the file manager from the panel.
- Recent media in the file picker: collapsed by default and seeded from existing projects, so
  the first open already lists previously used videos.
- SRT export uses the video's filename, so the subtitle sits next to the media.
- Finished jobs can be deleted individually or cleared in one action.
- `subtitle_review`: `translate` (one batch, `all`, or `proofread`) and `feedback` actions
  alongside `status` / `next` / `apply` / `report`; `apply` remains for manual text.

### Changed

- Every user-facing diagnostic is Chinese: coverage errors, batch validation, worker progress
  and API errors.
- Buttons share three heights (32 / 30 / 26 px) instead of ad-hoc padding.

### Fixed

- A batch write no longer requires full-file coverage; only export enforces it. A 349-fragment
  project can now be translated batch by batch, which previously failed after the first batch.
- `scripts/check-client.mjs` fails when `client.js` changes without a new `BUILD` tag, so the
  version shown in the panel always identifies the code that is running.

### Decisions

- Model calls go through the host `ctx.llm` service instead of a user-supplied API key or a
  copy-paste loop: DSH already owns the credentials, and the panel should not ask for them.
- "Remove a line" is expressed as a skip range, not as a hole: coverage stays checkable and
  export stays strict about a complete file.
- Hints and the glossary live in the project rather than in global settings, because they
  describe one video rather than the whole tool.
- Coverage validation takes a `requireFull` flag so incremental writes and export share one
  algorithm instead of two subtly different checks.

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

[Unreleased]: https://github.com/yanxijian/dsh-ai-subtitle/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/yanxijian/dsh-ai-subtitle/releases/tag/v0.6.0
[0.5.0]: https://github.com/yanxijian/dsh-ai-subtitle/releases/tag/v0.5.0
[0.4.3]: https://github.com/yanxijian/dsh-ai-subtitle/releases/tag/v0.4.3
[0.4.2]: https://github.com/yanxijian/dsh-ai-subtitle/releases/tag/v0.4.2
[0.4.1]: https://github.com/yanxijian/dsh-ai-subtitle/releases/tag/v0.4.1
[0.4.0]: https://github.com/yanxijian/dsh-ai-subtitle/releases/tag/v0.4.0
[0.3.3]: https://github.com/yanxijian/dsh-ai-subtitle/releases/tag/v0.3.3
[0.3.2]: https://github.com/yanxijian/dsh-ai-subtitle/releases/tag/v0.3.2
[0.3.1]: https://github.com/yanxijian/dsh-ai-subtitle/releases/tag/v0.3.1
[0.3.0]: https://github.com/yanxijian/dsh-ai-subtitle/releases/tag/v0.3.0
[0.2.0]: https://github.com/yanxijian/dsh-ai-subtitle/releases/tag/v0.2.0
[0.1.0]: https://github.com/yanxijian/dsh-ai-subtitle/releases/tag/v0.1.0
