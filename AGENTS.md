# Repository rules

One of the Streamerz repositories: `streamerz` (the program), `streamerz-extension` (the browser part),
`streamerz-obs` (the OBS module), `streamerz-relay` and `streamerz-web`. The commit, pull request and writing
rules are the same in all of them.

- `main` is protected: branch, pull request, green `ci-ok`, merge commit. Never squash or rebase. Every merge
  releases by itself from the commit types (`type!:` major, `feat` minor, `fix` and `perf` patch), so nobody
  tags or uploads by hand.
- Turn the commit check on once per clone: `git config core.hooksPath .githooks`.
- Every bug fixed gets a test.
- Everything recovers by itself. For every change ask what happens when it drops halfway, never answers, is refused, crashes right there or starts before what it needs. A failure that passes is tried again with growing waits, one that needs a person says what to do, nothing gives up silently, every wait has an end, and nothing is done twice. Each way of failing gets a test. The full rules: `docs/RECOVERY.md` in `streamerz`.
- Commits: conventional commits, one line, max 72 characters: `type(scope)?: subject`. No body, no footer, no trailers.
- `npm run check` passes before every commit.
- No runtime or build dependencies: browser APIs and Node built-ins only.
- Language: English everywhere, plus the `pt_BR` catalog for anything the user reads. Plain and short. No em or en dashes, no decorative symbols.
- Strict CSP: no inline script or style, no markup or code built from strings. Set text with `textContent`, clone `<template>`s.
- Icons are Lucide symbols in `src/popup/icons.svg`.
- Protocol 2 stays backward compatible. New messages are optional, negotiated through `features`, and described in `protocol/v2.schema.json` with a test.
- Reading state never connects, signs in, opens a tab or starts the offscreen document.
- Least work possible: no new timer or poll where an existing event covers it.
- Nothing secret or personal reaches the popup or the diagnostics: add values only through `project()` in `src/tiktok/state.js`, with a test.
- The manifest `key`, the Firefox add-on id and the permissions change only on purpose, never as a side effect.
- A release carries `component.json` and a signed `SHA256SUMS`: Streamerz places new files only from those. The key is in the `release` environment, its public half in `release-key.pub`. Changing it needs a Streamerz release that trusts the new one first.
