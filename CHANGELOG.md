# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/). While the version is `0.y.z`, a minor release can include breaking changes.

## [Unreleased]

## [0.5.1] - 2026-12-10

### Removed

- The weekly `upstream-watch` workflow, its `scripts/upstream-watch.sh` and its test. The pin is still declared in `compat/codehygiene.json`, and moving it is done by hand following the README: check out the new commit, rebuild the manifest, run `npm run parity` and update the pin file, the README and `package.json`. Nothing in the published package changes, because neither the workflow nor the script was ever shipped in it.

## [0.5.0] - 2026-12-09

### Added

- Support for the behavioral pack of codehygiene 0.8.0, on by default. It is a second model loaded from the install folder (`codehygiene/wsp.mjs`, imported as a module, and `codehygiene/behavioral.wsp`, read as data) only when both files are listed in `manifest.sha256` and match their hash. Otherwise it stays off with `pack_unpinned` and the main analysis continues.
- A `pack` key in `config.json` (schema `version` stays `1`) with values `behavioral` (the default when absent) and `off`, editable via `/hygiene set pack off` and the menu entry `Behavioral pack: behavioral`. A value this version does not understand leaves the pack `off` and is recorded once per session as `bad_config` with the key `pack`. The menu remains the only writer of `config.json`.
- Recognition of the pack's three heads (`mutable_scope_entanglement`, `non_monotonic_loop_and_cursor_mutation` and `phase_interleaved_monolith`), with unknown heads reaching the log and notes as `other`. In `on` mode a note carries at most one finding of the pack and only next to a finding of the main model (omitted pack findings are counted as `pack_cap`), so a note is never the pack alone. In `fix` mode the three kinds are never reported because they describe whole functions rather than lines, and they are counted as `excluded` (each has a fixed recipe text in the package, though no note in `fix` carries them).
- Pack timing and safety limits: the pack runs in the worker after the main model, which answers first in its own message, with its own 1000 ms budget and never pushing an analysis past its 3 s deadline. It does not run above 200 KB or when less than 700 ms of the analysis budget is left, and a pack that misses its budget, fails or throws leaves the findings of the main model in place.
- Log fields for the pack: analysis records carry `pack` (`ok`, `off`, `budget`, `timeout`, `error`, `unpinned` or `too_large`) and `pack_squiggles`, and the `session` record carries `pack`, `pack_source` and `pack_install` (`ok` or `pack_unpinned`).
- Five additional file extensions: `.mts`, `.cts`, `.hh`, `.hxx` and `.bash`.

### Changed

- The expected codehygiene commit is now `c14c3cd9b120af89f417ba24e91aae960806cedc` (`c14c3cd`, codehygiene 0.8.0) instead of `d56e737afef4f2362c45794e073599de86492a9b` (0.7.0). Upstream now includes a `LICENSE` file in its repository under the MIT License (`Copyright (c) 2026 Brian Bell`).
- `manifest.sha256` now pins four files instead of two: `codehygiene/engine.js` (`2eba794af1c144fc6db8b6fc10d2951f5cd0f158beb85f028f6eb4835969d139`), `codehygiene/weights.npz` (`a8f3b893b3da85ccfa86e5988f6f0ace7b2c2f77c21f37a4d55759f180d6686e`), `codehygiene/wsp.mjs` (`c49595a9462b466be2d9b21719a5876a0336b98364e138934f7c54895c8902c1`) and `codehygiene/behavioral.wsp` (`f8e40adf1e13ab04089e895737b65ea3254cd601bb07ae13649096587cdd7969`). An install made from the 0.4.0 instructions keeps working, but its two-line manifest no longer pins the pack, so the pack stays off with `pack_unpinned` until the manifest is rebuilt.
- Up to two worker threads now run analyses instead of one. An analysis goes to a free worker, the second worker is created only when the first one is busy, and with both busy the next analysis waits inside the one holding fewer jobs. A second thread costs about 42 MB of memory. Measured through the worker with two files at the 200 KB cap at once, each now takes 1.5 s instead of 2.6 s and 3.8 s (where the second could miss the 3 s limit). The 3 s limit, 200 KB cap, two accepted analyses and eight waiting do not change, and `worker_restart` still applies to an analysis that waited inside a worker behind one that ran out of time.
- Updated timings and pack-noise figures in the README: in-process warm averages of five runs are 66 ms (main), 32 ms (pack) and 95 ms (both) at 10 KB, 328, 140 and 462 ms at 50 KB, 653, 256 and 920 ms at 100 KB, and 1302, 509 and 1821 ms at 200 KB (model load: 49 ms main, 9 ms pack). On the real install, one analysis of `src/index.js` takes 301 ms without the pack and 511 ms with it. On this package's own 17 source and test files at threshold 0.55 the main model reported 24 findings and the pack 245 (243 `phase_interleaved_monolith`), and on `src/index.js` alone the pack reported 260 findings. It was calibrated on the Python standard library with no precision measurement on JavaScript or TypeScript.
- `npm run parity` now compares both the main model and the pack, finding by finding, against the Python command line with and without `--pack behavioral`. On the pinned commit it compared 147 findings of the main model and 423 of the pack with 0 differences, with widest probability gaps of 4.4e-5 (main model) and 4.2e-5 (pack). It reports the widest gap of each model and per-head counts, and exits with code 2 when a head never fired. It remains outside `npm test`.

