# Repository rules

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
