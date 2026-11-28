# Contributing

## Setup

Requires Node.js 22.18+.

```bash
npm ci
npm test        # type check, build and the 15-check stdio smoke test
npm run bundle  # single-file build in bundle/
```

The smoke test creates a temporary vault and exercises the handshake, all 12 tools, the path
fence, stale-write guard and trash compatibility with the Morz editor.

## Rules

- Keep the server local: no network listener, outbound requests, telemetry, accounts or API
  keys.
- Every path must stay inside the vault root. Reject absolute paths, drive letters, UNC
  paths, `..` and NUL.
- Writes must keep the `expectedMtime` optimistic-concurrency check.
- `delete_note` must remain a soft delete into `.trash` in the editor-compatible format.
- Do not add a rename/move tool without making link rewriting consistent with the editor.
- Add or update a smoke check for behaviour changes, not just for a green run.
- Keep user-facing README text in English; code comments follow the surrounding file.

## Pull requests

Describe the user-visible behaviour and the safety impact. If a change touches writes,
deletes, path resolution or trash, say explicitly how it was tested.