### Fixed

- A late error from a worker that was already ended can no longer become an uncaught exception of the host process, and that behaviour is now covered by a test.

## [0.4.0] - 2026-11-28

### Changed

- **The default mode is now `on` instead of `shadow`, so an installation that never picked a mode starts showing a note after each edit.** The analysis was already running, but only the log saw it. Nothing changes for anyone who set a mode in `config.json`, in the old `mode` file or with `PI_CODE_HYGIENE_MODE`, and writing `"mode": "shadow"` restores the old behaviour of measuring only. A value this version does not understand in a file still leaves the mode at `off` instead of starting analyses, and an unusable environment variable still leaves the file, or the default, in charge.
- The note is shorter: one line saying the observations are heuristic and may be wrong, then the findings. The closing line that called them optional is gone, because the first line already says what they are and the note is appended as its own block, so nothing has to mark where it ends. It reads like this:

  ```text
  [code-hygiene] Heuristic readability observations (may be wrong, info only):
    line 9: deep_nesting (0.92)
    line 5: dense_line (0.89)
  ```

- The analysis runs in a worker thread against the JavaScript scorer upstream ships, instead of starting `python -I -B <codehygiene> <file> --json --no-update-check --threshold <value>`. It imports `engine.js` from the same install folder, unpacks `weights.npz` once per worker and answers each analysis from it. There is no interpreter, no numpy and no venv: an install is a checkout at the pinned commit plus a manifest. The round trip measures 25 ms to 235 ms including the first one, and a synthetic file at the 200 KB cap takes about 2 s. `npm run parity` compares the JavaScript scorer with the Python command line of the same upstream checkout, finding by finding, and the worst gap it has found in a probability is 4.4e-5. That gap is the reference's own rounding to four decimals, which also sets the limit of what the script can detect.
- **An existing installation has to rebuild `manifest.sha256` before anything is analysed again**: the new check requires `codehygiene/engine.js` and `codehygiene/weights.npz`, and an older manifest is reported as `manifest_invalid`, so every edit is skipped until it is regenerated with the two lines the README prints. The extension, the README and `/hygiene` say which file is missing.
- The manifest pins two files, `codehygiene/engine.js` and `codehygiene/weights.npz`, instead of five, and the extension names the half that is missing: `engine_missing`, `weights_missing`, `manifest_missing`, `manifest_invalid` or `pin_mismatch`. The `Installation` screen in `/hygiene` lists the folder, the engine and the weights and says what a missing piece means, and its check runs a real analysis through the same analyzer the edits use, reporting the score and how many findings it got.
- Every analysis record and every `session` record carries `engine`, `js` for the worker thread, so a log that spans this change can still tell which implementation produced a result.
- A missed deadline, an aborted session and a failure of the worker or the scorer end the worker and are recorded as `timeout`, `aborted`, `worker_error` or `worker_restart`; a later edit starts a new worker, and `worker_restart` is what a queued analysis gets when a different one ran out of time. The log no longer has `bad_json` or `truncated`: there is no JSON to parse and no output buffer to overflow. Nothing caps the answer any more either: the 200 KB input limit bounds what the scorer can return, and the scorer reports one line per finding at most.
- The time limits do not move: 3 s per analysis, counting the wait for a turn, and at most two analyses accepted at once with eight waiting. The two now share one worker and run one after another, because the scorer is synchronous.
- A note now carries two findings by default instead of three. Three findings inside one note crowd it, and with the analyser reporting many per file the note is a sample either way. `maxFindings` still goes up to three in `config.json` and `/hygiene`. The default `rounds` stays at two: with one, `fix` loses its re-check.
- The README gives the measured cost of an analysis instead of one figure: median 0.66 s and 95th percentile 2.0 s over more than 1200 analyses in this installation, growing with file size, plus the ten analyses in the same period that ended at the 3 s limit without a result. Those numbers were taken on 0.5.0 and 0.5.1, almost all on 0.5.1, and 0.7.0 is about twice as slow on files that carry findings, which the entry below describes.
- The expected codehygiene commit is now `d56e737` (0.7.0) instead of `b97871b` (0.5.1). Upstream recompiled the model (8.20 KiB of ternary weights instead of 14.85), added a target-grid projection, fixed UTF-8 output when it is piped or redirected on Windows, and replaced its kind set: `poor_naming`, `noisy_comment`, `swallowed_error` and `special_casing` are gone, `repetitive_structure` and `comment_echo` are new. An installation made from the previous instructions keeps working and stops matching the hashes this README prints until it is rebuilt at the new commit, which now also lists `grid_target.py` in the manifest.
- The extension recognises the two new kinds, so they reach the log and the notes by name instead of as `other`. On this package's own 14 source and test files at threshold 0.55 the reported diagnostics went from 102 before this change to 24 after it: volume, not accuracy, because nothing here labels the findings.
- The cost of an analysis moved with it. On this machine a 23 KB file with twelve findings takes about 1.0 s instead of 0.5 s, and a 12 KB file with nothing to report stays where it was, about 0.45 s. The 3 s limit therefore sits closer than the published figures suggest for files that carry findings.

