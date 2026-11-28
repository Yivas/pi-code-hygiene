# Contributing

Thanks for helping improve `pi-code-hygiene`. Issues and pull requests are welcome. There is one maintainer and no response time is promised.

## Before opening an issue

- Search existing issues.
- Include the package version or commit, Pi version, Node.js version, operating system and a minimal reproduction.
- For a wrong or surprising finding, say which file kind it was (language, rough size) and what you expected. Paste the file only if it is yours to share.
- Remove credentials, session files, prompts, personal paths and unredacted logs.
- Report security vulnerabilities through [`SECURITY.md`](SECURITY.md), not a public issue.
- Findings and scores come from codehygiene, a separate project. A scoring problem belongs in [its issue tracker](https://github.com/brianbell-x/codehygiene/issues); an issue here is right when this extension ran it, filtered it or reported it wrongly.

## Pull requests

A pull request should:

- explain what changes for the user and why;
- include a test for any behavior change, written against the public extension (`tool_result` in, tool result and log out), with a stand-in for the analyzer (`test/helpers.js` injects one) so that tests need neither the scorer nor the network;
- keep the code and documentation in English;
- keep the extension's boundaries: it never marks an edit as failed, never asks the agent to continue, makes no network requests, fails silently, and writes no code, paths or finding text to its log;
- not add dependencies, telemetry or a second way to run codehygiene without a discussion first;
- pass `npm run check` and `npm test`;
- if the change touches how findings are read, or you move the pinned analyser commit, run `npm run parity`. It compares the JavaScript scorer with the Python command line of the upstream checkout it points at, finding by finding, and reports every difference it finds. It is not part of `npm test` because it needs the analyser's Python side: the package only ships the JavaScript one. To run it, point `PI_CODE_HYGIENE_HOME` at a folder that holds the checkout at the pinned commit and `PI_CODE_HYGIENE_PYTHON` at an interpreter with numpy. Exit code 0 means every case matched, 1 means something differed, and 2 means it could not compare because that side is missing.

Changes to the install layout, the modes or the log format also need a README update.

## Code of conduct

Participation follows [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
