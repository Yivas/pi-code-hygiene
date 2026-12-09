# Security Policy

## Supported versions

| Version | Supported |
|-|-|
| 0.5.x | Yes |

Fixes go into the latest 0.5.x release. Older versions do not get fixes.

## Scope

`pi-code-hygiene` is a local Pi extension. After a successful `edit` or `write` it reads the edited file and scores its text in a worker thread, using up to four files from an install folder you create under `PI_CODE_HYGIENE_HOME` (default `%LOCALAPPDATA%\pi-hygiene`):

- `src/codehygiene/engine.js`, the JavaScript scorer. It is imported as a module, so it runs with the permissions of the Pi process.
- `src/codehygiene/weights.npz`, the model that scorer reads. It is data.
- With the behavioral pack active, a second executable file, `src/codehygiene/wsp.mjs`, is imported as a module from the install folder (so it also runs with the permissions of the Pi process), and `src/codehygiene/behavioral.wsp` is read as data.

Nothing is started as an interpreter or a child process, there is no shell, and the extension makes no network request: the weights are read with `fs`, not through the `fetch`-based loader the engine also ships. It writes one log file in that folder with counts, timings, the version of the extension, the engine that produced the result and a salted hash of each path; it stores no code, no paths and no text from findings. The same folder holds `config.json` with the settings (`mode`, `threshold`, `maxFindings`, `rounds`, `pack`), and `config.json.bad`, a copy of a settings file that could not be parsed, taken right before it is replaced.

What it trusts and what it does not protect against:

- `engine.js` and `weights.npz` are hashed against `manifest.sha256` before the first analysis of a process, and no analysis runs while a hash does not match or a file is missing. `src/codehygiene/wsp.mjs` and `src/codehygiene/behavioral.wsp` are hashed against `manifest.sha256` before the first pack run, and the pack stays off with `pack_unpinned` while a hash does not match or a file is missing. Anyone who can write to that folder can also rewrite the manifest, so the hash detects accidental changes, not a user or a process that can write there. A file that passes the hash is still third-party code and runs with your permissions.
- The worker thread is not a sandbox. It is a thread of the same process, so the scorer it loads could read files, use the network or end the process if it were written to do so. What the thread isolates is the analysis: the scorer is synchronous, and a run that misses its 3 s deadline is ended with `worker.terminate()` instead of holding the extension. Do not read the worker as a security boundary.
- `config.json` is input, not code: it cannot point the extension at another install folder or another file, and it has no way to add text to a tool result or to a prompt. A `threshold` or `rounds` value changes how much is reported, never what is executed.
- codehygiene is third-party software with model files (`weights.npz` and `behavioral.wsp`) that cannot be audited by reading them. This package neither bundles nor reviews those files.
- The salt that protects path hashes in the log has no extra access protection on Windows beyond the folder's permissions.
- A repository cannot make the extension run its own code: only the files of the install folder that `manifest.sha256` pins are loaded, at most four, and files from the project are read as text, passed to the scorer as text, and never written anywhere.

Reports about the following are in scope: running code from an unexpected location, loading a file whose hash does not match the manifest, writing outside the install folder, leaking code or paths into the log, a way for edited content to change what the extension executes, or a run that outlives its deadline. Findings or scores that you consider wrong are not security issues; open a regular issue.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: [report a vulnerability](https://github.com/Yivas/pi-code-hygiene/security/advisories/new). Do not open a public issue for it.

Include the version or commit, your Pi version and operating system, and a minimal reproduction. Remove credentials, session files, prompts, personal paths and unredacted logs. No response time, reward or CVE assignment is promised; the reports are read by one maintainer.