### Removed

- `PI_CODE_HYGIENE_PYTHON` for the extension, the `venv` the package used to expect, and the `pi.exec` call, along with the reason they existed. Nothing about a mode changes: `shadow`, `on`, `fix` and `off` behave as they did, and the settings in `config.json` are the same keys with the same ranges.

### Fixed

- A file whose path contains `*`, `?` or `[` is analyzed now. It used to be skipped because the command line read the path as a glob pattern. The analyzer reads the text of the file, so the skip had nothing left to protect.
- The dialog timeout of `/hygiene` belongs to the command instance instead of the module, so a second command registered in the same process no longer changes the timeout of the first.

## [0.3.1] - 2026-11-19

### Changed

- The `/hygiene` menu draws its own list in the terminal: the entry under the cursor shows what it does on that same line, the rest show nothing, and escape closes the menu or goes back, so the row that said `Exit` is gone. The value in use sits next to the setting it belongs to, and the status line is wrapped to the width instead of left to the host.
- Where there is no cursor to draw (an RPC client), the same entries are a plain list with the description on every line and one last row to close it, because such a client may have no other way out.
- The app said nothing when the host answered with something that was not in the menu; now it says so and stays open, and a host that only answers nonsense closes the menu instead of looping.

## [0.3.0] - 2026-11-18

### Added

