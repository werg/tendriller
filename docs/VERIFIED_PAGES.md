# Verified pages

On a verified page nothing writes to the log but the page's app, and the device sends a command only if the words that the
log's owner has for it stood, readable, where somebody acted. The app is written in Lean with
[chronolog-ledger](https://github.com/werg/chronolog-ledger) (Spec 19 there). What a command means in words is the owner's to
say; what the app does over time is proved by its author. The page's log checks that proof and refuses a release without one.

## Make one

Start from the template:

```sh
tendril page new board --template verified-board
```

It has a task board. For an app of your own, write it in chronolog-ledger (`formal/ui/README.md` there) and make the folder:

```sh
pnpm ui page Board <workspace>/pages/board
tendril page new board --name "Tasks"
tendril page publish board --init     # the first time; then without --init
```

The folder has `tendril.json` with `"verified": { "module", "topic", "releases" }` (plus optional `"theme"`), and
`verified/` with the app's rules (`rules.mjs`), what each release is held to (`spec.json`), and the app with its proof
(`app.release`). To release a new version, make the folder again and publish. If the proof doesn't hold for this log,
publishing ends with `release_refused`.

## What the page can't have

A verified page has no code of its own. `page.mjs`, `worker.mjs`, `domain.mjs`, `index.html`, and `worker`, `modules`, `copy` or
`publication` in `tendril.json` are refused with `verified_code`. The host also refuses a publication with any file but JSON,
images and fonts.

The document, its script and the Worker are Tendriller's, and the page's Content-Security-Policy lets no other script run. The
Worker has the page's key and log, and the Guard beside them. The app runs in a Worker of its own, which has no origin and
reaches nothing but the Guard. Code in the tab gets only the app's own calls (`open`, `did`, `confirm`, `cancel`, `propose`,
`picture`, `close`), so it can't write to a topic, bind one or change who is a member. `propose` asks for a command from any
code; the Guard's own sheet over the page says what it is, and only a hand on that sends it.

A verified page has no ledger yet, so an app that signs payments (`Pay` or `Account`) can't be one. `pnpm ui page` says so.

## Components and themes

An app is drawn with Material UI, charts and trees included. Its colours, font and sizes can be the page's own:

```json
"verified": { "module": "Board", "topic": "tasks", "releases": "app", "theme": {
  "light": { "background": "#f6f6f5", "surface": "#ffffff", "text": "#191919", "textSecondary": "#575757", "primary": "#7b1fa2", "primaryContrast": "#ffffff", "error": "#c62828", "border": "#deddd9" },
  "dark": { "background": "#121212", "surface": "#1b1b1e", "text": "#f2f2f2", "textSecondary": "#b3b3b8", "primary": "#ce93d8", "primaryContrast": "#1a0b1e", "error": "#ef9a9a", "border": "#323238" },
  "fontStack": "system", "baseFontPx": 16, "radiusPx": 8 } }
```

`fontStack` is `system`, `editorial`, `mono` or `rounded`: fonts that a device has, since one that is loaded could draw other
letters than are written. Publishing ends with what is wrong if some text couldn't be read.

## Verifying the code the host serves

Every Tendriller release builds a canonical `platform-manifest.json` (`tendriller-platform-files/v1`) listing the
SHA-256 and byte length of every served platform file — `/_tendril/sdk/*` (the verified-page renderer, Worker, React,
React Aria, Material UI, `guard.wasm`, and shared chunks), `/_tendril/runtime/<id>/*`, `/_tendril/sw.js`,
`/_tendril/receipt-verifier.wasm`, `/verify/*`, optional runtime resources, and the exact hashes of the fixed inline
scripts injected by the host — along with the `sourceCommit`. That manifest's hash (`platformId`) and its public CAS
blob are signed into the Chronolog release log under `shell/tendriller-platform/files`, and the host serves the same
manifest at `/_tendril/platform-manifest.json` and reports `build.platformId` in `/api/readiness`.

Anyone can check a live host or a verified page against a pinned release log (or against a local reproducible build):

```sh
tendril verify https://tendriller.dev --channel-log-id <64-hex> --channel-url https://…/_tendril/log
tendril verify https://<page>.tendriller.site/ --require-verified-page --channel-log-id <64-hex> --channel-url https://…/_tendril/log
tendril verify --compare-build /path/to/tendriller --channel-log-id <64-hex> --channel-url https://…/_tendril/log
```

`tendril verify` fetches the signed manifest from the release log's CAS (never trusting the host to name its own log),
downloads every served platform file from the target origin and checks its SHA-256, and on a verified page also checks
that the HTML document contains only pure-JSON `window.__TENDRIL__` configuration, pinned inline scripts, and the
expected strict Content-Security-Policy.

## What it doesn't cover

- Checking from the CLI confirms what the host serves to you right now, not that a dishonest host couldn't serve
  different bytes to a single visitor's browser. Enforcing the same `shell/tendriller-platform/files` record inside the
  browser requires a browser extension (like Meta's Code Verify) or a browser standard such as WAICT; the signed
  manifest and `@tendriller/core/platform-manifest` validator are designed to feed those directly.
- Other people hold their own keys and can write to the log without the page. The rules hold for what they write; what is said
  here about what was pressed doesn't.