- `/hygiene`, a command with a menu and an argument form: status, mode, threshold and note limits, a check of the installation, a summary of the log, and reset. It shows the version in memory next to the one on disk and says `STALE` when a restart is missing. Values are picked from lists, cancelling writes nothing, and reset and the install check ask first. It uses the dialog methods that also work in RPC, and it writes to the log instead of standard output when there is no UI.
- `config.json` in the install folder, with `mode`, `threshold`, `maxFindings` and `rounds`. It is validated key by key, read on every edit, and written atomically with a retry; an unreadable file is kept as `config.json.bad` first. A value that is not understood falls back to its own default and is recorded once per session as `bad_config`.
- Every log record now carries `v`, the version of the extension that wrote it, and each session starts with a `session` record: version in memory and on disk, `stale`, the mode that applies and where it came from, the threshold, the note limits and the moment the module was loaded. It is written even in `off` mode. A second copy of the extension loaded in the same process no longer registers a second set of hooks: the newest activation wins and the older one goes quiet, with a `duplicate_load` record.

### Changed
- The plain `mode` file of earlier versions is still read as the last source before the default, but nothing writes it any more; `config.json` is what the menu and the command write. Precedence is per key, and the mode keeps the behaviour it had: a file with a value this version does not know still leaves the mode at `off`, and an unusable `PI_CODE_HYGIENE_MODE` still leaves the file or the default in charge.
- The first save through the menu or the command copies the legacy mode into `config.json`, so the file becomes the only source from then on and a later edit of the old file no longer changes anything.
- The threshold passed to codehygiene, the number of findings per note and the rounds of `fix` come from the configuration instead of being constants. The thresholds `fix` applies per finding kind are still constants.
- The README says that updating a packaged extension needs a restart of Pi: `/reload` clears Pi's own cache, but the module URL is the same and Node returns the copy it already evaluated.

## [0.2.1] - 2026-11-18

### Changed

- The expected codehygiene commit is now `b97871b` (0.5.1) instead of `0221af7` (0.5.0). Upstream repaired false positives for Go, so the notes are quieter on code the previous pin used to flag. The files are the same, but `weights.npz` and `__init__.py` changed, so an installation made from the previous instructions keeps working and no longer matches the hashes this README prints until it is rebuilt at the new commit. The 0.2.0 tarball documented the old pin; this one documents the new one.
- A mode value is read without regard to surrounding space or capital letters, so `Fix` works, and an empty value counts as unset. A value this version does not know is never used and never overrides the other setting: a valid one applies, and when neither is valid the mode is `off` if a mode file exists and `shadow` if it does not. The wrong value is written once per session to the log as `bad_mode`, so a silent stop leaves a trace, and the environment value is the one named when both are wrong.
- The README says plainly that `fix` mode is experimental: its findings are checked, its effect on an agent is not measured.

## [0.2.0] - 2026-11-18

### Added

- A `fix` mode. It reports up to three findings in the code the agent wrote during the run, with a recipe for each, in two rounds per file: a note, then a final pass if the next edit touches a flagged line. It adds one fixed rule to the system prompt, only in this mode.
- A weekly GitHub Actions workflow that opens an issue when codehygiene's `main` moves past the commit pinned in `compat/codehygiene.json`. It uses no third-party code beyond a commit-pinned `actions/checkout`, writes nothing but issues, and copies no upstream text into the issue.
- Log fields to compare modes: findings in the edit, findings shown, why others were left out, the round, whether an edit was a re-check, and, against the previous analysis of the same file, how many were resolved, persisted or new.

## [0.1.0] - 2026-11-17

First release.

### Added

- A Pi extension that runs [codehygiene](https://github.com/brianbell-x/codehygiene) after every successful `edit` or `write` of a supported file.
- Three modes: `shadow` (the default; records timings and counts and leaves the tool result alone), `on` (appends a short note with up to three findings) and `off`.
- A pinned install checked against a manifest of file hashes, run without a shell and without network access.
- A log of counts, timings and a salted hash of each path, with no code, paths or finding text.
- Limits: two analyses at once and eight waiting, 3 s per file including the wait, 200 KB per file.

[0.5.1]: https://github.com/Yivas/pi-code-hygiene/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/Yivas/pi-code-hygiene/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/Yivas/pi-code-hygiene/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/Yivas/pi-code-hygiene/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/Yivas/pi-code-hygiene/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/Yivas/pi-code-hygiene/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/Yivas/pi-code-hygiene/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/Yivas/pi-code-hygiene/releases/tag/v0.1.0
